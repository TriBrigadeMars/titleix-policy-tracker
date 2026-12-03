import { beforeEach, describe, expect, it, vi } from "vitest";

const prisma = vi.hoisted(() => ({
  geoMetric: { findUnique: vi.fn(), findMany: vi.fn() },
  geoDatasetRelease: { findFirst: vi.fn() },
  geoObservation: { findMany: vi.fn() },
  geoUnit: { findFirst: vi.fn(), findMany: vi.fn() },
  policyCoding: { findMany: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ prisma }));

import {
  BIVARIATE_CODES,
  BivariateEligibilityError,
  assertBivariateEligible,
  bivariateCode,
  buildBivariate,
  buildDrilldown,
  csvCell,
  drilldownExport,
  effectiveBaseline,
  getBivariate,
  getDrilldown,
  parseBaseline,
  partitionedPercentRank,
  percentRank,
  policyClassForScore,
  resolvePillarParam,
  resolveStateParam,
  tertileForPercentRank,
  toCsv,
  toGeoJson,
  type BivariateUnitInput,
  type GeoProvenance,
} from "./bivariate";

function unit(geoId: string, value: number | null, extra: Partial<BivariateUnitInput> = {}): BivariateUnitInput {
  return {
    geoId,
    code: geoId,
    name: geoId,
    stateFips: "06",
    lat: null,
    lon: null,
    value,
    suppression: "NONE",
    footnote: null,
    policyScore: 2,
    policyLabel: "Protective",
    ...extra,
  };
}

const SURVEY = { measureType: "SURVEY_PREVALENCE" as const, datasetSlug: "yrbss", datasetName: "YRBSS" };

describe("policy classes and tertiles", () => {
  it("maps coded scores to ordinal classes, never treating missing as A", () => {
    expect(policyClassForScore(-1)).toBe("A");
    expect(policyClassForScore(0)).toBe("A");
    expect(policyClassForScore(1)).toBe("B");
    expect(policyClassForScore(2)).toBe("C");
    expect(policyClassForScore(5)).toBe("C");
    expect(policyClassForScore(null)).toBeNull();
    expect(policyClassForScore(undefined)).toBeNull();
    expect(policyClassForScore(Number.NaN)).toBeNull();
  });

  it("splits percent ranks into tertiles", () => {
    expect(tertileForPercentRank(0)).toBe(1);
    expect(tertileForPercentRank(0.33)).toBe(1);
    expect(tertileForPercentRank(1 / 3)).toBe(2);
    expect(tertileForPercentRank(0.66)).toBe(2);
    expect(tertileForPercentRank(2 / 3)).toBe(3);
    expect(tertileForPercentRank(1)).toBe(3);
    expect(tertileForPercentRank(null)).toBeNull();
  });

  it("builds A1–C3 codes in palette order", () => {
    expect(BIVARIATE_CODES).toEqual(["A1", "A2", "A3", "B1", "B2", "B3", "C1", "C2", "C3"]);
    expect(bivariateCode("B", 3)).toBe("B3");
    expect(bivariateCode(null, 3)).toBeNull();
    expect(bivariateCode("A", null)).toBeNull();
  });
});

describe("percent_rank", () => {
  it("matches Postgres semantics, including ties and single rows", () => {
    expect(percentRank([10, 20, 30, 40, 50])).toEqual([0, 0.25, 0.5, 0.75, 1]);
    // Ties share the first rank: ranks 1,2,2,4 → (r-1)/3
    expect(percentRank([1, 5, 5, 9])).toEqual([0, 1 / 3, 1 / 3, 1]);
    expect(percentRank([7])).toEqual([0]);
    expect(percentRank([3, null, 1])).toEqual([1, null, 0]);
  });

  it("partitions by state for the within-state baseline", () => {
    const items = [
      { s: "06", v: 1 },
      { s: "06", v: 100 },
      { s: "48", v: 50 },
      { s: "48", v: 60 },
    ];
    const nation = partitionedPercentRank(items, (i) => i.v, () => "US");
    const state = partitionedPercentRank(items, (i) => i.v, (i) => i.s);
    expect(nation).toEqual([0, 1, 1 / 3, 2 / 3]);
    expect(state).toEqual([0, 1, 0, 1]);
  });

  it("keeps Postgres semantics for degenerate populations", () => {
    // All values equal: every row shares rank 1 → percent_rank 0 (like Postgres).
    expect(percentRank([5, 5, 5])).toEqual([0, 0, 0]);
    expect(percentRank([5, 5, 5, 5])).toEqual([0, 0, 0, 0]);
    // Two observations: 0 and 1, ties share the lower rank.
    expect(percentRank([3, 9])).toEqual([0, 1]);
    expect(percentRank([9, 3])).toEqual([1, 0]);
    expect(percentRank([3, 3])).toEqual([0, 0]);
    // Only nulls / non-finite values: nothing is rankable.
    expect(percentRank([null, null])).toEqual([null, null]);
    expect(percentRank([Number.POSITIVE_INFINITY, Number.NaN, null])).toEqual([null, null, null]);
    expect(percentRank([])).toEqual([]);
  });
});

describe("ethics guardrail", () => {
  it.each([
    [{ measureType: "REPORTED_INCIDENT" as const }, "REPORTED_INCIDENT"],
    [{ measureType: "SURVEY_PREVALENCE" as const, datasetSlug: "clery-ipeds" }, "REPORTED_INCIDENT_SOURCE"],
    [{ measureType: "COMPOSITE_INDEX" as const, datasetName: "FBI NIBRS rollup" }, "REPORTED_INCIDENT_SOURCE"],
    [{ measureType: "SURVEY_PREVALENCE" as const, datasetSlug: "crdc_lea" }, "REPORTED_INCIDENT_SOURCE"],
    [{ measureType: "ADMIN_COUNT" as const }, "UNSUPPORTED_MEASURE"],
  ])("refuses %o", (metric, code) => {
    expect(() => assertBivariateEligible(metric)).toThrow(BivariateEligibilityError);
    try {
      assertBivariateEligible(metric);
    } catch (e) {
      expect((e as BivariateEligibilityError).code).toBe(code);
    }
  });

  it("accepts survey prevalence and composite indexes", () => {
    expect(() => assertBivariateEligible(SURVEY)).not.toThrow();
    expect(() => assertBivariateEligible({ measureType: "COMPOSITE_INDEX", datasetSlug: "cdc-svi" })).not.toThrow();
  });

  it("buildBivariate itself refuses reported incidents", () => {
    expect(() =>
      buildBivariate({ metric: { measureType: "REPORTED_INCIDENT" }, scale: "STATE", baseline: "nation", units: [unit("a", 1)] })
    ).toThrow(/reporting infrastructure/);
  });
});

describe("buildBivariate", () => {
  const units = [
    unit("a", 10, { policyScore: 0 }),
    unit("b", 20, { policyScore: 1 }),
    unit("c", 30, { policyScore: 2 }),
    unit("d", 999, { suppression: "SMALL_CELL", footnote: "n<10" }),
    unit("e", null),
    unit("f", 25, { policyScore: null }),
  ];
  const r = buildBivariate({ metric: SURVEY, scale: "STATE", baseline: "nation", units });

  it("classifies units into A1–C3 using exposable values only", () => {
    const by = new Map(r.cells.map((c) => [c.geoId, c]));
    // Ranked population: 10, 20, 25, 30 → pr 0, 1/3, 2/3, 1
    expect(by.get("a")).toMatchObject({ bivariateCode: "A1", tertile: 1, status: "OK" });
    expect(by.get("b")).toMatchObject({ bivariateCode: "B2", tertile: 2 });
    expect(by.get("c")).toMatchObject({ bivariateCode: "C3", tertile: 3 });
    expect(by.get("f")).toMatchObject({ bivariateCode: null, status: "NOT_CODED", tertile: 3, policyLabel: "Not coded" });
    expect(by.get("e")).toMatchObject({ status: "NO_DATA", value: null, bivariateCode: null });
  });

  it("never exposes suppressed numbers", () => {
    const d = r.cells.find((c) => c.geoId === "d")!;
    expect(d).toMatchObject({
      status: "SUPPRESSED",
      value: null,
      percentRank: null,
      tertile: null,
      bivariateCode: null,
      suppression: "SMALL_CELL",
      suppressionLabel: "Suppressed (small cell)",
    });
    expect(JSON.stringify(r)).not.toContain("999");
    expect(r.points.map((p) => p.geoId)).not.toContain("d");
  });

  it("fills the 3×3 grid, scatter points and status counts", () => {
    expect(r.grid).toHaveLength(9);
    expect(r.grid.find((g) => g.code === "B2")).toMatchObject({ count: 1, geoIds: ["b"] });
    expect(r.grid.find((g) => g.code === "A3")!.count).toBe(0);
    expect(r.points.map((p) => p.bivariateCode).sort()).toEqual(["A1", "B2", "C3"]);
    expect(r.counts).toEqual({ OK: 3, SUPPRESSED: 1, NO_DATA: 1, NOT_CODED: 1 });
  });

  it("ranks within each state for the state baseline at sub-state scales", () => {
    const counties = [
      unit("ca1", 1, { stateFips: "06" }),
      unit("ca2", 2, { stateFips: "06" }),
      unit("tx1", 100, { stateFips: "48" }),
      unit("tx2", 200, { stateFips: "48" }),
    ];
    const nation = buildBivariate({ metric: SURVEY, scale: "COUNTY", baseline: "nation", units: counties });
    const state = buildBivariate({ metric: SURVEY, scale: "COUNTY", baseline: "state", units: counties });
    expect(nation.cells.map((c) => c.tertile)).toEqual([1, 2, 3, 3]);
    expect(state.cells.map((c) => c.tertile)).toEqual([1, 3, 1, 3]);
    expect(state.baselineApplied).toBe("state");
  });

  it("falls back to the nationwide baseline at STATE scale", () => {
    expect(effectiveBaseline("state", "STATE")).toBe("nation");
    expect(effectiveBaseline("state", "COUNTY")).toBe("state");
    const s = buildBivariate({ metric: SURVEY, scale: "STATE", baseline: "state", units });
    expect(s.baselineApplied).toBe("nation");
    expect(s.notes[0]).toMatch(/ranked nationwide/);
  });

  it("never coerces a missing PolicyCoding into class A or value 0", () => {
    // A state with data but no coding keeps its value and percentile, and is
    // NOT_CODED (no bivariate code) — not silently classed A / bivariate 1.
    const r = buildBivariate({
      metric: SURVEY,
      scale: "STATE",
      baseline: "nation",
      units: [unit("a", 0, { policyScore: 0 }), unit("b", 10, { policyScore: null })],
    });
    const b = r.cells.find((c) => c.geoId === "b")!;
    expect(b).toMatchObject({
      status: "NOT_CODED",
      policyClass: null,
      policyScore: null,
      policyLabel: "Not coded",
      value: 10,
      tertile: 3,
      bivariateCode: null,
    });
    expect(r.points.map((p) => p.geoId)).toEqual(["a"]);
    expect(r.counts).toEqual({ OK: 1, SUPPRESSED: 0, NO_DATA: 0, NOT_CODED: 1 });
  });

  it("flags a single-observation population instead of inventing a spread", () => {
    const r = buildBivariate({ metric: SURVEY, scale: "STATE", baseline: "nation", units: [unit("a", 7)] });
    expect(r.cells[0]).toMatchObject({ status: "OK", percentRank: 0, tertile: 1, bivariateCode: "C1" });
    expect(r.notes.some((n) => /share one value/.test(n))).toBe(true);
  });

  it("flags a two-observation population and never places units in the middle tertile", () => {
    const r = buildBivariate({
      metric: SURVEY,
      scale: "STATE",
      baseline: "nation",
      units: [unit("a", 1, { policyScore: 2 }), unit("b", 9, { policyScore: 0 })],
    });
    expect(r.cells.map((c) => c.tertile)).toEqual([1, 3]);
    expect(r.grid.filter((g) => g.tertile === 2).every((g) => g.count === 0)).toBe(true);
    expect(r.notes.some((n) => /two distinct unsuppressed values/.test(n))).toBe(true);
  });

  it("flags all-equal values (any population size)", () => {
    const r = buildBivariate({
      metric: SURVEY,
      scale: "STATE",
      baseline: "nation",
      units: [unit("a", 4), unit("b", 4, { policyScore: 0 }), unit("c", 4, { policyScore: 1 })],
    });
    expect(r.cells.map((c) => c.tertile)).toEqual([1, 1, 1]);
    expect(r.notes.some((n) => /share one value/.test(n))).toBe(true);
  });

  it("emits no degenerate note for a healthy population", () => {
    const r = buildBivariate({
      metric: SURVEY,
      scale: "STATE",
      baseline: "nation",
      units: [unit("a", 1), unit("b", 5), unit("c", 9)],
    });
    expect(r.notes).toEqual([]);
    expect(r.cells.map((c) => c.tertile)).toEqual([1, 2, 3]);
  });
});

describe("parameter helpers", () => {
  it("resolves states by USPS, FIPS or geo id", () => {
    expect(resolveStateParam("ca")).toMatchObject({ usps: "CA", fips: "06" });
    expect(resolveStateParam("06")).toMatchObject({ usps: "CA" });
    expect(resolveStateParam("6")).toMatchObject({ usps: "CA" });
    expect(resolveStateParam("STATE:48")).toMatchObject({ usps: "TX" });
    expect(resolveStateParam("ZZ")).toBeNull();
    expect(resolveStateParam("<script>")).toBeNull();
  });

  it("resolves pillar tokens against the enabled set", () => {
    expect(resolvePillarParam(null, ["title_ix"])).toBe("title_ix");
    expect(resolvePillarParam("ix", ["title_ix"])).toBe("title_ix");
    expect(resolvePillarParam("vii", ["title_ix"])).toBeNull();
    expect(resolvePillarParam("title_vii", ["title_ix", "title_vii"])).toBe("title_vii");
  });

  it("parses the baseline leniently", () => {
    expect(parseBaseline(null)).toBe("nation");
    expect(parseBaseline("state")).toBe("state");
    expect(parseBaseline("bogus")).toBeNull();
  });
});

const PROVENANCE: GeoProvenance = {
  dataset: {
    id: "svi",
    slug: "cdc-svi",
    name: "CDC SVI",
    sourceAgency: "CDC/ATSDR",
    sourceUrl: "https://example.test/svi",
    license: "Public domain",
    isCommunityMirror: false,
    provenanceNote: null,
  },
  metric: {
    id: "svi:rpl",
    code: "rpl_themes",
    label: "SVI percentile",
    unit: null,
    measureType: "COMPOSITE_INDEX",
    higherIsWorse: true,
    interpretation: null,
  },
  release: { id: "svi:2022", releaseLabel: "2022", vintage: "2022", releasedAt: null, frozenAt: null, sourceUrl: null },
  frozenBadge: null,
};

const STATE_CA = { usps: "CA", fips: "06", name: "California", bbox: null };

describe("buildDrilldown", () => {
  const units = [
    { id: "COUNTY:06001", code: "06001", name: "Alameda", scale: "COUNTY" as const, lat: 37.6, lon: -121.9, bbox: [-122.3, 37.4, -121.4, 37.9] },
    { id: "COUNTY:06003", code: "06003", name: "Alpine", scale: "COUNTY" as const, lat: 38.6, lon: -119.8, bbox: [] },
    { id: "COUNTY:06005", code: "06005", name: "Amador", scale: "COUNTY" as const, lat: null, lon: null, bbox: [] },
  ];
  const observations = [
    { geoUnitId: "COUNTY:06001", value: 0.8, ciLow: 0.7, ciHigh: 0.9, coverage: null, suppression: "NONE" as const, footnote: null },
    { geoUnitId: "COUNTY:06003", value: 0.42, coverage: null, suppression: "SMALL_CELL" as const, footnote: "n<10" },
  ];
  const population = [
    ...observations,
    { geoUnitId: "COUNTY:48001", value: 0.1, coverage: null, suppression: "NONE" as const },
    { geoUnitId: "COUNTY:48003", value: 0.5, coverage: null, suppression: "NONE" as const },
  ];

  const d = buildDrilldown({
    state: STATE_CA,
    scale: "COUNTY",
    baseline: "nation",
    provenance: PROVENANCE,
    units,
    observations,
    population,
    policyCodings: [],
  });

  it("bins units against the baseline population and keeps geometry", () => {
    const alameda = d.units.find((u) => u.code === "06001")!;
    expect(alameda.bin.kind).toBe("CLASS");
    expect(alameda.value).toBe(0.8);
    expect(alameda.percentRank).toBe(1);
    expect(alameda.bbox).toEqual([-122.3, 37.4, -121.4, 37.9]);
    expect(d.units.find((u) => u.code === "06005")!.bin.kind).toBe("NO_DATA");
  });

  it("labels suppressed units without any numeric value", () => {
    const alpine = d.units.find((u) => u.code === "06003")!;
    expect(alpine).toMatchObject({
      value: null,
      ciLow: null,
      ciHigh: null,
      percentRank: null,
      suppressed: true,
      suppressionLabel: "Suppressed (small cell)",
    });
    // The suppressed number must not survive anywhere on the unit. (Class
    // breaks come from the unsuppressed population and may coincidentally
    // equal it, so the assertion is scoped to the unit, not the whole DTO.)
    expect(JSON.stringify(alpine)).not.toContain("0.42");
    expect(d.units.filter((u) => u.value !== null).map((u) => u.value)).toEqual([0.8]);
  });

  it("drops malformed bboxes (swapped latitudes / non-finite) from units and exports", () => {
    const bad = buildDrilldown({
      state: STATE_CA,
      scale: "COUNTY",
      baseline: "nation",
      provenance: PROVENANCE,
      units: [
        // [minX, maxY, maxX, minY]: latitudes in the wrong order → invalid.
        { id: "COUNTY:1", code: "1", name: "Swapped", scale: "COUNTY" as const, lat: 1, lon: 1, bbox: [-122.3, 37.9, -121.4, 37.4] },
        { id: "COUNTY:2", code: "2", name: "NonFinite", scale: "COUNTY" as const, lat: 1, lon: 1, bbox: [Number.NaN, 0, 1, 0] },
        // Antimeridian-style west > east is legal (RFC 7946 §5.2) and survives.
        { id: "COUNTY:3", code: "3", name: "Dateline", scale: "COUNTY" as const, lat: 1, lon: 1, bbox: [170, 10, -170, 20] },
      ],
      observations: [],
      population: [],
      policyCodings: [],
    });
    expect(bad.units.map((u) => u.bbox)).toEqual([null, null, [170, 10, -170, 20]]);
    const gj = JSON.parse(toGeoJson(drilldownExport(bad)));
    expect(gj.features.map((f: { bbox?: unknown }) => f.bbox ?? null)).toEqual([null, null, [170, 10, -170, 20]]);
  });

  it("exports GeoJSON and CSV with nulls, suppression columns and provenance", () => {
    const bundle = drilldownExport(d);
    const gj = JSON.parse(toGeoJson(bundle));
    expect(gj.type).toBe("FeatureCollection");
    expect(gj.metadata.dataset.sourceAgency).toBe("CDC/ATSDR");
    expect(gj.metadata.suppressionPolicy).toMatch(/never exported/);
    const alpine = gj.features.find((f: { properties: { code: string } }) => f.properties.code === "06003");
    expect(alpine.properties).toMatchObject({ value: null, suppressed: true, suppression: "SMALL_CELL" });
    expect(alpine.geometry).toEqual({ type: "Point", coordinates: [-119.8, 38.6] });
    expect(gj.features.find((f: { properties: { code: string } }) => f.properties.code === "06005").geometry).toBeNull();

    const csv = toCsv(bundle);
    const [header, ...rows] = csv.trim().split("\r\n");
    expect(header.split(",")).toEqual(expect.arrayContaining(["geoid", "value", "suppressed", "suppression", "source_agency", "lon", "lat"]));
    expect(rows).toHaveLength(3);
    expect(csv).not.toContain("0.42");
    expect(csv).toContain("CDC/ATSDR");
  });

  it("formula-escapes exported names in CSV", () => {
    const poisoned = {
      ...d,
      units: d.units.map((u) => (u.code === "06003" ? { ...u, name: '=HYPERLINK("x")' } : u)),
    };
    const csv = toCsv(drilldownExport(poisoned));
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).not.toMatch(/(^|,)=HYPERLINK/m);
  });
});

describe("csvCell", () => {
  it("neutralises spreadsheet formulas in text but keeps numbers", () => {
    expect(csvCell("=HYPERLINK(\"x\")")).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell("+1")).toBe("'+1");
    expect(csvCell("-cmd")).toBe("'-cmd");
    expect(csvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvCell("\tx")).toBe("'\tx");
    expect(csvCell(-3.5)).toBe("-3.5");
    expect(csvCell(null)).toBe("");
    expect(csvCell(true)).toBe("true");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
  });

  it("treats leading whitespace and pipe as formula prefixes", () => {
    expect(csvCell(" =cmd|' /C calc'")).toBe("' =cmd|' /C calc'");
    expect(csvCell("  +1")).toBe("'  +1");
    expect(csvCell("\t-1")).toBe("'\t-1");
    expect(csvCell("\r@SUM(A1)")).toBe(`"'\r@SUM(A1)"`);
    expect(csvCell("|cmd")).toBe("'|cmd");
    expect(csvCell("\u00a0=HYPERLINK(\"x\")")).toBe(`"'\u00a0=HYPERLINK(""x"")"`);
  });
});

// ── DB loaders (mocked Prisma) ──────────────────────────────────────────

const METRIC_ROW = {
  id: "svi:rpl",
  datasetId: "svi",
  code: "rpl_themes",
  label: "SVI percentile",
  unit: null,
  measureType: "COMPOSITE_INDEX",
  higherIsWorse: true,
  interpretation: null,
  dataset: {
    id: "svi",
    slug: "cdc-svi",
    name: "CDC SVI",
    sourceAgency: "CDC/ATSDR",
    sourceUrl: "https://example.test/svi",
    license: null,
    isCommunityMirror: false,
    provenanceNote: null,
    releases: [{ id: "svi:2022", releaseLabel: "2022", vintage: "2022", releasedAt: null, frozenAt: null, sourceUrl: null }],
  },
};

describe("getBivariate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("refuses REPORTED_INCIDENT metrics before reading observations", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue({ ...METRIC_ROW, measureType: "REPORTED_INCIDENT" });
    await expect(
      getBivariate({ pillarId: "title_ix", domain: "harassment", metricId: "svi:rpl", baseline: "nation" })
    ).rejects.toBeInstanceOf(BivariateEligibilityError);
    expect(prisma.geoObservation.findMany).not.toHaveBeenCalled();
  });

  it("joins state observations to state policy codings by USPS code", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue(METRIC_ROW);
    prisma.geoObservation.findMany.mockResolvedValue([
      { value: 0.2, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:06", code: "06", name: "California", stateCode: null, lat: null, lon: null } },
      { value: 0.9, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:48", code: "48", name: "Texas", stateCode: null, lat: null, lon: null } },
    ]);
    prisma.policyCoding.findMany.mockResolvedValue([
      { pillarId: "title_ix", domain: "harassment", score: 2, label: "Protective", rationale: null, jurisdiction: { code: "CA" } },
      { pillarId: "title_ix", domain: "harassment", score: 0, label: "None", rationale: null, jurisdiction: { code: "TX" } },
    ]);
    const r = await getBivariate({ pillarId: "title_ix", domain: "harassment", metricId: "svi:rpl", baseline: "nation" });
    expect(r!.cells.map((c) => [c.code, c.bivariateCode])).toEqual([
      ["CA", "C1"],
      ["TX", "A3"],
    ]);
    expect(r!.provenance.dataset.slug).toBe("cdc-svi");
    expect(prisma.geoObservation.findMany.mock.calls[0][0].where.geoUnit).toEqual({ scale: "STATE" });
  });

  it("returns null for an unknown metric", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue(null);
    expect(await getBivariate({ pillarId: "title_ix", domain: "x", metricId: "nope", baseline: "nation" })).toBeNull();
  });
});

describe("getDrilldown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.geoUnit.findFirst.mockResolvedValue({ bbox: [-124.4, 32.5, -114.1, 42.0] });
    prisma.geoUnit.findMany.mockResolvedValue([
      { id: "COUNTY:06001", code: "06001", name: "Alameda", scale: "COUNTY", lat: 37.6, lon: -121.9, bbox: [] },
    ]);
    prisma.policyCoding.findMany.mockResolvedValue([
      { pillarId: "title_ix", domain: "harassment", score: 1, label: "Partial", rationale: null, jurisdiction: { code: "CA" } },
      { pillarId: "title_ix", domain: "harassment", score: 2, label: "Protective", rationale: null, jurisdiction: { code: "TX" } },
    ]);
  });

  it("queries the state's children and uses a nationwide population for the nation baseline", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue(METRIC_ROW);
    prisma.geoObservation.findMany
      .mockResolvedValueOnce([{ geoUnitId: "COUNTY:06001", value: 5, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null }])
      .mockResolvedValueOnce([
        { geoUnitId: "COUNTY:06001", value: 5, coverage: null, suppression: "NONE" },
        { geoUnitId: "COUNTY:48001", value: 1, coverage: null, suppression: "NONE" },
      ]);
    const d = await getDrilldown({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "nation",
      metricId: "svi:rpl",
      pillarId: "title_ix",
    });
    expect(prisma.geoUnit.findMany.mock.calls[0][0].where).toEqual({ scale: "COUNTY", stateCode: "06" });
    expect(prisma.geoObservation.findMany.mock.calls[1][0].where.geoUnit).toEqual({ scale: "COUNTY" });
    expect(d!.units[0].percentRank).toBe(1);
    expect(d!.state.bbox).toEqual([-124.4, 32.5, -114.1, 42.0]);
    expect(d!.policyCodings.map((c) => [c.jurisdictionCode, c.policyClass])).toEqual([["CA", "B"]]);
  });

  it("uses only the state's units for the state baseline", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue(METRIC_ROW);
    prisma.geoObservation.findMany.mockResolvedValue([
      { geoUnitId: "COUNTY:06001", value: 5, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null },
    ]);
    const d = await getDrilldown({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "state",
      metricId: "svi:rpl",
      pillarId: "title_ix",
    });
    expect(prisma.geoObservation.findMany).toHaveBeenCalledTimes(1);
    expect(d!.units[0].percentRank).toBe(0);
  });

  it("returns geometry-only units without a metric", async () => {
    const d = await getDrilldown({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "nation",
      pillarId: "title_ix",
    });
    expect(prisma.geoObservation.findMany).not.toHaveBeenCalled();
    expect(d!.units[0].bin.kind).toBe("NO_DATA");
    expect(d!.provenance).toBeNull();
  });

  it("applies the NIBRS coverage floor to reported incidents", async () => {
    prisma.geoMetric.findUnique.mockResolvedValue({ ...METRIC_ROW, measureType: "REPORTED_INCIDENT" });
    prisma.geoObservation.findMany.mockResolvedValue([
      { geoUnitId: "COUNTY:06001", value: 5, ciLow: null, ciHigh: null, coverage: 0.5, suppression: "NONE", footnote: null },
    ]);
    const d = await getDrilldown({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "state",
      metricId: "svi:rpl",
      pillarId: "title_ix",
      nibrsCoverageFloor: 0.8,
    });
    expect(d!.units[0]).toMatchObject({
      value: null,
      ciLow: null,
      ciHigh: null,
      percentRank: null,
      suppressed: true,
      suppressionLabel: "Low coverage",
    });
    expect(d!.paletteKind).toBe("neutral");
    expect(d!.reportedIncidentNotice).toMatch(/not prevalence/);
  });
});
