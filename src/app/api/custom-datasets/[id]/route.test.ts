import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  importFindUnique: vi.fn(),
  rowsFindMany: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    customDataset: {
      findUnique: m.findUnique,
      update: m.update,
      delete: m.delete,
    },
    customDatasetImport: { findUnique: m.importFindUnique },
    customDatasetRow: { findMany: m.rowsFindMany },
  },
}));

import { Prisma } from "@prisma/client";
import { DELETE, GET, PATCH } from "./route";

const OWNER = { id: "owner-1", role: "READER" };
const OTHER = { id: "other-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const ADMIN = { id: "admin-1", role: "ADMIN" };

const CONTEXT = { params: Promise.resolve({ id: "ds-1" }) };

const PRIVATE_DATASET = {
  id: "ds-1",
  slug: "county-rates-abc123",
  name: "County rates",
  description: null,
  visibility: "PRIVATE",
  sourceKind: "FILE",
  ownerId: OWNER.id,
  activeImportId: null,
  approvedById: null,
  approvedAt: null,
  geoKind: "COUNTY",
  createdAt: new Date(),
  updatedAt: new Date(),
  fields: [],
};

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function jsonRequest(method: string, body?: unknown) {
  return new Request("http://localhost/api/custom-datasets/ds-1", {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
});

describe("GET /api/custom-datasets/[id]", () => {
  it("requires a session", async () => {
    signIn(null);
    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(401);
  });

  it("answers 404 when custom imports are disabled", async () => {
    signIn(OWNER);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(404);
    expect(m.findUnique).not.toHaveBeenCalled();
  });

  it("returns 404 for someone else's PRIVATE dataset", async () => {
    signIn(OTHER);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);

    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Dataset not found" });
    expect(m.rowsFindMany).not.toHaveBeenCalled();
  });

  it("does not serve someone else's INTERNAL dataset to a READER", async () => {
    signIn(OTHER);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, visibility: "INTERNAL" });
    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(404);
    expect(m.rowsFindMany).not.toHaveBeenCalled();
  });

  it("serves an INTERNAL dataset to an EDITOR", async () => {
    signIn(EDITOR);
    m.findUnique.mockResolvedValue({
      ...PRIVATE_DATASET,
      visibility: "INTERNAL",
      ownerId: OWNER.id,
      fields: [],
    });
    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(200);
  });

  it("does not serve an unapproved PUBLIC dataset", async () => {
    signIn(OTHER);
    m.findUnique.mockResolvedValue({
      ...PRIVATE_DATASET,
      visibility: "PUBLIC",
      approvedAt: null,
    });

    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(404);
  });

  it("serves fields and the active import rows to the owner", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue({
      ...PRIVATE_DATASET,
      activeImportId: "imp-1",
      fields: [
        {
          id: "f-1",
          name: "county_fips",
          label: "County FIPS",
          dataType: "string",
          isGeoKey: true,
          isMetric: false,
          unit: null,
          sortOrder: 0,
        },
      ],
    });
    m.importFindUnique.mockResolvedValue({
      id: "imp-1",
      status: "COMMITTED",
      rowCount: 1,
      insertedCount: 1,
      rejectedCount: 0,
      sourceUrl: null,
      committedAt: new Date(),
    });
    m.rowsFindMany.mockResolvedValue([
      {
        rowIndex: 0,
        geoKind: "COUNTY",
        geoKey: "COUNTY:06037",
        geoUnitId: null,
        jurisdictionId: null,
        instrumentId: null,
        values: { rate: "1.5" },
      },
    ]);

    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.fields).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ geoKey: "COUNTY:06037", rowIndex: 0 });
    expect(body.activeImport).toMatchObject({ id: "imp-1", status: "COMMITTED" });
    // Rows are scoped to the active import, never to every historical import.
    expect(m.rowsFindMany.mock.calls[0][0].where).toEqual({
      datasetId: "ds-1",
      importId: "imp-1",
    });
  });

  it("pages rows with a hard cap so a 50,000-row dataset cannot OOM the response", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, activeImportId: "imp-1", fields: [] });

    const response = await GET(
      new Request("http://localhost/api/custom-datasets/ds-1?limit=999999&offset=-5"),
      CONTEXT
    );
    expect(response.status).toBe(200);

    const query = m.rowsFindMany.mock.calls[0][0];
    // The cap is 5,000 rows per page regardless of what the client asked for.
    expect(query.take).toBe(5_000);
    expect(query.skip).toBe(0);

    const body = await response.json();
    expect(body.limit).toBe(5_000);
    expect(body.offset).toBe(0);
  });

  it("defaults to 500 rows and forwards pagination to the row query", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, activeImportId: "imp-1", fields: [] });
    m.rowsFindMany.mockResolvedValue([]);

    const response = await GET(
      new Request("http://localhost/api/custom-datasets/ds-1?limit=10&offset=20"),
      CONTEXT
    );
    expect(response.status).toBe(200);
    const query = m.rowsFindMany.mock.calls[0][0];
    expect(query.take).toBe(10);
    expect(query.skip).toBe(20);

    const body = await response.json();
    expect(body.limit).toBe(10);
    expect(body.offset).toBe(20);
    // Fewer rows than the page size means nothing was truncated.
    expect(body.truncated).toBe(false);
  });

  it("marks the page truncated when the row cap was hit", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, activeImportId: "imp-1", fields: [] });
    m.rowsFindMany.mockResolvedValue(Array.from({ length: 500 }, () => ({})));

    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.truncated).toBe(true);
  });

  it("sanitizes a driver error on read", async () => {
    signIn(OWNER);
    m.findUnique.mockRejectedValue(new Error("SQLITE_ERROR: no such table custom_datasets"));
    const response = await GET(new Request("http://localhost/api/custom-datasets/ds-1"), CONTEXT);
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("SQLITE");
    expect(raw).not.toContain("no such table");
  });
});

describe("PATCH /api/custom-datasets/[id]", () => {
  it("refuses PUBLIC from an editor before touching the database", async () => {
    signIn(EDITOR);
    const response = await PATCH(jsonRequest("PATCH", { visibility: "PUBLIC" }), CONTEXT);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Only an admin can publish a dataset as PUBLIC",
    });
    expect(m.update).not.toHaveBeenCalled();
  });

  it("refuses INTERNAL from a reader", async () => {
    signIn(OWNER);
    const response = await PATCH(jsonRequest("PATCH", { name: "x", visibility: "INTERNAL" }), CONTEXT);
    expect(response.status).toBe(403);
  });

  it("records the approving admin when PUBLIC is granted", async () => {
    signIn(ADMIN);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    m.update.mockResolvedValue({ ...PRIVATE_DATASET, visibility: "PUBLIC" });

    const response = await PATCH(jsonRequest("PATCH", { visibility: "PUBLIC" }), CONTEXT);
    expect(response.status).toBe(200);

    const data = m.update.mock.calls[0][0].data;
    expect(data.visibility).toBe("PUBLIC");
    expect(data.approvedById).toBe(ADMIN.id);
    expect(data.approvedAt).toBeInstanceOf(Date);
  });

  it("clears the approval when a dataset leaves PUBLIC", async () => {
    signIn(ADMIN);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, visibility: "PUBLIC", approvedAt: new Date() });
    m.update.mockResolvedValue(PRIVATE_DATASET);

    await PATCH(jsonRequest("PATCH", { visibility: "PRIVATE" }), CONTEXT);
    const data = m.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ visibility: "PRIVATE", approvedById: null, approvedAt: null });
  });

  it("lets the owner rename without changing visibility", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    m.update.mockResolvedValue({ ...PRIVATE_DATASET, name: "Renamed" });

    const response = await PATCH(jsonRequest("PATCH", { name: "Renamed" }), CONTEXT);
    expect(response.status).toBe(200);
    const data = m.update.mock.calls[0][0].data;
    expect(data).toEqual({ name: "Renamed" });
    expect(data.visibility).toBeUndefined();
  });

  it("refuses a readable dataset the editor does not own", async () => {
    signIn(EDITOR);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, visibility: "INTERNAL" });
    const response = await PATCH(jsonRequest("PATCH", { name: "Hijacked" }), CONTEXT);
    expect(response.status).toBe(403);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("hides another user's PRIVATE dataset behind a 404", async () => {
    signIn(EDITOR);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    const response = await PATCH(jsonRequest("PATCH", { name: "Hijacked" }), CONTEXT);
    expect(response.status).toBe(404);
    expect(m.update).not.toHaveBeenCalled();
  });

  it("rejects an empty patch with 400", async () => {
    signIn(OWNER);
    const response = await PATCH(jsonRequest("PATCH", {}), CONTEXT);
    expect(response.status).toBe(400);
  });

  it("maps a Prisma P2025 race to 404 without leaking the driver message", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    m.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to update not found at C:\\vault\\app.db", {
        code: "P2025",
        clientVersion: "6.0.0",
      })
    );
    const response = await PATCH(jsonRequest("PATCH", { name: "Renamed" }), CONTEXT);
    expect(response.status).toBe(404);
    const raw = await response.text();
    expect(raw).not.toContain("C:\\vault");
    expect(JSON.parse(raw)).toEqual({ error: "Dataset not found" });
  });
});

describe("DELETE /api/custom-datasets/[id]", () => {
  it("deletes for the owner", async () => {
    signIn(OWNER);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    m.delete.mockResolvedValue(PRIVATE_DATASET);

    const response = await DELETE(jsonRequest("DELETE"), CONTEXT);
    expect(response.status).toBe(204);
    expect(m.delete).toHaveBeenCalledWith({ where: { id: "ds-1" } });
  });

  it("refuses a readable dataset the editor does not own", async () => {
    signIn(EDITOR);
    m.findUnique.mockResolvedValue({ ...PRIVATE_DATASET, visibility: "INTERNAL" });
    const response = await DELETE(jsonRequest("DELETE"), CONTEXT);
    expect(response.status).toBe(403);
    expect(m.delete).not.toHaveBeenCalled();
  });

  it("answers 404 for another user's PRIVATE dataset", async () => {
    signIn(EDITOR);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    const response = await DELETE(jsonRequest("DELETE"), CONTEXT);
    expect(response.status).toBe(404);
    expect(m.delete).not.toHaveBeenCalled();
  });

  it("lets an admin delete someone else's dataset", async () => {
    signIn(ADMIN);
    m.findUnique.mockResolvedValue(PRIVATE_DATASET);
    m.delete.mockResolvedValue(PRIVATE_DATASET);
    const response = await DELETE(jsonRequest("DELETE"), CONTEXT);
    expect(response.status).toBe(204);
  });
});
