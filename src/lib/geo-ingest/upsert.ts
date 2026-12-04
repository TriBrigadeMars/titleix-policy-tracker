/**
 * Chunked, set-based upserts for the spatial tables.
 *
 * Each chunk is ONE statement: `INSERT … SELECT … FROM unnest($1::text[], …)
 * ON CONFLICT … DO UPDATE`, sent through a tagged `tx.$executeRaw` so every
 * value is a bound parameter. pglite-prisma-adapter forwards JS arrays as
 * Postgres array parameters (verified in local-runtime/pglite-compat.test.ts),
 * so this works unchanged on PGlite and hosted Postgres.
 *
 * Callers run these inside `prisma.$transaction(async (tx) => …)`;
 * `writeGeoRows` does that for a whole payload.
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { assertObservationInvariant, finiteOrNull, type NormalizedObservation } from "./ethics";
import { GEO_SCALES, type GeoCrosswalkInput, type GeoUnitInput } from "./types";

export type GeoTx = Prisma.TransactionClient;

export const DEFAULT_CHUNK_SIZE = 2000;
export const DEFAULT_TRANSACTION_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_GEO_VINTAGE = "2022";

export interface ChunkOptions {
  chunkSize?: number;
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`chunkSize must be a positive integer (got ${size})`);
  }
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Keep the last row for each key. A single INSERT … ON CONFLICT DO UPDATE
 * statement fails if two of its rows hit the same key.
 */
export function dedupeBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const map = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    map.delete(k);
    map.set(k, item);
  }
  return [...map.values()];
}

const SCALE_RANK = new Map<string, number>(GEO_SCALES.map((s, i) => [s, i]));

/**
 * Order units so a parent in the same batch is written before its children
 * (parent_id is a foreign key and chunks are separate statements).
 */
export function orderUnitsParentsFirst(units: readonly GeoUnitInput[]): GeoUnitInput[] {
  const byId = new Map(units.map((u) => [u.id, u]));
  const depth = new Map<string, number>();
  const depthOf = (u: GeoUnitInput, seen: Set<string>): number => {
    const cached = depth.get(u.id);
    if (cached !== undefined) return cached;
    const parent = u.parentId ? byId.get(u.parentId) : undefined;
    if (!parent) {
      depth.set(u.id, 0);
      return 0;
    }
    if (seen.has(u.id)) throw new Error(`Cycle in geo unit parents at "${u.id}"`);
    seen.add(u.id);
    const d = depthOf(parent, seen) + 1;
    depth.set(u.id, d);
    return d;
  };
  return [...units]
    .map((u, i) => ({ u, i, d: depthOf(u, new Set()) }))
    .sort(
      (a, b) =>
        a.d - b.d ||
        (SCALE_RANK.get(a.u.scale) ?? 99) - (SCALE_RANK.get(b.u.scale) ?? 99) ||
        a.i - b.i
    )
    .map((x) => x.u);
}

/** Bound-parameter text for a Postgres `double precision[4]`; never interpolates raw SQL. */
export function bboxLiteral(bbox: number[] | undefined): string | null {
  if (!bbox || bbox.length === 0) return null;
  if (bbox.length !== 4 || bbox.some((n) => typeof n !== "number" || !Number.isFinite(n))) {
    throw new Error(`bbox must be [minLon, minLat, maxLon, maxLat] (got ${JSON.stringify(bbox)})`);
  }
  return `{${bbox[0]},${bbox[1]},${bbox[2]},${bbox[3]}}`;
}

/**
 * PostgreSQL text and jsonb cannot store U+0000: a raw NUL in a bound string
 * fails at the wire protocol / with `invalid byte sequence`, and a `\u0000`
 * escape fails the `::jsonb` cast. Reject it before the SQL with a RangeError
 * so `classifyGeoIngestError` records `InvalidValue` instead of an opaque
 * database failure.
 */
export function rejectNulText(
  fields: Readonly<Record<string, ReadonlyArray<string | null>>>
): void {
  for (const [label, values] of Object.entries(fields)) {
    for (const value of values) {
      if (value !== null && value.includes("\u0000")) {
        throw new RangeError(
          `geo ingest ${label} contains a NUL (U+0000) character, which PostgreSQL text columns cannot store`
        );
      }
    }
  }
}

/**
 * JSON-stringify unit metadata for the `::jsonb` cast, rejecting U+0000:
 * `JSON.stringify` escapes a raw NUL as the six-character `\u0000`, which
 * PostgreSQL jsonb refuses to store. The needle is deliberately conservative
 * (it also flags the literal text "\\u0000"), which has no legitimate use in
 * geospatial metadata.
 */
function stringifyMetadata(metadata: GeoUnitInput["metadata"]): string | null {
  if (metadata === undefined || metadata === null) return null;
  const json = JSON.stringify(metadata);
  if (json.includes("\\u0000")) {
    throw new RangeError(
      "geo ingest metadata contains a NUL (U+0000) character, which PostgreSQL jsonb cannot store"
    );
  }
  return json;
}

function requireFiniteOrNull(n: number | null | undefined, label: string): number | null {
  if (n === null || n === undefined) return null;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`${label} must be a finite number or null`);
  }
  return n;
}

export async function upsertGeoUnits(
  tx: GeoTx,
  units: readonly GeoUnitInput[],
  options: ChunkOptions = {}
): Promise<number> {
  const rows = orderUnitsParentsFirst(dedupeBy(units, (u) => u.id));
  let affected = 0;
  for (const part of chunk(rows, options.chunkSize ?? DEFAULT_CHUNK_SIZE)) {
    const ids = part.map((u) => u.id);
    const scales = part.map((u) => u.scale);
    const codes = part.map((u) => u.code);
    const names = part.map((u) => u.name);
    const stateCodes = part.map((u) => u.stateCode ?? null);
    const parentIds = part.map((u) => u.parentId ?? null);
    const vintages = part.map((u) => u.vintage ?? DEFAULT_GEO_VINTAGE);
    const lats = part.map((u) => finiteOrNull(u.lat));
    const lons = part.map((u) => finiteOrNull(u.lon));
    const bboxes = part.map((u) => bboxLiteral(u.bbox));
    const metadata = part.map((u) => stringifyMetadata(u.metadata));
    rejectNulText({
      id: ids,
      scale: scales,
      code: codes,
      name: names,
      state_code: stateCodes,
      parent_id: parentIds,
      vintage: vintages,
      bbox: bboxes,
      metadata,
    });
    affected += await tx.$executeRaw`
      INSERT INTO geo_units
        (id, scale, code, name, state_code, parent_id, vintage, lat, lon, bbox, metadata, created_at, updated_at)
      SELECT u.id, u.scale::geo_scale, u.code, u.name, u.state_code, u.parent_id, u.vintage,
             u.lat, u.lon,
             COALESCE(u.bbox::double precision[], ARRAY[]::double precision[]),
             u.metadata::jsonb, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
        FROM unnest(
          ${ids}::text[], ${scales}::text[], ${codes}::text[], ${names}::text[],
          ${stateCodes}::text[], ${parentIds}::text[], ${vintages}::text[],
          ${lats}::double precision[], ${lons}::double precision[],
          ${bboxes}::text[], ${metadata}::text[]
        ) AS u(id, scale, code, name, state_code, parent_id, vintage, lat, lon, bbox, metadata)
      ON CONFLICT (id) DO UPDATE SET
        scale = EXCLUDED.scale,
        code = EXCLUDED.code,
        name = EXCLUDED.name,
        state_code = COALESCE(EXCLUDED.state_code, geo_units.state_code),
        parent_id = COALESCE(EXCLUDED.parent_id, geo_units.parent_id),
        vintage = EXCLUDED.vintage,
        lat = COALESCE(EXCLUDED.lat, geo_units.lat),
        lon = COALESCE(EXCLUDED.lon, geo_units.lon),
        bbox = CASE WHEN cardinality(EXCLUDED.bbox) > 0 THEN EXCLUDED.bbox ELSE geo_units.bbox END,
        metadata = COALESCE(EXCLUDED.metadata, geo_units.metadata),
        updated_at = CURRENT_TIMESTAMP`;
  }
  return affected;
}

/** One observation row ready to write (metric code already resolved to id). */
export type GeoObservationRow = Omit<NormalizedObservation, "metricCode"> & {
  metricId: string;
};

export async function upsertGeoObservations(
  tx: GeoTx,
  releaseId: string,
  observations: readonly GeoObservationRow[],
  options: ChunkOptions = {}
): Promise<number> {
  const rows = dedupeBy(observations, (o) => `${o.metricId}\u0000${o.geoUnitId}`);
  rows.forEach(assertObservationInvariant);
  let affected = 0;
  for (const part of chunk(rows, options.chunkSize ?? DEFAULT_CHUNK_SIZE)) {
    const ids = part.map(() => randomUUID());
    const metricIds = part.map((o) => o.metricId);
    const geoUnitIds = part.map((o) => o.geoUnitId);
    const values = part.map((o) => requireFiniteOrNull(o.value, "value"));
    const ciLows = part.map((o) => requireFiniteOrNull(o.ciLow, "ciLow"));
    const ciHighs = part.map((o) => requireFiniteOrNull(o.ciHigh, "ciHigh"));
    const numerators = part.map((o) => requireFiniteOrNull(o.numerator, "numerator"));
    const denominators = part.map((o) => requireFiniteOrNull(o.denominator, "denominator"));
    const coverages = part.map((o) => requireFiniteOrNull(o.coverage, "coverage"));
    const suppressions = part.map((o) => o.suppression);
    const periodStarts = part.map((o) => o.periodStart);
    const periodEnds = part.map((o) => o.periodEnd);
    const footnotes = part.map((o) => o.footnote);
    rejectNulText({
      release_id: [releaseId],
      metric_id: metricIds,
      geo_unit_id: geoUnitIds,
      suppression: suppressions,
      footnote: footnotes,
    });
    affected += await tx.$executeRaw`
      INSERT INTO geo_observations
        (id, release_id, metric_id, geo_unit_id, value, ci_low, ci_high, numerator, denominator,
         coverage, suppression, period_start, period_end, footnote, created_at)
      SELECT o.id, ${releaseId}, o.metric_id, o.geo_unit_id, o.value, o.ci_low, o.ci_high,
             o.numerator, o.denominator, o.coverage, o.suppression::suppression_reason,
             o.period_start, o.period_end, o.footnote, CURRENT_TIMESTAMP
        FROM unnest(
          ${ids}::text[], ${metricIds}::text[], ${geoUnitIds}::text[],
          ${values}::double precision[], ${ciLows}::double precision[], ${ciHighs}::double precision[],
          ${numerators}::double precision[], ${denominators}::double precision[],
          ${coverages}::double precision[], ${suppressions}::text[],
          ${periodStarts}::integer[], ${periodEnds}::integer[], ${footnotes}::text[]
        ) AS o(id, metric_id, geo_unit_id, value, ci_low, ci_high, numerator, denominator,
               coverage, suppression, period_start, period_end, footnote)
      ON CONFLICT (release_id, metric_id, geo_unit_id) DO UPDATE SET
        value = EXCLUDED.value,
        ci_low = EXCLUDED.ci_low,
        ci_high = EXCLUDED.ci_high,
        numerator = EXCLUDED.numerator,
        denominator = EXCLUDED.denominator,
        coverage = EXCLUDED.coverage,
        suppression = EXCLUDED.suppression,
        period_start = EXCLUDED.period_start,
        period_end = EXCLUDED.period_end,
        footnote = EXCLUDED.footnote`;
  }
  return affected;
}

export async function upsertGeoCrosswalks(
  tx: GeoTx,
  crosswalks: readonly GeoCrosswalkInput[],
  options: ChunkOptions = {}
): Promise<number> {
  const rows = dedupeBy(
    crosswalks.map((c) => ({
      ...c,
      weight: requireFiniteOrNull(c.weight ?? 1, "weight") ?? 1,
      vintage: c.vintage ?? DEFAULT_GEO_VINTAGE,
    })),
    (c) => [c.fromGeoUnitId, c.toGeoUnitId, c.relationship, c.vintage].join("\u0000")
  );
  let affected = 0;
  for (const part of chunk(rows, options.chunkSize ?? DEFAULT_CHUNK_SIZE)) {
    const ids = part.map(() => randomUUID());
    const froms = part.map((c) => c.fromGeoUnitId);
    const tos = part.map((c) => c.toGeoUnitId);
    const relationships = part.map((c) => c.relationship);
    const weights = part.map((c) => c.weight);
    const vintages = part.map((c) => c.vintage);
    rejectNulText({
      from_geo_unit_id: froms,
      to_geo_unit_id: tos,
      relationship: relationships,
      vintage: vintages,
    });
    affected += await tx.$executeRaw`
      INSERT INTO geo_crosswalks (id, from_geo_unit_id, to_geo_unit_id, relationship, weight, vintage)
      SELECT * FROM unnest(
        ${ids}::text[], ${froms}::text[], ${tos}::text[], ${relationships}::text[],
        ${weights}::double precision[], ${vintages}::text[]
      )
      ON CONFLICT (from_geo_unit_id, to_geo_unit_id, relationship, vintage) DO UPDATE SET
        weight = EXCLUDED.weight`;
  }
  return affected;
}

export interface GeoRowsToWrite {
  units: readonly GeoUnitInput[];
  releaseId: string;
  observations: readonly GeoObservationRow[];
  crosswalks: readonly GeoCrosswalkInput[];
}

export interface WriteGeoRowsOptions extends ChunkOptions {
  transactionTimeoutMs?: number;
}

/** Write units, crosswalks and observations atomically in one transaction. */
export async function writeGeoRows(
  prisma: PrismaClient,
  rows: GeoRowsToWrite,
  options: WriteGeoRowsOptions = {}
): Promise<{ units: number; observations: number; crosswalks: number }> {
  const timeout = options.transactionTimeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS;
  return prisma.$transaction(
    async (tx) => {
      const units = await upsertGeoUnits(tx, rows.units, options);
      const crosswalks = await upsertGeoCrosswalks(tx, rows.crosswalks, options);
      const observations = await upsertGeoObservations(
        tx,
        rows.releaseId,
        rows.observations,
        options
      );
      return { units, observations, crosswalks };
    },
    { timeout, maxWait: timeout }
  );
}
