/**
 * Dynamic row validation and the atomic custom-dataset commit.
 *
 * A user maps raw string columns to typed fields; this module builds a Zod v4
 * schema from that mapping, validates every row, and (for the commit path)
 * writes fields + rows and swaps `CustomDataset.activeImportId` inside one
 * interactive transaction. A failed commit therefore leaves the previously
 * active import exactly as readers saw it.
 *
 * Rejections are never silent: they come back as `errors.csv`
 * (`row_number,column,reason,raw_value`) with spreadsheet formula injection
 * neutralised, so the researcher can fix the source file and re-upload.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { z } from "zod";
import { prisma as defaultPrisma } from "@/lib/db";
import {
  DETECTED_GEO_KINDS,
  normalizeGeoKey,
  type DetectedGeoKind,
} from "./geo-detect";
import { MAX_IMPORT_ROWS } from "./parsers";

export type FieldDataType = "string" | "number" | "boolean" | "date";

/**
 * One row of a parsed table. `parsers.ts` yields strings; the wider value type
 * lets JSON-derived tables (§ GeoJSON numeric ids) flow through unchanged —
 * `validateRows` stringifies every cell before validating it.
 */
export type ImportRow = Readonly<Record<string, unknown>>;

export interface FieldMapping {
  /** Column name in the parsed table (and `CustomDatasetField.name`). */
  name: string;
  /** Human label rendered on the heatmap / dataset page. */
  label: string;
  dataType: FieldDataType;
  isMetric?: boolean;
  unit?: string | null;
}

export interface ColumnMapping {
  geoColumn: string | null;
  geoKind: DetectedGeoKind;
  fields: FieldMapping[];
}

export interface PreviewResult {
  totalRows: number;
  validCount: number;
  rejectedCount: number;
  insertCount: number;
  replaceCount: number;
  sampleRows: Record<string, unknown>[];
  errorsCsv: string | null;
}

/** Cells longer than this are rejected rather than stored. */
export const MAX_CELL_LENGTH = 10_000;
/** Rows returned in `sampleRows` for the preview table. */
export const PREVIEW_SAMPLE_SIZE = 10;
/** Rows per `createMany` inside the commit transaction. */
export const COMMIT_CHUNK_SIZE = 500;

const FIELD_DATA_TYPES: readonly FieldDataType[] = ["string", "number", "boolean", "date"];
const GEO_KINDS: readonly DetectedGeoKind[] = DETECTED_GEO_KINDS;

// ---------------------------------------------------------------------------
// Cell schemas
// ---------------------------------------------------------------------------

/** Strict decimal / scientific number; `""` means "no value". */
const NUMBER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TRUE_WORDS: ReadonlySet<string> = new Set(["true", "t", "yes", "y", "1"]);
const FALSE_WORDS: ReadonlySet<string> = new Set(["false", "f", "no", "n", "0"]);

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function realDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  if (day < 1) return false;
  const max = month === 2 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month - 1];
  return day <= max;
}

/**
 * Parse a calendar date into `YYYY-MM-DD`.
 *
 * Accepts `YYYY-MM-DD`, `M/D/YYYY` and an ISO timestamp (the date part is
 * kept). Out-of-range components — `2026-02-30`, `2025-02-29` — are rejected
 * instead of being rolled forward by `Date`.
 */
export function parseCalendarDate(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const isoDateTime = /^(\d{4})-(\d{2})-(\d{2})[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/.exec(
    value
  );
  const iso = isoDateTime ?? /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  const us = iso ? null : /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value);
  let year: number;
  let month: number;
  let day: number;
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else if (us) {
    month = Number(us[1]);
    day = Number(us[2]);
    year = Number(us[3]);
  } else {
    return null;
  }
  if (!realDate(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function cellSchema(dataType: FieldDataType): z.ZodType {
  const base = z.string().transform((value) => value.trim());
  const guarded = base
    .refine((value) => !value.includes("\0"), "Contains a NUL byte")
    .refine(
      (value) => value.length <= MAX_CELL_LENGTH,
      `Longer than ${MAX_CELL_LENGTH.toLocaleString("en-US")} characters`
    );

  switch (dataType) {
    case "number":
      return guarded
        .refine((value) => value === "" || NUMBER_RE.test(value), "Not a number")
        .refine(
          (value) => value === "" || Number.isFinite(Number(value)),
          "Number is out of range"
        )
        .transform((value) => (value === "" ? null : Number(value)));
    case "boolean":
      return guarded
        .refine(
          (value) =>
            value === "" ||
            TRUE_WORDS.has(value.toLowerCase()) ||
            FALSE_WORDS.has(value.toLowerCase()),
          'Not a boolean (use "true"/"false", "yes"/"no" or "1"/"0")'
        )
        .transform((value) => (value === "" ? null : TRUE_WORDS.has(value.toLowerCase())));
    case "date":
      return guarded
        .refine(
          (value) => value === "" || parseCalendarDate(value) !== null,
          "Not a real calendar date (use YYYY-MM-DD)"
        )
        .transform((value) => parseCalendarDate(value));
    default:
      return guarded;
  }
}

// ---------------------------------------------------------------------------
// Mapping checks + validation
// ---------------------------------------------------------------------------

function assertMapping(mapping: ColumnMapping, rows: readonly ImportRow[]): void {
  if (!GEO_KINDS.includes(mapping.geoKind)) {
    throw new RangeError(`Unknown geoKind "${String(mapping.geoKind)}"`);
  }
  if (mapping.geoKind !== "NONE" && !mapping.geoColumn) {
    throw new RangeError(`geoKind ${mapping.geoKind} requires a geoColumn`);
  }
  if (mapping.fields.length === 0) {
    throw new RangeError("At least one field mapping is required");
  }
  const names = new Set<string>();
  for (const field of mapping.fields) {
    if (!field.name.trim()) throw new RangeError("A field mapping has no column name");
    if (names.has(field.name)) throw new RangeError(`Duplicate field mapping "${field.name}"`);
    names.add(field.name);
    if (!FIELD_DATA_TYPES.includes(field.dataType)) {
      throw new RangeError(`Field "${field.name}" has unknown dataType "${String(field.dataType)}"`);
    }
  }
  if (rows.length === 0) return;
  const available = new Set(Object.keys(rows[0]));
  for (const name of names) {
    if (!available.has(name)) throw new RangeError(`Field "${name}" is not a column in this table`);
  }
  if (mapping.geoColumn && !available.has(mapping.geoColumn)) {
    throw new RangeError(`Geo column "${mapping.geoColumn}" is not a column in this table`);
  }
}

interface RowFailure {
  /** 1-based position among data rows (the header is not counted). */
  rowNumber: number;
  column: string;
  reason: string;
  rawValue: string;
}

interface ValidRow {
  rowNumber: number;
  values: Record<string, unknown>;
  geoKey: string | null;
}

interface ValidationOutcome {
  valid: ValidRow[];
  failures: RowFailure[];
}

function validateRows(
  rows: readonly ImportRow[],
  mapping: ColumnMapping
): ValidationOutcome {
  const shape: Record<string, z.ZodType> = {};
  for (const field of mapping.fields) shape[field.name] = cellSchema(field.dataType);
  const rowSchema = z.object(shape);

  const valid: ValidRow[] = [];
  const failures: RowFailure[] = [];

  rows.forEach((row, index) => {
    const rowNumber = index + 1;
    const raw: Record<string, string> = {};
    for (const field of mapping.fields) {
      const value = row[field.name];
      raw[field.name] = value === undefined || value === null ? "" : String(value);
    }

    let failed = false;
    const parsed = rowSchema.safeParse(raw);
    let values: Record<string, unknown> = {};
    if (parsed.success) {
      values = parsed.data as Record<string, unknown>;
    } else {
      failed = true;
      for (const issue of parsed.error.issues) {
        const column = typeof issue.path[0] === "string" ? issue.path[0] : "(row)";
        failures.push({
          rowNumber,
          column,
          reason: issue.message,
          rawValue: raw[column] ?? "",
        });
      }
    }

    let geoKey: string | null = null;
    if (mapping.geoKind !== "NONE" && mapping.geoColumn) {
      const rawGeo = row[mapping.geoColumn] ?? "";
      geoKey = normalizeGeoKey(rawGeo, mapping.geoKind);
      if (geoKey === null) {
        failed = true;
        failures.push({
          rowNumber,
          column: mapping.geoColumn,
          reason: `Not a valid ${mapping.geoKind} key`,
          rawValue: String(rawGeo),
        });
      }
    }

    if (!failed) valid.push({ rowNumber, values, geoKey });
  });

  return { valid, failures };
}

// ---------------------------------------------------------------------------
// errors.csv
// ---------------------------------------------------------------------------

export const ERRORS_CSV_HEADER = "row_number,column,reason,raw_value";

/**
 * Escape one CSV cell and neutralise spreadsheet formula injection: a leading
 * `=`, `+`, `-`, `@`, tab or CR (after optional whitespace) is prefixed with an
 * apostrophe so Excel/Sheets treat the cell as text instead of a formula.
 */
export function safeCsvCell(value: string): string {
  let cell = value;
  if (/^\s*[=+\-@|\t\r]/.test(cell)) cell = `'${cell}`;
  if (/[",\r\n]/.test(cell)) cell = `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

export function buildErrorsCsv(failures: readonly RowFailure[]): string {
  const lines = [ERRORS_CSV_HEADER];
  for (const failure of failures) {
    lines.push(
      [
        String(failure.rowNumber),
        safeCsvCell(failure.column),
        safeCsvCell(failure.reason),
        safeCsvCell(failure.rawValue),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

const NO_EXISTING_KEYS: readonly string[] = [];

/** Accept a key set or a plain string list (a route may hand either one over). */
function keySet(keys: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  return keys instanceof Set ? keys : new Set(keys);
}

/**
 * Validate every row and diff it against the keys the dataset already has.
 *
 * `existingKeys` holds the geoKeys of the currently active import; a valid row
 * with one of those keys is reported as a replacement, everything else as an
 * insert. Cell-level problems land in `errorsCsv`, which is `null` when every
 * row is valid.
 */
export function previewCustomRows(
  rows: readonly ImportRow[],
  mapping: ColumnMapping,
  existingKeys: ReadonlySet<string> | readonly string[] = NO_EXISTING_KEYS
): PreviewResult {
  assertMapping(mapping, rows);
  const { valid, failures } = validateRows(rows, mapping);
  const existing = keySet(existingKeys);

  let insertCount = 0;
  let replaceCount = 0;
  for (const row of valid) {
    if (row.geoKey !== null && existing.has(row.geoKey)) replaceCount++;
    else insertCount++;
  }

  return {
    totalRows: rows.length,
    validCount: valid.length,
    rejectedCount: rows.length - valid.length,
    insertCount,
    replaceCount,
    sampleRows: valid.slice(0, PREVIEW_SAMPLE_SIZE).map((row) => row.values),
    errorsCsv: failures.length > 0 ? buildErrorsCsv(failures) : null,
  };
}

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

export type CommitImportErrorCode =
  | "IMPORT_NOT_FOUND"
  | "NO_VALID_ROWS"
  | "TOO_MANY_ROWS";

export class CommitImportError extends Error {
  constructor(
    readonly code: CommitImportErrorCode,
    message: string
  ) {
    super(message);
    this.name = "CommitImportError";
  }
}

export interface CommitCustomImportOptions {
  importId: string;
  datasetId: string;
  rows: readonly ImportRow[];
  mapping: ColumnMapping;
  /** Prisma client override (tests, or a transaction-bound caller). */
  db?: PrismaClient;
}

export interface CommitCustomImportResult {
  insertedCount: number;
  rejectedCount: number;
}

function toJsonValue(mapping: ColumnMapping): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(mapping)) as Prisma.InputJsonValue;
}

/**
 * Validate, write and atomically publish one import.
 *
 * Everything that changes what readers see — fields, rows, the import status
 * and `CustomDataset.activeImportId` — happens inside one interactive
 * transaction. If the import produced no valid rows it is marked `FAILED`
 * instead, and the previously active import stays in place rather than being
 * swapped out for an empty dataset.
 */
export async function commitCustomImport(
  options: CommitCustomImportOptions
): Promise<CommitCustomImportResult> {
  const { importId, datasetId, rows, mapping } = options;
  const client = options.db ?? defaultPrisma;

  if (rows.length > MAX_IMPORT_ROWS) {
    throw new CommitImportError(
      "TOO_MANY_ROWS",
      `An import is limited to ${MAX_IMPORT_ROWS.toLocaleString("en-US")} rows`
    );
  }
  assertMapping(mapping, rows);

  const { valid } = validateRows(rows, mapping);
  const rejectedCount = rows.length - valid.length;
  const columnMapping = toJsonValue(mapping);

  if (valid.length === 0) {
    await client.$transaction(async (tx) => {
      const updated = await tx.customDatasetImport.updateMany({
        where: { id: importId, datasetId },
        data: {
          status: "FAILED",
          rowCount: rows.length,
          insertedCount: 0,
          rejectedCount,
          columnMapping,
        },
      });
      if (updated.count !== 1) {
        throw new CommitImportError(
          "IMPORT_NOT_FOUND",
          `Import ${importId} does not belong to dataset ${datasetId}`
        );
      }
    });
    return { insertedCount: 0, rejectedCount };
  }

  const fieldNames = mapping.fields.map((field) => field.name);
  const geoKind = mapping.geoKind;
  const rowData: Prisma.CustomDatasetRowCreateManyInput[] = valid.map((row) => ({
    datasetId,
    importId,
    rowIndex: row.rowNumber,
    geoKind,
    geoKey: row.geoKey,
    values: row.values as Prisma.InputJsonValue,
  }));

  await client.$transaction(
    async (tx) => {
      // Drop fields the new mapping no longer declares, then upsert the rest so
      // a preview-then-commit cycle does not duplicate them.
      await tx.customDatasetField.deleteMany({
        where: { datasetId, name: { notIn: fieldNames } },
      });
      for (let index = 0; index < mapping.fields.length; index++) {
        const field = mapping.fields[index];
        const data = {
          label: field.label,
          dataType: field.dataType,
          isGeoKey: field.name === mapping.geoColumn,
          isMetric: field.isMetric ?? false,
          unit: field.unit ?? null,
          sortOrder: index,
        };
        await tx.customDatasetField.upsert({
          where: { datasetId_name: { datasetId, name: field.name } },
          update: data,
          create: { datasetId, name: field.name, ...data },
        });
      }

      // Re-committing the same import replaces its rows instead of doubling them.
      await tx.customDatasetRow.deleteMany({ where: { importId } });
      for (let offset = 0; offset < rowData.length; offset += COMMIT_CHUNK_SIZE) {
        await tx.customDatasetRow.createMany({
          data: rowData.slice(offset, offset + COMMIT_CHUNK_SIZE),
        });
      }

      const updated = await tx.customDatasetImport.updateMany({
        where: { id: importId, datasetId },
        data: {
          status: "COMMITTED",
          rowCount: rows.length,
          insertedCount: valid.length,
          rejectedCount,
          columnMapping,
          committedAt: new Date(),
        },
      });
      if (updated.count !== 1) {
        throw new CommitImportError(
          "IMPORT_NOT_FOUND",
          `Import ${importId} does not belong to dataset ${datasetId}`
        );
      }

      await tx.customDataset.update({
        where: { id: datasetId },
        data: { activeImportId: importId, geoKind },
      });
    },
    { timeout: 60_000, maxWait: 10_000 }
  );

  return { insertedCount: valid.length, rejectedCount };
}
