import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const m = vi.hoisted(() => ({ auth: vi.fn(), getFeatureConfig: vi.fn(), findUnique: vi.fn(), del: vi.fn() }));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: { archivedDocument: { findUnique: m.findUnique, delete: m.del } },
}));

import { DELETE, GET } from "./route";

const ctx = (id = "doc-1") => ({ params: Promise.resolve({ id }) });
const req = () => new Request("http://localhost/api/documents/doc-1");
const signIn = (user: unknown) => m.auth.mockResolvedValue(user ? { user } : null);

const READER = { id: "reader-1", role: "READER" };
const OTHER_READER = { id: "reader-2", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const ADMIN = { id: "admin-1", role: "ADMIN" };

function doc(visibility: string, ownerId: string | null) {
  return {
    id: "doc-1",
    title: "Doc",
    visibility,
    ownerId,
    instruments: [{ instrumentId: "i1" }],
    jurisdictions: [],
    versions: [{ id: "v1", versionNumber: 1, blob: { sizeBytes: 10 } }],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
});

describe("GET /api/documents/[id]", () => {
  it("returns 404 when the library module is disabled", async () => {
    signIn(READER);
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET(req(), ctx())).status).toBe(404);
    expect(m.findUnique).not.toHaveBeenCalled();
  });

  it("401 when signed out", async () => {
    signIn(null);
    expect((await GET(req(), ctx())).status).toBe(401);
  });

  it("PRIVATE: owner only (others get 404)", async () => {
    m.findUnique.mockResolvedValue(doc("PRIVATE", "reader-1"));
    signIn(READER);
    const ok = await GET(req(), ctx());
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.instrumentIds).toEqual(["i1"]);
    expect(body.versions[0].sizeBytes).toBe(10);

    signIn(OTHER_READER);
    expect((await GET(req(), ctx())).status).toBe(404);
    signIn(EDITOR);
    expect((await GET(req(), ctx())).status).toBe(404);
  });

  it("INTERNAL: EDITOR+ only", async () => {
    m.findUnique.mockResolvedValue(doc("INTERNAL", null));
    signIn(READER);
    expect((await GET(req(), ctx())).status).toBe(404);
    signIn(EDITOR);
    expect((await GET(req(), ctx())).status).toBe(200);
  });

  it("PUBLIC: every signed-in account", async () => {
    m.findUnique.mockResolvedValue(doc("PUBLIC", "editor-1"));
    signIn(OTHER_READER);
    expect((await GET(req(), ctx())).status).toBe(200);
  });
});

describe("DELETE /api/documents/[id]", () => {
  it("maps a P2025 race (deleted concurrently) to 404, not a raw 500", async () => {
    signIn(READER);
    m.findUnique.mockResolvedValue(doc("PRIVATE", "reader-1"));
    m.del.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("An operation failed because it depends on one or more records that were required but not found", {
        code: "P2025",
        clientVersion: "6.0.0",
      })
    );
    expect((await DELETE(req(), ctx())).status).toBe(404);
  });

  it("sanitizes unexpected database errors to a generic 500", async () => {
    signIn(READER);
    m.findUnique.mockResolvedValue(doc("PRIVATE", "reader-1"));
    m.del.mockRejectedValueOnce(new Error("ECONNREFUSED 127.0.0.1:5432"));
    const res = await DELETE(req(), ctx());
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("ECONNREFUSED");
  });

  it("refuses non-owners who can read the document", async () => {
    m.findUnique.mockResolvedValue(doc("PUBLIC", "editor-1"));
    signIn(READER);
    expect((await DELETE(req(), ctx())).status).toBe(403);
    expect(m.del).not.toHaveBeenCalled();
  });

  it("allows the owner and ADMIN", async () => {
    m.findUnique.mockResolvedValue(doc("PRIVATE", "reader-1"));
    signIn(READER);
    expect((await DELETE(req(), ctx())).status).toBe(204);
    signIn(ADMIN);
    expect((await DELETE(req(), ctx())).status).toBe(204);
    expect(m.del).toHaveBeenCalledTimes(2);
  });

  it("404s on documents the caller cannot see", async () => {
    m.findUnique.mockResolvedValue(doc("PRIVATE", "reader-2"));
    signIn(READER);
    expect((await DELETE(req(), ctx())).status).toBe(404);
  });
});
