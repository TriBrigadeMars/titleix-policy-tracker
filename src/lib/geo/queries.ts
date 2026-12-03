/**
 * State-level spatial overlay queries for `/heatmap` and `/api/geo/state-summary`.
 *
 * Every state is classified into an explicit visual bin *before* the colour
 * ramp is applied, so zero, missing and suppressed values are never confused
 * with a low numeric class:
 *   ZERO       → lightest ramp class, labelled "0"
 *   NO_DATA    → diagonal hatch, labelled "No data"
 *   SUPPRESSED → cross-hatch, labelled with the reason ("Suppressed (small cell)", "PH", …)
 *   CLASS      → quantile class 0..n-1 on the positive values
 */
import { prisma } from "@/lib/db";
import { US_MAP_SHAPES, geoIdForFips, type GeoShape } from "@/lib/geo/us-states-svg";
import { SEQUENTIAL_CLASS_COUNT } from "@/lib/appearance/map-palettes";
import type { MeasureType, SuppressionReason } from "@prisma/client";

export type GeoBinKind = "ZERO" | "NO_DATA" | "SUPPRESSED" | "CLASS";

export interface GeoBin {
  kind: GeoBinKind;
  /** Ramp class for ZERO (always 0) and CLASS bins; null otherwise. */
  classIndex: number | null;
  /** Visible text label for the bin (never colour alone). */
  label: string;
  /** Suppression reason for SUPPRESSED (and NOT_REPORTED → NO_DATA) bins. */
  suppression: Exclude<SuppressionReason, "NONE"> | null;
}

export const SUPPRESSION_LABELS: Record<Exclude<SuppressionReason, "NONE">, string> = {
  SMALL_CELL: "Suppressed (small cell)",
  UNSTABLE: "Unstable",
  LOW_COVERAGE: "Low coverage",
  NOT_REPORTED: "No data (not reported)",
  PH: "PH",
  GQ: "GQ",
  SUPPRESSED: "Suppressed",
};

/** Longer explanations for the footnote / drawer. */
export const SUPPRESSION_DESCRIPTIONS: Record<Exclude<SuppressionReason, "NONE">, string> = {
  SMALL_CELL: "Suppressed by the source because the count is small enough to risk identifying people.",
  UNSTABLE: "Estimate withheld or flagged as statistically unstable by the source.",
  LOW_COVERAGE: "Too few reporting agencies or respondents to represent the jurisdiction.",
  NOT_REPORTED: "The source has no report for this jurisdiction.",
  PH: "Suppressed by the source under its PH (public health) flag.",
  GQ: "Suppressed by the source under its GQ (group quarters) flag.",
  SUPPRESSED: "Suppressed by the source.",
};

export const NO_DATA_LABEL = "No data";

/**
 * Mandatory banner whenever a `REPORTED_INCIDENT` metric is shown. Reported
 * counts track reporting infrastructure as much as underlying harm.
 */
export const REPORTED_INCIDENT_NOTICE =
  "These are reported incidents, not prevalence. Higher counts often reflect stronger reporting infrastructure, better access to services, or more complete agency participation. They do not show where people are least safe, and states must not be ranked as \"most dangerous\" from this map.";

export interface ObservationInput {
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  coverage: number | null;
  suppression: SuppressionReason;
  footnote: string | null;
}

export interface BinOptions {
  /**
   * Coverage below this fraction (0–1) is shown as "Low coverage". Unset by
   * default: thresholds are dataset-specific and must come from the source.
   */
  minCoverage?: number;
}

/**
 * Quantile upper bounds for `classes` classes over the positive, finite
 * values. Returns at most `classes - 1` strictly increasing breaks.
 */
export function computeClassBreaks(values: readonly number[], classes = SEQUENTIAL_CLASS_COUNT): number[] {
  const sorted = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (sorted.length === 0 || classes < 2) return [];
  const breaks: number[] = [];
  for (let i = 1; i < classes; i++) {
    const pos = (sorted.length - 1) * (i / classes);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    const q = sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
    if (breaks.length === 0 || q > breaks[breaks.length - 1]) breaks.push(q);
  }
  // Drop a final break equal to the max: it would leave the top class empty.
  while (breaks.length > 0 && breaks[breaks.length - 1] >= sorted[sorted.length - 1]) breaks.pop();
  return breaks;
}

/** Class index for a positive value: number of breaks strictly below it. */
export function classifyValue(value: number, breaks: readonly number[]): number {
  let idx = 0;
  while (idx < breaks.length && value > breaks[idx]) idx++;
  return idx;
}

export function binObservation(
  obs: ObservationInput | undefined,
  breaks: readonly number[],
  opts: BinOptions = {}
): GeoBin {
  if (!obs) {
    return { kind: "NO_DATA", classIndex: null, label: NO_DATA_LABEL, suppression: null };
  }
  if (obs.suppression === "NOT_REPORTED") {
    return { kind: "NO_DATA", classIndex: null, label: SUPPRESSION_LABELS.NOT_REPORTED, suppression: "NOT_REPORTED" };
  }
  if (obs.suppression !== "NONE") {
    return { kind: "SUPPRESSED", classIndex: null, label: SUPPRESSION_LABELS[obs.suppression], suppression: obs.suppression };
  }
  if (opts.minCoverage !== undefined && obs.coverage !== null && obs.coverage < opts.minCoverage) {
    return { kind: "SUPPRESSED", classIndex: null, label: SUPPRESSION_LABELS.LOW_COVERAGE, suppression: "LOW_COVERAGE" };
  }
  if (obs.value === null || !Number.isFinite(obs.value)) {
    return { kind: "NO_DATA", classIndex: null, label: NO_DATA_LABEL, suppression: null };
  }
  if (obs.value === 0) {
    return { kind: "ZERO", classIndex: 0, label: "0", suppression: null };
  }
  return { kind: "CLASS", classIndex: classifyValue(obs.value, breaks), label: formatGeoValue(obs.value), suppression: null };
}

/** Deterministic number formatting (no `Intl`, so SSR and hydration match). */
export function formatGeoValue(value: number, unit?: string | null): string {
  const abs = Math.abs(value);
  const decimals = Number.isInteger(value) ? 0 : abs >= 100 ? 0 : 1;
  const fixed = value.toFixed(decimals);
  const [int, frac] = fixed.split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const num = frac ? `${grouped}.${frac}` : grouped;
  if (!unit) return num;
  return unit === "%" ? `${num}%` : `${num} ${unit}`;
}

export function formatCi(ciLow: number | null, ciHigh: number | null, unit?: string | null): string | null {
  if (ciLow === null || ciHigh === null) return null;
  return `95% CI ${formatGeoValue(ciLow, unit)}–${formatGeoValue(ciHigh, unit)}`;
}

/** Human legend ranges for each class, e.g. `["≤ 3.2", "3.2 – 5.0", …]`. */
export function classRangeLabels(breaks: readonly number[], unit?: string | null): string[] {
  if (breaks.length === 0) return ["> 0"];
  const labels: string[] = [`≤ ${formatGeoValue(breaks[0], unit)}`];
  for (let i = 1; i < breaks.length; i++) {
    labels.push(`${formatGeoValue(breaks[i - 1], unit)} – ${formatGeoValue(breaks[i], unit)}`);
  }
  labels.push(`> ${formatGeoValue(breaks[breaks.length - 1], unit)}`);
  return labels;
}

// ── DTOs (serializable: dates are ISO strings) ──────────────────────────

export interface GeoReleaseInfo {
  id: string;
  releaseLabel: string;
  vintage: string;
  releasedAt: string | null;
  frozenAt: string | null;
  sourceUrl: string | null;
}

export interface GeoMetricOption {
  metricId: string;
  metricCode: string;
  metricLabel: string;
  unit: string | null;
  measureType: MeasureType;
  higherIsWorse: boolean | null;
  isDefault: boolean;
  datasetId: string;
  datasetName: string;
  sourceAgency: string;
  release: GeoReleaseInfo;
}

export interface GeoStateRow {
  geoId: string;
  code: string;
  name: string;
  kind: GeoShape["kind"];
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  coverage: number | null;
  footnote: string | null;
  bin: GeoBin;
}

export interface GeoStateSummary {
  dataset: {
    id: string;
    name: string;
    sourceAgency: string;
    sourceUrl: string;
    isCommunityMirror: boolean;
    provenanceNote: string | null;
  };
  metric: {
    id: string;
    code: string;
    label: string;
    unit: string | null;
    measureType: MeasureType;
    higherIsWorse: boolean | null;
    interpretation: string | null;
  };
  release: GeoReleaseInfo;
  breaks: number[];
  classLabels: string[];
  /** `"neutral"` for REPORTED_INCIDENT metrics (no alarm hue), else `"sequential"`. */
  paletteKind: "neutral" | "sequential";
  /** Non-null whenever the neutral reported-incident banner must be shown. */
  reportedIncidentNotice: string | null;
  /** Non-null for frozen releases, e.g. `"Frozen Jan 14, 2025"`. */
  frozenBadge: string | null;
  rows: GeoStateRow[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `"Frozen Jan 14, 2025"` (UTC, deterministic). */
export function frozenBadgeLabel(frozenAt: Date | string | null): string | null {
  if (!frozenAt) return null;
  const d = frozenAt instanceof Date ? frozenAt : new Date(frozenAt);
  if (Number.isNaN(d.getTime())) return null;
  return `Frozen ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function isReportedIncident(measureType: MeasureType): boolean {
  return measureType === "REPORTED_INCIDENT";
}

function iso(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

interface ReleaseRow {
  id: string;
  releaseLabel: string;
  vintage: string;
  releasedAt: Date | null;
  frozenAt: Date | null;
  sourceUrl: string | null;
}

function toReleaseInfo(r: ReleaseRow): GeoReleaseInfo {
  return {
    id: r.id,
    releaseLabel: r.releaseLabel,
    vintage: r.vintage,
    releasedAt: iso(r.releasedAt),
    frozenAt: iso(r.frozenAt),
    sourceUrl: r.sourceUrl,
  };
}

/** Map a stored `GeoUnit` to the map's canonical geo id. */
export function canonicalStateGeoId(unit: { id: string; code: string }): string {
  if (unit.id.startsWith("STATE:")) return unit.id;
  return /^\d{2}$/.test(unit.code) ? geoIdForFips(unit.code) : unit.id;
}

export interface BuildSummaryInput {
  dataset: GeoStateSummary["dataset"];
  metric: GeoStateSummary["metric"];
  release: ReleaseRow;
  observations: Array<ObservationInput & { geoUnit: { id: string; code: string } }>;
  options?: BinOptions;
}

/** Pure: classifies observations for every mapped state / territory. */
export function buildStateSummary(input: BuildSummaryInput): GeoStateSummary {
  const byGeo = new Map<string, ObservationInput>();
  for (const obs of input.observations) byGeo.set(canonicalStateGeoId(obs.geoUnit), obs);

  const countable = [...byGeo.values()].filter((o) => {
    if (o.suppression !== "NONE" || o.value === null || !Number.isFinite(o.value)) return false;
    const floor = input.options?.minCoverage;
    if (floor !== undefined && o.coverage !== null && o.coverage < floor) return false;
    return true;
  });
  const breaks = computeClassBreaks(countable.map((o) => o.value as number));

  const rows: GeoStateRow[] = US_MAP_SHAPES.filter((s) => s.kind !== "federal").map((shape) => {
    const obs = byGeo.get(shape.geoId);
    const bin = binObservation(obs, breaks, input.options);
    const expose = bin.kind === "CLASS" || bin.kind === "ZERO";
    return {
      geoId: shape.geoId,
      code: shape.code,
      name: shape.name,
      kind: shape.kind,
      value: expose ? (obs?.value ?? null) : null,
      ciLow: expose ? (obs?.ciLow ?? null) : null,
      ciHigh: expose ? (obs?.ciHigh ?? null) : null,
      coverage: obs?.coverage ?? null,
      footnote: obs?.footnote ?? null,
      bin,
    };
  });

  const reported = isReportedIncident(input.metric.measureType);
  return {
    dataset: input.dataset,
    metric: {
      ...input.metric,
      higherIsWorse: reported ? null : input.metric.higherIsWorse,
    },
    release: toReleaseInfo(input.release),
    breaks,
    classLabels: classRangeLabels(breaks, input.metric.unit),
    paletteKind: reported ? "neutral" : "sequential",
    reportedIncidentNotice: reported ? REPORTED_INCIDENT_NOTICE : null,
    frozenBadge: frozenBadgeLabel(input.release.frozenAt),
    rows,
  };
}

const currentReleaseArgs = {
  where: { isCurrent: true },
  orderBy: [{ releasedAt: "desc" as const }, { createdAt: "desc" as const }],
  take: 1,
};

/** Metrics with a current release and at least one state-level observation. */
export async function listGeoMetricOptions(): Promise<GeoMetricOption[]> {
  const metrics = await prisma.geoMetric.findMany({
    where: { observations: { some: { geoUnit: { scale: "STATE" } } } },
    include: { dataset: { include: { releases: currentReleaseArgs } } },
    orderBy: [{ isDefault: "desc" }, { label: "asc" }],
  });
  const out: GeoMetricOption[] = [];
  for (const m of metrics) {
    const release = m.dataset.releases[0];
    if (!release) continue;
    out.push({
      metricId: m.id,
      metricCode: m.code,
      metricLabel: m.label,
      unit: m.unit,
      measureType: m.measureType,
      higherIsWorse: isReportedIncident(m.measureType) ? null : m.higherIsWorse,
      isDefault: m.isDefault,
      datasetId: m.datasetId,
      datasetName: m.dataset.name,
      sourceAgency: m.dataset.sourceAgency,
      release: toReleaseInfo(release),
    });
  }
  return out;
}

/**
 * Classified state summary for one metric. Uses `releaseId` when it belongs
 * to the metric's dataset, else the dataset's current release. Returns null
 * when the metric or a usable release does not exist.
 *
 * `nibrsCoverageFloor` (from `AppFeatureConfig`) is applied as the
 * `minCoverage` bin option *only* for `REPORTED_INCIDENT` metrics, where
 * coverage tracks NIBRS reporting infrastructure; an explicit
 * `options.minCoverage` always wins.
 */
export async function getStateSummary(input: {
  metricId: string;
  releaseId?: string | null;
  options?: BinOptions;
  nibrsCoverageFloor?: number;
}): Promise<GeoStateSummary | null> {
  const metric = await prisma.geoMetric.findUnique({
    where: { id: input.metricId },
    include: { dataset: { include: { releases: currentReleaseArgs } } },
  });
  if (!metric) return null;

  let release: ReleaseRow | null = metric.dataset.releases[0] ?? null;
  if (input.releaseId) {
    const requested = await prisma.geoDatasetRelease.findFirst({
      where: { id: input.releaseId, datasetId: metric.datasetId },
    });
    if (!requested) return null;
    release = requested;
  }
  if (!release) return null;

  const observations = await prisma.geoObservation.findMany({
    where: { metricId: metric.id, releaseId: release.id, geoUnit: { scale: "STATE" } },
    select: {
      value: true,
      ciLow: true,
      ciHigh: true,
      coverage: true,
      suppression: true,
      footnote: true,
      geoUnit: { select: { id: true, code: true } },
    },
  });

  const minCoverage = isReportedIncident(metric.measureType)
    ? (input.options?.minCoverage ?? input.nibrsCoverageFloor)
    : input.options?.minCoverage;

  return buildStateSummary({
    dataset: {
      id: metric.dataset.id,
      name: metric.dataset.name,
      sourceAgency: metric.dataset.sourceAgency,
      sourceUrl: metric.dataset.sourceUrl,
      isCommunityMirror: metric.dataset.isCommunityMirror,
      provenanceNote: metric.dataset.provenanceNote,
    },
    metric: {
      id: metric.id,
      code: metric.code,
      label: metric.label,
      unit: metric.unit,
      measureType: metric.measureType,
      higherIsWorse: metric.higherIsWorse,
      interpretation: metric.interpretation,
    },
    release,
    observations,
    options: minCoverage !== undefined ? { minCoverage } : undefined,
  });
}
