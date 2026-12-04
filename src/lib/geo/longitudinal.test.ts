// Unit tests for the pure series builder plus a real PGlite integration test
// of getLongitudinalSeries. All data values are SYNTHETIC.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootstrapLocalPGlite, type LocalDatabaseHandle } from "@/lib/local-runtime/pglite-bootstrap";

const dbRef = vi.hoisted(() => ({ prisma: null as PrismaClient | null }));
vi.mock("@/lib/db", () => ({
  get prisma() {
    if (!dbRef.prisma) throw new Error("test prisma not ready");
    return dbRef.prisma;
  },
}));

import {
  MISSING_LABEL,
  NON_DIRECTIONAL_CAUTION,
  buildLongitudinalSeries,
  buildSegments,
  compareChronological,
  getLongitudinalSeries,
  type BuildSeriesInput,
  type ObservationRowInput,
  type ReleaseInput,
} from "./longitudinal";
import { REPORTED_INCIDENT_NOTICE, SUPPRESSION_LABELS } from "./queries";

function rel(id: string, vintage: string, extra: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    id,
    releaseLabel: vintage,
    vintage,
    releasedAt: new Date(`${vintage}-06-01T00:00:00Z`),
    frozenAt: null,
    isCurrent: false,
    ...extra,
  };
}

function ob(releaseId: string, p: Partial<ObservationRowInput> = {}): ObservationRowInput {
  return {
    releaseId,
    value: null,
    ciLow: null,
    ciHigh: null,
    coverage: null,
    suppression: "NONE",
    periodStart: null,
    periodEnd: null,
    footnote: null,
    ...p,
  };
}

function input(releases: ReleaseInput[], observations: ObservationRowInput[], extra: Partial<BuildSeriesInput> = {}): BuildSeriesInput {
  return {
    dataset: { id: "ds", slug: "ds", name: "DS", sourceAgency: "Agency", isCommunityMirror: false, provenanceNote: null },
    metric: {
      id: "m",
      code: "m",
      label: "Metric",
      unit: "%",
      measureType: "SURVEY_PREVALENCE",
      higherIsWorse: true,
      interpretation: null,
    },
    geo: { id: "STATE:08", name: "Colorado", scale: "STATE" },
    releases,
    observations,
    ...extra,
  };
}

describe("buildLongitudinalSeries", () => {
  it("orders releases chronologically regardless of input order", () => {
    const s = buildLongitudinalSeries(
      input(
        [rel("r22", "2022"), rel("r9", "2019"), rel("r24", "2024", { isCurrent: true }), rel("r10", "2010")],
        [ob("r22", { value: 3 }), ob("r9", { value: 2 }), ob("r24", { value: 4 }), ob("r10", { value: 1 })]
      )
    );
    expect(s.points.map((p) => p.vintage)).toEqual(["2010", "2019", "2022", "2024"]);
    expect(s.points.map((p) => p.value)).toEqual([1, 2, 3, 4]);
    expect(s.points.at(-1)?.isCurrent).toBe(true);
    expect(s.segments).toEqual([{ indices: [0, 1, 2, 3] }]);
    expect(s.gapIndices).toEqual([]);
  });

  it("breaks tie on vintage by releasedAt, then periodStart", () => {
    const a = { vintage: "2020", releasedAt: "2020-01-01T00:00:00.000Z", periodStart: 2019, releaseLabel: "b" };
    const b = { vintage: "2020", releasedAt: "2020-06-01T00:00:00.000Z", periodStart: 2018, releaseLabel: "a" };
    expect(compareChronological(a, b)).toBeLessThan(0);
    const c = { ...a, releasedAt: null, periodStart: 2017 };
    const d = { ...a, releasedAt: null, periodStart: 2018 };
    expect(compareChronological(c, d)).toBeLessThan(0);
    expect(compareChronological({ ...a, releasedAt: null }, a)).toBeGreaterThan(0);
  });

  it("sorts blank vintages last and compares mixed release-date formats by instant", () => {
    const dated = { vintage: "2020", releasedAt: "2020-01-01T00:00:00Z", periodStart: 2020, releaseLabel: "dated" };
    expect(compareChronological(dated, { ...dated, vintage: " ", releasedAt: "2019-01-01T00:00:00Z" })).toBeLessThan(0);

    const earlier = { ...dated, releasedAt: "2020-06-01T00:30:00+01:00" };
    const later = { ...dated, releasedAt: "2020-05-31T23:45:00.000Z" };
    expect(compareChronological(earlier, later)).toBeLessThan(0);
    expect(compareChronological(later, earlier)).toBeGreaterThan(0);
  });

  it("nulls suppressed values (never 0) and breaks segments at every suppressed year", () => {
    const s = buildLongitudinalSeries(
      input(
        ["2018", "2019", "2020", "2021", "2022"].map((v) => rel(`r${v}`, v)),
        [
          ob("r2018", { value: 5, ciLow: 4, ciHigh: 6 }),
          ob("r2019", { value: 6 }),
          ob("r2020", { value: 0, ciLow: 0, ciHigh: 1, suppression: "SMALL_CELL" }),
          ob("r2021", { value: 7 }),
          ob("r2022", { value: 8 }),
        ]
      )
    );
    const sup = s.points[2];
    expect(sup.value).toBeNull();
    expect(sup.ciLow).toBeNull();
    expect(sup.ciHigh).toBeNull();
    expect(sup.status).toBe("SUPPRESSED");
    expect(sup.suppression).toBe("SMALL_CELL");
    expect(sup.statusLabel).toBe(SUPPRESSION_LABELS.SMALL_CELL);
    expect(s.segments).toEqual([{ indices: [0, 1] }, { indices: [3, 4] }]);
    expect(s.gapIndices).toEqual([2]);
    // No segment ever contains a non-OK point.
    for (const seg of s.segments) for (const i of seg.indices) expect(s.points[i].status).toBe("OK");
  });

  it("treats releases without an observation, NOT_REPORTED and non-finite values as missing gaps", () => {
    const s = buildLongitudinalSeries(
      input(
        ["2019", "2020", "2021", "2022", "2023"].map((v) => rel(`r${v}`, v)),
        [
          ob("r2019", { value: 1 }),
          // r2020 has no observation at all
          ob("r2021", { value: 9, suppression: "NOT_REPORTED" }),
          ob("r2022", { value: Number.NaN }),
          ob("r2023", { value: 2 }),
        ]
      )
    );
    expect(s.points.map((p) => p.status)).toEqual(["OK", "MISSING", "MISSING", "MISSING", "OK"]);
    expect(s.points[1]).toMatchObject({ value: null, suppression: null, statusLabel: MISSING_LABEL });
    expect(s.points[2]).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(s.segments).toEqual([{ indices: [0] }, { indices: [4] }]);
    expect(s.gapIndices).toEqual([1, 2, 3]);
  });

  it("keeps a genuine zero as a plotted value", () => {
    const s = buildLongitudinalSeries(input([rel("a", "2020"), rel("b", "2021")], [ob("a", { value: 0 }), ob("b", { value: 1 })]));
    expect(s.points[0]).toMatchObject({ value: 0, status: "OK" });
    expect(s.segments).toEqual([{ indices: [0, 1] }]);
  });

  it("applies a coverage floor as LOW_COVERAGE suppression", () => {
    const s = buildLongitudinalSeries(
      input([rel("a", "2020"), rel("b", "2021")], [ob("a", { value: 3, coverage: 0.5 }), ob("b", { value: 4, coverage: 0.9 })], {
        minCoverage: 0.8,
      })
    );
    expect(s.points[0]).toMatchObject({ value: null, suppression: "LOW_COVERAGE", status: "SUPPRESSED", coverage: 0.5 });
    expect(s.points[1].value).toBe(4);
  });

  it("nulls each non-finite CI bound without discarding a finite value", () => {
    const s = buildLongitudinalSeries(
      input(
        [rel("a", "2020"), rel("b", "2021")],
        [
          ob("a", { value: 2, ciLow: Number.NaN, ciHigh: Number.POSITIVE_INFINITY }),
          ob("b", { value: 3, ciLow: 2, ciHigh: 4 }),
        ]
      )
    );
    expect(s.points[0]).toMatchObject({ value: 2, ciLow: null, ciHigh: null, status: "OK" });
    expect(s.points[1]).toMatchObject({ value: 3, ciLow: 2, ciHigh: 4, status: "OK" });
  });

  it("carries frozenAt markers per release", () => {
    const s = buildLongitudinalSeries(
      input(
        [rel("a", "2020", { frozenAt: new Date("2025-01-14T00:00:00Z") }), rel("b", "2021", { isCurrent: true })],
        [ob("a", { value: 1 }), ob("b", { value: 2 })]
      )
    );
    expect(s.points[0].frozenAt).toBe("2025-01-14T00:00:00.000Z");
    expect(s.points[0].frozenBadge).toBe("Frozen Jan 14, 2025");
    expect(s.points[1].frozenBadge).toBeNull();
    expect(s.hasFrozenRelease).toBe(true);
  });

  it("formats frozen badges on the UTC calendar day across source offsets", () => {
    const s = buildLongitudinalSeries(
      input(
        [rel("a", "2020", { frozenAt: new Date("2025-01-14T23:30:00-07:00") })],
        [ob("a", { value: 1 })]
      )
    );
    expect(s.points[0].frozenAt).toBe("2025-01-15T06:30:00.000Z");
    expect(s.points[0].frozenBadge).toBe("Frozen Jan 15, 2025");
  });

  it("flags REPORTED_INCIDENT metrics as non-directional with the notice", () => {
    const base = input([rel("a", "2020")], [ob("a", { value: 1 })]);
    const s = buildLongitudinalSeries({ ...base, metric: { ...base.metric, measureType: "REPORTED_INCIDENT", higherIsWorse: true } });
    expect(s.metric.higherIsWorse).toBeNull();
    expect(s.reportedIncidentNotice).toBe(REPORTED_INCIDENT_NOTICE);
    expect(s.directionCaution).toBe(NON_DIRECTIONAL_CAUTION);
  });

  it("adds the caution note whenever higherIsWorse is null", () => {
    const base = input([rel("a", "2020")], [ob("a", { value: 1 })]);
    expect(buildLongitudinalSeries(base).directionCaution).toBeNull();
    const s = buildLongitudinalSeries({ ...base, metric: { ...base.metric, higherIsWorse: null } });
    expect(s.directionCaution).toBe(NON_DIRECTIONAL_CAUTION);
    expect(s.reportedIncidentNotice).toBeNull();
  });

  it("buildSegments handles leading/trailing gaps and empty input", () => {
    expect(buildSegments([])).toEqual([]);
    expect(
      buildSegments([
        { status: "SUPPRESSED", value: null },
        { status: "OK", value: 1 },
        { status: "OK", value: 2 },
        { status: "MISSING", value: null },
      ])
    ).toEqual([{ indices: [1, 2] }]);
  });

  it.each(["SMALL_CELL", "UNSTABLE", "LOW_COVERAGE", "PH", "GQ", "SUPPRESSED"] as const)(
    "nulls value and CI for suppression=%s (never 0)",
    (reason) => {
      const s = buildLongitudinalSeries(
        input([rel("a", "2020")], [ob("a", { value: 0, ciLow: 0, ciHigh: 1, suppression: reason })])
      );
      expect(s.points[0]).toMatchObject({ value: null, ciLow: null, ciHigh: null, status: "SUPPRESSED", suppression: reason });
    }
  );

  it("leaves an all-suppressed series with no drawable segments", () => {
    const s = buildLongitudinalSeries(
      input(
        [rel("a", "2020"), rel("b", "2021")],
        [ob("a", { value: 1, suppression: "PH" }), ob("b", { value: 2, suppression: "GQ" })]
      )
    );
    expect(s.segments).toEqual([]);
    expect(s.points.every((p) => p.value === null && p.ciLow === null && p.ciHigh === null)).toBe(true);
  });
});

describe("getLongitudinalSeries on PGlite", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    dbRef.prisma = db.prisma;
    const p = db.prisma;
    await p.geoDataset.create({
      data: {
        id: "lt-ds",
        slug: "lt-slug",
        name: "Longitudinal synthetic",
        sourceAgency: "Synthetic Agency",
        sourceUrl: "https://example.test/",
        defaultScale: "STATE",
      },
    });
    await p.geoMetric.createMany({
      data: [
        { id: "lt-m", datasetId: "lt-ds", code: "rate", label: "Rate", unit: "%", measureType: "SURVEY_PREVALENCE", higherIsWorse: true },
        { id: "lt-inc", datasetId: "lt-ds", code: "incidents", label: "Incidents", measureType: "REPORTED_INCIDENT", higherIsWorse: true },
      ],
    });
    await p.geoUnit.createMany({
      data: [
        { id: "STATE:08", scale: "STATE", code: "08", name: "Colorado", vintage: "2022" },
        { id: "STATE:08:2010", scale: "STATE", code: "08", name: "Colorado (2010)", vintage: "2010" },
      ],
    });
    // Inserted out of order on purpose.
    await p.geoDatasetRelease.createMany({
      data: [
        { id: "lt-r23", datasetId: "lt-ds", releaseLabel: "2023 release", vintage: "2023", releasedAt: new Date("2024-01-01Z"), isCurrent: true },
        { id: "lt-r19", datasetId: "lt-ds", releaseLabel: "2019 release", vintage: "2019", releasedAt: new Date("2020-01-01Z"), isCurrent: false, frozenAt: new Date("2021-03-05Z") },
        { id: "lt-r21", datasetId: "lt-ds", releaseLabel: "2021 release", vintage: "2021", releasedAt: new Date("2022-01-01Z"), isCurrent: false },
        { id: "lt-r17", datasetId: "lt-ds", releaseLabel: "2017 release", vintage: "2017", releasedAt: new Date("2018-01-01Z"), isCurrent: false },
      ],
    });
    await p.geoObservation.createMany({
      data: [
        { releaseId: "lt-r17", metricId: "lt-m", geoUnitId: "STATE:08:2010", value: 10, coverage: 0.1 },
        { releaseId: "lt-r19", metricId: "lt-m", geoUnitId: "STATE:08", value: 12, ciLow: 11, ciHigh: 13 },
        // A second vintage for the same release must not override STATE:08.
        { releaseId: "lt-r19", metricId: "lt-m", geoUnitId: "STATE:08:2010", value: 99 },
        { releaseId: "lt-r21", metricId: "lt-m", geoUnitId: "STATE:08", value: 0, suppression: "SMALL_CELL" },
        { releaseId: "lt-r23", metricId: "lt-m", geoUnitId: "STATE:08", value: 15 },
        { releaseId: "lt-r21", metricId: "lt-inc", geoUnitId: "STATE:08", value: 40, coverage: 0.5 },
        { releaseId: "lt-r23", metricId: "lt-inc", geoUnitId: "STATE:08", value: 50, coverage: 0.95 },
      ],
    });
  }, 120_000);

  afterAll(async () => {
    dbRef.prisma = null;
    await db?.close();
  });

  it("returns every release in chronological order with gaps for suppressed years", async () => {
    const r = await getLongitudinalSeries({ datasetKey: "lt-slug", metricCode: "rate", geoid: "STATE:08" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = r.series;
    expect(s.points.map((p) => p.releaseId)).toEqual(["lt-r17", "lt-r19", "lt-r21", "lt-r23"]);
    // Older state vintage unit is included via the stable FIPS code.
    expect(s.points.map((p) => p.value)).toEqual([10, 12, null, 15]);
    expect(s.points[2]).toMatchObject({ suppression: "SMALL_CELL", status: "SUPPRESSED" });
    expect(s.segments).toEqual([{ indices: [0, 1] }, { indices: [3] }]);
    expect(s.points[1].frozenBadge).toBe("Frozen Mar 5, 2021");
    expect(s.points[3].isCurrent).toBe(true);
    expect(s.geo).toEqual({ id: "STATE:08", name: "Colorado", scale: "STATE" });
  });

  it("accepts the dataset id as a fallback key", async () => {
    const r = await getLongitudinalSeries({ datasetKey: "lt-ds", metricCode: "rate", geoid: "STATE:08" });
    expect(r.ok).toBe(true);
  });

  it("does not apply nibrsCoverageFloor to survey metrics", async () => {
    const r = await getLongitudinalSeries({
      datasetKey: "lt-slug",
      metricCode: "rate",
      geoid: "STATE:08",
      nibrsCoverageFloor: 0.99,
    });
    if (!r.ok) throw new Error("expected ok");
    expect(r.series.points.map((p) => p.value)).toEqual([10, 12, null, 15]);
    expect(r.series.metric.higherIsWorse).toBe(true);
    expect(r.series.reportedIncidentNotice).toBeNull();
  });

  it("applies the NIBRS floor only to REPORTED_INCIDENT metrics", async () => {
    const r = await getLongitudinalSeries({
      datasetKey: "lt-slug",
      metricCode: "incidents",
      geoid: "STATE:08",
      nibrsCoverageFloor: 0.8,
    });
    if (!r.ok) throw new Error("expected ok");
    expect(r.series.points.map((p) => p.value)).toEqual([null, null, null, 50]);
    expect(r.series.points[2].suppression).toBe("LOW_COVERAGE");
    expect(r.series.reportedIncidentNotice).toBe(REPORTED_INCIDENT_NOTICE);
    expect(r.series.metric.higherIsWorse).toBeNull();
  });

  it("reports which lookup failed", async () => {
    expect(await getLongitudinalSeries({ datasetKey: "nope", metricCode: "rate", geoid: "STATE:08" })).toEqual({ ok: false, reason: "dataset" });
    expect(await getLongitudinalSeries({ datasetKey: "lt-slug", metricCode: "nope", geoid: "STATE:08" })).toEqual({ ok: false, reason: "metric" });
    expect(await getLongitudinalSeries({ datasetKey: "lt-slug", metricCode: "rate", geoid: "STATE:99" })).toEqual({ ok: false, reason: "geo" });
  });
});
