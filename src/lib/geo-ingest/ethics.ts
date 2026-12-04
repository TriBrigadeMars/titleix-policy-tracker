/**
 * Code-enforced measure-type and suppression guardrails.
 *
 * - Reported-incident metrics (Clery, NIBRS, CRDC) never claim a direction:
 *   higher counts often mean stronger reporting infrastructure, not more harm.
 *   `higherIsWorse` is forced to null and the metric is blocked from composite
 *   rankings and bivariate "risk" maps.
 * - Any suppressed observation stores NULL (never 0) for its value and for
 *   every estimate that could reveal it (CIs, numerator, denominator).
 * - Observations below the NIBRS population-coverage floor are suppressed as
 *   LOW_COVERAGE.
 * - Upstream sentinels (-999, "--", PH, GQ) become explicit suppression codes.
 */
import type {
  GeoMetricManifest,
  GeoObservationInput,
  MeasureType,
  SuppressionReason,
} from "./types";

export const DEFAULT_NIBRS_COVERAGE_FLOOR = 0.8;

/**
 * Datasets whose counts are reports, whatever measure type a metric declares
 * (CRDC allegation counts are ADMIN_COUNT but share the same confound).
 */
export const INCIDENT_SOURCE_SLUGS: ReadonlySet<string> = new Set([
  "clery-ipeds",
  "fbi-cde",
  "crdc-lea",
  "eeoc-charges",
]);

export function isIncidentLikeMetric(
  metric: { measureType: MeasureType },
  datasetSlug?: string
): boolean {
  return (
    metric.measureType === "REPORTED_INCIDENT" ||
    (datasetSlug !== undefined && INCIDENT_SOURCE_SLUGS.has(datasetSlug))
  );
}

export interface GuardedMetric extends GeoMetricManifest {
  blockedFromCompositeRanking: boolean;
  blockedFromBivariateRisk: boolean;
}

export interface MetricGuardResult {
  metric: GuardedMetric;
  /** True when a non-null `higherIsWorse` was overridden to null. */
  overridden: boolean;
}

export function enforceMetricGuardrails(
  metric: GeoMetricManifest,
  datasetSlug: string
): MetricGuardResult {
  const incident = isIncidentLikeMetric(metric, datasetSlug);
  const overridden = incident && metric.higherIsWorse !== null;
  return {
    metric: {
      ...metric,
      higherIsWorse: incident ? null : metric.higherIsWorse,
      blockedFromCompositeRanking: incident,
      blockedFromBivariateRisk: incident,
    },
    overridden,
  };
}

/** Throws unless `metric` may feed a composite ranking. */
export function assertRankable(
  metric: { code: string; measureType: MeasureType },
  datasetSlug: string
): void {
  if (isIncidentLikeMetric(metric, datasetSlug)) {
    throw new Error(
      `Metric "${datasetSlug}:${metric.code}" is a reported-incident measure and cannot be used in composite rankings or bivariate risk maps`
    );
  }
}

// ---------------------------------------------------------------------------
// Sentinels
// ---------------------------------------------------------------------------

export interface SentinelResult {
  value: number | null;
  suppression: SuppressionReason;
}

const STRING_SENTINELS: Readonly<Record<string, SuppressionReason>> = {
  "--": "UNSTABLE", // NISVS: estimate too unstable to report
  PH: "PH", // ADI: suppressed for low population / housing
  GQ: "GQ", // ADI: group-quarters dominated
};

/**
 * Map one raw upstream cell to a value and suppression code.
 * `-999` (SVI) → NOT_REPORTED, `--` (NISVS) → UNSTABLE, `PH`/`GQ` → PH/GQ,
 * blank / non-numeric → NOT_REPORTED. Suppressed results always carry
 * `value: null`.
 */
export function mapSentinel(
  raw: string | number | null | undefined,
  extra: Readonly<Record<string, SuppressionReason>> = {}
): SentinelResult {
  if (raw === null || raw === undefined) return { value: null, suppression: "NOT_REPORTED" };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw === -999) {
      return { value: null, suppression: "NOT_REPORTED" };
    }
    return { value: raw, suppression: "NONE" };
  }
  const s = raw.trim();
  if (Object.hasOwn(extra, s)) return { value: null, suppression: extra[s] };
  const upper = s.toUpperCase();
  if (Object.hasOwn(STRING_SENTINELS, s)) return { value: null, suppression: STRING_SENTINELS[s] };
  if (Object.hasOwn(STRING_SENTINELS, upper)) return { value: null, suppression: STRING_SENTINELS[upper] };
  if (s === "") return { value: null, suppression: "NOT_REPORTED" };
  const cleaned = s.replace(/,/g, "").replace(/%$/, "");
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(cleaned)) {
    return { value: null, suppression: "NOT_REPORTED" };
  }
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n === -999) return { value: null, suppression: "NOT_REPORTED" };
  return { value: n, suppression: "NONE" };
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

export interface ObservationGuardOptions {
  /** Minimum 0–1 population coverage; default 0.8. */
  coverageFloor?: number;
}

export type NormalizedObservation = Required<
  Pick<
    GeoObservationInput,
    | "metricCode"
    | "geoUnitId"
    | "value"
    | "ciLow"
    | "ciHigh"
    | "numerator"
    | "denominator"
    | "coverage"
    | "suppression"
    | "periodStart"
    | "periodEnd"
    | "footnote"
  >
>;

export interface ObservationGuardResult {
  observation: NormalizedObservation;
  /** A non-null value was nulled because the row is suppressed. */
  valueNulled: boolean;
  /** The coverage floor triggered LOW_COVERAGE. */
  lowCoverage: boolean;
}

export function finiteOrNull(n: number | null | undefined): number | null {
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

export function validateCoverageFloor(floor: number): number {
  if (!Number.isFinite(floor) || floor < 0 || floor > 1) {
    throw new RangeError(`coverageFloor must be between 0 and 1 (got ${floor})`);
  }
  return floor;
}

export function applyObservationGuardrails(
  input: GeoObservationInput,
  options: ObservationGuardOptions = {}
): ObservationGuardResult {
  const floor = validateCoverageFloor(options.coverageFloor ?? DEFAULT_NIBRS_COVERAGE_FLOOR);
  const coverage = finiteOrNull(input.coverage);
  if (coverage !== null && (coverage < 0 || coverage > 1)) {
    throw new RangeError(
      `coverage for ${input.metricCode}@${input.geoUnitId} must be between 0 and 1 (got ${coverage})`
    );
  }

  let suppression: SuppressionReason = input.suppression ?? "NONE";
  let value = finiteOrNull(input.value);
  let lowCoverage = false;

  if (suppression === "NONE" && coverage !== null && coverage < floor) {
    suppression = "LOW_COVERAGE";
    lowCoverage = true;
  }
  // A missing value with no stated reason is "not reported", never zero.
  if (suppression === "NONE" && value === null) suppression = "NOT_REPORTED";

  const suppressed = suppression !== "NONE";
  const valueNulled = suppressed && value !== null;
  if (suppressed) value = null;

  return {
    observation: {
      metricCode: input.metricCode,
      geoUnitId: input.geoUnitId,
      value,
      ciLow: suppressed ? null : finiteOrNull(input.ciLow),
      ciHigh: suppressed ? null : finiteOrNull(input.ciHigh),
      numerator: suppressed ? null : finiteOrNull(input.numerator),
      denominator: suppressed ? null : finiteOrNull(input.denominator),
      coverage,
      suppression,
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
      footnote: input.footnote ?? null,
    },
    valueNulled,
    lowCoverage,
  };
}

function assertFiniteOrNull(n: number | null | undefined, label: string): void {
  if (n === null || n === undefined) return;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number or null`);
  }
}

/** Final invariant check run just before rows are written. */
export function assertObservationInvariant(o: {
  value: number | null;
  ciLow?: number | null;
  ciHigh?: number | null;
  numerator?: number | null;
  denominator?: number | null;
  suppression: SuppressionReason;
  periodStart?: number | null;
  periodEnd?: number | null;
}): void {
  assertFiniteOrNull(o.value, "value");
  assertFiniteOrNull(o.ciLow, "ciLow");
  assertFiniteOrNull(o.ciHigh, "ciHigh");
  assertFiniteOrNull(o.numerator, "numerator");
  assertFiniteOrNull(o.denominator, "denominator");
  // Periods are bound as integer[]: a non-integer would only surface as an
  // opaque Postgres cast error inside a chunk.
  for (const [label, period] of [
    ["periodStart", o.periodStart],
    ["periodEnd", o.periodEnd],
  ] as const) {
    if (period !== null && period !== undefined && !Number.isInteger(period)) {
      throw new Error(`${label} must be an integer or null (got ${period})`);
    }
  }
  if (o.periodStart != null && o.periodEnd != null && o.periodStart > o.periodEnd) {
    throw new Error(`periodStart must not be after periodEnd (got ${o.periodStart} > ${o.periodEnd})`);
  }
  if (o.suppression !== "NONE") {
    if (
      o.value !== null ||
      (o.ciLow ?? null) !== null ||
      (o.ciHigh ?? null) !== null ||
      (o.numerator ?? null) !== null ||
      (o.denominator ?? null) !== null
    ) {
      throw new Error(`Suppressed observation (${o.suppression}) must have a NULL value`);
    }
  }
}
