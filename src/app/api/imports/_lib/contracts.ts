/**
 * The single integration point with the Phase 3A import engine
 * (`src/lib/imports/**`: `parsers.ts`, `geo-detect.ts`, `validator.ts`).
 *
 * Every route in `/api/imports/**` and `/api/custom-datasets/**` talks to the
 * engine through this module and nothing else, so a contract change in 3A is a
 * one-file change here instead of six. The normalizers accept the engine's
 * documented shapes and tolerate small variations (a `table` wrapper, a missing
 * `warnings` array, `insertCount` vs `insertedCount`) rather than crashing a
 * route on a partial result.
 *
 * Engine functions may be sync or async; every call is awaited, which covers
 * both.
 */
import { detectGeoColumn, normalizeGeoKey } from "@/lib/imports/geo-detect";
import { parseArcgisTable, parseStructuredPayload } from "@/lib/imports/parsers";
import { commitCustomImport, previewCustomRows } from "@/lib/imports/validator";
import { SafeFetchError } from "@/lib/net/safe-fetch";
import { listAllowedPolicyHosts } from "@/lib/vault/fetch-policy";

import { GEO_KINDS, MAX_IMPORT_BYTES, type GeoKind } from "./access";

export interface ParsedTable {
  headers: string[];
  rows: Record<string, string>[];
  warnings: string[];
}

export interface GeoDetection {
  /** Kind of identifier the key column holds. */
  geoKind: GeoKind;
  /** Source column that carries the geography / bill key, when found. */
  geoColumn: string | null;
  /**
   * True when the key could be more than one thing (a 5-digit value that reads
   * as both a ZCTA and a County FIPS). Commit is blocked until the caller
   * confirms `geoKind` explicitly.
   */
  needsDisambiguation: boolean;
  candidates: GeoKind[];
  /** 4-digit values that were zero-padded back to a 5-digit FIPS code. */
  zeroPadRecoveries: number;
  /**
   * Engine spelling of `zeroPadRecoveries`. Both names are always set to the
   * same count so the Step 2 wizard notice works whichever field it reads.
   */
  zeroPadRecoveredCount: number;
  matchRate: number;
}

export interface PreviewOutcome {
  totalRows: number;
  validCount: number;
  insertedCount: number;
  replacedCount: number;
  rejectedCount: number;
  /** Up to `PREVIEW_SAMPLE_SIZE` validated rows, for the wizard's diff table. */
  sampleRows: Record<string, unknown>[];
  /** Rejected-row report, or `null` when every row validated. */
  errorsCsv: string | null;
}

export interface CommitOutcome {
  insertedCount: number;
  rejectedCount: number;
}

type Loose = Record<string, unknown>;

function asRecord(value: unknown): Loose {
  return value && typeof value === "object" ? (value as Loose) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asStringArray(value: unknown): string[] {
  return asArray(value).filter((v): v is string => typeof v === "string");
}

function asCount(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : fallback;
}

function isGeoKind(value: unknown): value is GeoKind {
  return typeof value === "string" && (GEO_KINDS as readonly string[]).includes(value);
}

function tableOf(raw: Loose): Loose {
  return raw.table ? asRecord(raw.table) : raw;
}

function rowsOf(table: Loose): Record<string, string>[] {
  return asArray(table.rows).map((row) => {
    const record = asRecord(row);
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) out[key] = value === null || value === undefined ? "" : String(value);
    return out;
  });
}

/** `parseStructuredPayload`, normalized to one table shape. */
export async function loadTable(text: string, filename: string): Promise<ParsedTable> {
  const raw = asRecord(await parseStructuredPayload(text, filename));
  const table = tableOf(raw);
  return {
    headers: asStringArray(table.headers),
    rows: rowsOf(table),
    warnings: asStringArray(raw.warnings ?? table.warnings),
  };
}

/** Fetch + parse an ArcGIS FeatureServer/MapServer table. */
export async function loadArcgisTable(
  url: string,
  options: { maxRecords?: number } = {}
): Promise<ParsedTable> {
  // Same host policy as `url` / `datapackage` modes: never the built-in
  // DEFAULT_ALLOWED_HOSTS list, which would let any `*.arcgis.com` layer skip
  // the admin FetchHostPolicy table. Private / loopback / link-local ranges
  // stay blocked because `allowPrivateHosts` is not forwarded.
  const allowedHosts = await listAllowedPolicyHosts();
  if (allowedHosts.length === 0) {
    throw new SafeFetchError(
      "HOST_NOT_ALLOWED",
      "Host is not allowed by the fetch policy",
      { url }
    );
  }
  const raw = asRecord(
    await parseArcgisTable(url, {
      ...options,
      allowedHosts,
      fetchOptions: { maxBytes: MAX_IMPORT_BYTES },
    })
  );
  const table = tableOf(raw);
  return {
    headers: asStringArray(table.headers),
    rows: rowsOf(table),
    warnings: asStringArray(raw.warnings ?? table.warnings),
  };
}

/**
 * `detectGeoColumn`, normalized to the field names the wizard reads
 * (`geoKind` / `geoColumn` / `zeroPadRecoveries`) regardless of which of the
 * engine's spellings came back.
 */
export async function detectGeo(
  headers: string[],
  rows: Record<string, string>[]
): Promise<GeoDetection> {
  const raw = asRecord(await detectGeoColumn(headers, rows));
  const rawKind = raw.geoKind ?? raw.detectedKind ?? raw.kind;
  const geoKind = isGeoKind(rawKind) ? rawKind : "NONE";
  const geoColumn =
    typeof raw.geoColumn === "string"
      ? raw.geoColumn
      : typeof raw.column === "string"
        ? raw.column
        : null;
  const candidates = asArray(raw.candidates).filter(isGeoKind);
  const zeroPad = asCount(raw.zeroPadRecoveries ?? raw.zeroPadRecoveredCount);
  return {
    geoKind,
    geoColumn,
    needsDisambiguation:
      raw.needsDisambiguation === true ||
      (candidates.includes("ZCTA") && candidates.includes("COUNTY")),
    candidates,
    zeroPadRecoveries: zeroPad,
    zeroPadRecoveredCount: zeroPad,
    matchRate: typeof raw.matchRate === "number" ? raw.matchRate : 0,
  };
}

/** `normalizeGeoKey`, normalized to `string | null` (`COUNTY:06037`, ...). */
export async function normalizeKey(raw: unknown, kind: GeoKind): Promise<string | null> {
  const value = await normalizeGeoKey(raw === null || raw === undefined ? null : String(raw), kind);
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

/**
 * `previewCustomRows`, normalized into the diff the wizard renders.
 *
 * The engine reports counts plus a sample of validated rows and a ready-made
 * `errors.csv`; it does not enumerate rejected rows separately, so the report
 * (not a JSON list) is what the download route serves.
 */
export async function previewRows(
  rows: Record<string, string>[],
  mapping: unknown,
  existingKeys: Iterable<string>
): Promise<PreviewOutcome> {
  const raw = asRecord(
    await previewCustomRows(
      rows,
      mapping as Parameters<typeof previewCustomRows>[1],
      new Set(existingKeys)
    )
  );
  return {
    totalRows: asCount(raw.totalRows, rows.length),
    validCount: asCount(raw.validCount),
    insertedCount: asCount(raw.insertCount ?? raw.insertedCount),
    replacedCount: asCount(raw.replaceCount ?? raw.replacedCount),
    rejectedCount: asCount(raw.rejectedCount),
    sampleRows: asArray(raw.sampleRows).map((row) => asRecord(row)),
    errorsCsv:
      typeof raw.errorsCsv === "string" && raw.errorsCsv.length > 0 ? raw.errorsCsv : null,
  };
}

/** `commitCustomImport`, normalized to the two counters the route returns. */
export async function commitRows(input: {
  importId: string;
  datasetId: string;
  rows: Record<string, string>[];
  mapping: unknown;
}): Promise<CommitOutcome> {
  const raw = asRecord(
    await commitCustomImport({
      importId: input.importId,
      datasetId: input.datasetId,
      rows: input.rows,
      mapping: input.mapping as Parameters<typeof commitCustomImport>[0]["mapping"],
    })
  );
  return {
    insertedCount: asCount(raw.insertedCount),
    rejectedCount: asCount(raw.rejectedCount),
  };
}
