import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  importFindUnique: vi.fn(),
  importUpdate: vi.fn(),
  rowsFindMany: vi.fn(),
  blobUpsert: vi.fn(),
  blobPut: vi.fn(),
  blobGet: vi.fn(),
  parseStructuredPayload: vi.fn(),
  parseArcgisTable: vi.fn(),
  detectGeoColumn: vi.fn(),
  normalizeGeoKey: vi.fn(),
  previewCustomRows: vi.fn(),
  commitCustomImport: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    customDatasetImport: { findUnique: m.importFindUnique, update: m.importUpdate },
    customDatasetRow: { findMany: m.rowsFindMany },
    storedBlob: { upsert: m.blobUpsert },
  },
}));
vi.mock("@/lib/vault/blob-store", () => ({
  getBlobStore: () => ({ put: m.blobPut, get: m.blobGet }),
}));
vi.mock("@/lib/imports/parsers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imports/parsers")>();
  return {
    ...actual,
    parseStructuredPayload: m.parseStructuredPayload,
    parseArcgisTable: m.parseArcgisTable,
  };
});
vi.mock("@/lib/imports/geo-detect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imports/geo-detect")>();
  return { ...actual, detectGeoColumn: m.detectGeoColumn, normalizeGeoKey: m.normalizeGeoKey };
});
vi.mock("@/lib/imports/validator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/imports/validator")>();
  return { ...actual, previewCustomRows: m.previewCustomRows, commitCustomImport: m.commitCustomImport };
});

import { POST } from "./route";

const OWNER = { id: "owner-1", role: "READER" };
const OTHER = { id: "other-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };

const CONTEXT = { params: Promise.resolve({ id: "imp-1" }) };
const CSV = "county_fips,rate\n06037,1.5\n";
const ERRORS_CSV = 'row_number,column,reason,raw_value\n1,"rate",Not a number,$1,234\n';

const MAPPING = {
  fields: { county_fips: "County FIPS", rate: "Rate" },
  geo: { column: "county_fips", kind: "COUNTY" },
  metrics: ["rate"],
  labels: ["county_fips"],
};

function dataset(overrides: Record<string, unknown> = {}) {
  return {
    id: "ds-1",
    slug: "county-rates-abc",
    name: "County rates",
    visibility: "PRIVATE",
    ownerId: OWNER.id,
    approvedAt: null,
    activeImportId: null,
    geoKind: "NONE",
    ...overrides,
  };
}

function importRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "imp-1",
    datasetId: "ds-1",
    status: "UPLOADED",
    rawBlobSha256: "b".repeat(64),
    errorsBlobSha256: null,
    sourceUrl: null,
    columnMapping: { filename: "rates.csv" },
    rowCount: 1,
    dataset: dataset(),
    ...overrides,
  };
}

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function previewRequest(body: unknown = { mapping: MAPPING }) {
  return new Request("http://localhost/api/imports/imp-1/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
  m.importFindUnique.mockResolvedValue(importRecord());
  m.rowsFindMany.mockResolvedValue([]);
  m.blobGet.mockResolvedValue(Buffer.from(CSV, "utf8"));
  m.blobPut.mockResolvedValue({
    sha256: "c".repeat(64),
    sizeBytes: ERRORS_CSV.length,
    storageKey: `objects/cc/${"c".repeat(64)}`,
    storageKind: "FS",
  });
  m.parseStructuredPayload.mockReturnValue({
    headers: ["county_fips", "rate"],
    rows: [{ county_fips: "06037", rate: "1.5" }],
    sourceKind: "FILE",
    warnings: [],
  });
  m.detectGeoColumn.mockReturnValue({
    column: "county_fips",
    detectedKind: "COUNTY",
    needsDisambiguation: false,
    candidates: [],
    zeroPadRecoveredCount: 0,
    matchRate: 1,
  });
  m.previewCustomRows.mockReturnValue({
    totalRows: 1,
    validCount: 1,
    rejectedCount: 0,
    insertCount: 1,
    replaceCount: 0,
    sampleRows: [{ county_fips: "06037", rate: "1.5" }],
    errorsCsv: null,
  });
});

describe("POST /api/imports/[id]/preview gating", () => {
  it("requires a session", async () => {
    signIn(null);
    expect((await POST(previewRequest(), CONTEXT)).status).toBe(401);
  });

  it("answers 404 when custom imports are disabled", async () => {
    signIn(OWNER);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Custom data imports are disabled" });
    expect(m.blobGet).not.toHaveBeenCalled();
  });

  it("hides another user's PRIVATE dataset behind a 404", async () => {
    signIn(OTHER);
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(404);
    expect(m.previewCustomRows).not.toHaveBeenCalled();
  });

  it("refuses a readable dataset the caller does not own", async () => {
    signIn(EDITOR);
    m.importFindUnique.mockResolvedValue(
      importRecord({ dataset: dataset({ visibility: "INTERNAL" }) })
    );
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(403);
  });

  it("rejects a malformed mapping with 400 and Zod issues", async () => {
    signIn(OWNER);
    const response = await POST(
      previewRequest({ mapping: { fields: [], geo: 5 } }),
      CONTEXT
    );
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Invalid request body");
    expect(Array.isArray(body.issues)).toBe(true);
  });
});

describe("POST /api/imports/[id]/preview", () => {
  it("returns the diff and marks the import PREVIEWED", async () => {
    signIn(OWNER);
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body).toMatchObject({
      importId: "imp-1",
      datasetId: "ds-1",
      status: "PREVIEWED",
      insertedCount: 1,
      replacedCount: 0,
      rejectedCount: 0,
      hasErrorsCsv: false,
    });
    expect(body.detection.geoKind).toBe("COUNTY");
    expect(body.detection.zeroPadRecoveries).toBe(0);
    expect(body.detection.zeroPadRecoveredCount).toBe(0);
    expect(body.preview.sampleRows).toHaveLength(1);

    const update = m.importUpdate.mock.calls[0][0];
    expect(update.where).toEqual({ id: "imp-1" });
    expect(update.data).toMatchObject({
      status: "PREVIEWED",
      rowCount: 1,
      insertedCount: 1,
      rejectedCount: 0,
      errorsBlobSha256: null,
    });
    expect(update.data.columnMapping).toMatchObject({
      filename: "rates.csv",
      mapping: MAPPING,
    });
  });

  it("passes a typed engine mapping, deriving dataType from the cells", async () => {
    signIn(OWNER);
    await POST(previewRequest(), CONTEXT);

    const mapping = m.previewCustomRows.mock.calls[0][1];
    expect(mapping.geoColumn).toBe("county_fips");
    expect(mapping.geoKind).toBe("COUNTY");
    expect(mapping.fields).toEqual([
      { name: "county_fips", label: "County FIPS", dataType: "string", isMetric: false },
      { name: "rate", label: "Rate", dataType: "number", isMetric: true },
    ]);
  });

  it("does not coerce a non-numeric metric column into numbers", async () => {
    signIn(OWNER);
    m.parseStructuredPayload.mockReturnValue({
      headers: ["county_fips", "rate"],
      rows: [{ county_fips: "06037", rate: "$1,234" }],
      sourceKind: "FILE",
      warnings: [],
    });

    await POST(previewRequest(), CONTEXT);
    const mapping = m.previewCustomRows.mock.calls[0][1];
    expect(mapping.fields[1]).toMatchObject({ name: "rate", dataType: "string", isMetric: true });
  });

  it("stores errors.csv and reports hasErrorsCsv when rows were rejected", async () => {
    signIn(OWNER);
    m.previewCustomRows.mockReturnValue({
      totalRows: 1,
      validCount: 0,
      rejectedCount: 1,
      insertCount: 0,
      replaceCount: 0,
      sampleRows: [],
      errorsCsv: ERRORS_CSV,
    });

    const response = await POST(previewRequest(), CONTEXT);
    const body = await response.json();
    expect(body.hasErrorsCsv).toBe(true);
    expect(body.rejectedCount).toBe(1);

    expect(m.blobPut).toHaveBeenCalledTimes(1);
    expect(m.blobPut.mock.calls[0][0].toString("utf8")).toBe(ERRORS_CSV);
    expect(m.blobUpsert.mock.calls[0][0].create.mimeType).toBe("text/csv");
    expect(m.importUpdate.mock.calls[0][0].data.errorsBlobSha256).toBe("c".repeat(64));
  });

  it("diffs against the keys of the active import", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(
      importRecord({ dataset: dataset({ activeImportId: "imp-active" }) })
    );
    m.rowsFindMany.mockResolvedValue([
      { geoKey: "COUNTY:06037" },
      { geoKey: null },
    ]);

    await POST(previewRequest(), CONTEXT);

    expect(m.rowsFindMany.mock.calls[0][0].where).toEqual({
      datasetId: "ds-1",
      importId: "imp-active",
    });
    const existingKeys = m.previewCustomRows.mock.calls[0][2];
    expect(existingKeys).toBeInstanceOf(Set);
    expect([...existingKeys]).toEqual(["COUNTY:06037"]);
  });

  it("refuses to re-preview an already COMMITTED import", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(importRecord({ status: "COMMITTED" }));
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({
      code: "IMPORT_ALREADY_COMMITTED",
      importId: "imp-1",
      datasetId: "ds-1",
    });
    // The lifecycle write that would flip the status back to PREVIEWED must
    // never happen, and neither should the diff work.
    expect(m.importUpdate).not.toHaveBeenCalled();
    expect(m.previewCustomRows).not.toHaveBeenCalled();
  });

  it("answers 409 when the stored upload is gone", async () => {
    signIn(OWNER);
    m.blobGet.mockResolvedValue(null);
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(409);
  });

  it("maps an unusable mapping to 400 without leaking a stack", async () => {
    signIn(OWNER);
    m.previewCustomRows.mockImplementation(() => {
      throw new RangeError('Geo column "nope" is not a column in this table');
    });
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: 'Geo column "nope" is not a column in this table',
    });
  });

  it("sanitizes an unexpected failure", async () => {
    signIn(OWNER);
    m.previewCustomRows.mockImplementation(() => {
      throw new Error("SQLITE_BUSY: database is locked at C:\\vault\\app.db");
    });
    const response = await POST(previewRequest(), CONTEXT);
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("SQLITE_BUSY");
    expect(raw).not.toContain("C:\\vault");
  });
});
