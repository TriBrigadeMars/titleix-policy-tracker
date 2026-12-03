import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    documentCollection: { findUnique: m.findUnique, update: m.update, delete: m.delete },
  },
}));

import { DELETE, GET, PATCH } from "./route";

const READER = { id: "reader-1", role: "READER" };
const OTHER = { id: "reader-2", role: "READER" };
const ADMIN = { id: "admin-1", role: "ADMIN" };

const ctx = { params: Promise.resolve({ id: "c1" }) };

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function jsonRequest(method: string, body: unknown) {
  return new Request("http://localhost/api/collections/c1", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function item(id: string, visibility: string, ownerId: string | null) {
  return {
    id,
    documentId: `doc-${id}`,
    versionId: `v-${id}`,
    note: null,
    sortOrder: 0,
    addedAt: new Date("2026-12-03T00:00:00Z"),
    document: { id: `doc-${id}`, title: `Doc ${id}`, kind: "OTHER", citation: null, visibility, ownerId },
    version: {
      versionNumber: 1,
      sniffedMime: "application/pdf",
      retrievedAt: new Date("2026-12-03T00:00:00Z"),
      blobSha256: "a".repeat(64),
    },
  };
}

function collection(overrides: Record<string, unknown> = {}) {
  return {
    id: "c1",
    name: "Title IX letters",
    description: null,
    visibility: "PUBLIC",
    ownerId: "reader-2",
    createdAt: new Date("2026-12-03T00:00:00Z"),
    updatedAt: new Date("2026-12-03T00:00:00Z"),
    items: [item("pub", "PUBLIC", null), item("priv", "PRIVATE", "reader-2")],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  signIn(READER);
  m.findUnique.mockResolvedValue(collection());
  m.update.mockResolvedValue({
    id: "c1",
    name: "Renamed",
    description: null,
    visibility: "PUBLIC",
    ownerId: "reader-2",
    updatedAt: new Date("2026-12-03T00:00:00Z"),
  });
  m.delete.mockResolvedValue({ id: "c1" });
});

describe("GET /api/collections/[id]", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(404);
    expect(m.findUnique).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    signIn(null);
    expect((await GET(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(401);
  });

  it("404s on another user's PRIVATE collection", async () => {
    m.findUnique.mockResolvedValue(collection({ visibility: "PRIVATE", ownerId: "reader-2" }));
    expect((await GET(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(404);
  });

  it("404s on INTERNAL collections for a READER (id is not leaked as 403)", async () => {
    m.findUnique.mockResolvedValue(collection({ visibility: "INTERNAL", ownerId: "editor-1" }));
    expect((await GET(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(404);
  });

  it("omits items the caller may not read and counts them", async () => {
    const res = await GET(new Request("http://localhost/api/collections/c1"), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(["pub"]);
    expect(body.hiddenItemCount).toBe(1);
    expect(body.canManage).toBe(false);
  });

  it("gives the owner management rights", async () => {
    signIn(OTHER);
    const res = await GET(new Request("http://localhost/api/collections/c1"), ctx);
    const body = await res.json();
    expect(body.canManage).toBe(true);
    expect(body.items).toHaveLength(2);
  });
});

describe("PATCH /api/collections/[id]", () => {
  it("lets the owner rename a collection", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PUBLIC", ownerId: "reader-1" });
    const res = await PATCH(jsonRequest("PATCH", { name: "Renamed" }), ctx);
    expect(res.status).toBe(200);
    expect(m.update.mock.calls[0][0]).toMatchObject({ where: { id: "c1" }, data: { name: "Renamed" } });
  });

  it("403s for a readable collection the caller does not own", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PUBLIC", ownerId: "reader-2" });
    const res = await PATCH(jsonRequest("PATCH", { name: "Hijack" }), ctx);
    expect(res.status).toBe(403);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("404s for collections the caller cannot read", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PRIVATE", ownerId: "reader-2" });
    expect((await PATCH(jsonRequest("PATCH", { name: "x" }), ctx)).status).toBe(404);
  });

  it("blocks a READER from widening visibility", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PRIVATE", ownerId: "reader-1" });
    const res = await PATCH(jsonRequest("PATCH", { visibility: "PUBLIC" }), ctx);
    expect(res.status).toBe(403);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("rejects an empty patch", async () => {
    expect((await PATCH(jsonRequest("PATCH", {}), ctx)).status).toBe(400);
  });
});

describe("DELETE /api/collections/[id]", () => {
  it("maps a P2025 race (deleted concurrently) to 404, not a raw 500", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PRIVATE", ownerId: "reader-1" });
    m.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to delete not found", {
        code: "P2025",
        clientVersion: "6.0.0",
      })
    );
    expect((await DELETE(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(404);
  });

  it("lets the owner delete a collection", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PRIVATE", ownerId: "reader-1" });
    const res = await DELETE(new Request("http://localhost/api/collections/c1"), ctx);
    expect(res.status).toBe(204);
    expect(m.delete).toHaveBeenCalledWith({ where: { id: "c1" } });
  });

  it("403s for another user's readable collection", async () => {
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PUBLIC", ownerId: "reader-2" });
    expect((await DELETE(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(403);
  });

  it("lets an ADMIN delete someone else's collection", async () => {
    signIn(ADMIN);
    m.findUnique.mockResolvedValue({ id: "c1", visibility: "PRIVATE", ownerId: "reader-2" });
    expect((await DELETE(new Request("http://localhost/api/collections/c1"), ctx)).status).toBe(204);
  });
});
