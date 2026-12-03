/**
 * Two mapping shapes meet here.
 *
 * The wizard (`src/components/data-import-wizard.tsx`) posts a *portable*
 * mapping — plain strings only, so it survives a round trip through the browser:
 *
 *   { fields: { column: label }, geo: { column, kind } | null, metrics, labels }
 *
 * The Phase 3A validator wants a *typed* mapping — one `FieldMapping` per column
 * with a validated `dataType`. `toEngineMapping` is the single translation
 * between them, and it derives the data types from the actual cells so a column
 * the wizard guesses as numeric can never reject every row when it holds
 * "$1,234".
 *
 * `CustomDatasetImport.columnMapping` stores the portable mapping inside a small
 * envelope that also remembers the original filename (the schema has no filename
 * column) and the detection that produced it.
 */
import { z } from "zod";

import { GEO_KINDS, type FieldDataType, type GeoKind } from "./access";
import type { GeoDetection } from "./contracts";
import type { ColumnMapping as EngineColumnMapping, FieldDataType as EngineFieldType } from "@/lib/imports/validator";

const columnName = z.string().trim().min(1).max(200);

export const columnMappingSchema = z.strictObject({
  /** Source header -> output label. */
  fields: z
    .record(columnName, columnName)
    .refine((value) => Object.keys(value).length <= 500, {
      message: "Too many mapped columns (max 500)",
    })
    .optional(),
  /** Column holding the geography key, and the kind the user confirmed. */
  geo: z
    .strictObject({
      column: columnName,
      kind: z.enum(GEO_KINDS).nullable().optional(),
    })
    .nullable()
    .optional(),
  /** Columns to treat as numeric metrics. */
  metrics: z.array(columnName).max(200).optional(),
  /** Columns kept verbatim for display. */
  labels: z.array(columnName).max(200).optional(),
});

export type ColumnMapping = z.infer<typeof columnMappingSchema>;

export interface MappingEnvelope {
  filename?: string;
  mapping?: ColumnMapping;
  detection?: GeoDetection;
}

function isGeoKind(value: unknown): value is GeoKind {
  return typeof value === "string" && (GEO_KINDS as readonly string[]).includes(value);
}

function readDetection(value: unknown): GeoDetection | undefined {
  if (!value || typeof value !== "object") return undefined;
  const d = value as Record<string, unknown>;
  const rawKind = d.geoKind ?? d.detectedKind ?? d.kind;
  const zeroPadRaw = d.zeroPadRecoveries ?? d.zeroPadRecoveredCount;
  const zeroPad = typeof zeroPadRaw === "number" && Number.isFinite(zeroPadRaw) ? zeroPadRaw : 0;
  return {
    geoKind: isGeoKind(rawKind) ? rawKind : "NONE",
    geoColumn:
      typeof d.geoColumn === "string"
        ? d.geoColumn
        : typeof d.column === "string"
          ? d.column
          : null,
    needsDisambiguation: d.needsDisambiguation === true,
    candidates: Array.isArray(d.candidates)
      ? (d.candidates.filter(isGeoKind) as GeoKind[])
      : [],
    zeroPadRecoveries: zeroPad,
    zeroPadRecoveredCount: zeroPad,
    matchRate: typeof d.matchRate === "number" ? d.matchRate : 0,
  };
}

/** Read the stored envelope, tolerating a bare mapping from older rows. */
export function readMappingEnvelope(value: unknown): MappingEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const parsed = columnMappingSchema.safeParse(record.mapping);
  const envelope: MappingEnvelope = {};
  if (parsed.success) envelope.mapping = parsed.data;
  if (typeof record.filename === "string") envelope.filename = record.filename;
  const detection = readDetection(record.detection);
  if (detection) envelope.detection = detection;
  return envelope;
}

/** Store filename + mapping + detection as the JSON envelope (see above). */
export function writeMappingEnvelope(envelope: MappingEnvelope): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (envelope.filename) out.filename = envelope.filename;
  if (envelope.mapping) out.mapping = envelope.mapping;
  if (envelope.detection) out.detection = envelope.detection;
  return out;
}

const INTEGER_RE = /^[+-]?\d+$/;

/**
 * A zero-padded code (`06037`, `02134`, `00123`) is never a number: parsing it
 * as one silently drops the leading zero and breaks every later FIPS / ZCTA /
 * UNITID join. This is the rule the parser module states, enforced again before
 * a `dataType` is handed to the validator.
 */
function looksZeroPadded(text: string): boolean {
  return /^[+-]?0\d/.test(text);
}

/** True when every non-empty cell of a column parses as a finite number. */
function allNumeric(values: unknown[]): boolean {
  let seen = 0;
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (!text) continue;
    if (looksZeroPadded(text)) return false;
    seen++;
    if (!(INTEGER_RE.test(text) || Number.isFinite(Number(text)))) return false;
    if (!Number.isFinite(Number(text))) return false;
  }
  return seen > 0;
}

/** Best-effort data type for a column, sampling real values. */
export function inferDataType(values: unknown[]): FieldDataType {
  const nonEmpty = values.filter((v) => v !== null && v !== undefined && String(v).trim() !== "");
  if (nonEmpty.length === 0) return "string";
  const sample = nonEmpty.slice(0, 200);
  if (sample.every((v) => v instanceof Date)) return "date";
  if (sample.every((v) => /^(true|false)$/i.test(String(v).trim()))) return "boolean";
  if (allNumeric(sample)) return "number";
  return "string";
}

export interface FieldSeed {
  name: string;
  label: string;
  dataType: string;
  isGeoKey: boolean;
  isMetric: boolean;
  sortOrder: number;
}

/**
 * One `CustomDatasetField` per source column, in file order. The detected geo
 * column is flagged so the overlay UI can build its join without guessing.
 */
export function fieldsFromHeaders(
  headers: string[],
  rows: Record<string, unknown>[],
  options: { geoColumn?: string | null; metricColumns?: string[] } = {}
): FieldSeed[] {
  const metrics = new Set(options.metricColumns ?? []);
  return headers.slice(0, 500).map((header, index) => ({
    name: header.slice(0, 200),
    label: header.slice(0, 200),
    dataType: inferDataType(rows.map((row) => row[header])),
    isGeoKey: options.geoColumn === header,
    isMetric: metrics.has(header),
    sortOrder: index,
  }));
}

const ENGINE_FIELD_TYPES: readonly EngineFieldType[] = ["string", "number", "boolean", "date"];

/**
 * Translate the wizard's portable mapping into the validator's typed
 * `ColumnMapping`.
 *
 * `dataType` comes from the cells, not from the wizard's guess: a column is only
 * `number` when every sampled value actually parses, so an unparseable cell
 * never turns into a rejected row.
 */
export function toEngineMapping(input: {
  mapping: ColumnMapping;
  rows: Record<string, string>[];
  detection: GeoDetection;
}): EngineColumnMapping {
  const { mapping, rows, detection } = input;
  const headers = rows.length > 0 ? Object.keys(rows[0]) : Object.keys(mapping.fields ?? {});
  const metrics = new Set(mapping.metrics ?? []);

  // Keep file order, and drop columns the payload no longer has so a stale
  // mapping cannot fail `assertMapping`.
  const columns = headers.filter((header) => Object.prototype.hasOwnProperty.call(mapping.fields ?? {}, header));
  const orderedColumns = columns.length > 0 ? columns : Object.keys(mapping.fields ?? {});

  const fields = orderedColumns.map((name) => {
    const declared = inferDataType(rows.map((row) => row[name]));
    const wantsNumber = metrics.has(name);
    const dataType: EngineFieldType = ENGINE_FIELD_TYPES.includes(declared)
      ? wantsNumber && declared === "number"
        ? "number"
        : declared
      : "string";
    return {
      name,
      label: (mapping.fields?.[name] ?? name).slice(0, 200),
      dataType,
      isMetric: wantsNumber,
    };
  });

  const geoColumn = mapping.geo?.column ?? null;
  const requestedKind = mapping.geo?.kind ?? detection.geoKind;
  const geoKind: GeoKind = geoColumn && isGeoKind(requestedKind) ? requestedKind : "NONE";

  return {
    geoColumn: geoKind === "NONE" ? null : geoColumn,
    geoKind,
    fields,
  };
}
