import { Prisma, type GeoScale } from "@prisma/client";
import { prisma, resolveDatabaseMode, type DatabaseMode } from "@/lib/db";

/**
 * Optional, hosted-only radius search over `geo_unit_postgis.centroid`.
 *
 * The side table and the PostGIS extension come from
 * `prisma/hosted-sql/postgis-geo-units.sql`, which is deliberately NOT a Prisma
 * migration: desktop/Electron runs on embedded PGlite, which has no PostGIS.
 *
 * Every entry point returns a discriminated result instead of throwing, so a
 * desktop build (or a hosted database without the side table) degrades to
 * `{ available: false, reason }` and callers can hide the feature.
 */

export const RADIUS_MAX_METERS = 500_000;
export const RADIUS_MAX_LIMIT = 500;
export const RADIUS_DEFAULT_LIMIT = 50;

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
] as const satisfies readonly GeoScale[];

export interface RadiusQueryInput {
  lat: unknown;
  lon: unknown;
  radiusMeters: unknown;
  limit?: unknown;
  scale?: unknown;
}

export interface RadiusQuery {
  lat: number;
  lon: number;
  radiusMeters: number;
  limit: number;
  scale: GeoScale | null;
}

export interface RadiusHit {
  geoUnitId: string;
  scale: GeoScale;
  code: string;
  name: string;
  stateCode: string | null;
  lat: number | null;
  lon: number | null;
  distanceMeters: number;
}

export type PostgisUnavailableReason =
  | "local_mode"
  | "unconfigured"
  | "postgis_missing"
  | "side_table_missing"
  | "probe_failed"
  | "query_failed";

export type PostgisRadiusResult =
  | { status: "ok"; available: true; query: RadiusQuery; results: RadiusHit[] }
  | { status: "unavailable"; available: false; reason: PostgisUnavailableReason }
  | { status: "invalid"; available: false; reason: "invalid_input"; issues: string[] };

/** Minimal client surface so tests can inject a fake or a bare PGlite. */
export interface RawQueryClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface PostgisDeps {
  /** Defaults to the mode resolved from the process environment. */
  mode?: DatabaseMode;
  /** Defaults to the shared `prisma` client. */
  client?: RawQueryClient;
}

function toNumber(raw: unknown): number | null {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim() !== "" && /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/.test(raw.trim())) {
    return Number(raw.trim());
  }
  return null;
}

/** Validates and normalizes radius input. Never throws. */
export function parseRadiusQuery(
  input: RadiusQueryInput
): { ok: true; value: RadiusQuery } | { ok: false; issues: string[] } {
  const issues: string[] = [];

  const lat = toNumber(input.lat);
  if (lat === null || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    issues.push("lat must be a finite number between -90 and 90");
  }
  const lon = toNumber(input.lon);
  if (lon === null || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    issues.push("lon must be a finite number between -180 and 180");
  }
  const radiusMeters = toNumber(input.radiusMeters);
  if (
    radiusMeters === null ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0 ||
    radiusMeters > RADIUS_MAX_METERS
  ) {
    issues.push(`radiusMeters must be a positive finite number no greater than ${RADIUS_MAX_METERS}`);
  }

  let limit = RADIUS_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null && input.limit !== "") {
    const n = toNumber(input.limit);
    if (n === null || !Number.isInteger(n) || n < 1 || n > RADIUS_MAX_LIMIT) {
      issues.push(`limit must be an integer between 1 and ${RADIUS_MAX_LIMIT}`);
    } else {
      limit = n;
    }
  }

  let scale: GeoScale | null = null;
  if (input.scale !== undefined && input.scale !== null && input.scale !== "") {
    const match = GEO_SCALES.find((s) => s === input.scale);
    if (!match) issues.push(`scale must be one of ${GEO_SCALES.join(", ")}`);
    else scale = match;
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    value: { lat: lat as number, lon: lon as number, radiusMeters: radiusMeters as number, limit, scale },
  };
}

function currentMode(deps?: PostgisDeps): DatabaseMode {
  return (
    deps?.mode ??
    resolveDatabaseMode({
      localMode: process.env.TITLEIX_LOCAL_MODE,
      databaseUrl: process.env.DATABASE_URL,
      nodeEnv: process.env.NODE_ENV,
    })
  );
}

function resolveClient(deps?: PostgisDeps): RawQueryClient {
  return deps?.client ?? (prisma as unknown as RawQueryClient);
}

/** Catalog probe; plain SQL with no PostGIS function calls, so it runs anywhere. */
export const POSTGIS_PROBE_SQL = Prisma.sql`
  SELECT
    EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis') AS "hasPostgis",
    (to_regclass('geo_unit_postgis') IS NOT NULL) AS "hasSideTable"
`;

/** Pure gate: non-postgres modes never reach the database. */
export function modeUnavailableReason(mode: DatabaseMode): PostgisUnavailableReason | null {
  switch (mode) {
    case "postgres":
      return null;
    case "unconfigured":
      return "unconfigured";
    case "embedded-disk":
    case "embedded-memory":
      return "local_mode";
  }
}

export async function probePostgis(
  deps?: PostgisDeps
): Promise<{ available: true } | { available: false; reason: PostgisUnavailableReason }> {
  const modeReason = modeUnavailableReason(currentMode(deps));
  if (modeReason) return { available: false, reason: modeReason };

  try {
    const client = resolveClient(deps);
    const rows = await client.$queryRaw<{ hasPostgis: boolean; hasSideTable: boolean }[]>(POSTGIS_PROBE_SQL);
    const row = rows[0];
    if (!row?.hasPostgis) return { available: false, reason: "postgis_missing" };
    if (!row.hasSideTable) return { available: false, reason: "side_table_missing" };
    return { available: true };
  } catch (error) {
    console.warn("[geo/postgis] availability probe failed", error instanceof Error ? error.message : error);
    return { available: false, reason: "probe_failed" };
  }
}

/**
 * Parameterized radius query. Every user value is a bound parameter; the only
 * conditional fragment (`scale`) is itself a parameterized `Prisma.sql`.
 */
export function buildRadiusSql(q: RadiusQuery): Prisma.Sql {
  const origin = Prisma.sql`ST_SetSRID(ST_MakePoint(${q.lon}::double precision, ${q.lat}::double precision), 4326)::geography`;
  const scaleFilter = q.scale ? Prisma.sql`AND u.scale = ${q.scale}::geo_scale` : Prisma.empty;
  return Prisma.sql`
    SELECT
      u.id AS "geoUnitId",
      u.scale::text AS "scale",
      u.code AS "code",
      u.name AS "name",
      u.state_code AS "stateCode",
      u.lat AS "lat",
      u.lon AS "lon",
      ST_Distance(p.centroid, ${origin}) AS "distanceMeters"
    FROM geo_unit_postgis p
    JOIN geo_units u ON u.id = p.geo_unit_id
    WHERE p.centroid IS NOT NULL
      AND ST_DWithin(p.centroid, ${origin}, ${q.radiusMeters}::double precision)
      ${scaleFilter}
    ORDER BY "distanceMeters" ASC, u.id ASC
    LIMIT ${q.limit}::integer
  `;
}

export async function findGeoUnitsWithinRadius(
  input: RadiusQueryInput,
  deps?: PostgisDeps
): Promise<PostgisRadiusResult> {
  const parsed = parseRadiusQuery(input);
  if (!parsed.ok) {
    return { status: "invalid", available: false, reason: "invalid_input", issues: parsed.issues };
  }

  const probe = await probePostgis(deps);
  if (!probe.available) return { status: "unavailable", available: false, reason: probe.reason };

  try {
    const client = resolveClient(deps);
    const rows = await client.$queryRaw<
      {
        geoUnitId: string;
        scale: string;
        code: string;
        name: string;
        stateCode: string | null;
        lat: number | null;
        lon: number | null;
        distanceMeters: number | string;
      }[]
    >(buildRadiusSql(parsed.value));
    const results: RadiusHit[] = rows.map((r) => ({
      geoUnitId: r.geoUnitId,
      scale: r.scale as GeoScale,
      code: r.code,
      name: r.name,
      stateCode: r.stateCode,
      lat: r.lat,
      lon: r.lon,
      distanceMeters: Number(r.distanceMeters),
    }));
    return { status: "ok", available: true, query: parsed.value, results };
  } catch (error) {
    console.warn("[geo/postgis] radius query failed", error instanceof Error ? error.message : error);
    return { status: "unavailable", available: false, reason: "query_failed" };
  }
}
