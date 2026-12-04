/**
 * Parsers for user-supplied import payloads.
 *
 * Every cell stays a string. Census FIPS, ZCTA and IPEDS UNITID codes routinely
 * carry significant leading zeros, and `Number()` would destroy them (and
 * silently corrupt a later join), so nothing in this module coerces a cell.
 * Typed conversion happens later, per mapped field, in `validator.ts`.
 *
 * The hard limits (`MAX_IMPORT_ROWS`, `MAX_IMPORT_COLUMNS`) keep a hostile or
 * accidental huge upload from exhausting memory. Truncation is reported in
 * `warnings`; malformed structure throws a `ParseError` with a stable code so
 * the API can answer 400 instead of 500.
 */
import { z } from "zod";
import { fetchArcgisAttributes, normalizeLayerUrl } from "@/lib/geo-ingest/arcgis";
import { DEFAULT_ALLOWED_HOSTS, type SafeFetchOptions } from "@/lib/net/safe-fetch";

/** Maximum data rows kept from one payload (header excluded). */
export const MAX_IMPORT_ROWS = 50_000;
/** Maximum columns kept from one payload. */
export const MAX_IMPORT_COLUMNS = 200;

/** Keys that must never be used as own-property names on parsed records. */
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isUnsafeObjectKey(name: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(name);
}

function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export type ImportSourceKind = "FILE" | "URL" | "ARCGIS" | "DATAPACKAGE";

export interface ParsedTable {
  headers: string[];
  rows: Record<string, string>[];
  sourceKind: ImportSourceKind;
  warnings: string[];
}

export type ParseErrorCode =
  | "MALFORMED_DELIMITED"
  | "DUPLICATE_HEADER"
  | "INVALID_JSON"
  | "UNSUPPORTED_JSON"
  | "INVALID_GEOJSON"
  | "INVALID_TOPOJSON"
  | "INVALID_DATAPACKAGE"
  | "EXTERNAL_RESOURCE"
  | "INVALID_RESOURCE_DATA";

export class ParseError extends Error {
  constructor(
    readonly code: ParseErrorCode,
    message: string
  ) {
    super(message);
    this.name = "ParseError";
  }
}

// ---------------------------------------------------------------------------
// Delimited text
// ---------------------------------------------------------------------------

type Delimiter = "," | "\t" | ";";

const DELIMITER_LABEL: Record<Delimiter, string> = {
  ",": "comma",
  "\t": "tab",
  ";": "semicolon",
};

/** Auto-detect from the first line; tab and semicolon only win when commoner. */
function detectDelimiter(firstLine: string): Delimiter {
  const counts: Record<Delimiter, number> = { ",": 0, "\t": 0, ";": 0 };
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === "," || ch === "\t" || ch === ";") counts[ch]++;
  }
  let best: Delimiter = ",";
  for (const d of [",", "\t", ";"] as const) {
    if (counts[d] > counts[best]) best = d;
  }
  return best;
}

interface ScanResult {
  rows: string[][];
  truncatedRows: boolean;
  truncatedColumns: boolean;
}

/**
 * RFC 4180 scanner mirroring `geo-ingest/bulk.parseDelimitedRows` (quoted cells,
 * doubled quotes, CRLF) with explicit row/column caps instead of unbounded
 * growth. A blank line is dropped rather than becoming an empty record.
 */
function scanDelimited(text: string, delimiter: Delimiter, maxColumns: number): ScanResult {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let truncatedRows = false;
  let truncatedColumns = false;
  let i = 0;
  const n = src.length;

  const endRow = () => {
    if (row.length < maxColumns) row.push(cell);
    else truncatedColumns = true;
    rows.push(row);
    row = [];
    cell = "";
  };

  while (i < n) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === "") {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      if (row.length < maxColumns) row.push(cell);
      else truncatedColumns = true;
      cell = "";
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      endRow();
      i += ch === "\r" && src[i + 1] === "\n" ? 2 : 1;
      if (rows.length >= MAX_IMPORT_ROWS + 1) {
        truncatedRows = true;
        break;
      }
      continue;
    }
    cell += ch;
    i++;
  }
  if (inQuotes) {
    throw new ParseError("MALFORMED_DELIMITED", "Unterminated quoted field in delimited input");
  }
  if (cell !== "" || row.length > 0) endRow();

  return {
    rows: rows.filter((r) => !(r.length === 1 && r[0] === "")),
    truncatedRows,
    truncatedColumns,
  };
}

/** Trim header cells, name blank ones, cap the width, and reject duplicates. */
function normalizeHeaders(raw: readonly string[], warnings: string[]): string[] {
  let source = raw;
  if (source.length > MAX_IMPORT_COLUMNS) {
    warnings.push(`Kept the first ${MAX_IMPORT_COLUMNS} columns; the rest were ignored`);
    source = source.slice(0, MAX_IMPORT_COLUMNS);
  }
  const seen = new Set<string>();
  const headers: string[] = [];
  const named: number[] = [];
  for (let i = 0; i < source.length; i++) {
    let name = source[i].trim();
    if (!name) {
      name = `column_${i + 1}`;
      while (seen.has(name)) name = `${name}_`;
      named.push(i + 1);
    }
    if (isUnsafeObjectKey(name)) {
      const original = name;
      name = `column_${name}`;
      while (seen.has(name)) name = `${name}_`;
      warnings.push(
        `Renamed reserved column header "${original}" to "${name}" so it cannot pollute objects`
      );
    }
    if (seen.has(name)) {
      throw new ParseError("DUPLICATE_HEADER", `Duplicate column header "${name}"`);
    }
    seen.add(name);
    headers.push(name);
  }
  if (named.length > 0) {
    warnings.push(
      `Named ${named.length} blank column header${named.length === 1 ? "" : "s"} (${named
        .slice(0, 5)
        .map((n) => `column ${n}`)
        .join(", ")}${named.length > 5 ? ", …" : ""})`
    );
  }
  return headers;
}

/**
 * Build records, padding short rows and warning once about extra cells.
 *
 * `alignedCells` marks object-family tables whose cell arrays are positionally
 * aligned with the pre-cap header list; any excess there is the column cap
 * that `normalizeHeaders` already reported, so no misleading ragged-row
 * warning is added on top of it.
 */
function rowsFromCells(
  headers: readonly string[],
  cells: readonly string[][],
  warnings: string[],
  alignedCells = false
): Record<string, string>[] {
  let extraReported = false;
  const rows: Record<string, string>[] = [];
  for (const cellsRow of cells) {
    const rec = emptyRecord<string>();
    for (let i = 0; i < headers.length; i++) rec[headers[i]] = cellsRow[i] ?? "";
    if (!extraReported && !alignedCells && cellsRow.length > headers.length) {
      warnings.push(
        `Some rows have ${cellsRow.length} cells but there are ${headers.length} headers; extra cells were dropped`
      );
      extraReported = true;
    }
    rows.push(rec);
  }
  return rows;
}

function limitRows<T>(rows: T[], warnings: string[]): T[] {
  if (rows.length <= MAX_IMPORT_ROWS) return rows;
  warnings.push(
    `Kept the first ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows; ${(
      rows.length - MAX_IMPORT_ROWS
    ).toLocaleString("en-US")} more were ignored`
  );
  return rows.slice(0, MAX_IMPORT_ROWS);
}

/**
 * Parse CSV/TSV text into headers + string records.
 *
 * The delimiter is explicit when given, otherwise auto-detected from the first
 * line (comma, tab or semicolon). `sourceKind` is always `"FILE"`; a caller
 * ingesting a downloaded URL overrides it with `"URL"`.
 */
export function parseDelimitedText(text: string, delimiter?: "," | "\t"): ParsedTable {
  const warnings: string[] = [];
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!src.trim()) {
    return { headers: [], rows: [], sourceKind: "FILE", warnings: ["The payload is empty"] };
  }
  const firstLineEnd = src.search(/\r?\n/);
  const firstLine = firstLineEnd === -1 ? src : src.slice(0, firstLineEnd);
  const delim: Delimiter = delimiter ?? detectDelimiter(firstLine);

  const scan = scanDelimited(src, delim, MAX_IMPORT_COLUMNS);
  if (scan.rows.length === 0) {
    return { headers: [], rows: [], sourceKind: "FILE", warnings: ["The payload is empty"] };
  }
  if (scan.truncatedRows) {
    warnings.push(
      `Kept the first ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows; the rest of the payload was ignored`
    );
  }
  if (scan.truncatedColumns) {
    warnings.push(`Kept the first ${MAX_IMPORT_COLUMNS} columns; the rest of the row was ignored`);
  }

  const headers = normalizeHeaders(scan.rows[0], warnings);
  const dataRows = limitRows(scan.rows.slice(1), warnings);
  const rows = rowsFromCells(headers, dataRows, warnings);
  warnings.push(`Parsed ${rows.length} row${rows.length === 1 ? "" : "s"} as ${DELIMITER_LABEL[delim]}-separated text`);
  return { headers, rows, sourceKind: "FILE", warnings };
}

// ---------------------------------------------------------------------------
// Structured payloads (JSON / GeoJSON / TopoJSON / datapackage)
// ---------------------------------------------------------------------------

/** Cell text for any JSON value. Objects keep their JSON text (never `[object Object]`). */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Union keys in first-seen order and stringify every value. */
function tableFromObjects(records: readonly Record<string, unknown>[]): {
  headers: string[];
  rows: string[][];
} {
  const headers: string[] = [];
  const seen = new Set<string>();
  const rows: string[][] = [];
  for (const rec of records) {
    for (const key of Object.keys(rec)) {
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(key);
      }
    }
    // Own-property guard: a record that lacks a key an earlier record
    // established must read as an empty cell. Without it `rec["__proto__"]`
    // on a standard-prototype record returns `Object.prototype` itself and
    // stringifies as garbage instead of "".
    rows.push(
      headers.map((h) => (Object.prototype.hasOwnProperty.call(rec, h) ? cellText(rec[h]) : ""))
    );
  }
  return { headers, rows };
}

// ── GeoJSON ────────────────────────────────────────────────────────────

interface LonLat {
  lon: number;
  lat: number;
}

/** Every coordinate pair inside a GeoJSON `coordinates` tree. */
function collectPositions(node: unknown, out: number[][]): void {
  if (!Array.isArray(node)) return;
  if (node.length >= 2 && typeof node[0] === "number" && typeof node[1] === "number") {
    if (Number.isFinite(node[0]) && Number.isFinite(node[1])) out.push([node[0], node[1]]);
    return;
  }
  for (const child of node) collectPositions(child, out);
}

/** Point coordinates, or the bounding-box centre of a multi-point geometry. */
function geometryLonLat(geometry: unknown): LonLat | null {
  if (!isPlainObject(geometry)) return null;
  if (geometry.type === "GeometryCollection") {
    const geometries = Array.isArray(geometry.geometries) ? geometry.geometries : [];
    const boxes: number[][] = [];
    for (const g of geometries) {
      const ll = geometryLonLat(g);
      if (ll) boxes.push([ll.lon, ll.lat]);
    }
    if (boxes.length === 0) return null;
    return centre(boxes);
  }
  const positions: number[][] = [];
  collectPositions(geometry.coordinates, positions);
  return positions.length === 0 ? null : centre(positions);
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function centre(points: readonly number[][]): LonLat {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { lon: round6((minX + maxX) / 2), lat: round6((minY + maxY) / 2) };
}

/**
 * Flatten a `FeatureCollection`: `properties` become columns, `feature.id`
 * becomes `id` (or `feature_id` when a property already uses that name), and a
 * point / bounding-box centre becomes `lon` + `lat`.
 */
function parseGeoJson(features: readonly unknown[], warnings: string[]): { headers: string[]; rows: string[][] } {
  const propertyKeys = new Set<string>();
  let anyId = false;
  let anyLonLat = false;
  for (const feature of features) {
    if (!isPlainObject(feature)) {
      throw new ParseError("INVALID_GEOJSON", "A GeoJSON feature is not an object");
    }
    if (isPlainObject(feature.properties)) {
      for (const key of Object.keys(feature.properties)) propertyKeys.add(key);
    }
    if (feature.id !== undefined && feature.id !== null) anyId = true;
    if (geometryLonLat(feature.geometry)) anyLonLat = true;
  }

  const records: Record<string, unknown>[] = features.map((feature) => {
    const f = feature as Record<string, unknown>;
    const props = isPlainObject(f.properties) ? f.properties : {};
    const rec = emptyRecord<unknown>();
    for (const key of Object.keys(props)) rec[key] = props[key];
    if (anyId && f.id !== undefined && f.id !== null) {
      const key = Object.prototype.hasOwnProperty.call(props, "id") ? "feature_id" : "id";
      rec[key] = f.id;
    }
    if (anyLonLat) {
      const ll = geometryLonLat(f.geometry);
      if (ll) {
        if (!Object.prototype.hasOwnProperty.call(props, "lon")) rec.lon = ll.lon;
        if (!Object.prototype.hasOwnProperty.call(props, "lat")) rec.lat = ll.lat;
      }
    }
    return rec;
  });

  const propertiesWithoutGeometry = records.filter(
    (r) => Object.keys(r).length === 0
  ).length;
  if (propertiesWithoutGeometry > 0) {
    warnings.push(`${propertiesWithoutGeometry} feature(s) carry no properties or geometry`);
  }
  return tableFromObjects(records);
}

// ── TopoJSON ───────────────────────────────────────────────────────────

function collectTopoGeometries(node: unknown, out: Record<string, unknown>[]): void {
  if (!isPlainObject(node)) return;
  if (Array.isArray(node.geometries)) {
    for (const child of node.geometries) collectTopoGeometries(child, out);
    return;
  }
  out.push(node);
}

/**
 * TopoJSON geometries carry `properties` and `id` (arcs are delta-encoded
 * against a transform, which this parser does not resolve, so `lon`/`lat` are
 * deliberately not invented).
 */
function parseTopoJson(payload: Record<string, unknown>, warnings: string[]): { headers: string[]; rows: string[][] } {
  const objects = payload.objects;
  if (!isPlainObject(objects)) {
    throw new ParseError("INVALID_TOPOJSON", "TopoJSON payload has no objects");
  }
  const geometries: Record<string, unknown>[] = [];
  for (const key of Object.keys(objects)) collectTopoGeometries(objects[key], geometries);
  if (geometries.length === 0) {
    throw new ParseError("INVALID_TOPOJSON", "TopoJSON payload contains no geometries");
  }

  const records = geometries.map((geometry) => {
    const props = isPlainObject(geometry.properties) ? geometry.properties : {};
    const rec = emptyRecord<unknown>();
    for (const key of Object.keys(props)) rec[key] = props[key];
    if (geometry.id !== undefined && geometry.id !== null) {
      rec[Object.prototype.hasOwnProperty.call(props, "id") ? "feature_id" : "id"] = geometry.id;
    }
    return rec;
  });
  warnings.push("TopoJSON arcs are not decoded, so no lon/lat columns were added");
  return tableFromObjects(records);
}

// ── Frictionless datapackage ───────────────────────────────────────────

const datapackageSchema = z
  .object({
    profile: z.string().optional(),
    resources: z
      .array(
        z
          .object({
            name: z.string().optional(),
            path: z.union([z.string(), z.array(z.string())]).optional(),
            data: z.array(z.unknown()).optional(),
            schema: z
              .object({
                fields: z.array(z.object({ name: z.string() }).loose()).optional(),
              })
              .loose()
              .optional(),
          })
          .loose()
      )
      .min(1),
  })
  .loose();

type DatapackageResource = z.infer<typeof datapackageSchema>["resources"][number];

function resourcePath(resource: DatapackageResource): string | null {
  const { path } = resource;
  if (typeof path === "string" && path.trim()) return path.trim();
  if (Array.isArray(path) && path.length > 0) return path.join(", ");
  return null;
}

/** External locator only — never fetched (SSRF). `url` is extra on the loose schema. */
function resourceLocator(resource: DatapackageResource): string | null {
  const path = resourcePath(resource);
  if (path) return path;
  const url = (resource as { url?: unknown }).url;
  if (typeof url === "string" && url.trim()) return url.trim();
  return null;
}

/** Inline `data` (objects or arrays) plus optional declared `schema.fields`. */
function tableFromResource(
  resource: DatapackageResource,
  warnings: string[]
): { headers: string[]; rows: string[][] } | null {
  const data = resource.data;
  if (!data || data.length === 0) return null;
  const fieldNames = (resource.schema?.fields ?? []).map((f) => f.name.trim()).filter(Boolean);
  const label = resource.name ? `resource "${resource.name}"` : "resource";

  if (isPlainObject(data[0])) {
    const records: Record<string, unknown>[] = [];
    for (const entry of data) {
      if (!isPlainObject(entry)) {
        throw new ParseError("INVALID_RESOURCE_DATA", `Mixing object and array rows in ${label}`);
      }
      records.push(entry);
    }
    if (fieldNames.length > 0) {
      const declared = new Set(fieldNames);
      const missing = fieldNames.filter((n) => !Object.prototype.hasOwnProperty.call(records[0], n));
      if (missing.length > 0) {
        warnings.push(`${label} declares fields with no value in the first row: ${missing.slice(0, 5).join(", ")}`);
      }
      const extra = Object.keys(records[0]).filter((k) => !declared.has(k));
      if (extra.length > 0) warnings.push(`${label} has undeclared columns: ${extra.slice(0, 5).join(", ")}`);
    }
    return tableFromObjects(records);
  }

  if (Array.isArray(data[0])) {
    const rows = data.map((entry) => (Array.isArray(entry) ? entry.map(cellText) : [cellText(entry)]));
    const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
    if (width > MAX_IMPORT_COLUMNS) {
      warnings.push(`Kept the first ${MAX_IMPORT_COLUMNS} columns of ${label}`);
    }
    const keptWidth = Math.min(width, MAX_IMPORT_COLUMNS);
    if (fieldNames.length > 0 && fieldNames.length !== width) {
      warnings.push(
        `${label} declares ${fieldNames.length} field(s) but its rows have ${width} cell(s)`
      );
    }
    const headers = Array.from({ length: keptWidth }, (_, i) => fieldNames[i] ?? `column_${i + 1}`);
    return { headers, rows: rows.map((r) => r.slice(0, keptWidth)) };
  }

  throw new ParseError("INVALID_RESOURCE_DATA", `${label} has unsupported row data`);
}

const DATAPACKAGE_PROFILES = new Set(["data-package", "tabular-data-package", "fiscal-data-package"]);

function looksLikeDatapackage(payload: Record<string, unknown>): boolean {
  if (Array.isArray(payload.resources)) return true;
  return typeof payload.profile === "string" && DATAPACKAGE_PROFILES.has(payload.profile);
}

function parseDatapackage(payload: unknown): ParsedTable {
  const warnings: string[] = [];
  const parsed = datapackageSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ParseError(
      "INVALID_DATAPACKAGE",
      `datapackage.json is invalid (${issue ? `${issue.path.join(".") || "(root)"}: ${issue.message}` : "no resources"})`
    );
  }

  const { resources } = parsed.data;
  const external: string[] = [];
  let table: { headers: string[]; rows: string[][] } | null = null;
  let usedName: string | null = null;

  for (const resource of resources) {
    const name = resource.name ?? null;
    if (!table) {
      const inline = tableFromResource(resource, warnings);
      if (inline) {
        table = inline;
        usedName = name;
        continue;
      }
      const locator = resourceLocator(resource);
      external.push(name ? `${name} (${locator ?? "no path"})` : (locator ?? "unnamed"));
      continue;
    }
    // Only one table fits a single import; name what was skipped instead of
    // merging unrelated resources into one dataset.
    warnings.push(
      `Skipped ${name ? `resource "${name}"` : "an unnamed resource"}: one import holds one table`
    );
  }

  if (!table) {
    throw new ParseError(
      "EXTERNAL_RESOURCE",
      `datapackage.json only references external data (${external.join("; ")}); download that file and upload it, or add it as a URL source`
    );
  }
  const headers = normalizeHeaders(table.headers, warnings);
  const dataRows = limitRows(table.rows, warnings);
  const rows = rowsFromCells(headers, dataRows, warnings, true);
  if (usedName) warnings.push(`Read data from resource "${usedName}"`);
  return { headers, rows, sourceKind: "DATAPACKAGE", warnings };
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

function extensionOf(filename: string | undefined): string {
  if (!filename) return "";
  const clean = filename.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  return dot === -1 ? "" : clean.slice(dot).toLowerCase();
}

/**
 * Parse any supported payload: CSV/TSV, a JSON array of objects, GeoJSON,
 * TopoJSON or a Frictionless `datapackage.json`.
 *
 * The filename (when known) picks the family; otherwise the first non-blank
 * character decides (`[`/`{` means structured, anything else delimited).
 */
export function parseStructuredPayload(text: string, filename?: string): ParsedTable {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (!src.trim()) {
    return { headers: [], rows: [], sourceKind: "FILE", warnings: ["The payload is empty"] };
  }
  const ext = extensionOf(filename);
  if (ext === ".csv") return parseDelimitedText(src, ",");
  if (ext === ".tsv" || ext === ".tab") return parseDelimitedText(src, "\t");

  const firstChar = src.trimStart()[0];
  const structured = firstChar === "[" || firstChar === "{" || ext === ".json" || ext === ".geojson" || ext === ".topojson" || ext.endsWith("package.json");
  if (!structured) return parseDelimitedText(src);

  let payload: unknown;
  try {
    payload = JSON.parse(src);
  } catch (error) {
    throw new ParseError(
      "INVALID_JSON",
      `Could not parse ${filename ?? "the payload"} as JSON: ${error instanceof Error ? error.message : "invalid JSON"}`
    );
  }

  if (Array.isArray(payload)) {
    const warnings: string[] = [];
    const records: Record<string, unknown>[] = [];
    for (const entry of payload) {
      if (isPlainObject(entry)) records.push(entry);
      else if (Array.isArray(entry)) {
        throw new ParseError("UNSUPPORTED_JSON", "A JSON array of arrays has no column names; use CSV instead");
      } else {
        throw new ParseError("UNSUPPORTED_JSON", "A JSON array must contain objects");
      }
    }
    if (records.length === 0) {
      return { headers: [], rows: [], sourceKind: "FILE", warnings: ["The payload is empty"] };
    }
    const table = tableFromObjects(limitRows(records, warnings));
    const headers = normalizeHeaders(table.headers, warnings);
    const rows = rowsFromCells(headers, table.rows, warnings, true);
    return { headers, rows, sourceKind: "FILE", warnings };
  }

  if (!isPlainObject(payload)) {
    throw new ParseError("UNSUPPORTED_JSON", "The payload is not a JSON object or array");
  }

  // Datapackage first: `profile` names it while `resources` stays the marker.
  if (looksLikeDatapackage(payload)) return parseDatapackage(payload);

  if (payload.type === "Topology" || isPlainObject(payload.objects)) {
    const warnings: string[] = [];
    const table = parseTopoJson(payload, warnings);
    const headers = normalizeHeaders(table.headers, warnings);
    const rows = rowsFromCells(headers, limitRows(table.rows, warnings), warnings, true);
    return { headers, rows, sourceKind: "FILE", warnings };
  }

  const features = Array.isArray(payload.features) ? payload.features : null;
  if (payload.type === "FeatureCollection" || features) {
    if (!features) throw new ParseError("INVALID_GEOJSON", "GeoJSON FeatureCollection has no features array");
    if (features.length === 0) {
      return { headers: [], rows: [], sourceKind: "FILE", warnings: ["The payload is empty"] };
    }
    const warnings: string[] = [];
    const table = parseGeoJson(features, warnings);
    const headers = normalizeHeaders(table.headers, warnings);
    const rows = rowsFromCells(headers, limitRows(table.rows, warnings), warnings, true);
    return { headers, rows, sourceKind: "FILE", warnings };
  }

  if (Array.isArray(payload.data)) {
    const warnings: string[] = [];
    const resource: DatapackageResource = { data: payload.data };
    const table = tableFromResource(resource, warnings);
    if (!table) throw new ParseError("UNSUPPORTED_JSON", "The payload's data array is empty");
    const headers = normalizeHeaders(table.headers, warnings);
    const rows = rowsFromCells(headers, limitRows(table.rows, warnings), warnings, true);
    return { headers, rows, sourceKind: "FILE", warnings };
  }

  throw new ParseError(
    "UNSUPPORTED_JSON",
    "Unrecognised JSON: expected an array of objects, GeoJSON, TopoJSON, or a datapackage.json"
  );
}

// ---------------------------------------------------------------------------
// ArcGIS FeatureServer / MapServer
// ---------------------------------------------------------------------------

export interface ParseArcgisTableOptions {
  /**
   * Explicit host allowlist for the request. Defaults to the built-in
   * `DEFAULT_ALLOWED_HOSTS` policy; the API layer may pass the admin-editable
   * `FetchHostPolicy` allowlist instead.
   */
  allowedHosts?: readonly string[];
  /** Fields to request; default every field. */
  outFields?: readonly string[];
  /** Attribute filter; default `1=1`. */
  where?: string;
  /** Hard record cap; never above `MAX_IMPORT_ROWS`. */
  maxRecords?: number;
  /** Alias for `maxRecords`, for callers that speak in features. */
  maxFeatures?: number;
  /** Transport doubles / timeouts forwarded to `safeFetch`. */
  fetchOptions?: Omit<SafeFetchOptions, "allowedHosts" | "additionalAllowedHosts" | "trustedByProvenance">;
}

/**
 * Read an ArcGIS layer's attributes (never geometry) into an import table.
 *
 * Wraps `geo-ingest/arcgis.fetchArcgisAttributes`, so the SSRF-hardened fetch,
 * host allowlist, page/record caps and envelope validation all still apply.
 * Throws `ArcgisError` for transport/service failures.
 */
export async function parseArcgisTable(
  url: string,
  options: ParseArcgisTableOptions = {}
): Promise<ParsedTable> {
  const layerUrl = normalizeLayerUrl(url).href;
  const maxRecords = Math.min(
    options.maxRecords ?? options.maxFeatures ?? MAX_IMPORT_ROWS,
    MAX_IMPORT_ROWS
  );
  const result = await fetchArcgisAttributes(layerUrl, {
    allowedHosts: options.allowedHosts?.length ? options.allowedHosts : DEFAULT_ALLOWED_HOSTS,
    outFields: options.outFields,
    where: options.where,
    maxRecords,
    fetchOptions: options.fetchOptions,
  });

  const warnings: string[] = [];
  if (result.records.length === 0) warnings.push("The layer returned no features");
  if (result.records.length >= maxRecords) {
    warnings.push(`The layer reached the ${maxRecords.toLocaleString("en-US")} record cap`);
  }

  const rawHeaders: string[] = [];
  const seen = new Set<string>();
  for (const record of result.records) {
    for (const key of Object.keys(record)) {
      if (!seen.has(key)) {
        seen.add(key);
        rawHeaders.push(key);
      }
    }
  }
  const headers = normalizeHeaders(rawHeaders, warnings);

  const rows: Record<string, string>[] = result.records.map((record) => {
    const rec = emptyRecord<string>();
    for (let i = 0; i < headers.length; i++) {
      // Own-property guard: a record lacking a key an earlier record had must
      // read as "" — `record["constructor"]` would otherwise return the
      // inherited `Object` constructor and stringify as `undefined`.
      const key = rawHeaders[i];
      rec[headers[i]] = Object.prototype.hasOwnProperty.call(record, key)
        ? cellText(record[key])
        : "";
    }
    return rec;
  });

  warnings.push(
    `Read ${rows.length} feature${rows.length === 1 ? "" : "s"} from ${result.info.name ?? layerUrl} (${result.strategy})`
  );
  return { headers, rows, sourceKind: "ARCGIS", warnings };
}
