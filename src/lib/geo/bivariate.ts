/**
 * Bivariate policy-vs.-inequity engine, multi-scale drill-down and geo export.
 *
 * Blueprint Track 2.3. Three concerns live here because Next.js route files
 * may only export handlers:
 *
 *   1. Bivariate 3×3 classification. X is the coded legal protection
 *      (`PolicyCoding.score` → ordinal class `A`/`B`/`C`; never raw bill
 *      volume). Y is the `percent_rank()` tertile (`1`/`2`/`3`) of a
 *      `SURVEY_PREVALENCE` or `COMPOSITE_INDEX` metric. Cells are `A1`–`C3`.
 *   2. Nation-vs.-State baseline: percentile ranks computed nationwide, or
 *      partitioned by state (`PARTITION BY state_code`), with the same
 *      semantics as Postgres `percent_rank()`.
 *   3. Drill-down (child `GeoUnit`s inside one state) and GeoJSON / CSV export.
 *
 * Ethics guardrails enforced in code, not just in copy:
 *   - `REPORTED_INCIDENT` metrics (Clery, NIBRS, CRDC incident counts …) are
 *     refused for bivariate pairing: reported counts track reporting
 *     infrastructure, so pairing them with policy would manufacture a "risk"
 *     ranking the data cannot support.
 *   - Suppressed observations (`suppression !== "NONE"`) never expose a
 *     numeric value, percentile, tertile or class — not in JSON, not in exports.
 */
import { prisma } from "@/lib/db";
import {
  SUPPRESSION_LABELS,
  NO_DATA_LABEL,
  REPORTED_INCIDENT_NOTICE,
  binObservation,
  classRangeLabels,
  computeClassBreaks,
  frozenBadgeLabel,
  isReportedIncident,
  type BinOptions,
  type GeoBin,
  type GeoReleaseInfo,
  type GeoStateSummary,
} from "@/lib/geo/queries";
import { US_STATE_RECORDS } from "@/lib/geo/us-states-svg";
import type { GeoScale, MeasureType, SuppressionReason } from "@prisma/client";

// ── Vocabulary ──────────────────────────────────────────────────────────

export const POLICY_CLASSES = ["A", "B", "C"] as const;
export type PolicyClass = (typeof POLICY_CLASSES)[number];

export const TERTILES = [1, 2, 3] as const;
export type Tertile = (typeof TERTILES)[number];

export type BivariateCode = `${PolicyClass}${Tertile}`;

/** All nine codes, column-major (`A1, A2, A3, B1, …`), matching `MapPalette.bivariate[x][y]`. */
export const BIVARIATE_CODES: readonly BivariateCode[] = POLICY_CLASSES.flatMap((x) =>
  TERTILES.map((y) => `${x}${y}` as BivariateCode)
);

export const BASELINES = ["nation", "state"] as const;
export type Baseline = (typeof BASELINES)[number];

/** Measure types allowed on the bivariate Y axis. */
export const BIVARIATE_MEASURE_TYPES: readonly MeasureType[] = ["SURVEY_PREVALENCE", "COMPOSITE_INDEX"];

/** Sub-state scales the drill-down serves. */
export const DRILLDOWN_SCALES = ["COUNTY", "PLACE", "LEA", "TRACT", "ZCTA", "CAMPUS", "HPSA"] as const;
export type DrilldownScale = (typeof DRILLDOWN_SCALES)[number];

/** Scales the bivariate explorer accepts (state overview + drill-down scales). */
export const BIVARIATE_SCALES = ["STATE", ...DRILLDOWN_SCALES] as const;
export type BivariateScale = (typeof BIVARIATE_SCALES)[number];

export const POLICY_CLASS_LABELS: Record<PolicyClass, string> = {
  A: "Low / no coded protection",
  B: "Partial coded protection",
  C: "Strong coded protection",
};

export const TERTILE_LABELS: Record<Tertile, string> = {
  1: "Lower third",
  2: "Middle third",
  3: "Upper third",
};

export const NOT_CODED_LABEL = "Not coded";

/**
 * Hard cap on child units returned by one drill-down (tracts in the largest
 * states run to ~9,000). Callers see `truncated: true` past it.
 */
export const DRILLDOWN_UNIT_CAP = 10_000;

// ── Ethics guardrail ────────────────────────────────────────────────────

export type BivariateRefusalCode = "REPORTED_INCIDENT" | "REPORTED_INCIDENT_SOURCE" | "UNSUPPORTED_MEASURE";

export class BivariateEligibilityError extends Error {
  readonly code: BivariateRefusalCode;
  constructor(code: BivariateRefusalCode, message: string) {
    super(message);
    this.name = "BivariateEligibilityError";
    this.code = code;
  }
}

export const BIVARIATE_REPORTED_INCIDENT_REFUSAL =
  "Reported-incident metrics (for example Clery, NIBRS or CRDC incident counts) cannot be paired with policy coding. Reported counts reflect reporting infrastructure, not where people are least safe, so a bivariate \"risk\" view would be misleading.";

/** Incident-reporting systems whose data must never feed a bivariate pairing, whatever its tagged measure type. */
const REPORTED_INCIDENT_SOURCE_PATTERN = /\b(clery|nibrs|crdc|ucr|fbi[\s_-]*cde)\b/i;

/**
 * Throws `BivariateEligibilityError` unless the metric may sit on the
 * bivariate Y axis. `REPORTED_INCIDENT` is always refused; so is any metric
 * from a known incident-reporting system (belt and braces against a
 * mis-tagged ingest), and any measure type other than survey prevalence or a
 * composite index.
 */
export function assertBivariateEligible(metric: {
  measureType: MeasureType;
  datasetSlug?: string | null;
  datasetName?: string | null;
  metricCode?: string | null;
}): void {
  if (isReportedIncident(metric.measureType)) {
    throw new BivariateEligibilityError("REPORTED_INCIDENT", BIVARIATE_REPORTED_INCIDENT_REFUSAL);
  }
  const provenance = [metric.datasetSlug, metric.datasetName, metric.metricCode].filter(Boolean).join(" ");
  if (REPORTED_INCIDENT_SOURCE_PATTERN.test(provenance.replace(/[_-]/g, " "))) {
    throw new BivariateEligibilityError("REPORTED_INCIDENT_SOURCE", BIVARIATE_REPORTED_INCIDENT_REFUSAL);
  }
  if (!BIVARIATE_MEASURE_TYPES.includes(metric.measureType)) {
    throw new BivariateEligibilityError(
      "UNSUPPORTED_MEASURE",
      "Only survey-prevalence or composite-index metrics can be paired with policy coding."
    );
  }
}

export function isBivariateEligible(metric: Parameters<typeof assertBivariateEligible>[0]): boolean {
  try {
    assertBivariateEligible(metric);
    return true;
  } catch {
    return false;
  }
}

// ── Pure classification ────────────────────────────────────────────────

/**
 * `PolicyCoding.score` → ordinal class. Convention (editor coding guide):
 * `≤ 0` none/restrictive → `A`, `1` partial → `B`, `≥ 2` protective → `C`.
 * Non-finite or missing scores are "Not coded" (null), never class `A`.
 */
export function policyClassForScore(score: number | null | undefined): PolicyClass | null {
  if (score === null || score === undefined || !Number.isFinite(score)) return null;
  if (score <= 0) return "A";
  if (score < 2) return "B";
  return "C";
}

/**
 * Postgres `percent_rank()`: `(rank - 1) / (n - 1)` where `rank` is the
 * 1-based position of the first equal value (ties share a rank); a single
 * row ranks 0. Returns ranks in input order. Non-finite inputs get null and
 * are excluded from `n`.
 */
export function percentRank(values: readonly (number | null)[]): (number | null)[] {
  const finite = values
    .map((v, i) => ({ v, i }))
    .filter((e): e is { v: number; i: number } => e.v !== null && Number.isFinite(e.v))
    .sort((a, b) => a.v - b.v);
  const out: (number | null)[] = values.map(() => null);
  const n = finite.length;
  let rank = 1;
  for (let k = 0; k < n; k++) {
    if (k > 0 && finite[k].v !== finite[k - 1].v) rank = k + 1;
    out[finite[k].i] = n <= 1 ? 0 : (rank - 1) / (n - 1);
  }
  return out;
}

/**
 * `percent_rank() OVER (PARTITION BY key)`. `partitionOf` returning the same
 * value for every item is the nationwide baseline.
 */
export function partitionedPercentRank<T>(
  items: readonly T[],
  valueOf: (item: T) => number | null,
  partitionOf: (item: T) => string
): (number | null)[] {
  const groups = new Map<string, number[]>();
  items.forEach((item, i) => {
    const key = partitionOf(item);
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  });
  const out: (number | null)[] = items.map(() => null);
  for (const idx of groups.values()) {
    const ranks = percentRank(idx.map((i) => valueOf(items[i])));
    idx.forEach((i, k) => (out[i] = ranks[k]));
  }
  return out;
}

/** Percentile rank (0–1) → tertile: `< 1/3` → 1, `< 2/3` → 2, else 3. */
export function tertileForPercentRank(pr: number | null): Tertile | null {
  if (pr === null || !Number.isFinite(pr)) return null;
  if (pr < 1 / 3) return 1;
  if (pr < 2 / 3) return 2;
  return 3;
}

export function bivariateCode(x: PolicyClass | null, y: Tertile | null): BivariateCode | null {
  return x && y ? (`${x}${y}` as BivariateCode) : null;
}

/** `[xIndex, yIndex]` into `MapPalette.bivariate`. */
export function bivariateIndex(code: BivariateCode): [number, number] {
  return [POLICY_CLASSES.indexOf(code[0] as PolicyClass), Number(code[1]) - 1];
}

export function suppressionLabel(reason: SuppressionReason): string | null {
  return reason === "NONE" ? null : SUPPRESSION_LABELS[reason];
}

/**
 * With a state baseline, a STATE-scale view has one unit per partition
 * (every rank would be 0), so it falls back to the nationwide baseline.
 */
export function effectiveBaseline(baseline: Baseline, scale: GeoScale | BivariateScale): Baseline {
  return baseline === "state" && scale === "STATE" ? "nation" : baseline;
}

export const STATE_BASELINE_FALLBACK_NOTE =
  "A within-state baseline needs sub-state units; state-level values are ranked nationwide.";

// ── Bivariate builder ──────────────────────────────────────────────────

export type BivariateStatus = "OK" | "SUPPRESSED" | "NO_DATA" | "NOT_CODED";

export interface BivariateUnitInput {
  geoId: string;
  code: string;
  name: string;
  /** FIPS state code of the unit (the unit's own code at STATE scale). */
  stateFips: string | null;
  lat: number | null;
  lon: number | null;
  value: number | null;
  suppression: SuppressionReason;
  footnote: string | null;
  policyScore: number | null;
  policyLabel: string | null;
}

export interface BivariateCell {
  geoId: string;
  code: string;
  name: string;
  stateFips: string | null;
  lat: number | null;
  lon: number | null;
  status: BivariateStatus;
  policyClass: PolicyClass | null;
  policyScore: number | null;
  policyLabel: string;
  /** Null whenever suppressed or missing. */
  value: number | null;
  percentRank: number | null;
  tertile: Tertile | null;
  bivariateCode: BivariateCode | null;
  suppression: Exclude<SuppressionReason, "NONE"> | null;
  suppressionLabel: string | null;
  footnote: string | null;
}

export interface BivariateGridCell {
  code: BivariateCode;
  policyClass: PolicyClass;
  tertile: Tertile;
  label: string;
  count: number;
  geoIds: string[];
}

export interface BivariateScatterPoint {
  geoId: string;
  code: string;
  name: string;
  policyClass: PolicyClass;
  /** 0–1 percentile on the chosen baseline (Y position). */
  percentRank: number;
  tertile: Tertile;
  value: number;
  bivariateCode: BivariateCode;
}

export interface BivariateResult {
  scale: BivariateScale;
  baseline: Baseline;
  baselineApplied: Baseline;
  notes: string[];
  grid: BivariateGridCell[];
  cells: BivariateCell[];
  points: BivariateScatterPoint[];
  counts: Record<BivariateStatus, number>;
}

/** Pure: classify units into the 3×3 grid. Throws for ineligible metrics. */
export function buildBivariate(input: {
  metric: Parameters<typeof assertBivariateEligible>[0];
  scale: BivariateScale;
  baseline: Baseline;
  units: readonly BivariateUnitInput[];
}): BivariateResult {
  assertBivariateEligible(input.metric);
  const baselineApplied = effectiveBaseline(input.baseline, input.scale);
  const notes: string[] = [];
  if (baselineApplied !== input.baseline) notes.push(STATE_BASELINE_FALLBACK_NOTE);

  // Only exposable (unsuppressed, finite) values participate in the ranking.
  const rankable = (u: BivariateUnitInput) =>
    u.suppression === "NONE" && u.value !== null && Number.isFinite(u.value) ? u.value : null;
  const ranks = partitionedPercentRank(
    input.units,
    rankable,
    (u) => (baselineApplied === "state" ? (u.stateFips ?? "?") : "US")
  );

  // Degenerate ranking populations: with a single distinct value every unit
  // ranks 0 (tertile 1), and with two distinct values nothing can reach the
  // middle tertile. The math is still Postgres `percent_rank()`, but the
  // "lower third" claim would mislead, so say it out loud instead.
  const distinctRanked = new Set(
    input.units.map(rankable).filter((v): v is number => v !== null)
  ).size;
  if (distinctRanked === 1) {
    notes.push(
      "All unsuppressed observations share one value, so every ranked unit falls in the same tertile."
    );
  } else if (distinctRanked === 2) {
    notes.push(
      "Only two distinct unsuppressed values exist, so no unit can fall in the middle tertile."
    );
  }

  const cells: BivariateCell[] = input.units.map((u, i) => {
    const policyClass = policyClassForScore(u.policyScore);
    const policyLabel = policyClass ? (u.policyLabel ?? POLICY_CLASS_LABELS[policyClass]) : NOT_CODED_LABEL;
    const base = {
      geoId: u.geoId,
      code: u.code,
      name: u.name,
      stateFips: u.stateFips,
      lat: u.lat,
      lon: u.lon,
      policyClass,
      policyScore: policyClass ? u.policyScore : null,
      policyLabel,
      footnote: u.footnote,
    };
    if (u.suppression !== "NONE") {
      return {
        ...base,
        status: u.suppression === "NOT_REPORTED" ? "NO_DATA" : "SUPPRESSED",
        value: null,
        percentRank: null,
        tertile: null,
        bivariateCode: null,
        suppression: u.suppression,
        suppressionLabel: SUPPRESSION_LABELS[u.suppression],
      };
    }
    const pr = ranks[i];
    if (pr === null) {
      return {
        ...base,
        status: "NO_DATA",
        value: null,
        percentRank: null,
        tertile: null,
        bivariateCode: null,
        suppression: null,
        suppressionLabel: null,
      };
    }
    const tertile = tertileForPercentRank(pr);
    return {
      ...base,
      status: policyClass ? "OK" : "NOT_CODED",
      value: u.value,
      percentRank: pr,
      tertile,
      bivariateCode: bivariateCode(policyClass, tertile),
      suppression: null,
      suppressionLabel: null,
    };
  });

  const grid: BivariateGridCell[] = BIVARIATE_CODES.map((code) => {
    const [xi, yi] = bivariateIndex(code);
    const members = cells.filter((c) => c.bivariateCode === code);
    return {
      code,
      policyClass: POLICY_CLASSES[xi],
      tertile: TERTILES[yi],
      label: `${code}: ${POLICY_CLASS_LABELS[POLICY_CLASSES[xi]]}, ${TERTILE_LABELS[TERTILES[yi]].toLowerCase()} of the metric`,
      count: members.length,
      geoIds: members.map((c) => c.geoId),
    };
  });

  const points: BivariateScatterPoint[] = cells
    .filter((c) => c.bivariateCode !== null)
    .map((c) => ({
      geoId: c.geoId,
      code: c.code,
      name: c.name,
      policyClass: c.policyClass!,
      percentRank: c.percentRank!,
      tertile: c.tertile!,
      value: c.value!,
      bivariateCode: c.bivariateCode!,
    }));

  const counts: Record<BivariateStatus, number> = { OK: 0, SUPPRESSED: 0, NO_DATA: 0, NOT_CODED: 0 };
  for (const c of cells) counts[c.status]++;

  return { scale: input.scale, baseline: input.baseline, baselineApplied, notes, grid, cells, points, counts };
}

// ── State identifiers ──────────────────────────────────────────────────

export interface StateRef {
  usps: string;
  fips: string;
  name: string;
}

const STATE_BY_USPS = new Map(
  US_STATE_RECORDS.filter((r) => r.fips).map((r) => [r.code, { usps: r.code, fips: r.fips!, name: r.name }])
);
const STATE_BY_FIPS = new Map([...STATE_BY_USPS.values()].map((s) => [s.fips, s]));

/** Accepts a 2-letter USPS code (`CA`), 2-digit FIPS (`06`) or `STATE:06`. */
export function resolveStateParam(value: string | null | undefined): StateRef | null {
  if (!value) return null;
  const v = value.trim().toUpperCase().replace(/^STATE:/, "");
  if (/^[A-Z]{2}$/.test(v)) return STATE_BY_USPS.get(v) ?? null;
  if (/^\d{1,2}$/.test(v)) return STATE_BY_FIPS.get(v.padStart(2, "0")) ?? null;
  return null;
}

export function stateByFips(fips: string | null | undefined): StateRef | null {
  return fips ? (STATE_BY_FIPS.get(fips) ?? null) : null;
}

// ── Shared DTOs ────────────────────────────────────────────────────────

export interface GeoProvenance {
  dataset: GeoStateSummary["dataset"] & { slug: string; license: string | null };
  metric: GeoStateSummary["metric"];
  release: GeoReleaseInfo;
  frozenBadge: string | null;
}

export interface PolicyCodingDto {
  jurisdictionCode: string;
  pillarId: string;
  domain: string;
  score: number;
  label: string;
  rationale: string | null;
  policyClass: PolicyClass | null;
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

const currentReleaseArgs = {
  where: { isCurrent: true },
  orderBy: [{ releasedAt: "desc" as const }, { createdAt: "desc" as const }],
  take: 1,
};

interface LoadedMetric {
  provenance: GeoProvenance;
  datasetId: string;
  releaseId: string;
}

/** Metric + dataset + (requested or current) release, or null. */
async function loadMetric(metricId: string, releaseId?: string | null): Promise<LoadedMetric | null> {
  const metric = await prisma.geoMetric.findUnique({
    where: { id: metricId },
    include: { dataset: { include: { releases: currentReleaseArgs } } },
  });
  if (!metric) return null;
  let release: (typeof metric.dataset.releases)[number] | null = metric.dataset.releases[0] ?? null;
  if (releaseId) {
    release = await prisma.geoDatasetRelease.findFirst({ where: { id: releaseId, datasetId: metric.datasetId } });
  }
  if (!release) return null;
  const reported = isReportedIncident(metric.measureType);
  return {
    datasetId: metric.datasetId,
    releaseId: release.id,
    provenance: {
      dataset: {
        id: metric.dataset.id,
        slug: metric.dataset.slug,
        name: metric.dataset.name,
        sourceAgency: metric.dataset.sourceAgency,
        sourceUrl: metric.dataset.sourceUrl,
        license: metric.dataset.license,
        isCommunityMirror: metric.dataset.isCommunityMirror,
        provenanceNote: metric.dataset.provenanceNote,
      },
      metric: {
        id: metric.id,
        code: metric.code,
        label: metric.label,
        unit: metric.unit,
        measureType: metric.measureType,
        higherIsWorse: reported ? null : metric.higherIsWorse,
        interpretation: metric.interpretation,
      },
      release: {
        id: release.id,
        releaseLabel: release.releaseLabel,
        vintage: release.vintage,
        releasedAt: iso(release.releasedAt),
        frozenAt: iso(release.frozenAt),
        sourceUrl: release.sourceUrl,
      },
      frozenBadge: frozenBadgeLabel(release.frozenAt),
    },
  };
}

/** State-level policy codings for one pillar (optionally one domain), keyed by FIPS. */
async function loadStateCodings(pillarId: string, domain?: string | null): Promise<PolicyCodingDto[]> {
  const rows = await prisma.policyCoding.findMany({
    where: { pillarId, ...(domain ? { domain } : {}), jurisdiction: { level: "STATE" } },
    select: {
      pillarId: true,
      domain: true,
      score: true,
      label: true,
      rationale: true,
      jurisdiction: { select: { code: true } },
    },
    orderBy: [{ domain: "asc" }],
  });
  return rows.map((r) => ({
    jurisdictionCode: r.jurisdiction.code,
    pillarId: r.pillarId,
    domain: r.domain,
    score: r.score,
    label: r.label,
    rationale: r.rationale,
    policyClass: policyClassForScore(r.score),
  }));
}

// ── Bivariate loader ───────────────────────────────────────────────────

export interface BivariateOptions {
  metrics: Array<{
    metricId: string;
    metricLabel: string;
    measureType: MeasureType;
    datasetName: string;
  }>;
  domains: string[];
}

/** Eligible Y metrics and the coded policy domains for a pillar. */
export async function getBivariateOptions(pillarId: string): Promise<BivariateOptions> {
  const [metrics, domains] = await Promise.all([
    prisma.geoMetric.findMany({
      where: { measureType: { in: [...BIVARIATE_MEASURE_TYPES] } },
      include: { dataset: { select: { name: true, slug: true } } },
      orderBy: [{ isDefault: "desc" }, { label: "asc" }],
    }),
    prisma.policyCoding.findMany({
      where: { pillarId },
      distinct: ["domain"],
      select: { domain: true },
      orderBy: { domain: "asc" },
    }),
  ]);
  return {
    metrics: metrics
      .filter((m) =>
        isBivariateEligible({ measureType: m.measureType, datasetSlug: m.dataset.slug, datasetName: m.dataset.name, metricCode: m.code })
      )
      .map((m) => ({ metricId: m.id, metricLabel: m.label, measureType: m.measureType, datasetName: m.dataset.name })),
    domains: domains.map((d) => d.domain),
  };
}

export interface BivariateResponse extends BivariateResult {
  pillarId: string;
  domain: string;
  provenance: GeoProvenance;
  state: StateRef | null;
}

/**
 * Bivariate pairing for one metric × pillar/domain. Returns null for an
 * unknown metric/release; throws `BivariateEligibilityError` (before reading
 * any observation) for refused metrics.
 */
export async function getBivariate(input: {
  pillarId: string;
  domain: string;
  metricId: string;
  baseline: Baseline;
  scale?: BivariateScale;
  state?: StateRef | null;
  releaseId?: string | null;
}): Promise<BivariateResponse | null> {
  const scale = input.scale ?? "STATE";
  const loaded = await loadMetric(input.metricId, input.releaseId);
  if (!loaded) return null;
  const { provenance } = loaded;
  assertBivariateEligible({
    measureType: provenance.metric.measureType,
    datasetSlug: provenance.dataset.slug,
    datasetName: provenance.dataset.name,
    metricCode: provenance.metric.code,
  });

  const stateFilter = input.state
    ? scale === "STATE"
      ? { code: input.state.fips }
      : { stateCode: input.state.fips }
    : {};

  const [observations, codings] = await Promise.all([
    prisma.geoObservation.findMany({
      where: { metricId: provenance.metric.id, releaseId: loaded.releaseId, geoUnit: { scale, ...stateFilter } },
      select: {
        value: true,
        suppression: true,
        footnote: true,
        geoUnit: { select: { id: true, code: true, name: true, stateCode: true, lat: true, lon: true } },
      },
      take: DRILLDOWN_UNIT_CAP,
    }),
    loadStateCodings(input.pillarId, input.domain),
  ]);

  const codingByUsps = new Map(codings.map((c) => [c.jurisdictionCode.toUpperCase(), c]));
  const units: BivariateUnitInput[] = observations.map((o) => {
    const fips = scale === "STATE" ? o.geoUnit.code : o.geoUnit.stateCode;
    const coding = codingByUsps.get(stateByFips(fips)?.usps ?? "");
    return {
      geoId: o.geoUnit.id,
      code: scale === "STATE" ? (stateByFips(o.geoUnit.code)?.usps ?? o.geoUnit.code) : o.geoUnit.code,
      name: o.geoUnit.name,
      stateFips: fips,
      lat: o.geoUnit.lat,
      lon: o.geoUnit.lon,
      value: o.value,
      suppression: o.suppression,
      footnote: o.footnote,
      policyScore: coding?.score ?? null,
      policyLabel: coding?.label ?? null,
    };
  });

  const result = buildBivariate({
    metric: {
      measureType: provenance.metric.measureType,
      datasetSlug: provenance.dataset.slug,
      datasetName: provenance.dataset.name,
      metricCode: provenance.metric.code,
    },
    scale,
    baseline: input.baseline,
    units,
  });
  if (scale !== "STATE") {
    result.notes.push("Sub-state units inherit their state's policy coding.");
  }
  return { ...result, pillarId: input.pillarId, domain: input.domain, provenance, state: input.state ?? null };
}

// ── Drill-down ─────────────────────────────────────────────────────────

export interface DrilldownUnit {
  geoId: string;
  code: string;
  name: string;
  scale: GeoScale;
  lat: number | null;
  lon: number | null;
  /** `[minLon, minLat, maxLon, maxLat]`, or null when unknown. */
  bbox: [number, number, number, number] | null;
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  coverage: number | null;
  footnote: string | null;
  bin: GeoBin;
  percentRank: number | null;
  suppressed: boolean;
  suppressionLabel: string | null;
}

export interface GeoDrilldown {
  state: StateRef & { bbox: [number, number, number, number] | null };
  scale: DrilldownScale;
  baseline: Baseline;
  provenance: GeoProvenance | null;
  breaks: number[];
  classLabels: string[];
  paletteKind: "neutral" | "sequential";
  reportedIncidentNotice: string | null;
  policyCodings: PolicyCodingDto[];
  units: DrilldownUnit[];
  truncated: boolean;
}

export interface DrilldownObservation {
  geoUnitId: string;
  value: number | null;
  ciLow?: number | null;
  ciHigh?: number | null;
  coverage: number | null;
  suppression: SuppressionReason;
  footnote?: string | null;
}

export interface DrilldownGeoUnitRow {
  id: string;
  code: string;
  name: string;
  scale: GeoScale;
  lat: number | null;
  lon: number | null;
  bbox: number[];
}

function toBbox(b: readonly number[] | null | undefined): [number, number, number, number] | null {
  // `[minX, minY, maxX, maxY]` with finite values and ordered latitudes.
  // Longitude order is deliberately not enforced: an antimeridian-crossing
  // bbox legitimately has west > east (RFC 7946 §5.2).
  return b && b.length === 4 && b.every((n) => Number.isFinite(n)) && b[1] <= b[3]
    ? [b[0], b[1], b[2], b[3]]
    : null;
}

function countable(o: DrilldownObservation, opts: BinOptions): number | null {
  if (o.suppression !== "NONE" || o.value === null || !Number.isFinite(o.value)) return null;
  if (opts.minCoverage !== undefined && o.coverage !== null && o.coverage < opts.minCoverage) return null;
  return o.value;
}

/**
 * Pure: bins the state's child units. `population` is the baseline
 * population (every unit of the scale nationwide for `nation`, the state's
 * own units for `state`); class breaks and percentile ranks come from it.
 */
export function buildDrilldown(input: {
  state: StateRef & { bbox: [number, number, number, number] | null };
  scale: DrilldownScale;
  baseline: Baseline;
  provenance: GeoProvenance | null;
  units: readonly DrilldownGeoUnitRow[];
  observations: readonly DrilldownObservation[];
  population: readonly DrilldownObservation[];
  policyCodings: PolicyCodingDto[];
  options?: BinOptions;
  truncated?: boolean;
}): GeoDrilldown {
  const opts = input.options ?? {};
  const popValues = input.population.map((o) => countable(o, opts));
  const breaks = computeClassBreaks(popValues.filter((v): v is number => v !== null));
  const ranks = percentRank(popValues);
  const rankById = new Map(input.population.map((o, i) => [o.geoUnitId, ranks[i]]));
  const obsById = new Map(input.observations.map((o) => [o.geoUnitId, o]));

  const units: DrilldownUnit[] = input.units.map((u) => {
    const obs = obsById.get(u.id);
    const bin = binObservation(
      obs
        ? {
            value: obs.value,
            ciLow: obs.ciLow ?? null,
            ciHigh: obs.ciHigh ?? null,
            coverage: obs.coverage,
            suppression: obs.suppression,
            footnote: obs.footnote ?? null,
          }
        : undefined,
      breaks,
      opts
    );
    const expose = bin.kind === "CLASS" || bin.kind === "ZERO";
    const suppressed = bin.kind === "SUPPRESSED" || (obs !== undefined && obs.suppression !== "NONE");
    return {
      geoId: u.id,
      code: u.code,
      name: u.name,
      scale: u.scale,
      lat: u.lat,
      lon: u.lon,
      bbox: toBbox(u.bbox),
      value: expose ? (obs?.value ?? null) : null,
      ciLow: expose ? (obs?.ciLow ?? null) : null,
      ciHigh: expose ? (obs?.ciHigh ?? null) : null,
      coverage: obs?.coverage ?? null,
      footnote: obs?.footnote ?? null,
      bin,
      percentRank: expose ? (rankById.get(u.id) ?? null) : null,
      suppressed,
      suppressionLabel: suppressed ? bin.label : null,
    };
  });

  const reported = input.provenance ? isReportedIncident(input.provenance.metric.measureType) : false;
  return {
    state: input.state,
    scale: input.scale,
    baseline: input.baseline,
    provenance: input.provenance,
    breaks,
    classLabels: classRangeLabels(breaks, input.provenance?.metric.unit),
    paletteKind: reported ? "neutral" : "sequential",
    reportedIncidentNotice: reported ? REPORTED_INCIDENT_NOTICE : null,
    policyCodings: input.policyCodings,
    units,
    truncated: input.truncated ?? false,
  };
}

/**
 * Child units of one state at `scale`, binned against the chosen baseline.
 * Returns null for an unknown metric/release. Without a metric, units are
 * returned with "No data" bins (geometry + policy coding only).
 */
export async function getDrilldown(input: {
  state: StateRef;
  scale: DrilldownScale;
  baseline: Baseline;
  metricId?: string | null;
  releaseId?: string | null;
  pillarId: string;
  domain?: string | null;
  nibrsCoverageFloor?: number;
}): Promise<GeoDrilldown | null> {
  const loaded = input.metricId ? await loadMetric(input.metricId, input.releaseId) : null;
  if (input.metricId && !loaded) return null;

  const [stateUnit, units, codings] = await Promise.all([
    prisma.geoUnit.findFirst({ where: { scale: "STATE", code: input.state.fips }, select: { bbox: true } }),
    prisma.geoUnit.findMany({
      where: { scale: input.scale, stateCode: input.state.fips },
      select: { id: true, code: true, name: true, scale: true, lat: true, lon: true, bbox: true },
      orderBy: [{ name: "asc" }, { code: "asc" }],
      take: DRILLDOWN_UNIT_CAP + 1,
    }),
    loadStateCodings(input.pillarId, input.domain),
  ]);
  const truncated = units.length > DRILLDOWN_UNIT_CAP;
  const kept = truncated ? units.slice(0, DRILLDOWN_UNIT_CAP) : units;

  let observations: DrilldownObservation[] = [];
  let population: DrilldownObservation[] = [];
  let options: BinOptions | undefined;
  if (loaded) {
    const where = { metricId: loaded.provenance.metric.id, releaseId: loaded.releaseId };
    observations = await prisma.geoObservation.findMany({
      where: { ...where, geoUnit: { scale: input.scale, stateCode: input.state.fips } },
      select: {
        geoUnitId: true,
        value: true,
        ciLow: true,
        ciHigh: true,
        coverage: true,
        suppression: true,
        footnote: true,
      },
    });
    population =
      input.baseline === "state"
        ? observations
        : await prisma.geoObservation.findMany({
            where: { ...where, geoUnit: { scale: input.scale } },
            select: { geoUnitId: true, value: true, coverage: true, suppression: true },
          });
    if (isReportedIncident(loaded.provenance.metric.measureType) && input.nibrsCoverageFloor !== undefined) {
      options = { minCoverage: input.nibrsCoverageFloor };
    }
  }

  return buildDrilldown({
    state: { ...input.state, bbox: toBbox(stateUnit?.bbox) },
    scale: input.scale,
    baseline: input.baseline,
    provenance: loaded?.provenance ?? null,
    units: kept,
    observations,
    population,
    policyCodings: codings.filter((c) => c.jurisdictionCode.toUpperCase() === input.state.usps),
    options,
    truncated,
  });
}

// ── Export (GeoJSON / CSV) ─────────────────────────────────────────────

export type ExportValue = string | number | boolean | null;

export interface ExportRecord {
  geometry: { type: "Point"; coordinates: [number, number] } | null;
  bbox: [number, number, number, number] | null;
  properties: Record<string, ExportValue>;
}

export interface ExportBundle {
  name: string;
  metadata: Record<string, unknown>;
  columns: string[];
  records: ExportRecord[];
}

function provenanceColumns(p: GeoProvenance | null): Record<string, ExportValue> {
  return {
    dataset_id: p?.dataset.id ?? null,
    dataset_name: p?.dataset.name ?? null,
    source_agency: p?.dataset.sourceAgency ?? null,
    source_url: p?.dataset.sourceUrl ?? null,
    license: p?.dataset.license ?? null,
    community_mirror: p ? p.dataset.isCommunityMirror : null,
    release_label: p?.release.releaseLabel ?? null,
    vintage: p?.release.vintage ?? null,
    frozen_at: p?.release.frozenAt ?? null,
    metric_code: p?.metric.code ?? null,
    metric_label: p?.metric.label ?? null,
    measure_type: p?.metric.measureType ?? null,
    unit: p?.metric.unit ?? null,
  };
}

function provenanceMetadata(p: GeoProvenance | null, extra: Record<string, unknown>): Record<string, unknown> {
  const reported = p ? isReportedIncident(p.metric.measureType) : false;
  return {
    generator: "titleix-policy-tracker",
    dataset: p?.dataset ?? null,
    metric: p?.metric ?? null,
    release: p?.release ?? null,
    frozenBadge: p?.frozenBadge ?? null,
    reportedIncidentNotice: reported ? REPORTED_INCIDENT_NOTICE : null,
    suppressionPolicy:
      "Suppressed observations carry value=null and an explicit suppression reason; numeric values are never exported for them.",
    ...extra,
  };
}

function pointOf(lat: number | null, lon: number | null): ExportRecord["geometry"] {
  return lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon)
    ? { type: "Point", coordinates: [lon, lat] }
    : null;
}

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "geo";
}

export function summaryExport(summary: GeoStateSummary): ExportBundle {
  const p: GeoProvenance = {
    dataset: { ...summary.dataset, slug: summary.dataset.id, license: null },
    metric: summary.metric,
    release: summary.release,
    frozenBadge: summary.frozenBadge,
  };
  const records: ExportRecord[] = summary.rows.map((r) => {
    const suppressed = r.bin.kind === "SUPPRESSED" || (r.bin.suppression !== null);
    return {
      geometry: null,
      bbox: null,
      properties: {
        geoid: r.geoId,
        code: r.code,
        name: r.name,
        scale: "STATE",
        value: r.value,
        ci_low: r.ciLow,
        ci_high: r.ciHigh,
        bin: r.bin.kind,
        class_index: r.bin.classIndex,
        suppressed,
        suppression: r.bin.suppression ?? "",
        suppression_label: suppressed ? r.bin.label : "",
        footnote: r.footnote ?? "",
        ...provenanceColumns(p),
      },
    };
  });
  return {
    name: `geo-${safeName(summary.metric.code)}-states`,
    metadata: provenanceMetadata(p, { view: "summary", scale: "STATE", breaks: summary.breaks }),
    columns: Object.keys(records[0]?.properties ?? provenanceColumns(p)),
    records,
  };
}

export function drilldownExport(d: GeoDrilldown): ExportBundle {
  const records: ExportRecord[] = d.units.map((u) => ({
    geometry: pointOf(u.lat, u.lon),
    bbox: u.bbox,
    properties: {
      geoid: u.geoId,
      code: u.code,
      name: u.name,
      scale: u.scale,
      state: d.state.usps,
      value: u.value,
      ci_low: u.ciLow,
      ci_high: u.ciHigh,
      percent_rank: u.percentRank,
      baseline: d.baseline,
      bin: u.bin.kind,
      class_index: u.bin.classIndex,
      suppressed: u.suppressed,
      suppression: u.bin.suppression ?? "",
      suppression_label: u.suppressionLabel ?? "",
      footnote: u.footnote ?? "",
      ...provenanceColumns(d.provenance),
    },
  }));
  return {
    name: `geo-${safeName(d.provenance?.metric.code ?? "units")}-${d.state.usps}-${d.scale.toLowerCase()}`,
    metadata: provenanceMetadata(d.provenance, {
      view: "drilldown",
      state: d.state,
      scale: d.scale,
      baseline: d.baseline,
      breaks: d.breaks,
      policyCodings: d.policyCodings,
      truncated: d.truncated,
    }),
    columns: Object.keys(records[0]?.properties ?? {}),
    records,
  };
}

export function bivariateExport(b: BivariateResponse): ExportBundle {
  const records: ExportRecord[] = b.cells.map((c) => ({
    geometry: pointOf(c.lat, c.lon),
    bbox: null,
    properties: {
      geoid: c.geoId,
      code: c.code,
      name: c.name,
      scale: b.scale,
      status: c.status,
      bivariate_code: c.bivariateCode ?? "",
      policy_class: c.policyClass ?? "",
      policy_score: c.policyScore,
      policy_label: c.policyLabel,
      value: c.value,
      percent_rank: c.percentRank,
      tertile: c.tertile,
      baseline: b.baselineApplied,
      suppressed: c.suppression !== null,
      suppression: c.suppression ?? "",
      suppression_label: c.suppressionLabel ?? "",
      footnote: c.footnote ?? "",
      ...provenanceColumns(b.provenance),
    },
  }));
  return {
    name: `geo-${safeName(b.provenance.metric.code)}-bivariate-${safeName(b.domain)}`,
    metadata: provenanceMetadata(b.provenance, {
      view: "bivariate",
      pillarId: b.pillarId,
      domain: b.domain,
      scale: b.scale,
      baseline: b.baselineApplied,
      notes: b.notes,
    }),
    columns: Object.keys(records[0]?.properties ?? {}),
    records,
  };
}

export function toGeoJson(bundle: ExportBundle): string {
  return JSON.stringify({
    type: "FeatureCollection",
    name: bundle.name,
    metadata: bundle.metadata,
    features: bundle.records.map((r) => ({
      type: "Feature",
      id: r.properties.geoid ?? undefined,
      ...(r.bbox ? { bbox: r.bbox } : {}),
      geometry: r.geometry,
      properties: r.properties,
    })),
  });
}

/**
 * RFC 4180 cell with spreadsheet formula-injection protection. Text that a
 * spreadsheet would evaluate (`=`, `+`, `-`, `@`, `|`, tab, CR), including
 * when those characters sit after leading whitespace, gets a leading
 * apostrophe. Numbers and booleans are written verbatim (so `-3.5` stays a
 * number); null is an empty cell.
 */
export function csvCell(value: ExportValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  let s = String(value);
  // Excel also treats leading whitespace before `= + - @` as a formula, and
  // some spreadsheets honour `|` / tab / CR as formula prefixes.
  const trimmed = s.replace(/^[\s\u00a0]+/, "");
  if (/^[=+\-@\t\r|]/.test(s) || /^[=+\-@|]/.test(trimmed)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(bundle: ExportBundle): string {
  const columns = bundle.columns.length > 0 ? bundle.columns : ["geoid"];
  const header = [...columns, "lon", "lat"].map((c) => csvCell(c)).join(",");
  const lines = bundle.records.map((r) =>
    [
      ...columns.map((c) => csvCell(r.properties[c])),
      csvCell(r.geometry?.coordinates[0] ?? null),
      csvCell(r.geometry?.coordinates[1] ?? null),
    ].join(",")
  );
  return [header, ...lines].join("\r\n") + "\r\n";
}

// ── Route parameter helpers ────────────────────────────────────────────

const PILLAR_TOKEN_TO_ID: Record<string, string> = { ix: "title_ix", vi: "title_vi", vii: "title_vii", ada: "ada_504" };

/**
 * `pillar` query value (URL token `ix` or canonical id `title_ix`; default
 * Title IX) → canonical id, or null when unknown or not enabled.
 */
export function resolvePillarParam(value: string | null | undefined, enabledPillars: readonly string[]): string | null {
  const v = (value ?? "").trim().toLowerCase();
  const id = v === "" ? "title_ix" : (PILLAR_TOKEN_TO_ID[v] ?? v);
  return enabledPillars.includes(id) ? id : null;
}

/** `nation` unless explicitly `state` (lenient, like shared links). */
export function parseBaseline(value: string | null | undefined): Baseline | null {
  if (value === null || value === undefined || value === "") return "nation";
  return (BASELINES as readonly string[]).includes(value) ? (value as Baseline) : null;
}

export { NO_DATA_LABEL };
