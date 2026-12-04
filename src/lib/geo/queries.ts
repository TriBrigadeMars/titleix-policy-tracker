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
import { US_MAP_SHAPES, geoIdForFips } from "@/lib/geo/us-states-svg";
import {
  REPORTED_INCIDENT_NOTICE,
  binObservation,
  classRangeLabels,
  computeClassBreaks,
  frozenBadgeLabel,
  isReportedIncident,
  type BinOptions,
  type GeoMetricOption,
  type GeoReleaseInfo,
  type GeoStateRow,
  type GeoStateSummary,
  type ObservationInput,
} from "@/lib/geo/format";

export {
  NO_DATA_LABEL,
  REPORTED_INCIDENT_NOTICE,
  SUPPRESSION_DESCRIPTIONS,
  SUPPRESSION_LABELS,
  binObservation,
  classRangeLabels,
  classifyValue,
  computeClassBreaks,
  formatCi,
  formatGeoValue,
  frozenBadgeLabel,
  isReportedIncident,
  type BinOptions,
  type GeoBin,
  type GeoBinKind,
  type GeoMetricOption,
  type GeoReleaseInfo,
  type GeoStateRow,
  type GeoStateSummary,
  type ObservationInput,
} from "@/lib/geo/format";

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
