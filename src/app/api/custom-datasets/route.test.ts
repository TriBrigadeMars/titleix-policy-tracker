import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({ prisma: { customDataset: { findMany: m.findMany } } }));

import { GET } from "./route";

const READER = { id: "reader-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const ADMIN = { id: "admin-1", role: "ADMIN" };

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function listRequest(query = "") {
  return new Request(`http://localhost/api/custom-datasets${query}`);
}

/** The visibility clause is the first element of the `AND` array. */
function visibilityClause(): { OR: Record<string, unknown>[] } {
  const where = m.findMany.mock.calls[0][0].where;
  return where.AND[0];
}

function clauses(): Record<string, unknown>[] {
  return visibilityClause().OR;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
  m.findMany.mockResolvedValue([]);
});

describe("GET /api/custom-datasets", () => {
  it("rejects an anonymous caller with 401", async () => {
    signIn(null);
    const response = await GET(listRequest());
    expect(response.status).toBe(401);
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("answers 404 with the exact gating message when imports are disabled", async () => {
    signIn(READER);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await GET(listRequest());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Custom data imports are disabled",
    });
    expect(m.findMany).not.toHaveBeenCalled();
  });

  it("shows a READER only approved PUBLIC datasets plus their own PRIVATE ones", async () => {
    signIn(READER);
    await GET(listRequest());

    expect(clauses()).toEqual([
      { visibility: "PUBLIC", approvedAt: { not: null } },
      { visibility: "PRIVATE", ownerId: READER.id },
    ]);
    expect(clauses().some((clause) => clause.visibility === "INTERNAL")).toBe(false);
  });

  it("shows an EDITOR INTERNAL datasets as well", async () => {
    signIn(EDITOR);
    await GET(listRequest());

    expect(clauses()).toEqual([
      { visibility: "PUBLIC", approvedAt: { not: null } },
      { visibility: "INTERNAL" },
      { visibility: "PRIVATE", ownerId: EDITOR.id },
    ]);
  });

  it("does not filter anything for an ADMIN", async () => {
    signIn(ADMIN);
    await GET(listRequest());
    expect(visibilityClause()).toEqual({});
  });

  it("exposes field and import counts instead of the raw _count block", async () => {
    signIn(READER);
    m.findMany.mockResolvedValue([
      {
        id: "ds-1",
        name: "County rates",
        _count: { fields: 4, imports: 2 },
      },
    ]);

    const response = await GET(listRequest());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.datasets[0]).toMatchObject({ id: "ds-1", fieldCount: 4, importCount: 2 });
    expect(body.datasets[0]._count).toBeUndefined();
  });

  it("sanitizes a Prisma failure into a generic 500", async () => {
    signIn(READER);
    m.findMany.mockRejectedValue(
      new Error("connect ECONNREFUSED 127.0.0.1:5432 while querying custom_datasets")
    );

    const response = await GET(listRequest());
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("ECONNREFUSED");
    expect(raw).not.toContain("5432");
    expect(JSON.parse(raw)).toEqual({ error: "Something went wrong on the server." });
  });
});
