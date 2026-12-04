import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  docFindUnique: vi.fn(),
  versionFindFirst: vi.fn(),
  get: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    archivedDocument: { findUnique: m.docFindUnique },
    documentVersion: { findFirst: m.versionFindFirst },
  },
}));
vi.mock("@/lib/vault/blob-store", () => ({ getBlobStore: () => ({ get: m.get }) }));

import { GET } from "./route";

const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");
const SHA = createHash("sha256").update(PDF).digest("hex");
const ctx = { params: Promise.resolve({ id: "doc-1" }) };
const req = (q: string) => new Request(`http://localhost/api/documents/doc-1/export${q}`);

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  m.auth.mockResolvedValue({ user: { id: "reader-1", role: "READER" } });
  m.docFindUnique.mockResolvedValue({
    id: "doc-1",
    title: "Title IX Rule",
    kind: "REGULATION",
    citation: "89 FR 33474",
    source: "federal-register",
    publishedAt: new Date("2024-04-29T00:00:00Z"),
    visibility: "PUBLIC",
    ownerId: null,
    currentVersionId: "v1",
  });
  m.versionFindFirst.mockResolvedValue({
    id: "v1",
    versionNumber: 1,
    blobSha256: SHA,
    sniffedMime: "application/pdf",
    finalUrl: "https://www.govinfo.gov/x.pdf",
    requestUrl: "https://www.govinfo.gov/x.pdf",
    retrievedAt: new Date("2026-12-03T00:00:00Z"),
  });
  m.get.mockResolvedValue(PDF);
});

describe("GET /api/documents/[id]/export", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    const res = await GET(req(""), ctx);
    expect(res.status).toBe(404);
    expect(m.docFindUnique).not.toHaveBeenCalled();
  });

  it("returns a Bluebook cite by default", async () => {
    const res = await GET(req(""), ctx);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Title IX Rule, 89 FR 33474");
    expect(text).toContain("https://www.govinfo.gov/x.pdf");
  });

  it("returns BibTeX and CSL-JSON", async () => {
    const bib = await GET(req("?format=bibtex"), ctx);
    expect(bib.headers.get("Content-Type")).toContain("application/x-bibtex");
    expect(await bib.text()).toMatch(/^@/);

    const csl = await GET(req("?format=csl"), ctx);
    const items = await csl.json();
    expect(items[0]).toMatchObject({ id: "doc-1", title: "Title IX Rule" });
  });

  it("returns a research-packet ZIP containing the exact bytes", async () => {
    const res = await GET(req("?format=zip"), ctx);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    expect(res.headers.get("Content-Disposition")).toContain("attachment;");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const names = Object.keys(files);
    expect(names).toContain("SHA256SUMS");
    const pdfEntry = names.find((n) => n.startsWith("files/"))!;
    expect(Buffer.from(files[pdfEntry]).equals(PDF)).toBe(true);
  });

  it("rejects unknown formats and hides PRIVATE docs of others", async () => {
    expect((await GET(req("?format=ris"), ctx)).status).toBe(400);
    m.docFindUnique.mockResolvedValue({ id: "doc-1", visibility: "PRIVATE", ownerId: "someone" });
    expect((await GET(req(""), ctx)).status).toBe(404);
  });
});
