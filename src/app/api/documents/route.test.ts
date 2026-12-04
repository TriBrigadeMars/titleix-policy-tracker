import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  versionFindUnique: vi.fn(),
  instrumentCount: vi.fn(),
  jurisdictionCount: vi.fn(),
  search: vi.fn(),
  archive: vi.fn(),
  upstream: vi.fn(),
  safeFetchWithPolicy: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    archivedDocument: { findMany: m.findMany, findFirst: m.findFirst },
    documentVersion: { findUnique: m.versionFindUnique },
    instrument: { count: m.instrumentCount },
    jurisdiction: { count: m.jurisdictionCount },
  },
}));
vi.mock("@/lib/vault/search", () => ({ searchVaultDocuments: m.search }));
vi.mock("@/lib/vault/fetch-policy", () => ({ safeFetchWithPolicy: m.safeFetchWithPolicy }));
vi.mock("@/lib/vault/fetchers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/vault/fetchers")>();
  return { ...actual, archiveFetchedFile: m.archive, fetchUpstreamDocument: m.upstream };
});

import { SafeFetchError } from "@/lib/net/safe-fetch";
import { GET, POST } from "./route";

const READER = { id: "reader-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function postJson(body: unknown) {
  return new Request("http://localhost/api/documents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  m.findMany.mockResolvedValue([]);
  m.findFirst.mockResolvedValue(null);
  m.search.mockResolvedValue([]);
  m.archive.mockResolvedValue({
    documentId: "doc-1",
    versionId: "ver-1",
    versionNumber: 1,
    sha256: "a".repeat(64),
    extractionStatus: "EXTRACTED",
    chunkCount: 1,
  });
});

describe("GET /api/documents", () => {
  it("returns 404 when the library module is disabled", async () => {
    signIn(READER);
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    const res = await GET(new Request("http://localhost/api/documents"));
    expect(res.status).toBe(404);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    signIn(null);
    const res = await GET(new Request("http://localhost/api/documents"));
    expect(res.status).toBe(401);
  });

  it("restricts a READER to PUBLIC + own PRIVATE documents", async () => {
    signIn(READER);
    const res = await GET(new Request("http://localhost/api/documents?kind=bill_text"));
    expect(res.status).toBe(200);
    const where = m.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({
      OR: [{ visibility: "PUBLIC" }, { visibility: "PRIVATE", ownerId: "reader-1" }],
    });
    expect(where.AND[1]).toEqual({ kind: "BILL_TEXT" });
  });

  it("lets an EDITOR see INTERNAL documents", async () => {
    signIn(EDITOR);
    await GET(new Request("http://localhost/api/documents"));
    const where = m.findMany.mock.calls[0][0].where;
    expect(where.AND[0].OR[0]).toEqual({ visibility: { in: ["PUBLIC", "INTERNAL"] } });
  });

  it("runs full-text search with the caller's identity", async () => {
    signIn(READER);
    m.search.mockResolvedValue([{ documentId: "d1", versionId: "v1", title: "t" }]);
    const res = await GET(new Request("http://localhost/api/documents?q=title%20ix&kind=REGULATION"));
    expect(m.search).toHaveBeenCalledWith(
      expect.objectContaining({ query: "title ix", userId: "reader-1", userRole: "READER", kind: "REGULATION" })
    );
    expect((await res.json()).results).toHaveLength(1);
  });

  it("filters search hits by instrument", async () => {
    signIn(READER);
    m.search.mockResolvedValue([{ documentId: "d1" }, { documentId: "d2" }]);
    m.findMany.mockResolvedValue([{ id: "d2" }]);
    const res = await GET(new Request("http://localhost/api/documents?q=x&instrumentId=i1"));
    expect((await res.json()).results).toEqual([{ documentId: "d2" }]);
  });

  it("rejects unknown kinds", async () => {
    signIn(READER);
    const res = await GET(new Request("http://localhost/api/documents?kind=nope"));
    expect(res.status).toBe(400);
  });
});

describe("POST /api/documents — uploads", () => {
  it("lets a READER upload a PRIVATE document (base64)", async () => {
    signIn(READER);
    const res = await POST(
      postJson({ mode: "upload", filename: "letter.pdf", contentBase64: PDF.toString("base64") })
    );
    expect(res.status).toBe(201);
    const arg = m.archive.mock.calls[0][0];
    expect(arg.file.sniffedMime).toBe("application/pdf");
    expect(arg.newDocument).toMatchObject({ visibility: "PRIVATE", ownerId: "reader-1", source: "upload" });
  });

  it("blocks a READER from creating a PUBLIC document", async () => {
    signIn(READER);
    const res = await POST(
      postJson({ mode: "upload", filename: "a.pdf", contentBase64: PDF.toString("base64"), visibility: "PUBLIC" })
    );
    expect(res.status).toBe(403);
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("blocks a READER from creating an INTERNAL document", async () => {
    signIn(READER);
    const res = await POST(
      postJson({
        mode: "upload",
        filename: "a.pdf",
        contentBase64: PDF.toString("base64"),
        visibility: "INTERNAL",
      })
    );
    expect(res.status).toBe(403);
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("accepts multipart uploads and sniffs by magic bytes, not the declared type", async () => {
    signIn(EDITOR);
    const form = new FormData();
    form.append("file", new File([PDF], "doc.txt", { type: "text/plain" }));
    form.append("visibility", "PUBLIC");
    const res = await POST(new Request("http://localhost/api/documents", { method: "POST", body: form }));
    expect(res.status).toBe(201);
    expect(m.archive.mock.calls[0][0].file.sniffedMime).toBe("application/pdf");
    expect(m.archive.mock.calls[0][0].newDocument.visibility).toBe("PUBLIC");
  });

  it("refuses executables (415)", async () => {
    signIn(READER);
    const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03]);
    const res = await POST(postJson({ mode: "upload", filename: "a.pdf", contentBase64: exe.toString("base64") }));
    expect(res.status).toBe(415);
  });

  it("caps uploads at 25 MB (413)", async () => {
    signIn(READER);
    const big = "A".repeat(Math.ceil(((25 * 1024 * 1024 + 10) * 4) / 3));
    const res = await POST(postJson({ mode: "upload", filename: "big.pdf", contentBase64: big }));
    expect(res.status).toBe(413);
  });
});

describe("POST /api/documents — URL capture", () => {
  it("blocks private-IP targets (SSRF) with 403", async () => {
    signIn(READER);
    m.safeFetchWithPolicy.mockRejectedValue(
      new SafeFetchError("PRIVATE_IP_BLOCKED", "Resolved to a private address")
    );
    const res = await POST(postJson({ mode: "url", url: "https://intranet.example.gov/a" }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("PRIVATE_IP_BLOCKED");
    expect(m.archive).not.toHaveBeenCalled();
  });

  it("refuses hosts outside the fetch policy", async () => {
    signIn(READER);
    m.safeFetchWithPolicy.mockRejectedValue(new SafeFetchError("HOST_NOT_ALLOWED", "nope"));
    const res = await POST(postJson({ mode: "url", url: "https://evil.example.com/a" }));
    expect(res.status).toBe(403);
  });

  it("rejects non-https URLs", async () => {
    signIn(READER);
    const res = await POST(postJson({ mode: "url", url: "http://www.ed.gov/a" }));
    expect(res.status).toBe(400);
    expect(m.safeFetchWithPolicy).not.toHaveBeenCalled();
  });

  it("archives a captured PDF with provenance", async () => {
    signIn(READER);
    m.safeFetchWithPolicy.mockResolvedValue({
      status: 200,
      headers: { etag: '"x"' },
      requestUrl: "https://www.ed.gov/dcl.pdf",
      finalUrl: "https://www.ed.gov/dcl.pdf",
      redirectCount: 0,
      remoteAddress: "1.1.1.1",
      body: new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(PDF)); c.close(); } }),
      bytesReadPromise: Promise.resolve(PDF.length),
    });
    const res = await POST(postJson({ mode: "url", url: "https://www.ed.gov/dcl.pdf" }));
    expect(res.status).toBe(201);
    const arg = m.archive.mock.calls[0][0];
    expect(arg.file).toMatchObject({ finalUrl: "https://www.ed.gov/dcl.pdf", etag: '"x"', httpStatus: 200 });
    expect(arg.newDocument).toMatchObject({ visibility: "PRIVATE", source: "url" });
  });
});

describe("POST /api/documents — upstream", () => {
  it("is EDITOR+ only", async () => {
    signIn(READER);
    const res = await POST(postJson({ mode: "upstream", source: "federal-register", sourceId: "2024-07915" }));
    expect(res.status).toBe(403);
    expect(m.upstream).not.toHaveBeenCalled();
  });

  it("archives the primary file and reports skips", async () => {
    signIn(EDITOR);
    m.upstream.mockResolvedValue({
      skipped: false,
      title: "Rule",
      kind: "REGULATION",
      citation: "89 FR 33474",
      publishedAt: null,
      upstreamHash: "h",
      metadata: {},
      files: [{ sniffedMime: "text/plain", label: "Raw text" }],
    });
    const res = await POST(postJson({ mode: "upstream", source: "federal-register", sourceId: "2024-07915" }));
    expect(res.status).toBe(201);
    expect(m.archive.mock.calls[0][0].newDocument).toMatchObject({
      visibility: "INTERNAL",
      citation: "89 FR 33474",
      source: "federal-register",
    });

    m.findFirst.mockResolvedValueOnce({ id: "doc-9", currentVersionId: "v9", visibility: "INTERNAL", ownerId: null });
    m.versionFindUnique.mockResolvedValue({ upstreamHash: "h" });
    m.upstream.mockResolvedValue({ skipped: true, skipReason: "unchanged", files: [], upstreamHash: "h" });
    const res2 = await POST(postJson({ mode: "upstream", source: "federal-register", sourceId: "2024-07915" }));
    expect(res2.status).toBe(200);
    expect(m.upstream).toHaveBeenLastCalledWith("federal-register", "2024-07915", { existingUpstreamHash: "h" });
    expect(await res2.json()).toMatchObject({ documentId: "doc-9", skipped: true, reason: "unchanged" });
  });
});
