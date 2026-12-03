import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  datasetFindUnique: vi.fn(),
  datasetCreate: vi.fn(),
  fieldCount: vi.fn(),
  fieldCreateMany: vi.fn(),
  importCreate: vi.fn(),
  blobUpsert: vi.fn(),
  transaction: vi.fn(),
  blobPut: vi.fn(),
  blobGet: vi.fn(),
  safeFetchWithPolicy: vi.fn(),
  listAllowedPolicyHosts: vi.fn(),
  parseStructuredPayload: vi.fn(),
  parseArcgisTable: vi.fn(),
  detectGeoColumn: vi.fn(),
  normalizeGeoKey: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: {
    customDataset: { findUnique: m.datasetFindUnique, create: m.datasetCreate },
    customDatasetField: { count: m.fieldCount, createMany: m.fieldCreateMany },
    customDatasetImport: { create: m.importCreate },
    storedBlob: { upsert: m.blobUpsert },
    $transaction: m.transaction,
  },
}));
vi.mock("@/lib/vault/blob-store", () => ({
  getBlobStore: () => ({ put: m.blobPut, get: m.blobGet }),
}));
vi.mock("@/lib/vault/fetch-policy", () => ({
  safeFetchWithPolicy: m.safeFetchWithPolicy,
  listAllowedPolicyHosts: m.listAllowedPolicyHosts,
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
  return {
    ...actual,
    detectGeoColumn: m.detectGeoColumn,
    normalizeGeoKey: m.normalizeGeoKey,
  };
});

import { Prisma } from "@prisma/client";
import { SafeFetchError } from "@/lib/net/safe-fetch";
import { MAX_IMPORT_BYTES } from "./_lib/access";
import { POST } from "./route";

const READER = { id: "reader-1", role: "READER" };
const EDITOR = { id: "editor-1", role: "EDITOR" };
const ADMIN = { id: "admin-1", role: "ADMIN" };

const CSV = "county_fips,rate\n06037,1.5\n";

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function uploadRequest(fields: Record<string, string> = {}) {
  const form = new FormData();
  form.set("file", new File([CSV], "rates.csv", { type: "text/csv" }));
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  return new Request("http://localhost/api/imports", { method: "POST", body: form });
}

function urlRequest(body: unknown) {
  return new Request("http://localhost/api/imports", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
  m.listAllowedPolicyHosts.mockResolvedValue(["services.arcgis.com", "data.example.gov"]);
  m.parseStructuredPayload.mockReturnValue({
    headers: ["county_fips", "rate"],
    rows: [{ county_fips: "06037", rate: "1.5" }],
    sourceKind: "FILE",
    warnings: ["Parsed 1 row as comma-separated text"],
  });
  m.detectGeoColumn.mockReturnValue({
    column: "county_fips",
    detectedKind: "COUNTY",
    needsDisambiguation: false,
    candidates: [],
    zeroPadRecoveredCount: 2,
    matchRate: 1,
  });
  m.datasetCreate.mockResolvedValue({ id: "ds-new" });
  m.fieldCount.mockResolvedValue(0);
  m.importCreate.mockResolvedValue({ id: "imp-1" });
  m.blobPut.mockResolvedValue({
    sha256: "a".repeat(64),
    sizeBytes: CSV.length,
    storageKey: `objects/aa/${"a".repeat(64)}`,
    storageKind: "FS",
  });
  m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      storedBlob: { upsert: m.blobUpsert },
      customDatasetField: { count: m.fieldCount, createMany: m.fieldCreateMany },
      customDatasetImport: { create: m.importCreate },
    })
  );
});

describe("POST /api/imports gating", () => {
  it("requires a session", async () => {
    signIn(null);
    const response = await POST(uploadRequest());
    expect(response.status).toBe(401);
    expect(m.blobPut).not.toHaveBeenCalled();
  });

  it("answers 404 with the exact gating message when imports are disabled", async () => {
    signIn(EDITOR);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await POST(uploadRequest());
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "Custom data imports are disabled",
    });
    expect(m.datasetCreate).not.toHaveBeenCalled();
  });

  it("rejects a multipart body without a file", async () => {
    signIn(EDITOR);
    const form = new FormData();
    form.set("name", "no file");
    const response = await POST(
      new Request("http://localhost/api/imports", { method: "POST", body: form })
    );
    expect(response.status).toBe(400);
  });

  it("rejects malformed JSON", async () => {
    signIn(EDITOR);
    const response = await POST(
      new Request("http://localhost/api/imports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not json",
      })
    );
    expect(response.status).toBe(400);
  });
});

describe("POST /api/imports visibility", () => {
  it("stores a READER's PUBLIC request as PRIVATE", async () => {
    signIn(READER);
    const response = await POST(uploadRequest({ visibility: "PUBLIC", name: "Reader data" }));
    expect(response.status).toBe(201);

    const data = m.datasetCreate.mock.calls[0][0].data;
    expect(data.visibility).toBe("PRIVATE");
    expect(data.approvedById).toBeNull();
    expect(data.approvedAt).toBeNull();

    const body = await response.json();
    expect(body.visibility).toBe("PRIVATE");
    expect(body.notice).toContain("admin approval");
  });

  it("stores an EDITOR's PUBLIC request as INTERNAL", async () => {
    signIn(EDITOR);
    const response = await POST(uploadRequest({ visibility: "PUBLIC" }));
    expect(response.status).toBe(201);
    expect(m.datasetCreate.mock.calls[0][0].data.visibility).toBe("INTERNAL");
  });

  it("lets an ADMIN publish as PUBLIC and records them as approver", async () => {
    signIn(ADMIN);
    await POST(uploadRequest({ visibility: "PUBLIC" }));
    const data = m.datasetCreate.mock.calls[0][0].data;
    expect(data.visibility).toBe("PUBLIC");
    expect(data.approvedById).toBe(ADMIN.id);
    expect(data.approvedAt).toBeInstanceOf(Date);
  });

  it("refuses INTERNAL from a READER", async () => {
    signIn(READER);
    const response = await POST(uploadRequest({ visibility: "INTERNAL" }));
    expect(response.status).toBe(403);
    expect(m.datasetCreate).not.toHaveBeenCalled();
  });

  it("refuses to add an import to a dataset the caller does not own", async () => {
    signIn(EDITOR);
    m.datasetFindUnique.mockResolvedValue({
      id: "ds-other",
      visibility: "INTERNAL",
      ownerId: "someone-else",
      approvedAt: null,
    });
    const response = await POST(uploadRequest({ datasetId: "ds-other" }));
    expect(response.status).toBe(403);
    expect(m.blobPut).not.toHaveBeenCalled();
  });

  it("answers 404 for a dataset id that does not exist", async () => {
    signIn(EDITOR);
    m.datasetFindUnique.mockResolvedValue(null);
    const response = await POST(uploadRequest({ datasetId: "missing" }));
    expect(response.status).toBe(404);
  });
});

describe("POST /api/imports upload lifecycle", () => {
  it("stores the payload, creates the import, and reports detection", async () => {
    signIn(EDITOR);
    const response = await POST(uploadRequest({ name: "County rates" }));
    expect(response.status).toBe(201);

    const body = await response.json();
    expect(body).toMatchObject({
      datasetId: "ds-new",
      importId: "imp-1",
      sourceKind: "FILE",
      rowCount: 1,
      headers: ["county_fips", "rate"],
    });
    expect(body.detection).toMatchObject({
      geoKind: "COUNTY",
      geoColumn: "county_fips",
      needsDisambiguation: false,
      zeroPadRecoveries: 2,
      zeroPadRecoveredCount: 2,
    });

    expect(m.blobPut).toHaveBeenCalledTimes(1);
    const importData = m.importCreate.mock.calls[0][0].data;
    expect(importData).toMatchObject({
      datasetId: "ds-new",
      status: "UPLOADED",
      rawBlobSha256: "a".repeat(64),
      rowCount: 1,
    });
    // Filename + detection are remembered for preview/commit.
    expect(importData.columnMapping).toMatchObject({
      filename: "rates.csv",
      detection: { geoKind: "COUNTY" },
    });
    expect(m.blobUpsert).toHaveBeenCalledTimes(1);
    expect(m.fieldCreateMany).toHaveBeenCalledTimes(1);
  });

  it("retries with a fresh random suffix when the generated slug collides", async () => {
    signIn(EDITOR);
    m.datasetCreate
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError(
          "Unique constraint failed on the fields: (`slug`)",
          { code: "P2002", clientVersion: "6.0.0", meta: { target: ["slug"] } }
        )
      )
      .mockResolvedValueOnce({ id: "ds-new" });

    const response = await POST(uploadRequest({ name: "County rates" }));
    expect(response.status).toBe(201);
    expect(m.datasetCreate).toHaveBeenCalledTimes(2);
    const [firstSlug, secondSlug] = m.datasetCreate.mock.calls.map(
      (call) => call[0].data.slug
    );
    expect(firstSlug).toMatch(/^county-rates-[0-9a-f]{8}$/);
    expect(secondSlug).toMatch(/^county-rates-[0-9a-f]{8}$/);
    expect(secondSlug).not.toBe(firstSlug);
    // The import is opened exactly once, on the winning dataset.
    expect(m.importCreate).toHaveBeenCalledTimes(1);
  });

  it("sanitizes the failure when every slug attempt collides", async () => {
    signIn(EDITOR);
    m.datasetCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        "Unique constraint failed on the fields: (`slug`)",
        { code: "P2002", clientVersion: "6.0.0", meta: { target: ["slug"] } }
      )
    );
    const response = await POST(uploadRequest({ name: "County rates" }));
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("P2002");
    expect(raw).not.toContain("slug");
    expect(m.datasetCreate).toHaveBeenCalledTimes(5);
    expect(m.blobPut).not.toHaveBeenCalled();
    expect(m.importCreate).not.toHaveBeenCalled();
  });

  it("reports an unparseable payload as 422 rather than 500", async () => {
    signIn(EDITOR);
    m.parseStructuredPayload.mockImplementation(() => {
      throw new Error("MALFORMED_DELIMITED");
    });
    const response = await POST(uploadRequest());
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: "This source could not be parsed as a supported dataset",
    });
    expect(m.datasetCreate).not.toHaveBeenCalled();
  });

  it("returns 422 when the payload has no data rows", async () => {
    signIn(EDITOR);
    m.parseStructuredPayload.mockReturnValue({
      headers: ["county_fips"],
      rows: [],
      sourceKind: "FILE",
      warnings: [],
    });
    const response = await POST(uploadRequest());
    expect(response.status).toBe(422);
  });
});

describe("POST /api/imports remote sources", () => {
  it("fetches a URL through the host policy", async () => {
    signIn(EDITOR);
    m.safeFetchWithPolicy.mockResolvedValue({
      status: 200,
      headers: { "content-type": "text/csv" },
      requestUrl: "https://data.example.gov/rates.csv",
      finalUrl: "https://data.example.gov/rates.csv",
      redirectCount: 0,
      remoteAddress: "203.0.113.10",
      body: streamOf(CSV),
      bytesReadPromise: Promise.resolve(CSV.length),
    });

    const response = await POST(
      urlRequest({ mode: "url", url: "https://data.example.gov/rates.csv", name: "Remote" })
    );
    expect(response.status).toBe(201);
    expect(m.safeFetchWithPolicy).toHaveBeenCalledWith(
      "https://data.example.gov/rates.csv",
      expect.objectContaining({ maxBytes: MAX_IMPORT_BYTES })
    );
    expect(m.parseStructuredPayload.mock.calls[0][1]).toBe("rates.csv");
  });

  it("blocks a private-address URL and never stores anything", async () => {
    signIn(EDITOR);
    m.safeFetchWithPolicy.mockRejectedValue(
      new SafeFetchError("PRIVATE_IP_BLOCKED", "Private address blocked", {
        url: "https://127.0.0.1/rates.csv",
      })
    );

    const response = await POST(urlRequest({ mode: "url", url: "https://127.0.0.1/rates.csv" }));
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.code).toBe("PRIVATE_IP_BLOCKED");
    expect(m.blobPut).not.toHaveBeenCalled();
    expect(m.datasetCreate).not.toHaveBeenCalled();
  });

  it("maps a non-2xx upstream to a client-safe error", async () => {
    signIn(EDITOR);
    m.safeFetchWithPolicy.mockResolvedValue({
      status: 404,
      headers: {},
      requestUrl: "https://data.example.gov/gone.csv",
      finalUrl: "https://data.example.gov/gone.csv",
      redirectCount: 0,
      remoteAddress: "203.0.113.10",
      body: streamOf(""),
      bytesReadPromise: Promise.resolve(0),
    });

    const response = await POST(urlRequest({ mode: "url", url: "https://data.example.gov/gone.csv" }));
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("Upstream responded");
    expect(JSON.parse(raw)).toEqual({ error: "Something went wrong on the server." });
  });

  it("fetches a datapackage.json through the host policy with the 25 MB cap", async () => {
    signIn(EDITOR);
    m.safeFetchWithPolicy.mockResolvedValue({
      status: 200,
      headers: { "content-type": "application/json" },
      requestUrl: "https://data.example.gov/datapackage.json",
      finalUrl: "https://data.example.gov/datapackage.json",
      redirectCount: 0,
      remoteAddress: "203.0.113.10",
      body: streamOf(CSV),
      bytesReadPromise: Promise.resolve(CSV.length),
    });

    const response = await POST(
      urlRequest({
        mode: "datapackage",
        url: "https://data.example.gov/datapackage.json",
        name: "Package",
      })
    );
    expect(response.status).toBe(201);
    expect(m.safeFetchWithPolicy).toHaveBeenCalledWith(
      "https://data.example.gov/datapackage.json",
      expect.objectContaining({ maxBytes: MAX_IMPORT_BYTES })
    );
  });

  it("routes ArcGIS through the admin host policy and the 25 MB cap, not the default allowlist", async () => {
    signIn(EDITOR);
    m.parseArcgisTable.mockResolvedValue({
      headers: ["county_fips", "rate"],
      rows: [{ county_fips: "06037", rate: "1.5" }],
      sourceKind: "ARCGIS",
      warnings: [],
    });

    const layer = "https://services.arcgis.com/abc/arcgis/rest/services/RATES/FeatureServer/0";
    const response = await POST(urlRequest({ mode: "arcgis", url: layer, name: "Layer" }));
    expect(response.status).toBe(201);
    expect(m.safeFetchWithPolicy).not.toHaveBeenCalled();
    expect(m.parseArcgisTable).toHaveBeenCalledWith(
      layer,
      expect.objectContaining({
        allowedHosts: ["services.arcgis.com", "data.example.gov"],
        fetchOptions: expect.objectContaining({ maxBytes: MAX_IMPORT_BYTES }),
      })
    );
    expect((await response.json()).sourceKind).toBe("ARCGIS");
  });

  it("refuses ArcGIS when no hosts are on the fetch policy", async () => {
    signIn(EDITOR);
    m.listAllowedPolicyHosts.mockResolvedValue([]);
    const response = await POST(
      urlRequest({
        mode: "arcgis",
        url: "https://services.arcgis.com/abc/arcgis/rest/services/RATES/FeatureServer/0",
      })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(m.parseArcgisTable).not.toHaveBeenCalled();
  });

  it("maps a remote RESPONSE_TOO_LARGE to 413", async () => {
    signIn(EDITOR);
    m.safeFetchWithPolicy.mockRejectedValue(
      new SafeFetchError("RESPONSE_TOO_LARGE", "Response exceeded 26214400 bytes", {
        url: "https://data.example.gov/huge.csv",
      })
    );
    const response = await POST(urlRequest({ mode: "url", url: "https://data.example.gov/huge.csv" }));
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
  });

  it("rejects an oversize Content-Length before reading the body", async () => {
    signIn(EDITOR);
    const response = await POST(
      new Request("http://localhost/api/imports", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(MAX_IMPORT_BYTES + 65 * 1024),
        },
        body: JSON.stringify({ mode: "url", url: "https://data.example.gov/rates.csv" }),
      })
    );
    expect(response.status).toBe(413);
    expect(m.safeFetchWithPolicy).not.toHaveBeenCalled();
  });
});

describe("POST /api/imports error sanitization", () => {
  it("never leaks driver details", async () => {
    signIn(EDITOR);
    m.datasetCreate.mockRejectedValue(
      new Error("connect ECONNREFUSED 127.0.0.1:5432, path C:\\vault\\objects")
    );

    const response = await POST(uploadRequest());
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("ECONNREFUSED");
    expect(raw).not.toContain("C:\\vault");
    expect(raw).not.toContain("5432");
  });

  it("maps a Prisma P2025 race to 404 without leaking the driver message", async () => {
    signIn(EDITOR);
    m.datasetCreate.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Record to create not found at C:\\vault\\app.db", {
        code: "P2025",
        clientVersion: "6.0.0",
      })
    );
    const response = await POST(uploadRequest());
    expect(response.status).toBe(404);
    const raw = await response.text();
    expect(raw).not.toContain("C:\\vault");
    expect(JSON.parse(raw)).toEqual({ error: "Dataset not found" });
  });
});
