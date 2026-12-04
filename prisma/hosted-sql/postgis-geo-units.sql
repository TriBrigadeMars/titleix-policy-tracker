-- =============================================================================
-- HOSTED-ONLY: optional PostGIS side table for geo_units
-- =============================================================================
--
-- !!! NEVER MOVE THIS FILE INTO prisma/migrations/ !!!
--
-- Every file under prisma/migrations/ is replayed by the Electron desktop
-- runtime on embedded PGlite (src/lib/local-runtime/pglite-bootstrap.ts).
-- PGlite does not ship PostGIS, so `CREATE EXTENSION postgis` there would
-- break first launch for every desktop user. A unit test
-- (src/lib/geo/postgis-radius.test.ts) fails if PostGIS DDL ever appears
-- in prisma/migrations/.
--
-- Scope
--   * Hosted Postgres only, on a server that has the PostGIS packages
--     installed and a role allowed to CREATE EXTENSION.
--   * Purely additive: the Prisma schema does not model this table, and no
--     core feature depends on it. src/lib/geo/postgis-radius.ts probes for the
--     extension and the table and reports `available: false` when absent.
--
-- How to apply (after `prisma migrate deploy`, because it references geo_units):
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/hosted-sql/postgis-geo-units.sql
--
-- Idempotent: safe to re-run after every geo ingest to refresh centroids.
--
-- Caveat: `prisma migrate dev` diffs the live database against the Prisma
-- schema and will report this table (and PostGIS's spatial_ref_sys) as drift.
-- Use it only against development databases that do NOT have this file
-- applied. `prisma migrate deploy` does not perform that drift check.
-- =============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS geo_unit_postgis (
  geo_unit_id TEXT PRIMARY KEY REFERENCES geo_units(id) ON DELETE CASCADE,
  centroid    geography(Point, 4326),
  geom        geometry(MultiPolygon, 4326),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS geo_unit_postgis_centroid_gist
  ON geo_unit_postgis USING GIST (centroid);

CREATE INDEX IF NOT EXISTS geo_unit_postgis_geom_gist
  ON geo_unit_postgis USING GIST (geom);

-- Backfill / refresh centroids from geo_units(lon, lat). Out-of-range
-- coordinates are skipped rather than failing the whole script. Rows whose
-- centroid is unchanged are not rewritten, so updated_at stays meaningful.
INSERT INTO geo_unit_postgis (geo_unit_id, centroid, updated_at)
SELECT
  u.id,
  ST_SetSRID(ST_MakePoint(u.lon, u.lat), 4326)::geography,
  now()
FROM geo_units u
WHERE u.lat IS NOT NULL
  AND u.lon IS NOT NULL
  AND u.lat BETWEEN -90 AND 90
  AND u.lon BETWEEN -180 AND 180
ON CONFLICT (geo_unit_id) DO UPDATE
  SET centroid   = EXCLUDED.centroid,
      updated_at = now()
  WHERE ST_AsBinary(geo_unit_postgis.centroid) IS DISTINCT FROM ST_AsBinary(EXCLUDED.centroid);

-- A unit whose coordinates were removed or fall out of range must not keep a
-- stale point (the INSERT above skips those rows rather than upserting NULL).
UPDATE geo_unit_postgis p
SET centroid = NULL,
    updated_at = now()
FROM geo_units u
WHERE u.id = p.geo_unit_id
  AND p.centroid IS NOT NULL
  AND (
    u.lat IS NULL OR u.lon IS NULL
    OR u.lat NOT BETWEEN -90 AND 90
    OR u.lon NOT BETWEEN -180 AND 180
  );

COMMIT;
