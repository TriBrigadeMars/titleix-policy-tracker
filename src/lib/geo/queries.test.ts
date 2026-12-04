import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    geoMetric: { findMany: vi.fn(), findUnique: vi.fn() },
    geoDatasetRelease: { findFirst: vi.fn() },
    geoObservation: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import {
  REPORTED_INCIDENT_NOTICE,
  SUPPRESSION_LABELS,
  binObservation,
  buildStateSummary,
  classRangeLabels,
  classifyValue,
  computeClassBreaks,
  formatCi,
  formatGeoValue,
  frozenBadgeLabel,
  getStateSummary,
  listGeoMetricOptions,
  type ObservationInput,
} from "./queries";
import {
  MAP_VIEWBOX,
  US_MAP_SHAPES,
  US_STATE_RECORDS,
  resolveSelection,
  shapeByCode,
} from "./us-states-svg";

function obs(partial: Partial<ObservationInput>): ObservationInput {
  return {
    value: null,
    ciLow: null,
    ciHigh: null,
    coverage: null,
    suppression: "NONE",
    footnote: null,
    ...partial,
  };
}

const DATASET = {
  id: "ds1",
  name: "Dataset",
  sourceAgency: "Agency",
  sourceUrl: "https://example.test/source",
  isCommunityMirror: false,
  provenanceNote: null,
};

const RELEASE = {
  id: "rel1",
  releaseLabel: "2024",
  vintage: "2024",
  releasedAt: new Date("2024-06-01T00:00:00Z"),
  frozenAt: null as Date | null,
  sourceUrl: null,
};

function metric(measureType: "SURVEY_PREVALENCE" | "REPORTED_INCIDENT") {
  return {
    id: "m1",
    code: "m1",
    label: "Metric",
    unit: "%",
    measureType,
    higherIsWorse: true,
    interpretation: null,
  };
}

describe("binning", () => {
  it("computes strictly increasing quantile breaks on positive values only", () => {
    const breaks = computeClassBreaks([0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, NaN]);
    expect(breaks.length).toBeLessThanOrEqual(4);
    for (let i = 1; i < breaks.length; i++) expect(breaks[i]).toBeGreaterThan(breaks[i - 1]);
    expect(computeClassBreaks([0, 0])).toEqual([]);
  });

  it("collapses breaks for constant data so every value lands in class 0", () => {
    const breaks = computeClassBreaks([5, 5, 5, 5]);
    expect(breaks).toEqual([]);
    expect(classifyValue(5, breaks)).toBe(0);
  });

  it("classifies the minimum into class 0 and the maximum into the top class", () => {
    const values = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const breaks = computeClassBreaks(values);
    expect(classifyValue(1, breaks)).toBe(0);
    expect(classifyValue(10, breaks)).toBe(breaks.length);
  });

  it("bins missing observations and null values as NO_DATA", () => {
    expect(binObservation(undefined, [])).toMatchObject({ kind: "NO_DATA", label: "No data" });
    expect(binObservation(obs({ value: null }), [])).toMatchObject({ kind: "NO_DATA" });
    expect(binObservation(obs({ suppression: "NOT_REPORTED", value: 4 }), [])).toMatchObject({
      kind: "NO_DATA",
      suppression: "NOT_REPORTED",
    });
  });

  it("bins zero explicitly ahead of the ramp", () => {
    expect(binObservation(obs({ value: 0 }), [1, 2])).toEqual({
      kind: "ZERO",
      classIndex: 0,
      label: "0",
      suppression: null,
    });
  });

  it.each([
    ["SMALL_CELL", "Suppressed (small cell)"],
    ["UNSTABLE", "Unstable"],
    ["LOW_COVERAGE", "Low coverage"],
    ["PH", "PH"],
    ["GQ", "GQ"],
    ["SUPPRESSED", "Suppressed"],
  ] as const)("labels %s suppression as %s, even when a value is present", (reason, label) => {
    expect(binObservation(obs({ value: 12, suppression: reason }), [1])).toEqual({
      kind: "SUPPRESSED",
      classIndex: null,
      label,
      suppression: reason,
    });
    expect(SUPPRESSION_LABELS[reason]).toBe(label);
  });

  it("applies a coverage threshold only when one is configured", () => {
    const low = obs({ value: 3, coverage: 0.2 });
    expect(binObservation(low, []).kind).toBe("CLASS");
    expect(binObservation(low, [], { minCoverage: 0.5 })).toMatchObject({
      kind: "SUPPRESSED",
      label: "Low coverage",
    });
  });

  it("keeps degenerate distributions explicit: one non-zero state, negatives, NaN", () => {
    // A single positive value yields no breaks; it lands in class 0, still
    // distinct from ZERO and NO_DATA by kind and label.
    expect(computeClassBreaks([10])).toEqual([]);
    expect(binObservation(obs({ value: 10 }), [])).toMatchObject({
      kind: "CLASS",
      classIndex: 0,
      label: "10",
    });
    // Negative values never feed the breaks…
    expect(computeClassBreaks([-5, 0, 3])).toEqual([]);
    // …but are classified (lowest class) and formatted, not silently dropped.
    expect(binObservation(obs({ value: -2.5 }), [])).toMatchObject({ kind: "CLASS", classIndex: 0 });
    expect(formatGeoValue(-2.5)).toBe("-2.5");
    // Non-finite values are never treated as numbers.
    expect(binObservation(obs({ value: Number.NaN }), []).kind).toBe("NO_DATA");
    expect(binObservation(obs({ value: Number.POSITIVE_INFINITY }), []).kind).toBe("NO_DATA");
  });

  it("leaves no numeric classes when every observation is suppressed", () => {
    const s = buildStateSummary({
      dataset: DATASET,
      metric: metric("REPORTED_INCIDENT"),
      release: RELEASE,
      observations: [
        { ...obs({ value: 5, suppression: "SMALL_CELL" }), geoUnit: { id: "STATE:06", code: "06" } },
        { ...obs({ value: 5, suppression: "UNSTABLE" }), geoUnit: { id: "STATE:48", code: "48" } },
      ],
    });
    expect(s.breaks).toEqual([]);
    expect(s.rows.every((r) => r.bin.kind === "SUPPRESSED" || r.bin.kind === "NO_DATA")).toBe(true);
    expect(s.rows.every((r) => r.value === null)).toBe(true);
  });

  it("formats values, CIs and ranges deterministically", () => {
    expect(formatGeoValue(12345)).toBe("12,345");
    expect(formatGeoValue(12.34, "%")).toBe("12.3%");
    expect(formatGeoValue(1234.5, "per 100k")).toBe("1,235 per 100k");
    expect(formatCi(10, 14.25, "%")).toBe("95% CI 10%–14.3%");
    expect(formatCi(null, 3)).toBeNull();
    expect(classRangeLabels([2, 4])).toEqual(["≤ 2", "2 – 4", "> 4"]);
  });
});

describe("frozenAt", () => {
  it("formats the frozen badge in UTC", () => {
    expect(frozenBadgeLabel(new Date("2025-01-14T00:00:00Z"))).toBe("Frozen Jan 14, 2025");
    expect(frozenBadgeLabel("2025-01-14T23:59:59Z")).toBe("Frozen Jan 14, 2025");
    expect(frozenBadgeLabel(null)).toBeNull();
    expect(frozenBadgeLabel("not a date")).toBeNull();
  });

  it("carries the frozen badge onto the summary", () => {
    const s = buildStateSummary({
      dataset: DATASET,
      metric: metric("SURVEY_PREVALENCE"),
      release: { ...RELEASE, frozenAt: new Date("2025-01-14T00:00:00Z") },
      observations: [],
    });
    expect(s.frozenBadge).toBe("Frozen Jan 14, 2025");
    expect(s.release.frozenAt).toBe("2025-01-14T00:00:00.000Z");
  });
});

describe("buildStateSummary", () => {
  const observations = [
    { ...obs({ value: 0 }), geoUnit: { id: "STATE:06", code: "06" } },
    { ...obs({ value: 10, ciLow: 8, ciHigh: 12 }), geoUnit: { id: "STATE:48", code: "48" } },
    { ...obs({ value: 20 }), geoUnit: { id: "legacy-ny", code: "36" } },
    { ...obs({ value: 7, ciLow: 1, ciHigh: 9, suppression: "SMALL_CELL" }), geoUnit: { id: "STATE:72", code: "72" } },
  ];

  it("returns one row per state/territory and never the federal tile", () => {
    const s = buildStateSummary({ dataset: DATASET, metric: metric("SURVEY_PREVALENCE"), release: RELEASE, observations });
    expect(s.rows).toHaveLength(US_STATE_RECORDS.length);
    expect(s.rows.some((r) => r.code === "US")).toBe(false);
  });

  it("joins observations by canonical id or FIPS code and bins each state", () => {
    const s = buildStateSummary({ dataset: DATASET, metric: metric("SURVEY_PREVALENCE"), release: RELEASE, observations });
    const byCode = new Map(s.rows.map((r) => [r.code, r]));
    expect(byCode.get("CA")!.bin.kind).toBe("ZERO");
    expect(byCode.get("TX")!.bin.kind).toBe("CLASS");
    expect(byCode.get("TX")!.ciLow).toBe(8);
    expect(byCode.get("NY")!.bin.kind).toBe("CLASS");
    expect(byCode.get("PR")!.bin).toMatchObject({ kind: "SUPPRESSED", label: "Suppressed (small cell)" });
    // A suppressed value is never exposed as a number.
    expect(byCode.get("PR")!.value).toBeNull();
    expect(byCode.get("PR")!.ciLow).toBeNull();
    expect(byCode.get("PR")!.ciHigh).toBeNull();
    expect(byCode.get("WY")!.bin.kind).toBe("NO_DATA");
  });

  it("does not leak numeric fields when coverage, not the source flag, suppresses a cell", () => {
    const s = buildStateSummary({
      dataset: DATASET,
      metric: metric("SURVEY_PREVALENCE"),
      release: RELEASE,
      observations: [
        {
          ...obs({ value: 11, ciLow: 9, ciHigh: 13, coverage: 0.1 }),
          geoUnit: { id: "STATE:06", code: "06" },
        },
      ],
      options: { minCoverage: 0.5 },
    });
    const ca = s.rows.find((r) => r.code === "CA")!;
    expect(ca.bin.kind).toBe("SUPPRESSED");
    expect(ca.value).toBeNull();
    expect(ca.ciLow).toBeNull();
    expect(ca.ciHigh).toBeNull();
  });

  it("guards REPORTED_INCIDENT metrics with the neutral palette and banner", () => {
    const s = buildStateSummary({ dataset: DATASET, metric: metric("REPORTED_INCIDENT"), release: RELEASE, observations });
    expect(s.paletteKind).toBe("neutral");
    expect(s.metric.higherIsWorse).toBeNull();
    expect(s.reportedIncidentNotice).toBe(REPORTED_INCIDENT_NOTICE);
    expect(REPORTED_INCIDENT_NOTICE).toMatch(/reporting infrastructure/);
    expect(REPORTED_INCIDENT_NOTICE).toMatch(/must not be ranked/);
  });

  it("uses the sequential palette and no banner for other measure types", () => {
    const s = buildStateSummary({ dataset: DATASET, metric: metric("SURVEY_PREVALENCE"), release: RELEASE, observations });
    expect(s.paletteKind).toBe("sequential");
    expect(s.reportedIncidentNotice).toBeNull();
  });
});

describe("prisma-backed queries", () => {
  beforeEach(() => vi.clearAllMocks());

  const metricRow = {
    ...metric("REPORTED_INCIDENT"),
    datasetId: "ds1",
    isDefault: true,
    description: null,
    createdAt: new Date(),
    dataset: { ...DATASET, releases: [RELEASE] },
  };

  it("lists only metrics whose dataset has a current release", async () => {
    prismaMock.geoMetric.findMany.mockResolvedValue([
      metricRow,
      { ...metricRow, id: "m2", dataset: { ...DATASET, releases: [] } },
    ]);
    const options = await listGeoMetricOptions();
    expect(options.map((o) => o.metricId)).toEqual(["m1"]);
    expect(options[0].higherIsWorse).toBeNull();
    expect(prismaMock.geoMetric.findMany.mock.calls[0][0].where).toEqual({
      observations: { some: { geoUnit: { scale: "STATE" } } },
    });
  });

  it("returns null for an unknown metric", async () => {
    prismaMock.geoMetric.findUnique.mockResolvedValue(null);
    expect(await getStateSummary({ metricId: "nope" })).toBeNull();
  });

  it("rejects a release that belongs to another dataset", async () => {
    prismaMock.geoMetric.findUnique.mockResolvedValue(metricRow);
    prismaMock.geoDatasetRelease.findFirst.mockResolvedValue(null);
    expect(await getStateSummary({ metricId: "m1", releaseId: "other" })).toBeNull();
    expect(prismaMock.geoDatasetRelease.findFirst.mock.calls[0][0].where).toEqual({
      id: "other",
      datasetId: "ds1",
    });
  });

  it("queries state-scale observations for the chosen release", async () => {
    prismaMock.geoMetric.findUnique.mockResolvedValue(metricRow);
    prismaMock.geoObservation.findMany.mockResolvedValue([]);
    const s = await getStateSummary({ metricId: "m1" });
    expect(s?.release.id).toBe("rel1");
    expect(s?.reportedIncidentNotice).toBe(REPORTED_INCIDENT_NOTICE);
    expect(prismaMock.geoObservation.findMany.mock.calls[0][0].where).toEqual({
      metricId: "m1",
      releaseId: "rel1",
      geoUnit: { scale: "STATE" },
    });
  });

  it("applies the NIBRS coverage floor only to REPORTED_INCIDENT metrics", async () => {
    const low = {
      value: 11,
      ciLow: 9,
      ciHigh: 13,
      coverage: 0.5,
      suppression: "NONE",
      footnote: null,
      geoUnit: { id: "STATE:06", code: "06" },
    };
    prismaMock.geoObservation.findMany.mockResolvedValue([low]);

    prismaMock.geoMetric.findUnique.mockResolvedValue({ ...metricRow, higherIsWorse: true });
    const reported = await getStateSummary({ metricId: "m1", nibrsCoverageFloor: 0.8 });
    const caReported = reported!.rows.find((r) => r.code === "CA")!;
    expect(caReported.bin).toMatchObject({ kind: "SUPPRESSED", suppression: "LOW_COVERAGE" });
    expect(caReported.value).toBeNull();
    expect(caReported.ciLow).toBeNull();

    prismaMock.geoMetric.findUnique.mockResolvedValue({
      ...metricRow,
      measureType: "SURVEY_PREVALENCE",
      higherIsWorse: true,
    });
    const survey = await getStateSummary({ metricId: "m1", nibrsCoverageFloor: 0.8 });
    const caSurvey = survey!.rows.find((r) => r.code === "CA")!;
    expect(caSurvey.bin.kind).toBe("CLASS");
    expect(caSurvey.value).toBe(11);
  });

  it("lets an explicit coverage threshold override the NIBRS floor", async () => {
    prismaMock.geoMetric.findUnique.mockResolvedValue(metricRow);
    prismaMock.geoObservation.findMany.mockResolvedValue([
      {
        value: 11,
        ciLow: null,
        ciHigh: null,
        coverage: 0.5,
        suppression: "NONE",
        footnote: null,
        geoUnit: { id: "STATE:06", code: "06" },
      },
    ]);
    const s = await getStateSummary({
      metricId: "m1",
      options: { minCoverage: 0.25 },
      nibrsCoverageFloor: 0.9,
    });
    const ca = s!.rows.find((r) => r.code === "CA")!;
    expect(ca.bin.kind).toBe("CLASS");
    expect(ca.value).toBe(11);
  });
});

describe("us-states-svg geometry", () => {
  it("covers 50 states, DC, PR and the four island territories plus federal", () => {
    const states = US_MAP_SHAPES.filter((s) => s.kind === "state");
    expect(states).toHaveLength(50);
    for (const code of ["DC", "PR", "VI", "GU", "AS", "MP", "US"]) {
      expect(shapeByCode(code)).toBeDefined();
    }
    for (const code of ["PR", "VI", "GU", "AS", "MP"]) {
      expect(shapeByCode(code)!.inset).toBe("territories");
    }
  });

  it("uses unique FIPS-based geo ids and non-overlapping centroids inside the viewBox", () => {
    const ids = new Set(US_MAP_SHAPES.map((s) => s.geoId));
    expect(ids.size).toBe(US_MAP_SHAPES.length);
    expect(shapeByCode("CA")!.geoId).toBe("STATE:06");
    expect(shapeByCode("PR")!.geoId).toBe("STATE:72");
    const centres = new Set(US_MAP_SHAPES.map((s) => `${s.centroid.x},${s.centroid.y}`));
    expect(centres.size).toBe(US_MAP_SHAPES.length);
    for (const s of US_MAP_SHAPES) {
      expect(s.centroid.x).toBeGreaterThan(0);
      expect(s.centroid.x).toBeLessThan(MAP_VIEWBOX.width);
      expect(s.centroid.y).toBeLessThan(MAP_VIEWBOX.height);
      expect(s.path).toMatch(/^M[\d.,L-]+Z$/);
    }
  });

  it("resolves ?sel= by geo id or USPS code and ignores junk", () => {
    expect(resolveSelection("STATE:06")?.code).toBe("CA");
    expect(resolveSelection("ca")?.code).toBe("CA");
    expect(resolveSelection("US")?.kind).toBe("federal");
    expect(resolveSelection("STATE:99")).toBeUndefined();
    expect(resolveSelection("x".repeat(100))).toBeUndefined();
    expect(resolveSelection(null)).toBeUndefined();
    expect(resolveSelection("<script>alert(1)</script>")).toBeUndefined();
    expect(resolveSelection("javascript:alert(1)")).toBeUndefined();
  });
});
