import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  importFindUnique: vi.fn(),
  rowsFindMany: vi.fn(),
  blobGet: vi.fn(),
  parseStructuredPayload: vi.fn(),
  parseArcgisTable: vi.fn(),
  detectGeoColumn: vi.fn(),
  normalizeGeoKey: vi.fn(),
  commitCustomImport: vi.fn(),
  previewCustomRows: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    customDatasetImport: { findUnique: m.importFindUnique },
    customDatasetRow: { findMany: m.rowsFindMany },
    storedBlob: { upsert: vi.fn() },
  },
}));
vi.mock("@/lib/vault/blob-store", () => ({
  getBlobStore: () => ({ get: m.blobGet, put: vi.fn() }),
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
  return {
    ...actual,
    previewCustomRows: m.previewCustomRows,
    commitCustomImport: m.commitCustomImport,
  };
});

import { Prisma } from "@prisma/client";
import { CommitImportError } from "@/lib/imports/validator";
import { POST } from "./route";

const OWNER = { id: "owner-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const OTHER = { id: "other-1", role: "READER" };

const CONTEXT = { params: Promise.resolve({ id: "imp-1" }) };
const CSV = "zip,rate\n02134,1.5\n";

const MAPPING = {
  fields: { zip: "ZIP", rate: "Rate" },
  geo: { column: "zip", kind: null },
  metrics: ["rate"],
  labels: ["zip"],
};

function dataset(overrides: Record<string, unknown> = {}) {
  return {
    id: "ds-1",
    slug: "zip-rates-abc",
    name: "ZIP rates",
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
    status: "PREVIEWED",
    rawBlobSha256: "b".repeat(64),
    errorsBlobSha256: null,
    sourceUrl: null,
    columnMapping: { filename: "zip.csv", mapping: MAPPING },
    rowCount: 1,
    dataset: dataset(),
    ...overrides,
  };
}

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function commitRequest(body?: unknown) {
  return new Request("http://localhost/api/imports/imp-1/commit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? "" : JSON.stringify(body),
  });
}

/** Detection of a plain 5-digit column: could be a ZCTA or a county FIPS. */
function ambiguousDetection() {
  return {
    column: "zip",
    detectedKind: "ZCTA",
    needsDisambiguation: true,
    candidates: ["COUNTY", "ZCTA"],
    zeroPadRecoveredCount: 0,
    matchRate: 1,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
  m.importFindUnique.mockResolvedValue(importRecord());
  m.rowsFindMany.mockResolvedValue([]);
  m.blobGet.mockResolvedValue(Buffer.from(CSV, "utf8"));
  m.parseStructuredPayload.mockReturnValue({
    headers: ["zip", "rate"],
    rows: [{ zip: "02134", rate: "1.5" }],
    sourceKind: "FILE",
    warnings: [],
  });
  m.detectGeoColumn.mockReturnValue({
    column: "zip",
    detectedKind: "ZCTA",
    needsDisambiguation: false,
    candidates: [],
    zeroPadRecoveredCount: 0,
    matchRate: 1,
  });
  m.commitCustomImport.mockResolvedValue({ insertedCount: 1, rejectedCount: 0 });
});

describe("POST /api/imports/[id]/commit gating", () => {
  it("requires a session", async () => {
    signIn(null);
    expect((await POST(commitRequest({}), CONTEXT)).status).toBe(401);
  });

  it("answers 404 when custom imports are disabled", async () => {
    signIn(OWNER);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Custom data imports are disabled" });
    expect(m.commitCustomImport).not.toHaveBeenCalled();
  });

  it("hides another user's PRIVATE import", async () => {
    signIn(OTHER);
    expect((await POST(commitRequest({}), CONTEXT)).status).toBe(404);
    expect(m.commitCustomImport).not.toHaveBeenCalled();
  });

  it("refuses a readable dataset the caller does not own", async () => {
    signIn(EDITOR);
    m.importFindUnique.mockResolvedValue(
      importRecord({ dataset: dataset({ visibility: "INTERNAL" }) })
    );
    expect((await POST(commitRequest({}), CONTEXT)).status).toBe(403);
  });
});

describe("POST /api/imports/[id]/commit geo disambiguation", () => {
  it("blocks a commit when a 5-digit key could be ZCTA or County", async () => {
    signIn(OWNER);
    m.detectGeoColumn.mockReturnValue(ambiguousDetection());

    const response = await POST(commitRequest({ mapping: MAPPING }), CONTEXT);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.code).toBe("GEO_KIND_AMBIGUOUS");
    expect(body.candidates).toEqual(["COUNTY", "ZCTA"]);
    expect(m.commitCustomImport).not.toHaveBeenCalled();
  });

  it("commits once the caller confirms County FIPS", async () => {
    signIn(OWNER);
    m.detectGeoColumn.mockReturnValue(ambiguousDetection());

    const response = await POST(commitRequest({ mapping: MAPPING, geoKind: "COUNTY" }), CONTEXT);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ insertedCount: 1, rejectedCount: 0, geoKind: "COUNTY" });

    const passed = m.commitCustomImport.mock.calls[0][0].mapping;
    expect(passed.geoKind).toBe("COUNTY");
    expect(passed.geoColumn).toBe("zip");
  });

  it("commits once the caller confirms ZCTA", async () => {
    signIn(OWNER);
    m.detectGeoColumn.mockReturnValue(ambiguousDetection());
    const response = await POST(commitRequest({ mapping: MAPPING, geoKind: "ZCTA" }), CONTEXT);
    expect(response.status).toBe(200);
    expect((await response.json()).geoKind).toBe("ZCTA");
  });

  it("keeps a zero-padded key as a string field", async () => {
    signIn(OWNER);
    await POST(commitRequest({ mapping: MAPPING, geoKind: "ZCTA" }), CONTEXT);

    const fields = m.commitCustomImport.mock.calls[0][0].mapping.fields;
    expect(fields).toEqual([
      { name: "zip", label: "ZIP", dataType: "string", isMetric: false },
      { name: "rate", label: "Rate", dataType: "number", isMetric: true },
    ]);
  });
});

describe("POST /api/imports/[id]/commit", () => {
  it("falls back to the mapping stored by preview", async () => {
    signIn(OWNER);
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(200);
    expect(m.commitCustomImport).toHaveBeenCalledTimes(1);
    const call = m.commitCustomImport.mock.calls[0][0];
    expect(call).toMatchObject({ importId: "imp-1", datasetId: "ds-1" });
    expect(call.rows).toHaveLength(1);
  });

  it("refuses to commit when no mapping was ever previewed", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(
      importRecord({ columnMapping: { filename: "zip.csv" } })
    );
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(409);
    expect(m.commitCustomImport).not.toHaveBeenCalled();
  });

  it("refuses a double commit of an already COMMITTED import without touching rows", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(importRecord({ status: "COMMITTED" }));
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({
      code: "IMPORT_ALREADY_COMMITTED",
      importId: "imp-1",
      datasetId: "ds-1",
    });
    // The engine re-writes published rows on a commit; it must not be called.
    expect(m.commitCustomImport).not.toHaveBeenCalled();
  });

  it("still allows committing a FAILED import again", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(importRecord({ status: "FAILED" }));
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(200);
    expect(m.commitCustomImport).toHaveBeenCalledTimes(1);
  });

  it("answers 422 when every row was rejected", async () => {
    signIn(OWNER);
    m.commitCustomImport.mockResolvedValue({ insertedCount: 0, rejectedCount: 1 });
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.code).toBe("NO_VALID_ROWS");
  });

  it("maps a CommitImportError to a client-safe status", async () => {
    signIn(OWNER);
    m.commitCustomImport.mockRejectedValue(
      new CommitImportError("TOO_MANY_ROWS", "An import is limited to 50,000 rows")
    );
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: "TOO_MANY_ROWS" });
  });

  it("sanitizes an unexpected commit failure", async () => {
    signIn(OWNER);
    m.commitCustomImport.mockRejectedValue(
      new Error("PrismaClientKnownRequestError: connect ECONNREFUSED 127.0.0.1:5432")
    );
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("ECONNREFUSED");
    expect(raw).not.toContain("Prisma");
  });

  it("maps a Prisma P2025 race to 404", async () => {
    signIn(OWNER);
    m.commitCustomImport.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to update not found", {
        code: "P2025",
        clientVersion: "6.0.0",
      })
    );
    const response = await POST(commitRequest({}), CONTEXT);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Dataset not found" });
  });
});
