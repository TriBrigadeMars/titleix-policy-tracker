import type { GeoScale, MeasureType, Prisma, SuppressionReason } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isReportedIncident } from "@/lib/geo/queries";
import { GEO_SCALES } from "./postgis-radius";

/**
 * OGC API – Features, Part 1: Core (read-only subset).
 *
 *   collections        ← `GeoDataset` + its current `GeoDatasetRelease`
 *   collection items   ← `GeoObservation` rows of that release, one Feature
 *                        per (geo unit × metric), Point geometry from the
 *                        unit's lon/lat (null geometry when unknown)
 *
 * Ethics-in-code: a suppressed observation (`suppression !== "NONE"`, or a
 * `REPORTED_INCIDENT` row whose coverage is below `nibrsCoverageFloor`) is
 * published with value / ciLow / ciHigh / numerator / denominator = null and
 * an explicit `suppression` reason. Suppressed estimates never leave the
 * server, not even as `0`.
 */

export const OGC_CRS84 = "http://www.opengis.net/def/crs/OGC/1.3/CRS84";
export const OGC_DEFAULT_LIMIT = 100;
export const OGC_MAX_LIMIT = 1000;
export const OGC_MAX_OFFSET = 10_000_000;
export const GEOJSON_CONTENT_TYPE = "application/geo+json; charset=utf-8";

const COLLECTION_ID_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const METRIC_ID_RE = /^[A-Za-z0-9_:.-]{1,64}$/;
const NON_NEGATIVE_INT_RE = /^\d{1,10}$/;
const DECIMAL_RE = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;

export type Bbox = readonly [minLon: number, minLat: number, maxLon: number, maxLat: number];

export interface ItemsQuery {
  limit: number;
  offset: number;
  bbox: Bbox | null;
  metric: string | null;
  scale: GeoScale | null;
}

export interface OgcLink {
  href: string;
  rel: string;
  type?: string;
  title?: string;
}

export function isValidCollectionId(id: string): boolean {
  return COLLECTION_ID_RE.test(id);
}

/** Strict `bbox=minLon,minLat,maxLon,maxLat` parser (2D, CRS84). */
export function parseBbox(raw: string): Bbox | null {
  const parts = raw.split(",");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    const t = part.trim();
    if (!DECIMAL_RE.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    nums.push(n);
  }
  const [minLon, minLat, maxLon, maxLat] = nums as [number, number, number, number];
  if (minLon < -180 || maxLon > 180 || minLat < -90 || maxLat > 90) return null;
  // Antimeridian-crossing boxes (minLon > maxLon) are not supported.
  if (minLon > maxLon || minLat > maxLat) return null;
  return [minLon, minLat, maxLon, maxLat];
}

function single(params: URLSearchParams, name: string): { ok: true; value: string | null } | { ok: false } {
  const all = params.getAll(name);
  if (all.length > 1) return { ok: false };
  return { ok: true, value: all[0] ?? null };
}

/**
 * Parses OGC items query parameters. A `limit` above the maximum is clamped
 * (OGC Part 1 §7.15.3 permits this); malformed values are rejected.
 */
export function parseItemsQuery(
  params: URLSearchParams
): { ok: true; value: ItemsQuery } | { ok: false; error: string } {
  const limitRaw = single(params, "limit");
  const offsetRaw = single(params, "offset");
  const bboxRaw = single(params, "bbox");
  const metricRaw = single(params, "metric");
  const scaleRaw = single(params, "scale");
  if (!limitRaw.ok || !offsetRaw.ok || !bboxRaw.ok || !metricRaw.ok || !scaleRaw.ok) {
    return { ok: false, error: "Query parameters may not be repeated" };
  }

  let limit = OGC_DEFAULT_LIMIT;
  if (limitRaw.value !== null) {
    if (!NON_NEGATIVE_INT_RE.test(limitRaw.value)) return { ok: false, error: "limit must be a positive integer" };
    const n = Number(limitRaw.value);
    if (n < 1) return { ok: false, error: "limit must be a positive integer" };
    limit = Math.min(n, OGC_MAX_LIMIT);
  }

  let offset = 0;
  if (offsetRaw.value !== null) {
    if (!NON_NEGATIVE_INT_RE.test(offsetRaw.value)) return { ok: false, error: "offset must be a non-negative integer" };
    offset = Number(offsetRaw.value);
    if (offset > OGC_MAX_OFFSET) return { ok: false, error: `offset may not exceed ${OGC_MAX_OFFSET}` };
  }

  let bbox: Bbox | null = null;
  if (bboxRaw.value !== null) {
    bbox = parseBbox(bboxRaw.value);
    if (!bbox) return { ok: false, error: "bbox must be minLon,minLat,maxLon,maxLat in CRS84" };
  }

  let metric: string | null = null;
  if (metricRaw.value !== null) {
    if (!METRIC_ID_RE.test(metricRaw.value)) return { ok: false, error: "Invalid metric" };
    metric = metricRaw.value;
  }

  let scale: GeoScale | null = null;
  if (scaleRaw.value !== null) {
    const match = GEO_SCALES.find((s) => s === scaleRaw.value);
    if (!match) return { ok: false, error: "Invalid scale" };
    scale = match;
  }

  return { ok: true, value: { limit, offset, bbox, metric, scale } };
}

// ── Suppression ─────────────────────────────────────────────────────────────

export interface ObservationValues {
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  numerator: number | null;
  denominator: number | null;
  suppression: SuppressionReason;
}

/**
 * Stored suppression wins. For `REPORTED_INCIDENT` rows still marked NONE,
 * coverage below `nibrsCoverageFloor` is treated as LOW_COVERAGE (same rule
 * as state-summary / longitudinal / bivariate). Survey metrics are unchanged.
 */
export function effectiveSuppression(
  o: { suppression: SuppressionReason; coverage: number | null; measureType: MeasureType },
  nibrsCoverageFloor?: number
): SuppressionReason {
  if (o.suppression !== "NONE") return o.suppression;
  if (
    typeof nibrsCoverageFloor === "number" &&
    Number.isFinite(nibrsCoverageFloor) &&
    isReportedIncident(o.measureType) &&
    o.coverage !== null &&
    Number.isFinite(o.coverage) &&
    o.coverage < nibrsCoverageFloor
  ) {
    return "LOW_COVERAGE";
  }
  return "NONE";
}

/** Returns publishable estimate fields: all null whenever suppressed. */
export function redactSuppressed(o: ObservationValues): Omit<ObservationValues, "suppression"> {
  if (o.suppression !== "NONE") {
    return { value: null, ciLow: null, ciHigh: null, numerator: null, denominator: null };
  }
  return {
    value: o.value,
    ciLow: o.ciLow,
    ciHigh: o.ciHigh,
    numerator: o.numerator,
    denominator: o.denominator,
  };
}

// ── Collections ─────────────────────────────────────────────────────────────

const currentReleaseArgs = {
  where: { isCurrent: true },
  orderBy: [{ releasedAt: "desc" as const }, { createdAt: "desc" as const }],
  take: 1,
};

const collectionInclude = {
  releases: currentReleaseArgs,
  metrics: { orderBy: [{ isDefault: "desc" as const }, { code: "asc" as const }] },
} satisfies Prisma.GeoDatasetInclude;

type DatasetWithRelease = Prisma.GeoDatasetGetPayload<{ include: typeof collectionInclude }>;
type ReleaseRow = DatasetWithRelease["releases"][number];

export interface OgcExtent {
  spatial: { bbox: number[][]; crs: string };
  temporal: { interval: (string | null)[][]; trs: string };
}

export interface OgcCollection {
  id: string;
  title: string;
  description: string | null;
  itemType: "feature";
  crs: string[];
  storageCrs: string;
  extent: OgcExtent;
  links: OgcLink[];
  /** Non-standard provenance members (OGC allows extension members). */
  license: string | null;
  sourceAgency: string;
  sourceUrl: string;
  isCommunityMirror: boolean;
  provenanceNote: string | null;
  release: {
    id: string;
    label: string;
    vintage: string;
    releasedAt: string | null;
    frozenAt: string | null;
    contentSha256: string | null;
  };
  metrics: { id: string; code: string; label: string; unit: string | null; measureType: MeasureType; isDefault: boolean }[];
}

function parseHttpOrigin(raw: string): string | null {
  try {
    const u = new URL(raw.includes("://") ? raw : `https://${raw}`);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    if (!u.hostname) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/**
 * Origin used in OGC `links`. Host / X-Forwarded-Host are never trusted:
 * a spoofed Host would otherwise be copied into every collection and item href.
 *
 * Loopback `nextUrl.origin` is allowed outside production (dev / vitest).
 * Otherwise AUTH_URL / NEXTAUTH_URL is the canonical origin. If neither is
 * usable, hrefs are origin-relative (`/api/geo/ogc/...`).
 */
export function resolveOgcOrigin(
  request: { nextUrl: URL },
  env: NodeJS.ProcessEnv = process.env
): string {
  const fromUrl = parseHttpOrigin(request.nextUrl.origin);
  if (
    fromUrl &&
    isLoopbackHostname(new URL(fromUrl).hostname) &&
    env.NODE_ENV !== "production"
  ) {
    return fromUrl;
  }
  for (const candidate of [env.AUTH_URL, env.NEXTAUTH_URL]) {
    const configured = candidate?.trim();
    if (!configured) continue;
    const origin = parseHttpOrigin(configured);
    if (origin) return origin;
  }
  return "";
}

function trimBase(base: string): string {
  return base.replace(/\/+$/, "");
}

export function collectionsUrl(base: string): string {
  return `${trimBase(base)}/api/geo/ogc/collections`;
}

export function itemsUrl(base: string, collectionId: string): string {
  return `${collectionsUrl(base)}/${encodeURIComponent(collectionId)}/items`;
}

async function computeExtent(release: ReleaseRow): Promise<OgcExtent> {
  const [units, periods] = await Promise.all([
    prisma.geoUnit.aggregate({
      where: {
        observations: { some: { releaseId: release.id } },
        lat: { not: null, gte: -90, lte: 90 },
        lon: { not: null, gte: -180, lte: 180 },
      },
      _min: { lat: true, lon: true },
      _max: { lat: true, lon: true },
    }),
    prisma.geoObservation.aggregate({
      where: { releaseId: release.id },
      _min: { periodStart: true },
      _max: { periodEnd: true },
    }),
  ]);
  const { _min: mn, _max: mx } = units;
  const bbox =
    mn.lon !== null && mn.lat !== null && mx.lon !== null && mx.lat !== null
      ? [mn.lon, mn.lat, mx.lon, mx.lat]
      : [-180, -90, 180, 90];
  const start = periods._min.periodStart;
  const end = periods._max.periodEnd;
  return {
    spatial: { bbox: [bbox], crs: OGC_CRS84 },
    temporal: {
      interval: [[start != null ? `${start}-01-01T00:00:00Z` : null, end != null ? `${end}-12-31T23:59:59Z` : null]],
      trs: "http://www.opengis.net/def/uom/ISO-8601/0/Gregorian",
    },
  };
}

async function toCollection(dataset: DatasetWithRelease, release: ReleaseRow, base: string): Promise<OgcCollection> {
  const items = itemsUrl(base, dataset.slug);
  return {
    id: dataset.slug,
    title: dataset.name,
    description: dataset.description,
    itemType: "feature",
    crs: [OGC_CRS84],
    storageCrs: OGC_CRS84,
    extent: await computeExtent(release),
    links: [
      { href: items, rel: "items", type: "application/geo+json", title: `${dataset.name} features` },
      { href: collectionsUrl(base), rel: "parent", type: "application/json", title: "Collections" },
      ...(dataset.sourceUrl ? [{ href: dataset.sourceUrl, rel: "describedby", title: dataset.sourceAgency }] : []),
    ],
    license: dataset.license,
    sourceAgency: dataset.sourceAgency,
    sourceUrl: dataset.sourceUrl,
    isCommunityMirror: dataset.isCommunityMirror,
    provenanceNote: dataset.provenanceNote,
    release: {
      id: release.id,
      label: release.releaseLabel,
      vintage: release.vintage,
      releasedAt: release.releasedAt?.toISOString() ?? null,
      frozenAt: release.frozenAt?.toISOString() ?? null,
      contentSha256: release.contentSha256,
    },
    metrics: dataset.metrics.map((m) => ({
      id: m.id,
      code: m.code,
      label: m.label,
      unit: m.unit,
      measureType: m.measureType,
      isDefault: m.isDefault,
    })),
  };
}

/** Only datasets with a current release are exposed as collections. */
export async function listOgcCollections(base: string): Promise<{ links: OgcLink[]; collections: OgcCollection[] }> {
  const datasets = await prisma.geoDataset.findMany({
    include: collectionInclude,
    orderBy: { slug: "asc" },
  });
  const collections: OgcCollection[] = [];
  for (const ds of datasets) {
    const release = ds.releases[0];
    if (release) collections.push(await toCollection(ds, release, base));
  }
  return {
    links: [
      { href: collectionsUrl(base), rel: "self", type: "application/json", title: "Collections" },
    ],
    collections,
  };
}

async function findCollection(id: string): Promise<DatasetWithRelease | null> {
  if (!isValidCollectionId(id)) return null;
  return prisma.geoDataset.findFirst({
    where: { OR: [{ slug: id }, { id }] },
    include: collectionInclude,
  });
}

// ── Items ───────────────────────────────────────────────────────────────────

export interface OgcFeature {
  type: "Feature";
  id: string;
  geometry: { type: "Point"; coordinates: [number, number] } | null;
  properties: {
    geoUnitId: string;
    name: string;
    scale: GeoScale;
    code: string;
    stateCode: string | null;
    metricId: string;
    metricCode: string;
    metricLabel: string;
    unit: string | null;
    measureType: MeasureType;
    value: number | null;
    ciLow: number | null;
    ciHigh: number | null;
    numerator: number | null;
    denominator: number | null;
    coverage: number | null;
    suppression: SuppressionReason;
    periodStart: number | null;
    periodEnd: number | null;
    footnote: string | null;
    releaseId: string;
    releaseLabel: string;
    vintage: string;
    frozenAt: string | null;
  };
}

export interface OgcFeatureCollection {
  type: "FeatureCollection";
  numberMatched: number;
  numberReturned: number;
  timeStamp: string;
  links: OgcLink[];
  features: OgcFeature[];
}

export type ItemsResult =
  | { status: "ok"; body: OgcFeatureCollection }
  | { status: "not_found"; error: string };

function pageHref(base: string, collectionId: string, q: ItemsQuery, offset: number): string {
  const sp = new URLSearchParams();
  sp.set("limit", String(q.limit));
  sp.set("offset", String(offset));
  if (q.bbox) sp.set("bbox", q.bbox.join(","));
  if (q.metric) sp.set("metric", q.metric);
  if (q.scale) sp.set("scale", q.scale);
  return `${itemsUrl(base, collectionId)}?${sp.toString()}`;
}

export function buildPageLinks(
  base: string,
  collectionId: string,
  q: ItemsQuery,
  numberMatched: number,
  numberReturned: number
): OgcLink[] {
  const links: OgcLink[] = [
    { href: pageHref(base, collectionId, q, q.offset), rel: "self", type: "application/geo+json" },
  ];
  const nextOffset = q.offset + q.limit;
  if (q.offset + numberReturned < numberMatched && nextOffset <= OGC_MAX_OFFSET) {
    links.push({ href: pageHref(base, collectionId, q, nextOffset), rel: "next", type: "application/geo+json" });
  }
  if (q.offset > 0) {
    links.push({
      href: pageHref(base, collectionId, q, Math.max(0, q.offset - q.limit)),
      rel: "prev",
      type: "application/geo+json",
    });
  }
  // No single-collection endpoint exists yet; the collection's metadata is
  // served by the collections list.
  links.push({ href: collectionsUrl(base), rel: "collection", type: "application/json", title: collectionId });
  return links;
}

const observationSelect = {
  id: true,
  value: true,
  ciLow: true,
  ciHigh: true,
  numerator: true,
  denominator: true,
  coverage: true,
  suppression: true,
  periodStart: true,
  periodEnd: true,
  footnote: true,
  geoUnit: { select: { id: true, name: true, scale: true, code: true, stateCode: true, lat: true, lon: true } },
  metric: { select: { id: true, code: true, label: true, unit: true, measureType: true } },
} satisfies Prisma.GeoObservationSelect;

type ObservationRow = Prisma.GeoObservationGetPayload<{ select: typeof observationSelect }>;

export function toFeature(
  row: ObservationRow,
  release: ReleaseRow,
  nibrsCoverageFloor?: number
): OgcFeature {
  const { geoUnit: u, metric: m } = row;
  const geometry =
    u.lat !== null &&
    u.lon !== null &&
    Number.isFinite(u.lat) &&
    Number.isFinite(u.lon) &&
    u.lat >= -90 &&
    u.lat <= 90 &&
    u.lon >= -180 &&
    u.lon <= 180
      ? { type: "Point" as const, coordinates: [u.lon, u.lat] as [number, number] }
      : null;
  const suppression = effectiveSuppression(
    { suppression: row.suppression, coverage: row.coverage, measureType: m.measureType },
    nibrsCoverageFloor
  );
  return {
    type: "Feature",
    id: `${u.id}|${m.id}`,
    geometry,
    properties: {
      geoUnitId: u.id,
      name: u.name,
      scale: u.scale,
      code: u.code,
      stateCode: u.stateCode,
      metricId: m.id,
      metricCode: m.code,
      metricLabel: m.label,
      unit: m.unit,
      measureType: m.measureType,
      ...redactSuppressed({ ...row, suppression }),
      coverage: row.coverage,
      suppression,
      periodStart: row.periodStart,
      periodEnd: row.periodEnd,
      footnote: row.footnote,
      releaseId: release.id,
      releaseLabel: release.releaseLabel,
      vintage: release.vintage,
      frozenAt: release.frozenAt?.toISOString() ?? null,
    },
  };
}

export async function getOgcCollectionItems(
  collectionId: string,
  q: ItemsQuery,
  base: string,
  opts: { now?: Date; nibrsCoverageFloor?: number } = {}
): Promise<ItemsResult> {
  const now = opts.now ?? new Date();
  const dataset = await findCollection(collectionId);
  const release = dataset?.releases[0];
  if (!dataset || !release) return { status: "not_found", error: "Collection not found" };

  let metricId: string | null = null;
  if (q.metric) {
    const metric = dataset.metrics.find((m) => m.id === q.metric || m.code === q.metric);
    if (!metric) return { status: "not_found", error: "Metric not found in collection" };
    metricId = metric.id;
  }

  const unitWhere: Prisma.GeoUnitWhereInput = {
    ...(q.scale ? { scale: q.scale } : {}),
    ...(q.bbox
      ? {
          lon: { gte: q.bbox[0], lte: q.bbox[2] },
          lat: { gte: q.bbox[1], lte: q.bbox[3] },
        }
      : {}),
  };
  const where: Prisma.GeoObservationWhereInput = {
    releaseId: release.id,
    ...(metricId ? { metricId } : {}),
    ...(Object.keys(unitWhere).length > 0 ? { geoUnit: unitWhere } : {}),
  };

  const [numberMatched, rows] = await Promise.all([
    prisma.geoObservation.count({ where }),
    prisma.geoObservation.findMany({
      where,
      select: observationSelect,
      orderBy: [{ geoUnitId: "asc" }, { metricId: "asc" }],
      skip: q.offset,
      take: q.limit,
    }),
  ]);

  const features = rows.map((r) => toFeature(r, release, opts.nibrsCoverageFloor));
  const canonicalId = dataset.slug;
  return {
    status: "ok",
    body: {
      type: "FeatureCollection",
      numberMatched,
      numberReturned: features.length,
      timeStamp: now.toISOString(),
      links: buildPageLinks(base, canonicalId, q, numberMatched, features.length),
      features,
    },
  };
}
