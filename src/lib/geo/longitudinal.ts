/**
 * Multi-release longitudinal series for one `(dataset, metric, geography)`.
 *
 * Every release of the dataset (current and historical) contributes exactly
 * one point, ordered chronologically. Ethics rules enforced here, not in the
 * UI:
 *   - A suppressed observation (`suppression !== "NONE"`) never exposes a
 *     number: `value`, `ciLow` and `ciHigh` are `null`, never `0`.
 *   - A release with no observation for the geography is a `MISSING` point.
 *   - Line segments are broken at every suppressed / missing / non-finite
 *     point, so charts never interpolate across a gap.
 *   - `REPORTED_INCIDENT` metrics carry the non-directional notice and
 *     `higherIsWorse: null`; a null `higherIsWorse` carries a caution note.
 */
import { prisma } from "@/lib/db";
import type { MeasureType, SuppressionReason } from "@prisma/client";
import {
  REPORTED_INCIDENT_NOTICE,
  SUPPRESSION_LABELS,
  frozenBadgeLabel,
  isReportedIncident,
} from "@/lib/geo/queries";

export type LongitudinalPointStatus = "OK" | "SUPPRESSED" | "MISSING";

export interface LongitudinalPoint {
  releaseId: string;
  releaseLabel: string;
  vintage: string;
  isCurrent: boolean;
  releasedAt: string | null;
  frozenAt: string | null;
  /** `"Frozen Jan 14, 2025"` for frozen releases, else null. */
  frozenBadge: string | null;
  periodStart: number | null;
  periodEnd: number | null;
  /** Always null unless `status === "OK"`. Never 0 for a suppressed year. */
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  /** Source suppression reason; null when the release has no observation. */
  suppression: SuppressionReason | null;
  coverage: number | null;
  footnote: string | null;
  status: LongitudinalPointStatus;
  /** Visible label for non-OK points ("Suppressed (small cell)", "No data"). */
  statusLabel: string | null;
}

/** A contiguous run of OK points. `indices` index into `points`. */
export interface LongitudinalSegment {
  indices: number[];
}

export interface LongitudinalSeries {
  dataset: {
    id: string;
    slug: string;
    name: string;
    sourceAgency: string;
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
  geo: { id: string; name: string; scale: string };
  points: LongitudinalPoint[];
  segments: LongitudinalSegment[];
  /** Indices of SUPPRESSED / MISSING points (rendered as explicit gap markers). */
  gapIndices: number[];
  /** True when at least one release is frozen. */
  hasFrozenRelease: boolean;
  reportedIncidentNotice: string | null;
  /** Non-null whenever the metric has no "better" direction. */
  directionCaution: string | null;
}

export const NON_DIRECTIONAL_CAUTION =
  "This measure has no \"better\" direction. A rise or fall between releases is not by itself an improvement or a decline.";

export const MISSING_LABEL = "No data";

export interface ReleaseInput {
  id: string;
  releaseLabel: string;
  vintage: string;
  releasedAt: Date | null;
  frozenAt: Date | null;
  isCurrent: boolean;
}

export interface ObservationRowInput {
  releaseId: string;
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  coverage: number | null;
  suppression: SuppressionReason;
  periodStart: number | null;
  periodEnd: number | null;
  footnote: string | null;
}

export interface BuildSeriesInput {
  dataset: LongitudinalSeries["dataset"];
  metric: LongitudinalSeries["metric"];
  geo: LongitudinalSeries["geo"];
  releases: ReleaseInput[];
  observations: ObservationRowInput[];
  /** Coverage below this fraction is treated as `LOW_COVERAGE` suppression. */
  minCoverage?: number;
}

function iso(d: Date | null): string | null {
  return d ? d.toISOString() : null;
}

const COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function nullsLast<T>(a: T | null, b: T | null, cmp: (x: T, y: T) => number): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return cmp(a, b);
}

function compareVintage(a: string, b: string): number {
  const av = a.trim();
  const bv = b.trim();
  if (!av || !bv) return av ? -1 : bv ? 1 : 0;
  return COLLATOR.compare(av, bv);
}

function compareReleaseDate(a: string, b: string): number {
  const at = Date.parse(a);
  const bt = Date.parse(b);
  if (Number.isFinite(at) && Number.isFinite(bt)) return at - bt;
  return COLLATOR.compare(a, b);
}

/**
 * Chronological order: release vintage (numeric-aware), then release date,
 * then observation period start, then label. Missing vintages / dates /
 * periods sort last within their key so undated releases never jump ahead.
 */
export function compareChronological(
  a: Pick<LongitudinalPoint, "periodStart" | "vintage" | "releasedAt" | "releaseLabel">,
  b: Pick<LongitudinalPoint, "periodStart" | "vintage" | "releasedAt" | "releaseLabel">
): number {
  return (
    compareVintage(a.vintage, b.vintage) ||
    nullsLast(a.releasedAt, b.releasedAt, compareReleaseDate) ||
    nullsLast(a.periodStart, b.periodStart, (x, y) => x - y) ||
    COLLATOR.compare(a.releaseLabel, b.releaseLabel)
  );
}

/** Pure: one point per release, ethics-normalised. */
export function toPoint(release: ReleaseInput, obs: ObservationRowInput | undefined, minCoverage?: number): LongitudinalPoint {
  const base = {
    releaseId: release.id,
    releaseLabel: release.releaseLabel,
    vintage: release.vintage,
    isCurrent: release.isCurrent,
    releasedAt: iso(release.releasedAt),
    frozenAt: iso(release.frozenAt),
    frozenBadge: frozenBadgeLabel(release.frozenAt),
    periodStart: obs?.periodStart ?? null,
    periodEnd: obs?.periodEnd ?? null,
    coverage: obs?.coverage ?? null,
    footnote: obs?.footnote ?? null,
  };
  const hidden = { value: null, ciLow: null, ciHigh: null };

  if (!obs) {
    return { ...base, ...hidden, suppression: null, status: "MISSING", statusLabel: MISSING_LABEL };
  }
  if (obs.suppression !== "NONE") {
    return {
      ...base,
      ...hidden,
      suppression: obs.suppression,
      status: obs.suppression === "NOT_REPORTED" ? "MISSING" : "SUPPRESSED",
      statusLabel: SUPPRESSION_LABELS[obs.suppression],
    };
  }
  if (minCoverage !== undefined && obs.coverage !== null && obs.coverage < minCoverage) {
    return {
      ...base,
      ...hidden,
      suppression: "LOW_COVERAGE",
      status: "SUPPRESSED",
      statusLabel: SUPPRESSION_LABELS.LOW_COVERAGE,
    };
  }
  if (obs.value === null || !Number.isFinite(obs.value)) {
    return { ...base, ...hidden, suppression: "NONE", status: "MISSING", statusLabel: MISSING_LABEL };
  }
  const finite = (n: number | null) => (n !== null && Number.isFinite(n) ? n : null);
  return {
    ...base,
    value: obs.value,
    ciLow: finite(obs.ciLow),
    ciHigh: finite(obs.ciHigh),
    suppression: "NONE",
    status: "OK",
    statusLabel: null,
  };
}

/** Contiguous runs of OK points; any non-OK point ends the current run. */
export function buildSegments(points: readonly Pick<LongitudinalPoint, "status" | "value">[]): LongitudinalSegment[] {
  const segments: LongitudinalSegment[] = [];
  let current: number[] = [];
  points.forEach((p, i) => {
    if (p.status === "OK" && p.value !== null) {
      current.push(i);
    } else if (current.length > 0) {
      segments.push({ indices: current });
      current = [];
    }
  });
  if (current.length > 0) segments.push({ indices: current });
  return segments;
}

/** Pure: assemble the ordered, gap-aware series. */
export function buildLongitudinalSeries(input: BuildSeriesInput): LongitudinalSeries {
  const byRelease = new Map<string, ObservationRowInput>();
  for (const o of input.observations) byRelease.set(o.releaseId, o);

  const points = input.releases
    .map((r) => toPoint(r, byRelease.get(r.id), input.minCoverage))
    .sort(compareChronological);

  const reported = isReportedIncident(input.metric.measureType);
  const higherIsWorse = reported ? null : input.metric.higherIsWorse;

  return {
    dataset: input.dataset,
    metric: { ...input.metric, higherIsWorse },
    geo: input.geo,
    points,
    segments: buildSegments(points),
    gapIndices: points.flatMap((p, i) => (p.status === "OK" ? [] : [i])),
    hasFrozenRelease: points.some((p) => p.frozenAt !== null),
    reportedIncidentNotice: reported ? REPORTED_INCIDENT_NOTICE : null,
    directionCaution: higherIsWorse === null ? NON_DIRECTIONAL_CAUTION : null,
  };
}

export type LongitudinalLookup =
  | { ok: true; series: LongitudinalSeries }
  | { ok: false; reason: "dataset" | "metric" | "geo" };

/**
 * Load the series. `datasetKey` matches `GeoDataset.slug` (or, as a fallback,
 * its id, which is what `GeoStateSummary` carries). For `STATE:NN` geoids,
 * observations on any vintage of the same state unit are included, because
 * state FIPS codes are stable across vintages.
 */
export async function getLongitudinalSeries(input: {
  datasetKey: string;
  metricCode: string;
  geoid: string;
  minCoverage?: number;
  nibrsCoverageFloor?: number;
}): Promise<LongitudinalLookup> {
  const dataset = await prisma.geoDataset.findFirst({
    where: { OR: [{ slug: input.datasetKey }, { id: input.datasetKey }] },
    orderBy: { slug: "asc" },
    include: {
      releases: {
        select: { id: true, releaseLabel: true, vintage: true, releasedAt: true, frozenAt: true, isCurrent: true },
      },
    },
  });
  if (!dataset) return { ok: false, reason: "dataset" };

  const metric = await prisma.geoMetric.findUnique({
    where: { datasetId_code: { datasetId: dataset.id, code: input.metricCode } },
  });
  if (!metric) return { ok: false, reason: "metric" };

  const stateMatch = /^STATE:(\d{2})$/.exec(input.geoid);
  const units = await prisma.geoUnit.findMany({
    where: stateMatch
      ? { OR: [{ id: input.geoid }, { scale: "STATE", code: stateMatch[1] }] }
      : { id: input.geoid },
    select: { id: true, name: true, scale: true },
    orderBy: { vintage: "desc" },
  });
  if (units.length === 0) return { ok: false, reason: "geo" };
  const primary = units.find((u) => u.id === input.geoid) ?? units[0];

  const observations = await prisma.geoObservation.findMany({
    where: {
      metricId: metric.id,
      geoUnitId: { in: units.map((u) => u.id) },
      releaseId: { in: dataset.releases.map((r) => r.id) },
    },
    select: {
      releaseId: true,
      geoUnitId: true,
      value: true,
      ciLow: true,
      ciHigh: true,
      coverage: true,
      suppression: true,
      periodStart: true,
      periodEnd: true,
      footnote: true,
    },
  });
  // Prefer the requested unit's row when several vintages report one release.
  observations.sort((a, b) => Number(a.geoUnitId === primary.id) - Number(b.geoUnitId === primary.id));

  const minCoverage = isReportedIncident(metric.measureType)
    ? (input.minCoverage ?? input.nibrsCoverageFloor)
    : input.minCoverage;

  return {
    ok: true,
    series: buildLongitudinalSeries({
      dataset: {
        id: dataset.id,
        slug: dataset.slug,
        name: dataset.name,
        sourceAgency: dataset.sourceAgency,
        isCommunityMirror: dataset.isCommunityMirror,
        provenanceNote: dataset.provenanceNote,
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
      geo: { id: primary.id, name: primary.name, scale: primary.scale },
      releases: dataset.releases,
      observations,
      minCoverage,
    }),
  };
}
