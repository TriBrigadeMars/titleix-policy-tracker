import { beforeEach, describe, expect, it, vi } from "vitest";

const { auth, findMany, count, create, findFirst, findUniqueConfig, $transaction } = vi.hoisted(() => ({
  auth: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
  create: vi.fn(),
  findFirst: vi.fn(),
  findUniqueConfig: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("@/lib/db", () => ({
  prisma: {
    savedView: { findMany, count, create, findFirst },
    appFeatureConfig: { findUnique: findUniqueConfig },
    $transaction,
  },
}));

import { GET, POST } from "./route";
import { MAX_VIEW_QUERY_LENGTH } from "@/lib/view-state";

const user = (role: string, id = `${role.toLowerCase()}-1`) => ({
  id,
  role,
  name: role,
  email: `${id}@example.com`,
  image: null,
});

function signIn(u: unknown) {
  auth.mockResolvedValue(u === null ? null : { user: u });
}

function post(body: unknown) {
  return new Request("http://localhost/api/views", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  findMany.mockResolvedValue([]);
  count.mockResolvedValue(0);
  findUniqueConfig.mockResolvedValue(null);
  findFirst.mockResolvedValue(null);
  create.mockImplementation(async ({ data }) => ({ id: "cv1", description: null, ...data }));
  // Interactive transaction: the callback runs against the same mocks.
  $transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({ savedView: { count, create, findFirst } })
  );
});

describe("GET /api/views", () => {
  it("returns built-in presets and public rows to anonymous visitors", async () => {
    signIn(null);
    findMany.mockResolvedValue([
      { id: "p1", name: "Shared", description: null, query: "st=passed", isPreset: false, isPublic: true, ownerId: "x" },
    ]);
    const res = await GET();
    expect(res.status).toBe(200);
    const { views } = await res.json();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { OR: [{ isPreset: true }, { isPublic: true }] } })
    );
    // ADA preset hidden: only Title IX is enabled by default.
    expect(views.map((v: { id: string }) => v.id)).toEqual([
      "preset-campus-sv-dv",
      "preset-athletics-coverage",
      "preset-enacted-law",
      "p1",
    ]);
    expect(views[3]).toMatchObject({ kind: "shared", canDelete: false });
  });

  it("adds the viewer's own views and shows the ADA preset when enabled", async () => {
    signIn(user("READER"));
    findUniqueConfig.mockResolvedValue({ enabledPillars: ["title_ix", "ada_504"] });
    findMany.mockResolvedValue([
      { id: "m1", name: "Mine", description: null, query: "", isPreset: false, isPublic: false, ownerId: "reader-1" },
    ]);
    const { views } = await (await GET()).json();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { OR: [{ isPreset: true }, { isPublic: true }, { ownerId: "reader-1" }] },
      })
    );
    expect(views.map((v: { id: string }) => v.id)).toContain("preset-ix-ada");
    expect(views.at(-1)).toMatchObject({ id: "m1", kind: "mine", canDelete: true });
  });
});

describe("POST /api/views", () => {
  it("requires a session", async () => {
    signIn(null);
    expect((await POST(post({ name: "x", query: "" }))).status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });

  it("lets a READER save a private, canonicalized view", async () => {
    signIn(user("READER"));
    const res = await POST(post({ name: " Mine ", query: "?st=effective,passed&junk=1&v=old" }));
    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          name: "Mine",
          description: null,
          query: "st=passed,effective",
          isPreset: false,
          isPublic: false,
          ownerId: "reader-1",
        },
      })
    );
    expect((await res.json()).view).toMatchObject({ id: "cv1", kind: "mine", canDelete: true });
  });

  it("forbids sharing for READERs and presets for EDITORs", async () => {
    signIn(user("READER"));
    expect((await POST(post({ name: "x", query: "", isPublic: true }))).status).toBe(403);
    signIn(user("EDITOR"));
    expect((await POST(post({ name: "x", query: "", isPreset: true }))).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });

  it("lets an EDITOR share and an ADMIN create a (public) preset", async () => {
    signIn(user("EDITOR"));
    expect((await POST(post({ name: "x", query: "", isPublic: true }))).status).toBe(201);
    expect(create.mock.calls[0][0].data).toMatchObject({ isPublic: true, isPreset: false });

    signIn(user("ADMIN"));
    expect((await POST(post({ name: "y", query: "", isPreset: true }))).status).toBe(201);
    expect(create.mock.calls[1][0].data).toMatchObject({ isPublic: true, isPreset: true });
  });

  it("rejects bad bodies and enforces the per-user cap", async () => {
    signIn(user("READER"));
    expect((await POST(post("{nope"))).status).toBe(400);
    expect((await POST(post({ name: "", query: "" }))).status).toBe(400);
    expect((await POST(post({ name: "x", query: "", ownerId: "someone" }))).status).toBe(400);
    count.mockResolvedValue(50);
    expect((await POST(post({ name: "x", query: "" }))).status).toBe(409);
    expect(create).not.toHaveBeenCalled();
  });

  it("counts and inserts inside one transaction so racing requests cannot both pass the cap", async () => {
    signIn(user("READER"));
    await POST(post({ name: "x", query: "" }));
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith({ where: { ownerId: "reader-1" } });
    expect(create).toHaveBeenCalled();
  });

  it("refuses saving the exact same view twice", async () => {
    signIn(user("READER"));
    findFirst.mockResolvedValue({ id: "existing" });
    const res = await POST(post({ name: "Mine", query: "st=passed" }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("You already saved this exact view.");
    expect(create).not.toHaveBeenCalled();
  });

  it("answers a sanitized 500 when the database fails", async () => {
    signIn(user("READER"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    $transaction.mockRejectedValue(new Error("ECONNREFUSED db internals"));
    const res = await POST(post({ name: "x", query: "" }));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Couldn't save the view. Try again.");
    expect(JSON.stringify(body)).not.toContain("ECONNREFUSED");
    spy.mockRestore();
  });

  it("answers a sanitized 500 when listing fails", async () => {
    signIn(null);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    findMany.mockRejectedValue(new Error("boom"));
    const res = await GET();
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Couldn't load views.");
    spy.mockRestore();
  });

  it("rejects an over-long query with 400 instead of storing a blank view", async () => {
    signIn(user("READER"));
    // Schema cap is MAX+1 (tolerating a leading `?`); exactly MAX+1 chars
    // without one must be rejected, not silently canonicalized to "".
    const res = await POST(
      post({ name: "x", query: "t=" + "a".repeat(MAX_VIEW_QUERY_LENGTH - 1) })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("View query is too long");
    expect(create).not.toHaveBeenCalled();
  });
});
