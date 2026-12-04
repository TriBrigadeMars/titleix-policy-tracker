import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  collectionFindUnique: vi.fn(),
  docFindUnique: vi.fn(),
  versionFindFirst: vi.fn(),
  itemCount: vi.fn(),
  itemCreate: vi.fn(),
  itemDeleteMany: vi.fn(),
  collectionUpdate: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    documentCollection: { findUnique: m.collectionFindUnique, update: m.collectionUpdate },
    archivedDocument: { findUnique: m.docFindUnique },
    documentVersion: { findFirst: m.versionFindFirst },
    documentCollectionItem: {
      count: m.itemCount,
      create: m.itemCreate,
      deleteMany: m.itemDeleteMany,
    },
  },
}));

import { DELETE, POST } from "./route";

const READER = { id: "reader-1", role: "READER" };
const ctx = { params: Promise.resolve({ id: "c1" }) };

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function postJson(body: unknown) {
  return new Request("http://localhost/api/collections/c1/items", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const PINNED = {
  id: "it-1",
  collectionId: "c1",
  documentId: "doc-1",
  versionId: "v2",
  note: null,
  sortOrder: 0,
  addedAt: new Date("2026-12-03T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  signIn(READER);
  m.collectionFindUnique.mockResolvedValue({
    id: "c1",
    visibility: "PRIVATE",
    ownerId: "reader-1",
  });
  m.docFindUnique.mockResolvedValue({
    id: "doc-1",
    visibility: "PUBLIC",
    ownerId: null,
    currentVersionId: "v2",
  });
  m.versionFindFirst.mockResolvedValue({ id: "v2", versionNumber: 2 });
  m.itemCount.mockResolvedValue(0);
  m.itemCreate.mockResolvedValue(PINNED);
  m.itemDeleteMany.mockResolvedValue({ count: 1 });
  m.collectionUpdate.mockResolvedValue({ id: "c1" });
});

describe("POST /api/collections/[id]/items", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(404);
    expect(m.itemCreate).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    signIn(null);
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(401);
  });

  it("pins the exact versionId the caller asked for", async () => {
    m.versionFindFirst.mockResolvedValue({ id: "v1", versionNumber: 1 });
    const res = await POST(postJson({ documentId: "doc-1", versionId: "v1" }), ctx);
    expect(res.status).toBe(201);
    expect(m.versionFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "v1", documentId: "doc-1" } })
    );
    expect(m.itemCreate.mock.calls[0][0].data).toMatchObject({
      collectionId: "c1",
      documentId: "doc-1",
      versionId: "v1",
    });
  });

  it("falls back to the document's current version", async () => {
    const res = await POST(postJson({ documentId: "doc-1" }), ctx);
    expect(res.status).toBe(201);
    expect(m.itemCreate.mock.calls[0][0].data.versionId).toBe("v2");
    expect(m.collectionUpdate).toHaveBeenCalled();
  });

  it("404s for another user's PRIVATE collection", async () => {
    m.collectionFindUnique.mockResolvedValue({
      id: "c1",
      visibility: "PRIVATE",
      ownerId: "reader-2",
    });
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(404);
  });

  it("403s when the collection is readable but not manageable", async () => {
    m.collectionFindUnique.mockResolvedValue({
      id: "c1",
      visibility: "PUBLIC",
      ownerId: "reader-2",
    });
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(403);
    expect(m.itemCreate).not.toHaveBeenCalled();
  });

  it("404s when the caller cannot read the document", async () => {
    m.docFindUnique.mockResolvedValue({
      id: "doc-1",
      visibility: "PRIVATE",
      ownerId: "reader-2",
      currentVersionId: "v2",
    });
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(404);
    expect(m.itemCreate).not.toHaveBeenCalled();
  });

  it("409s when the document has no stored version", async () => {
    m.docFindUnique.mockResolvedValue({
      id: "doc-1",
      visibility: "PUBLIC",
      ownerId: null,
      currentVersionId: null,
    });
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(409);
  });

  it("409s when the version does not belong to the document", async () => {
    m.versionFindFirst.mockResolvedValue(null);
    expect((await POST(postJson({ documentId: "doc-1", versionId: "v9" }), ctx)).status).toBe(404);
  });

  it("409s on a duplicate (collection, document, version) pin", async () => {
    m.itemCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.0.0",
      })
    );
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(409);
  });

  it("sanitizes unexpected database errors to a generic 500", async () => {
    m.itemCreate.mockRejectedValueOnce(new Error("Can't reach database server at 10.0.0.5:5432"));
    const res = await POST(postJson({ documentId: "doc-1" }), ctx);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("10.0.0.5");
  });

  it("enforces the item cap", async () => {
    m.itemCount.mockResolvedValue(1000);
    expect((await POST(postJson({ documentId: "doc-1" }), ctx)).status).toBe(409);
    expect(m.itemCreate).not.toHaveBeenCalled();
  });

  it("rejects a malformed body", async () => {
    expect((await POST(postJson({ versionId: "v1" }), ctx)).status).toBe(400);
  });
});

describe("DELETE /api/collections/[id]/items", () => {
  const del = (q: string) =>
    new Request(`http://localhost/api/collections/c1/items${q}`, { method: "DELETE" });

  it("requires itemId", async () => {
    expect((await DELETE(del(""), ctx)).status).toBe(400);
  });

  it("unpins an item", async () => {
    const res = await DELETE(del("?itemId=it-1"), ctx);
    expect(res.status).toBe(204);
    expect(m.itemDeleteMany).toHaveBeenCalledWith({
      where: { id: "it-1", collectionId: "c1" },
    });
  });

  it("404s when the item is not in this collection", async () => {
    m.itemDeleteMany.mockResolvedValue({ count: 0 });
    expect((await DELETE(del("?itemId=missing"), ctx)).status).toBe(404);
  });

  it("403s for a collection the caller does not own", async () => {
    m.collectionFindUnique.mockResolvedValue({
      id: "c1",
      visibility: "PUBLIC",
      ownerId: "reader-2",
    });
    expect((await DELETE(del("?itemId=it-1"), ctx)).status).toBe(403);
  });
});
