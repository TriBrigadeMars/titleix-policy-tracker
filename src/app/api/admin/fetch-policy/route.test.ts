import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findMany: vi.fn(),
  findUnique: vi.fn(),
  upsert: vi.fn(),
  deleteMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    fetchHostPolicy: {
      findMany: m.findMany,
      findUnique: m.findUnique,
      upsert: m.upsert,
      deleteMany: m.deleteMany,
    },
  },
}));

import { DELETE, GET, POST } from "./route";

const ADMIN = { id: "admin-1", role: "ADMIN" };
const EDITOR = { id: "editor-1", role: "EDITOR" };

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function postJson(body: unknown) {
  return new Request("http://localhost/api/admin/fetch-policy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const POLICY_ROW = {
  id: "p1",
  host: "www.ed.gov",
  allowed: true,
  note: null,
  updatedById: "admin-1",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ libraryEnabled: true });
  signIn(ADMIN);
  m.findMany.mockResolvedValue([POLICY_ROW]);
  m.findUnique.mockResolvedValue(null);
  m.upsert.mockResolvedValue(POLICY_ROW);
  m.deleteMany.mockResolvedValue({ count: 1 });
});

describe("GET /api/admin/fetch-policy", () => {
  it("returns 404 when the library module is disabled", async () => {
    m.getFeatureConfig.mockResolvedValue({ libraryEnabled: false });
    expect((await GET()).status).toBe(404);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("requires sign-in", async () => {
    signIn(null);
    expect((await GET()).status).toBe(401);
  });

  it("is ADMIN only", async () => {
    signIn(EDITOR);
    expect((await GET()).status).toBe(403);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("lists every policy row", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect((await res.json()).policies).toHaveLength(1);
    expect(m.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { host: "asc" } })
    );
  });
});

describe("POST /api/admin/fetch-policy", () => {
  it("retries once when two ADMINs race to create the same host (P2002)", async () => {
    const race = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "6.0.0",
    });
    m.upsert.mockRejectedValueOnce(race).mockResolvedValueOnce(POLICY_ROW);
    const res = await POST(postJson({ host: "www.ed.gov", allowed: true }));
    expect(res.status).toBe(201);
    expect(m.upsert).toHaveBeenCalledTimes(2);
  });

  it("is ADMIN only", async () => {
    signIn(EDITOR);
    const res = await POST(postJson({ host: "www.ed.gov", allowed: true }));
    expect(res.status).toBe(403);
    expect(m.upsert).not.toHaveBeenCalled();
  });

  it("rejects a READER", async () => {
    signIn({ id: "reader-1", role: "READER" });
    const res = await POST(postJson({ host: "www.ed.gov", allowed: true }));
    expect(res.status).toBe(403);
    expect(m.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["an IP literal", "10.0.0.1"],
    ["a local-only name", "intranet.local"],
    ["a wildcard", "*.ed.gov"],
    ["a host with a port", "www.ed.gov:8443"],
    ["a path", "www.ed.gov/a"],
    ["a single label", "localhost"],
  ])("refuses %s", async (_label, host) => {
    const res = await POST(postJson({ host }));
    expect(res.status).toBe(400);
    expect(m.upsert).not.toHaveBeenCalled();
  });

  it("normalizes case and the trailing dot before writing", async () => {
    const res = await POST(postJson({ host: "WWW.ED.GOV.", allowed: true, note: "Dept. of Education" }));
    expect(res.status).toBe(201);
    expect(m.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { host: "www.ed.gov" },
        create: expect.objectContaining({ host: "www.ed.gov", allowed: true, updatedById: "admin-1" }),
      })
    );
  });

  it("returns 200 when updating an existing rule", async () => {
    m.findUnique.mockResolvedValue({ id: "p1" });
    const res = await POST(postJson({ host: "www.ed.gov", allowed: false }));
    expect(res.status).toBe(200);
    expect(m.upsert.mock.calls[0][0].update).toMatchObject({ allowed: false });
  });

  it("rejects a malformed body", async () => {
    const res = await POST(postJson({ host: "www.ed.gov", allowed: "yes" }));
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/admin/fetch-policy", () => {
  it("is ADMIN only", async () => {
    signIn(EDITOR);
    const res = await DELETE(new Request("http://localhost/api/admin/fetch-policy?host=www.ed.gov"));
    expect(res.status).toBe(403);
  });

  it("requires ?host= or ?id=", async () => {
    const res = await DELETE(new Request("http://localhost/api/admin/fetch-policy"));
    expect(res.status).toBe(400);
  });

  it("deletes by normalized host", async () => {
    const res = await DELETE(
      new Request("http://localhost/api/admin/fetch-policy?host=WWW.ED.GOV.")
    );
    expect(res.status).toBe(204);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { host: "www.ed.gov" } });
  });

  it("deletes by id", async () => {
    const res = await DELETE(new Request("http://localhost/api/admin/fetch-policy?id=p1"));
    expect(res.status).toBe(204);
    expect(m.deleteMany).toHaveBeenCalledWith({ where: { id: "p1" } });
  });

  it("404s when nothing matched", async () => {
    m.deleteMany.mockResolvedValue({ count: 0 });
    const res = await DELETE(
      new Request("http://localhost/api/admin/fetch-policy?host=missing.gov")
    );
    expect(res.status).toBe(404);
  });
});
