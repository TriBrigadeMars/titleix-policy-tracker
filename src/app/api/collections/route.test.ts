import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    documentCollection: { findMany: m.findMany, count: m.count, create: m.create },
  },
}));

import { GET, POST } from "./route";

const READER = { id: "reader-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function postJson(body: unknown) {
  return new Request("http://localhost/api/collections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const CREATED = {
  id: "c1",
  name: "Title IX letters",
  description: null,
  visibility: "PRIVATE",
  ownerId: "reader-1",
  createdAt: new Date("2026-12-03T00:00:00Z"),
  updatedAt: new Date("2026-12-03T00:00:00Z"),
  _count: { items: 0 },
};

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  signIn(READER);
  m.findMany.mockResolvedValue([]);
  m.count.mockResolvedValue(0);
  m.create.mockResolvedValue(CREATED);
});

describe("GET /api/collections", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET()).status).toBe(404);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
  });

  it("scopes a READER to PUBLIC + own PRIVATE collections", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(m.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ visibility: "PUBLIC" }, { visibility: "PRIVATE", ownerId: "reader-1" }],
    });
  });

  it("lets an EDITOR read INTERNAL collections and ADMINs read everything", async () => {
    signIn(EDITOR);
    await GET();
    expect(m.findMany.mock.calls[0][0].where.OR[0]).toEqual({
      visibility: { in: ["PUBLIC", "INTERNAL"] },
    });

    vi.clearAllMocks();
    signIn({ id: "admin-1", role: "ADMIN" });
    m.findMany.mockResolvedValue([]);
    await GET();
    expect(m.findMany.mock.calls[0][0].where).toEqual({});
  });

  it("flattens item counts and flags the owner, own collections first", async () => {
    m.findMany.mockResolvedValue([
      { ...CREATED, id: "own", ownerId: "reader-1", _count: { items: 2 } },
      { ...CREATED, id: "theirs", ownerId: "other", _count: { items: 5 } },
    ]);
    const body = await (await GET()).json();
    expect(body.collections.map((c: { id: string }) => c.id)).toEqual(["own", "theirs"]);
    expect(body.collections[0]).toMatchObject({ itemCount: 2, isOwner: true });
    expect(body.collections[1]).toMatchObject({ itemCount: 5, isOwner: false });
    expect(body.collections[0]._count).toBeUndefined();
  });
});

describe("POST /api/collections", () => {
  it("requires sign-in", async () => {
    signIn(null);
    expect((await POST(postJson({ name: "x" }))).status).toBe(401);
  });

  it("defaults a READER's collection to PRIVATE", async () => {
    const res = await POST(postJson({ name: "Title IX letters" }));
    expect(res.status).toBe(201);
    expect(m.create.mock.calls[0][0].data).toMatchObject({
      name: "Title IX letters",
      visibility: "PRIVATE",
      ownerId: "reader-1",
    });
    expect((await res.json()).itemCount).toBe(0);
  });

  it("blocks a READER from creating INTERNAL or PUBLIC collections", async () => {
    for (const visibility of ["INTERNAL", "PUBLIC"]) {
      const res = await POST(postJson({ name: "x", visibility }));
      expect(res.status).toBe(403);
    }
    expect(m.create).not.toHaveBeenCalled();
  });

  it("lets an EDITOR create a PUBLIC collection", async () => {
    signIn(EDITOR);
    m.create.mockResolvedValue({ ...CREATED, visibility: "PUBLIC", ownerId: "editor-1" });
    const res = await POST(postJson({ name: "Shared", visibility: "PUBLIC" }));
    expect(res.status).toBe(201);
    expect(m.create.mock.calls[0][0].data.visibility).toBe("PUBLIC");
  });

  it("enforces the per-user collection cap", async () => {
    m.count.mockResolvedValue(500);
    const res = await POST(postJson({ name: "One more" }));
    expect(res.status).toBe(409);
    expect(m.create).not.toHaveBeenCalled();
  });

  it("rejects an empty name", async () => {
    expect((await POST(postJson({ name: "   " }))).status).toBe(400);
  });
});
