import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, findUnique, deleteMany } = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/db", () => ({ prisma: { savedView: { findUnique, deleteMany } } }));

import { DELETE } from "./route";

const user = (role: string, id: string) => ({ id, role, name: id, email: `${id}@x.test`, image: null });
const signIn = (u: unknown) => auth.mockResolvedValue(u === null ? null : { user: u });
const del = (id: string) =>
  DELETE(new Request(`http://localhost/api/views/${id}`, { method: "DELETE" }), {
    params: Promise.resolve({ id }),
  });

const row = (patch: Record<string, unknown> = {}) => ({
  id: "v1",
  name: "View",
  description: null,
  query: "",
  isPreset: false,
  isPublic: false,
  ownerId: "owner-1",
  ...patch,
});

beforeEach(() => {
  vi.clearAllMocks();
  deleteMany.mockResolvedValue({ count: 1 });
});

describe("DELETE /api/views/[id]", () => {
  it("requires a session", async () => {
    signIn(null);
    expect((await del("v1")).status).toBe(401);
  });

  it("lets the owner delete", async () => {
    signIn(user("READER", "owner-1"));
    findUnique.mockResolvedValue(row());
    expect((await del("v1")).status).toBe(204);
    expect(deleteMany).toHaveBeenCalledWith({ where: { id: "v1" } });
  });

  it("lets an ADMIN delete anyone's view", async () => {
    signIn(user("ADMIN", "admin-1"));
    findUnique.mockResolvedValue(row());
    expect((await del("v1")).status).toBe(204);
  });

  it("hides other users' private views behind 404", async () => {
    signIn(user("EDITOR", "editor-1"));
    findUnique.mockResolvedValue(row());
    expect((await del("v1")).status).toBe(404);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("forbids non-owners deleting a public view", async () => {
    signIn(user("EDITOR", "editor-1"));
    findUnique.mockResolvedValue(row({ isPublic: true }));
    expect((await del("v1")).status).toBe(403);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it("refuses built-in presets and missing views", async () => {
    signIn(user("ADMIN", "admin-1"));
    expect((await del("preset-enacted-law")).status).toBe(400);
    findUnique.mockResolvedValue(null);
    expect((await del("gone")).status).toBe(404);
  });

  it("answers a sanitized 500 when the database fails", async () => {
    signIn(user("READER", "owner-1"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    findUnique.mockResolvedValue(row());
    deleteMany.mockRejectedValue(new Error("ECONNREFUSED db internals"));
    const res = await del("v1");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Couldn't delete the view.");
    expect(JSON.stringify(body)).not.toContain("ECONNREFUSED");

    findUnique.mockRejectedValue(new Error("boom"));
    expect((await del("v2")).status).toBe(500);
    spy.mockRestore();
  });

  it("rejects an over-long or blank id with 400", async () => {
    signIn(user("ADMIN", "admin-1"));
    expect((await del("")).status).toBe(400);
    expect((await del("x".repeat(81))).status).toBe(400);
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
