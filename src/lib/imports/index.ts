/**
 * Custom data piping (`/library/data/import`): parse a payload, detect the
 * geo/bill key, validate rows against a dynamic schema, then commit atomically.
 *
 *   parsers.ts     — raw text/JSON/GeoJSON/TopoJSON/datapackage/ArcGIS → table
 *   geo-detect.ts  — which column is the key, and which kind of key
 *   validator.ts   — typed row validation, errors.csv, atomic import commit
 */
export * from "./parsers";
export * from "./geo-detect";
export * from "./validator";
