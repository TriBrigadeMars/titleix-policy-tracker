/**
 * Canonical types for the spatial / statistical ingestion engine.
 *
 * Statistical geographies (`GeoUnit`) are separate from legal jurisdictions.
 * Every adapter turns one upstream source into these plain inputs; the
 * pipeline (`pipeline.ts`) applies the ethics guardrails (`ethics.ts`) and
 * writes them with set-based upserts (`upsert.ts`).
 */

export const GEO_SCALES = [
  "COUNTRY",
  "STATE",
  "COUNTY",
  "PLACE",
  "LEA",
  "SCHOOL",
  "CAMPUS",
  "TRACT",
  "ZCTA",
  "HPSA",
] as const;
export type GeoScale = (typeof GEO_SCALES)[number];

export const MEASURE_TYPES = [
  "SURVEY_PREVALENCE",
  "REPORTED_INCIDENT",
  "ADMIN_COUNT",
  "ENFORCEMENT_PROCESS",
  "COMPOSITE_INDEX",
  "MORTALITY",
  "ACCESS_PROXY",
] as const;
export type MeasureType = (typeof MEASURE_TYPES)[number];

export const SUPPRESSION_REASONS = [
  "NONE",
  "SMALL_CELL",
  "UNSTABLE",
  "LOW_COVERAGE",
  "NOT_REPORTED",
  "PH",
  "GQ",
  "SUPPRESSED",
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const PILLAR_IDS = ["title_ix", "title_vi", "title_vii", "ada_504"] as const;
export type PillarId = (typeof PILLAR_IDS)[number];

export interface GeoMetricManifest {
  /** Stable per-dataset code; the DB id is `${slug}:${code}`. */
  code: string;
  label: string;
  unit: string | null;
  measureType: MeasureType;
  /** `null` = no direction claim (mandatory for reported-incident metrics). */
  higherIsWorse: boolean | null;
  interpretation: string | null;
  description: string | null;
  isDefault: boolean;
  /** Upstream column / field / question this metric is read from. */
  sourceColumn: string | null;
}

export interface GeoReleaseManifest {
  label: string;
  vintage: string;
  releasedAt: string | null;
}

export interface GeoDatasetManifest {
  slug: string;
  name: string;
  sourceAgency: string;
  sourceUrl: string;
  license: string | null;
  redistributable: boolean;
  description: string | null;
  defaultScale: GeoScale;
  pillars: PillarId[];
  metrics: GeoMetricManifest[];
  /** ISO timestamp when the upstream source stopped updating, else null. */
  frozenAt: string | null;
  isCommunityMirror: boolean;
  provenanceNote: string | null;
  release: GeoReleaseManifest;
}

export interface GeoUnitInput {
  /** Canonical key, e.g. "STATE:06", "COUNTY:06037", "CAMPUS:110635". */
  id: string;
  scale: GeoScale;
  code: string;
  name: string;
  stateCode?: string | null;
  parentId?: string | null;
  vintage?: string;
  lat?: number | null;
  lon?: number | null;
  /** [minLon, minLat, maxLon, maxLat] or empty. */
  bbox?: number[];
  metadata?: Record<string, unknown> | null;
}

export interface GeoObservationInput {
  metricCode: string;
  geoUnitId: string;
  value: number | null;
  ciLow?: number | null;
  ciHigh?: number | null;
  numerator?: number | null;
  denominator?: number | null;
  /** 0–1 share of population covered by reporting agencies (NIBRS). */
  coverage?: number | null;
  suppression?: SuppressionReason;
  periodStart?: number | null;
  periodEnd?: number | null;
  footnote?: string | null;
}

export interface GeoCrosswalkInput {
  fromGeoUnitId: string;
  toGeoUnitId: string;
  relationship: string;
  weight?: number;
  vintage?: string;
}

/** Release facts an adapter learned while loading (override the manifest). */
export interface GeoReleaseInput {
  label?: string;
  vintage?: string;
  releasedAt?: string | null;
  contentSha256?: string | null;
  sourceUrl?: string | null;
}

export interface GeoAdapterPayload {
  units: GeoUnitInput[];
  observations: GeoObservationInput[];
  crosswalks?: GeoCrosswalkInput[];
  release?: GeoReleaseInput;
  /** Rows the adapter could not map (unknown codes, unmapped districts…). */
  dropped?: number;
  warnings?: string[];
}

export interface GeoAdapterContext {
  manifest: GeoDatasetManifest;
  signal?: AbortSignal;
}

export interface GeoAdapter {
  manifest: GeoDatasetManifest;
  load(ctx: GeoAdapterContext): Promise<GeoAdapterPayload>;
}

export interface GeoIngestResult {
  runId: string;
  datasetId: string;
  releaseId: string;
  units: number;
  observations: number;
  crosswalks: number;
  /** Observations stored with suppression !== NONE (value NULL). */
  suppressed: number;
  /** Rows dropped (adapter + unknown metric / geo unit). */
  dropped: number;
  warnings: string[];
}
