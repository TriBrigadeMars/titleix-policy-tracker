import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findUnique: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: { documentCollection: { findUnique: m.findUnique } },
}));
vi.mock("@/lib/vault/blob-store", () => ({ getBlobStore: () => ({ get: m.get }) }));

import { GET } from "./route";

const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");
const SHA = createHash("sha256").update(PDF).digest("hex");
const ctx = { params: Promise.resolve({ id: "c1" }) };
const req = (q: string) => new Request(`http://localhost/api/collections/c1/export${q}`);

function version() {
  return {
    id: "v1",
    versionNumber: 1,
    blobSha256: SHA,
    sniffedMime: "application/pdf",
    finalUrl: "https://www.govinfo.gov/x.pdf",
    requestUrl: "https://www.govinfo.gov/x.pdf",
    retrievedAt: new Date("2026-12-03T00:00:00Z"),
  };
}

function document(id: string, visibility = "PUBLIC", ownerId: string | null = null) {
  return {
    id,
    title: `Document ${id}`,
    kind: "REGULATION",
    citation: null,
    source: "federal-register",
    publishedAt: new Date("2024-04-29T00:00:00Z"),
    visibility,
    ownerId,
  };
}

function collection(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    name: "My Packet",
    visibility: "PUBLIC",
    ownerId: "reader-2",
    items: [{ document: document("doc-1"), version: version() }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  m.auth.mockResolvedValue({ user: { id: "reader-1", role: "READER" } });
  m.findUnique.mockResolvedValue(collection());
  m.get.mockResolvedValue(PDF);
});

describe("GET /api/collections/[id]/export", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET(req("?format=zip"), ctx)).status).toBe(404);
    expect(m.findUnique).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    m.auth.mockResolvedValue(null);
    expect((await GET(req("?format=zip"), ctx)).status).toBe(401);
  });

  it("404s on a collection the caller cannot read", async () => {
    m.findUnique.mockResolvedValue(collection({ visibility: "PRIVATE", ownerId: "reader-2" }));
    expect((await GET(req("?format=bibtex"), ctx)).status).toBe(404);
  });

  it("rejects unknown formats", async () => {
    expect((await GET(req("?format=ris"), ctx)).status).toBe(400);
  });

  it("defaults to a ZIP packet of the exact pinned bytes", async () => {
    const res = await GET(req(""), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("X-Omitted-Items")).toBe("0");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const docFile = Object.keys(files).find((n) => n.startsWith("files/"))!;
    expect(Buffer.from(files[docFile]).equals(PDF)).toBe(true);
    expect(Object.keys(files)).toContain("SHA256SUMS");
  });

  it("exports BibTeX, CSL-JSON and Bluebook", async () => {
    const bib = await GET(req("?format=bibtex"), ctx);
    expect(bib.headers.get("Content-Type")).toContain("application/x-bibtex");
    expect(await bib.text()).toMatch(/^@/);

    const csl = await GET(req("?format=csl"), ctx);
    expect((await csl.json())[0]).toMatchObject({ id: "doc-1", title: "Document doc-1" });

    const bluebook = await GET(req("?format=bluebook"), ctx);
    expect(await bluebook.text()).toContain("Document doc-1");
  });

  it("leaves out unreadable documents and reports the count", async () => {
    m.findUnique.mockResolvedValue(
      collection({
        items: [
          { document: document("doc-1"), version: version() },
          { document: document("doc-2", "PRIVATE", "reader-2"), version: version() },
        ],
      })
    );
    const res = await GET(req("?format=bibtex"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Omitted-Items")).toBe("1");
    const text = await res.text();
    expect(text).toContain("Document doc-1");
    expect(text).not.toContain("Document doc-2");
  });

  it("omits INTERNAL documents a READER cannot read without reading blobs", async () => {
    m.findUnique.mockResolvedValue(
      collection({
        items: [
          { document: document("doc-1"), version: version() },
          { document: document("doc-3", "INTERNAL", "editor-1"), version: version() },
        ],
      })
    );
    const res = await GET(req("?format=zip"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Omitted-Items")).toBe("1");
    expect(m.get).toHaveBeenCalledTimes(1);
  });

  it("does not leak unreadable documents into the model at all", async () => {
    m.findUnique.mockResolvedValue(
      collection({
        items: [{ document: document("doc-2", "PRIVATE", "reader-2"), version: version() }],
      })
    );
    const res = await GET(req("?format=zip"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Omitted-Items")).toBe("1");
    expect(m.get).not.toHaveBeenCalled();
  });
});
