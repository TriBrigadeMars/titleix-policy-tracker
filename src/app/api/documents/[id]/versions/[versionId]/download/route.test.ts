import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ auth: vi.fn(), getFeatureConfig: vi.fn(), findFirst: vi.fn(), get: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({ prisma: { documentVersion: { findFirst: m.findFirst } } }));
vi.mock("@/lib/vault/blob-store", () => ({ getBlobStore: () => ({ get: m.get }) }));

import { GET } from "./route";

const ctx = { params: Promise.resolve({ id: "doc-1", versionId: "v1" }) };
const url = (q = "") => new Request(`http://localhost/api/documents/doc-1/versions/v1/download${q}`);
const signIn = (user: unknown) => m.auth.mockResolvedValue(user ? { user } : null);

function version(sniffedMime: string, visibility = "PUBLIC", ownerId: string | null = null) {
  return {
    id: "v1",
    versionNumber: 2,
    blobSha256: "b".repeat(64),
    sniffedMime,
    finalUrl: null,
    requestUrl: null,
    retrievedAt: new Date(),
    document: { id: "doc-1", title: "Dear Colleague <script>", visibility, ownerId },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  signIn({ id: "reader-1", role: "READER" });
  m.get.mockResolvedValue(Buffer.from("<html><script>alert(1)</script></html>"));
});

describe("GET download", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET(url(), ctx)).status).toBe(404);
    expect(m.findFirst).not.toHaveBeenCalled();
  });

  it("serves an attachment under a sandbox CSP with nosniff", async () => {
    m.findFirst.mockResolvedValue(version("text/html"));
    const res = await GET(url(), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd.startsWith("attachment;")).toBe(true);
    expect(cd).toContain('filename="Dear_Colleague_-v2.html"');
    expect(m.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "v1", documentId: "doc-1" } })
    );
  });

  it("serves ?inline=pdf inline only for sniffed PDFs", async () => {
    m.findFirst.mockResolvedValue(version("application/pdf"));
    m.get.mockResolvedValue(Buffer.from("%PDF-1.7"));
    const res = await GET(url("?inline=pdf"), ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")!.startsWith("inline;")).toBe(true);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
  });

  it("refuses ?inline=pdf for non-PDF content", async () => {
    m.findFirst.mockResolvedValue(version("text/html"));
    const res = await GET(url("?inline=pdf"), ctx);
    expect(res.status).toBe(400);
    expect(m.get).not.toHaveBeenCalled();
  });

  it.each(["image/svg+xml", "text/html", "application/javascript", "application/xml"])(
    "never inlines %s",
    async (mime) => {
      m.findFirst.mockResolvedValue(version(mime));
      const res = await GET(url("?inline=pdf"), ctx);
      expect(res.status).toBe(400);
      expect(m.get).not.toHaveBeenCalled();
    }
  );

  it("strips CR/LF/quotes/semicolons from Content-Disposition", async () => {
    m.findFirst.mockResolvedValue({
      ...version("application/pdf"),
      document: {
        id: "doc-1",
        title: 'evil\r\nContent-Type: text/html; filename="x.pdf',
        visibility: "PUBLIC",
        ownerId: null,
      },
    });
    m.get.mockResolvedValue(Buffer.from("%PDF-1.7"));
    const res = await GET(url(), ctx);
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).not.toMatch(/[\r\n]/);
    expect(cd.startsWith("attachment;")).toBe(true);
    expect(cd.toLowerCase()).not.toContain("content-type:");
  });

  it("404s on another user's PRIVATE document", async () => {
    m.findFirst.mockResolvedValue(version("application/pdf", "PRIVATE", "reader-2"));
    expect((await GET(url(), ctx)).status).toBe(404);
  });

  it("410s when the blob is missing", async () => {
    m.findFirst.mockResolvedValue(version("application/pdf"));
    m.get.mockResolvedValue(null);
    expect((await GET(url(), ctx)).status).toBe(410);
  });

  it("sanitizes blob-store filesystem errors to a generic 500", async () => {
    m.findFirst.mockResolvedValue(version("application/pdf"));
    m.get.mockRejectedValue(
      Object.assign(new Error("EACCES: permission denied, open 'C:\\Users\\vault\\blobs\\abc'"), {
        code: "EACCES",
      })
    );
    const res = await GET(url(), ctx);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("C:\\Users");
    expect(text).not.toContain("EACCES");
  });

  it("401s when signed out", async () => {
    signIn(null);
    expect((await GET(url(), ctx)).status).toBe(401);
  });
});
