import { beforeEach, describe, expect, it, vi } from "vitest";

// The loaders take an injected client; keep the real module from booting a DB.
vi.mock("@/lib/db", () => ({ prisma: {} }));

import {
  MAX_OVERLAY_ROWS,
  OTHER_CATEGORY_LABEL,
  buildCustomOverlay,
  canViewCustomDataset,
  classifyOverlayValue,
  customContextCells,
  customDatasetVisibleWhere,
  listCustomOverlayOptions,
  loadCustomOverlay,
  overlayDroppedLabel,
  pickOverlayField,
  type CustomOverlayDb,
  type OverlayFieldInput,
  type OverlayRowInput,
  type OverlayViewer,
} from "./custom-overlay";

const OWNER: OverlayViewer = { id: "owner-1", role: "READER" };
const READER: OverlayViewer = { id: "reader-2", role: "READER" };
const EDITOR: OverlayViewer = { id: "editor-1", role: "EDITOR" };
const ADMIN: OverlayViewer = { id: "admin-1", role: "ADMIN" };

const APPROVED = new Date("2026-11-01T00:00:00Z");

function access(visibility: string, extra: Partial<{ approvedById: string | null; approvedAt: Date | null }> = {}) {
  return { visibility, ownerId: OWNER.id, approvedById: null, approvedAt: null, ...extra };
}

describe("canViewCustomDataset", () => {
  it("PRIVATE: owner or ADMIN only", () => {
    const ds = access("PRIVATE");
    expect(canViewCustomDataset(OWNER, ds)).toBe(true);
    expect(canViewCustomDataset(ADMIN, ds)).toBe(true);
    expect(canViewCustomDataset(READER, ds)).toBe(false);
    expect(canViewCustomDataset(EDITOR, ds)).toBe(false);
  });

  it("INTERNAL: EDITOR and above", () => {
    const ds = access("INTERNAL");
    expect(canViewCustomDataset(EDITOR, ds)).toBe(true);
    expect(canViewCustomDataset(ADMIN, ds)).toBe(true);
    expect(canViewCustomDataset(READER, ds)).toBe(false);
    // An INTERNAL dataset is not readable by its READER owner either.
    expect(canViewCustomDataset(OWNER, ds)).toBe(false);
  });

  it("PUBLIC: only when both approvedById and approvedAt are set", () => {
    expect(canViewCustomDataset(READER, access("PUBLIC"))).toBe(false);
    expect(canViewCustomDataset(READER, access("PUBLIC", { approvedAt: APPROVED }))).toBe(false);
    expect(canViewCustomDataset(READER, access("PUBLIC", { approvedById: "admin-1" }))).toBe(false);
    expect(
      canViewCustomDataset(READER, access("PUBLIC", { approvedById: "admin-1", approvedAt: APPROVED }))
    ).toBe(true);
    // ADMIN may always look (they are the approvers).
    expect(canViewCustomDataset(ADMIN, access("PUBLIC"))).toBe(true);
    // Empty or invalid approval columns must not count as approved.
    expect(canViewCustomDataset(READER, access("PUBLIC", { approvedById: "   ", approvedAt: APPROVED }))).toBe(false);
    expect(
      canViewCustomDataset(READER, access("PUBLIC", { approvedById: "admin-1", approvedAt: "" as unknown as Date }))
    ).toBe(false);
    expect(
      canViewCustomDataset(
        READER,
        access("PUBLIC", { approvedById: "admin-1", approvedAt: new Date("not-a-date") })
      )
    ).toBe(false);
    expect(
      canViewCustomDataset(
        READER,
        access("PUBLIC", { approvedById: "admin-1", approvedAt: "not-a-date" as unknown as Date })
      )
    ).toBe(false);
  });

  it("anonymous viewers never see custom data, even approved PUBLIC", () => {
    const ds = access("PUBLIC", { approvedById: "admin-1", approvedAt: APPROVED });
    expect(canViewCustomDataset(null, ds)).toBe(false);
    expect(customDatasetVisibleWhere(null)).toBeNull();
  });

  it("builds a matching Prisma where per role", () => {
    expect(customDatasetVisibleWhere(ADMIN)).toEqual({});
    expect(customDatasetVisibleWhere(READER)).toEqual({
      OR: [
        { visibility: "PUBLIC", approvedAt: { not: null }, approvedById: { not: null } },
        { visibility: "PRIVATE", ownerId: READER.id },
      ],
    });
    expect(customDatasetVisibleWhere(EDITOR)?.OR).toContainEqual({ visibility: "INTERNAL" });
  });
});

const field = (over: Partial<OverlayFieldInput> = {}): OverlayFieldInput => ({
  name: "rate",
  label: "Rate",
  dataType: "number",
  isGeoKey: false,
  isMetric: true,
  unit: "%",
  ...over,
});

describe("pickOverlayField / classifyOverlayValue", () => {
  it("prefers a numeric metric, never the geo key", () => {
    const fields = [
      field({ name: "state", label: "State", dataType: "string", isGeoKey: true, isMetric: false }),
      field({ name: "kind", label: "Kind", dataType: "string", isMetric: false }),
      field({ name: "count", label: "Count", isMetric: false }),
      field({ name: "rate" }),
    ];
    expect(pickOverlayField(fields)?.name).toBe("rate");
    expect(pickOverlayField(fields.slice(0, 3))?.name).toBe("count");
    expect(pickOverlayField(fields.slice(0, 2))?.name).toBe("kind");
    expect(pickOverlayField(fields.slice(0, 1))).toBeNull();
  });

  it("separates numbers, zero, suppression and missing values", () => {
    expect(classifyOverlayValue(4.2, true)).toEqual({ kind: "number", value: 4.2 });
    expect(classifyOverlayValue("1,234", true)).toEqual({ kind: "number", value: 1234 });
    expect(classifyOverlayValue("12.5%", true)).toEqual({ kind: "number", value: 12.5 });
    expect(classifyOverlayValue(0, true)).toEqual({ kind: "number", value: 0 });
    expect(classifyOverlayValue("S", true)).toEqual({ kind: "suppressed", reason: "SUPPRESSED" });
    expect(classifyOverlayValue("PH", true)).toEqual({ kind: "suppressed", reason: "PH" });
    expect(classifyOverlayValue("N/A", true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue(null, true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue("abc", true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue(true, false)).toEqual({ kind: "category", label: "Yes" });
    expect(classifyOverlayValue(" Adopted ", false)).toEqual({ kind: "category", label: "Adopted" });
    expect(classifyOverlayValue(Number.NaN, true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue(Number.POSITIVE_INFINITY, true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue(Number.NEGATIVE_INFINITY, true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue("1e999", true)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue(null, false)).toEqual({ kind: "nodata" });
    expect(classifyOverlayValue("   ", false)).toEqual({ kind: "nodata" });
  });
});

const DATASET = {
  id: "ds1",
  name: "Campus Climate Survey",
  description: null,
  visibility: "PRIVATE",
  committedAt: null,
  sourceUrl: null,
};

describe("buildCustomOverlay", () => {
  it("classifies numeric state rows into explicit bins", () => {
    const overlay = buildCustomOverlay({
      dataset: DATASET,
      field: field(),
      rows: [
        { geoKey: "STATE:06", jurisdictionId: null, values: { rate: 12.5 } },
        { geoKey: "STATE:48", jurisdictionId: null, values: { rate: 0 } },
        { geoKey: "STATE:56", jurisdictionId: null, values: { rate: "S" } },
        { geoKey: "STATE:36", jurisdictionId: null, values: { rate: 3 } },
        { geoKey: "STATE:06", jurisdictionId: null, values: { rate: 99 } },
        { geoKey: null, jurisdictionId: "j-us", values: { rate: 7 } },
      ],
    });
    const byCode = new Map(overlay.rows.map((r) => [r.code, r]));
    expect(overlay.layer).toBe("user:ds1");
    expect(overlay.valueKind).toBe("numeric");
    expect(byCode.get("CA")).toMatchObject({ value: 12.5, valueText: "12.5%", bin: { kind: "CLASS" } });
    expect(byCode.get("TX")).toMatchObject({ value: 0, bin: { kind: "ZERO" } });
    expect(byCode.get("WY")).toMatchObject({ value: null, bin: { kind: "SUPPRESSED", label: "Suppressed" } });
    expect(byCode.get("AL")).toMatchObject({ value: null, valueText: "No data", bin: { kind: "NO_DATA" } });
    expect(overlay.rows.some((r) => r.code === "US")).toBe(false);
    expect(overlay.duplicateKeys).toBe(1);
    expect(overlay.byJurisdictionId["j-us"]).toEqual({ valueText: "7%", kind: "CLASS" });
    expect(overlay.classLabels.length).toBeGreaterThan(0);
  });

  it("reads only own keys and never treats suppressed as zero", () => {
    const inherited = Object.create({ rate: 99 }) as { rate?: number };
    const overlay = buildCustomOverlay({
      dataset: DATASET,
      field: field(),
      rows: [
        { geoKey: "STATE:06", jurisdictionId: null, values: inherited },
        { geoKey: "STATE:48", jurisdictionId: null, values: { rate: 0 } },
        { geoKey: "STATE:36", jurisdictionId: null, values: { rate: "S" } },
        { geoKey: "STATE:08", jurisdictionId: null, values: { __proto__: { rate: 5 }, constructor: { rate: 5 } } },
      ],
    });
    const byCode = new Map(overlay.rows.map((r) => [r.code, r]));
    expect(byCode.get("CA")).toMatchObject({ value: null, bin: { kind: "NO_DATA" } });
    expect(byCode.get("TX")).toMatchObject({ value: 0, bin: { kind: "ZERO" } });
    expect(byCode.get("NY")).toMatchObject({ value: null, bin: { kind: "SUPPRESSED" } });
    expect(byCode.get("CO")).toMatchObject({ value: null, bin: { kind: "NO_DATA" } });
    expect(byCode.get("NY")!.value).not.toBe(0);
  });

  it("assigns categorical swatches with text codes and an Other bucket", () => {
    const states = ["01", "02", "04", "05", "06", "08", "09"];
    const overlay = buildCustomOverlay({
      dataset: DATASET,
      field: field({ name: "status", dataType: "string", unit: null }),
      rows: states.map((fips, i) => ({
        geoKey: `STATE:${fips}`,
        jurisdictionId: null,
        values: { status: i < 2 ? "Adopted" : `Status ${i}` },
      })),
    });
    expect(overlay.valueKind).toBe("categorical");
    expect(overlay.categories).toHaveLength(5);
    expect(overlay.categories[0]).toMatchObject({ label: "Adopted", code: "A", count: 2, classIndex: 0 });
    expect(overlay.categories[4]).toMatchObject({ label: OTHER_CATEGORY_LABEL, code: "E" });
    const ct = overlay.rows.find((r) => r.code === "CT")!;
    expect(ct.category).toBe("Status 6");
    expect(ct.bin.classIndex).toBe(4);
  });

  it("does not confuse a real Other category with the overflow bucket", () => {
    const labels = ["Other", "Other", "Adopted", "Enjoined", "Pending", "Proposed", "Repealed"];
    const states = ["01", "02", "04", "05", "06", "08", "09"];
    const overlay = buildCustomOverlay({
      dataset: DATASET,
      field: field({ name: "status", dataType: "string", unit: null }),
      rows: states.map((fips, i) => ({
        geoKey: `STATE:${fips}`,
        jurisdictionId: null,
        values: { status: labels[i] },
      })),
    });

    expect(overlay.categories).toHaveLength(5);
    expect(overlay.categories[0]).toMatchObject({ label: "Other", classIndex: 0, count: 2 });
    expect(overlay.rows.find((r) => r.code === "AL")?.bin.classIndex).toBe(0);
    expect(overlay.rows.find((r) => r.code === "AK")?.bin.classIndex).toBe(0);
    expect(overlay.rows.find((r) => r.code === "CT")?.bin.classIndex).toBe(4);
  });

  it("aligns context cells to compared jurisdictions", () => {
    const overlay = buildCustomOverlay({
      dataset: DATASET,
      field: field(),
      rows: [{ geoKey: "STATE:06", jurisdictionId: null, values: { rate: 5 } }],
    });
    expect(
      customContextCells(overlay, [
        { id: "j-us", code: "US" },
        { id: "j-ca", code: "CA" },
        { id: "j-tx", code: "TX" },
      ])
    ).toEqual({
      US: { valueText: "No data", kind: "NO_DATA" },
      CA: { valueText: "5%", kind: "CLASS" },
      TX: { valueText: "No data", kind: "NO_DATA" },
    });
  });
});

function fakeDb(dataset: Record<string, unknown> | null) {
  const db = {
    customDataset: {
      findUnique: vi.fn(async () => dataset),
      findFirst: vi.fn(async () => dataset),
      findMany: vi.fn(async () => (dataset ? [dataset] : [])),
    },
    customDatasetRow: {
      findMany: vi.fn(async (): Promise<OverlayRowInput[]> => [
        { geoKey: "STATE:06", jurisdictionId: null, values: { rate: 4 } },
      ]),
    },
    customDatasetImport: {
      findUnique: vi.fn(async () => ({ committedAt: APPROVED, sourceUrl: null })),
    },
  };
  return { db, client: db as unknown as CustomOverlayDb };
}

function storedDataset(over: Record<string, unknown> = {}) {
  return {
    id: "ds1",
    name: "Campus Climate Survey",
    description: null,
    visibility: "PRIVATE",
    ownerId: OWNER.id,
    approvedById: null,
    approvedAt: null,
    geoKind: "STATE",
    activeImportId: "imp1",
    fields: [field()],
    ...over,
  };
}

describe("loadCustomOverlay", () => {
  const ON = { customImportsEnabled: true };
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "error").mockImplementation(() => {});
    return () => warn.mockRestore();
  });

  it("loads an accessible dataset", async () => {
    const { db, client } = fakeDb(storedDataset());
    const result = await loadCustomOverlay("user:ds1", OWNER, ON, client);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.overlay.dataset.committedAt).toBe(APPROVED.toISOString());
    expect(result.overlay.rows.find((r) => r.code === "CA")?.valueText).toBe("4%");
    expect(db.customDataset.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ id: "ds1" }, customDatasetVisibleWhere(OWNER)] },
      })
    );
    expect(db.customDatasetRow.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { datasetId: "ds1", importId: "imp1" },
        take: MAX_OVERLAY_ROWS + 1,
      })
    );
  });

  it("never touches the database when the module is off or the viewer is anonymous", async () => {
    const { db, client } = fakeDb(storedDataset());
    expect(await loadCustomOverlay("user:ds1", OWNER, { customImportsEnabled: false }, client)).toEqual({
      status: "unavailable",
      layer: "user:ds1",
    });
    expect((await loadCustomOverlay("user:ds1", null, ON, client)).status).toBe("unavailable");
    expect((await loadCustomOverlay("nope", OWNER, ON, client)).status).toBe("unavailable");
    expect(db.customDataset.findFirst).not.toHaveBeenCalled();
    expect(db.customDataset.findUnique).not.toHaveBeenCalled();
  });

  it("hides inaccessible datasets exactly like missing ones", async () => {
    const hidden = await loadCustomOverlay("user:ds1", READER, ON, fakeDb(storedDataset()).client);
    const missing = await loadCustomOverlay("user:ds1", READER, ON, fakeDb(null).client);
    expect(hidden).toEqual(missing);
    expect(overlayDroppedLabel(hidden as Exclude<typeof hidden, { status: "ok" }>)).toBe(
      "l=user:ds1 (custom data not available)"
    );
    const unapproved = fakeDb(storedDataset({ visibility: "PUBLIC", approvedAt: APPROVED })).client;
    expect((await loadCustomOverlay("user:ds1", READER, ON, unapproved)).status).toBe("unavailable");
    const internal = fakeDb(storedDataset({ visibility: "INTERNAL" })).client;
    expect((await loadCustomOverlay("user:ds1", READER, ON, internal)).status).toBe("unavailable");
    expect((await loadCustomOverlay("user:ds1", EDITOR, ON, internal)).status).toBe("ok");
  });

  it("reports visible but non-state datasets as unsupported", async () => {
    const result = await loadCustomOverlay(
      "user:ds1",
      OWNER,
      ON,
      fakeDb(storedDataset({ geoKind: "COUNTY" })).client
    );
    expect(result).toEqual({ status: "unsupported", layer: "user:ds1", reason: "not a state-level dataset" });
  });

  it("reports a visible dataset without a committed import as unsupported", async () => {
    const result = await loadCustomOverlay(
      "user:ds1",
      OWNER,
      ON,
      fakeDb(storedDataset({ activeImportId: null })).client
    );
    expect(result).toEqual({ status: "unsupported", layer: "user:ds1", reason: "no committed import yet" });
  });

  it("reports a visible committed dataset with no rows as unsupported", async () => {
    const { db, client } = fakeDb(storedDataset());
    db.customDatasetRow.findMany.mockResolvedValueOnce([]);
    const result = await loadCustomOverlay("user:ds1", OWNER, ON, client);
    expect(result).toEqual({ status: "unsupported", layer: "user:ds1", reason: "no rows to map" });
  });

  it("uses a sentinel row to distinguish an exact row cap from truncation", async () => {
    const { db, client } = fakeDb(storedDataset());
    const rows = Array.from({ length: MAX_OVERLAY_ROWS }, (_, i) => ({
      geoKey: i === 0 ? "STATE:06" : null,
      jurisdictionId: null,
      values: { rate: i },
    }));
    db.customDatasetRow.findMany.mockResolvedValueOnce(rows);
    const exact = await loadCustomOverlay("user:ds1", OWNER, ON, client);
    expect(exact.status).toBe("ok");
    if (exact.status === "ok") expect(exact.overlay.truncated).toBe(false);

    db.customDatasetRow.findMany.mockResolvedValueOnce([
      ...rows,
      { geoKey: "STATE:48", jurisdictionId: null, values: { rate: 99 } },
    ]);
    const overflow = await loadCustomOverlay("user:ds1", OWNER, ON, client);
    expect(overflow.status).toBe("ok");
    if (overflow.status === "ok") {
      expect(overflow.overlay.truncated).toBe(true);
      expect(overflow.overlay.rows.find((r) => r.code === "TX")?.bin.kind).toBe("NO_DATA");
    }
  });

  it("turns database failures into an indistinguishable dropped-layer notice", async () => {
    const { db, client } = fakeDb(storedDataset());
    db.customDataset.findFirst.mockRejectedValueOnce(new Error("boom"));
    const result = await loadCustomOverlay("user:ds1", OWNER, ON, client);
    expect(result.status).toBe("error");
    expect(overlayDroppedLabel(result as Exclude<typeof result, { status: "ok" }>)).toBe(
      "l=user:ds1 (custom data not available)"
    );
  });
});

describe("listCustomOverlayOptions", () => {
  it("lists visible state datasets and re-checks access in memory", async () => {
    const { db, client } = fakeDb(storedDataset());
    expect(await listCustomOverlayOptions(OWNER, { customImportsEnabled: true }, client)).toEqual([
      { layer: "user:ds1", datasetId: "ds1", name: "Campus Climate Survey", visibility: "PRIVATE" },
    ]);
    expect(db.customDataset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            customDatasetVisibleWhere(OWNER),
            { geoKind: "STATE" },
            { activeImportId: { not: null } },
          ],
        },
      })
    );
    // A row that slipped past the where clause is still filtered out.
    expect(await listCustomOverlayOptions(READER, { customImportsEnabled: true }, client)).toEqual([]);
  });

  it("returns nothing when disabled or anonymous", async () => {
    const { db, client } = fakeDb(storedDataset());
    expect(await listCustomOverlayOptions(OWNER, { customImportsEnabled: false }, client)).toEqual([]);
    expect(await listCustomOverlayOptions(null, { customImportsEnabled: true }, client)).toEqual([]);
    expect(db.customDataset.findMany).not.toHaveBeenCalled();
  });
});
