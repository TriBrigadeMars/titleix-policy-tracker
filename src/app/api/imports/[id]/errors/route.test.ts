import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  auth: vi.fn(),
  getFeatureConfig: vi.fn(),
  importFindUnique: vi.fn(),
  blobGet: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: m.auth }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig: m.getFeatureConfig }));
vi.mock("@/lib/db", () => ({
  prisma: { customDatasetImport: { findUnique: m.importFindUnique } },
}));
vi.mock("@/lib/vault/blob-store", () => ({
  getBlobStore: () => ({ get: m.blobGet, put: vi.fn() }),
}));

import { GET } from "./route";

const OWNER = { id: "owner-1", role: "READER" };
const OTHER = { id: "other-1", role: "READER" };

const CONTEXT = { params: Promise.resolve({ id: "imp-1" }) };
const ERRORS_CSV = 'row_number,column,reason,raw_value\n2,"rate",Not a number,$1,234\n';

function importRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: "imp-1",
    datasetId: "ds-1",
    status: "PREVIEWED",
    rawBlobSha256: "b".repeat(64),
    errorsBlobSha256: "c".repeat(64),
    sourceUrl: null,
    columnMapping: { filename: "rates.csv" },
    rowCount: 2,
    dataset: {
      id: "ds-1",
      slug: "rates",
      name: "Rates",
      visibility: "PRIVATE",
      ownerId: OWNER.id,
      approvedAt: null,
      activeImportId: null,
      geoKind: "NONE",
    },
    ...overrides,
  };
}

function signIn(user: unknown) {
  m.auth.mockResolvedValue(user ? { user } : null);
}

function get(): Promise<Response> {
  return GET(new Request("http://localhost/api/imports/imp-1/errors"), CONTEXT);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: true });
  m.importFindUnique.mockResolvedValue(importRecord());
  m.blobGet.mockResolvedValue(Buffer.from(ERRORS_CSV, "utf8"));
});

describe("GET /api/imports/[id]/errors", () => {
  it("requires a session", async () => {
    signIn(null);
    expect((await get()).status).toBe(401);
    expect(m.blobGet).not.toHaveBeenCalled();
  });

  it("answers 404 when custom imports are disabled", async () => {
    signIn(OWNER);
    m.getFeatureConfig.mockResolvedValue({ customImportsEnabled: false });
    const response = await get();
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Custom data imports are disabled" });
  });

  it("hides another user's PRIVATE import", async () => {
    signIn(OTHER);
    expect((await get()).status).toBe(404);
    expect(m.blobGet).not.toHaveBeenCalled();
  });

  it("serves errors.csv as a locked-down attachment", async () => {
    signIn(OWNER);
    const response = await get();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="import-errors.csv"'
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    await expect(response.text()).resolves.toBe(ERRORS_CSV);
    expect(m.blobGet).toHaveBeenCalledWith("c".repeat(64));
  });

  it("answers 404 when the import produced no rejected rows", async () => {
    signIn(OWNER);
    m.importFindUnique.mockResolvedValue(importRecord({ errorsBlobSha256: null }));
    const response = await get();
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "This import has no rejected rows",
    });
  });

  it("answers 404 when the stored report is gone", async () => {
    signIn(OWNER);
    m.blobGet.mockResolvedValue(null);
    const response = await get();
    expect(response.status).toBe(404);
  });

  it("sanitizes a blob-store failure instead of exposing a path", async () => {
    signIn(OWNER);
    m.blobGet.mockRejectedValue(
      new Error("ENOENT: no such file or directory, open 'C:\\vault\\objects\\cc\\abc'")
    );
    const response = await get();
    expect(response.status).toBe(500);
    const raw = await response.text();
    expect(raw).not.toContain("ENOENT");
    expect(raw).not.toContain("C:\\vault");
  });
});
