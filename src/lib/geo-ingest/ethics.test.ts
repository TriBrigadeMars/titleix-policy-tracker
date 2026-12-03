import { describe, expect, it } from "vitest";
import {
  applyObservationGuardrails,
  assertObservationInvariant,
  assertRankable,
  DEFAULT_NIBRS_COVERAGE_FLOOR,
  enforceMetricGuardrails,
  isIncidentLikeMetric,
  mapSentinel,
  validateCoverageFloor,
} from "./ethics";
import type { GeoMetricManifest } from "./types";

function metric(patch: Partial<GeoMetricManifest> = {}): GeoMetricManifest {
  return {
    code: "m",
    label: "M",
    unit: null,
    measureType: "SURVEY_PREVALENCE",
    higherIsWorse: true,
    interpretation: null,
    description: null,
    isDefault: false,
    sourceColumn: null,
    ...patch,
  };
}

describe("metric guardrails", () => {
  it("forces higherIsWorse = null and blocks ranking for REPORTED_INCIDENT", () => {
    const r = enforceMetricGuardrails(
      metric({ measureType: "REPORTED_INCIDENT", higherIsWorse: true }),
      "any-dataset"
    );
    expect(r.overridden).toBe(true);
    expect(r.metric.higherIsWorse).toBeNull();
    expect(r.metric.blockedFromCompositeRanking).toBe(true);
    expect(r.metric.blockedFromBivariateRisk).toBe(true);
  });

  it.each(["clery-ipeds", "fbi-cde", "crdc-lea"])(
    "treats every metric from %s as incident-like",
    (slug) => {
      const r = enforceMetricGuardrails(metric({ measureType: "ADMIN_COUNT", higherIsWorse: false }), slug);
      expect(r.metric.higherIsWorse).toBeNull();
      expect(r.metric.blockedFromCompositeRanking).toBe(true);
      expect(() => assertRankable(r.metric, slug)).toThrow(/composite rankings/);
    }
  );

  it("leaves survey and composite metrics directional and rankable", () => {
    const r = enforceMetricGuardrails(metric({ measureType: "COMPOSITE_INDEX" }), "svi-2022");
    expect(r.overridden).toBe(false);
    expect(r.metric.higherIsWorse).toBe(true);
    expect(r.metric.blockedFromCompositeRanking).toBe(false);
    expect(r.metric.blockedFromBivariateRisk).toBe(false);
    expect(() => assertRankable(r.metric, "svi-2022")).not.toThrow();
    expect(isIncidentLikeMetric({ measureType: "SURVEY_PREVALENCE" })).toBe(false);
  });

  it("does not report an override when the incident metric is already null", () => {
    const r = enforceMetricGuardrails(metric({ measureType: "REPORTED_INCIDENT", higherIsWorse: null }), "x");
    expect(r.overridden).toBe(false);
  });
});

describe("mapSentinel", () => {
  it.each([
    [-999, null, "NOT_REPORTED"],
    ["-999", null, "NOT_REPORTED"],
    ["-999.0", null, "NOT_REPORTED"],
    ["--", null, "UNSTABLE"],
    [" -- ", null, "UNSTABLE"],
    ["PH", null, "PH"],
    ["gq", null, "GQ"],
    ["", null, "NOT_REPORTED"],
    [null, null, "NOT_REPORTED"],
    [undefined, null, "NOT_REPORTED"],
    ["n/a", null, "NOT_REPORTED"],
    [Number.NaN, null, "NOT_REPORTED"],
    [Number.POSITIVE_INFINITY, null, "NOT_REPORTED"],
    [Number.NEGATIVE_INFINITY, null, "NOT_REPORTED"],
    ["Infinity", null, "NOT_REPORTED"],
    ["1e999", null, "NOT_REPORTED"],
    ["0", 0, "NONE"],
    [0, 0, "NONE"],
    ["12.5", 12.5, "NONE"],
    ["12.5%", 12.5, "NONE"],
    ["1,234", 1234, "NONE"],
    ["-3.2", -3.2, "NONE"],
    [0.8731, 0.8731, "NONE"],
  ] as const)("maps %j → value %j, %s", (raw, value, suppression) => {
    expect(mapSentinel(raw)).toEqual({ value, suppression });
  });

  it("supports caller-defined sentinels", () => {
    expect(mapSentinel("*", { "*": "SMALL_CELL" })).toEqual({ value: null, suppression: "SMALL_CELL" });
  });
});

describe("observation guardrails", () => {
  const obs = { metricCode: "m", geoUnitId: "STATE:06" };

  it("never stores 0 (or any value) for a suppressed observation", () => {
    for (const s of ["SMALL_CELL", "UNSTABLE", "NOT_REPORTED", "PH", "GQ", "SUPPRESSED", "LOW_COVERAGE"] as const) {
      const r = applyObservationGuardrails({ ...obs, value: 0, ciLow: 0, ciHigh: 1, numerator: 0, denominator: 9, suppression: s });
      expect(r.observation.value, s).toBeNull();
      expect(r.observation.ciLow).toBeNull();
      expect(r.observation.ciHigh).toBeNull();
      expect(r.observation.numerator).toBeNull();
      expect(r.observation.denominator).toBeNull();
      expect(r.valueNulled).toBe(true);
    }
  });

  it("marks a missing value with no reason as NOT_REPORTED", () => {
    const r = applyObservationGuardrails({ ...obs, value: null });
    expect(r.observation.suppression).toBe("NOT_REPORTED");
    expect(r.observation.value).toBeNull();
    const nan = applyObservationGuardrails({ ...obs, value: Number.NaN });
    expect(nan.observation.suppression).toBe("NOT_REPORTED");
    const inf = applyObservationGuardrails({
      ...obs,
      value: Number.POSITIVE_INFINITY,
      ciLow: Number.NEGATIVE_INFINITY,
      numerator: Number.NaN,
    });
    expect(inf.observation).toMatchObject({
      value: null,
      ciLow: null,
      numerator: null,
      suppression: "NOT_REPORTED",
    });
  });

  it("applies the default 80% coverage floor", () => {
    expect(DEFAULT_NIBRS_COVERAGE_FLOOR).toBe(0.8);
    const low = applyObservationGuardrails({ ...obs, value: 42, coverage: 0.79 });
    expect(low.lowCoverage).toBe(true);
    expect(low.observation).toMatchObject({ value: null, suppression: "LOW_COVERAGE", coverage: 0.79 });

    const at = applyObservationGuardrails({ ...obs, value: 42, coverage: 0.8 });
    expect(at.observation).toMatchObject({ value: 42, suppression: "NONE" });

    const unknown = applyObservationGuardrails({ ...obs, value: 42, coverage: null });
    expect(unknown.observation).toMatchObject({ value: 42, suppression: "NONE" });
  });

  it("honours a configured floor and validates it", () => {
    const r = applyObservationGuardrails({ ...obs, value: 5, coverage: 0.85 }, { coverageFloor: 0.9 });
    expect(r.observation.suppression).toBe("LOW_COVERAGE");
    const ok = applyObservationGuardrails({ ...obs, value: 5, coverage: 0.5 }, { coverageFloor: 0.5 });
    expect(ok.observation.value).toBe(5);
    expect(() => applyObservationGuardrails(obs as never, { coverageFloor: 1.5 })).toThrow(RangeError);
    expect(() => applyObservationGuardrails({ ...obs, value: 1, coverage: 1.2 })).toThrow(RangeError);
    expect(validateCoverageFloor(0)).toBe(0);
    expect(validateCoverageFloor(1)).toBe(1);
    expect(() => validateCoverageFloor(Number.NaN)).toThrow(RangeError);
    expect(() => validateCoverageFloor(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it("keeps an existing suppression reason over LOW_COVERAGE", () => {
    const r = applyObservationGuardrails({ ...obs, value: 3, coverage: 0.1, suppression: "SMALL_CELL" });
    expect(r.observation.suppression).toBe("SMALL_CELL");
    expect(r.lowCoverage).toBe(false);
  });

  it("passes through an unsuppressed observation unchanged", () => {
    const r = applyObservationGuardrails({
      ...obs, value: 31.2, ciLow: 28, ciHigh: 34.5, periodStart: 2016, periodEnd: 2017, footnote: "x",
    });
    expect(r.observation).toEqual({
      metricCode: "m", geoUnitId: "STATE:06", value: 31.2, ciLow: 28, ciHigh: 34.5,
      numerator: null, denominator: null, coverage: null, suppression: "NONE",
      periodStart: 2016, periodEnd: 2017, footnote: "x",
    });
    expect(r.valueNulled).toBe(false);
  });

  it("assertObservationInvariant rejects a suppressed row with a value", () => {
    expect(() => assertObservationInvariant({ value: 0, suppression: "SMALL_CELL" })).toThrow(/NULL/);
    expect(() =>
      assertObservationInvariant({ value: null, ciLow: 0, suppression: "SMALL_CELL" })
    ).toThrow(/NULL/);
    expect(() => assertObservationInvariant({ value: null, suppression: "SMALL_CELL" })).not.toThrow();
    expect(() => assertObservationInvariant({ value: 0, suppression: "NONE" })).not.toThrow();
    expect(() =>
      assertObservationInvariant({ value: Number.NaN, suppression: "NONE" })
    ).toThrow(/finite/);
    expect(() =>
      assertObservationInvariant({ value: Number.POSITIVE_INFINITY, suppression: "NONE" })
    ).toThrow(/finite/);
    expect(() =>
      assertObservationInvariant({ value: 1, suppression: "NONE", periodStart: 2023.5 })
    ).toThrow(/periodStart/);
    expect(() =>
      assertObservationInvariant({ value: 1, suppression: "NONE", periodEnd: 2022.5 })
    ).toThrow(/periodEnd/);
    expect(() =>
      assertObservationInvariant({ value: 1, suppression: "NONE", periodStart: 2024, periodEnd: 2023 })
    ).toThrow(/periodStart/);
    expect(() =>
      assertObservationInvariant({ value: 1, suppression: "NONE", periodStart: 2016, periodEnd: 2017 })
    ).not.toThrow();
  });
});
