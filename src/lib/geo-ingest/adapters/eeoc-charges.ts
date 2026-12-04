/**
 * EEOC charge statistics by state (Title VII bases).
 *
 * Input is an EEOC state charge-statistics table: one row per state and
 * fiscal year, one column per statutory basis. It may be inline rows, inline
 * CSV/TSV/JSON text, or a URL downloaded through `safeFetch` with an
 * allowlist of exactly `www.eeoc.gov`.
 *
 * Ethics rules enforced here (and again by the pipeline guardrails):
 * - Basis counts are REPORTED_INCIDENT with `higherIsWorse: null`: a charge
 *   is an allegation whose volume tracks filing access, not harm.
 * - A cell that is blank, a suppression marker, non-numeric, negative,
 *   fractional or non-finite is stored as `value: null` with a suppression
 *   code, never 0. Any suppressed observation carries no numerator or
 *   denominator.
 * - Rows are copied into `Map`s keyed by normalised header; `__proto__`,
 *   `constructor` and `prototype` headers are refused, so a hostile file
 *   cannot touch any object prototype.
 */
import manifestJson from "../../../../datasets/eeoc-charges.json";
import { parseDelimitedRows, safeFetchDataset, sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import { DEFAULT_MAX_BYTES, isHostAllowed, type SafeFetchOptions } from "@/lib/net/safe-fetch";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoObservationInput,
  SuppressionReason,
} from "../types";
import { lookupState, UnitSet } from "./common";

export const EEOC_CHARGES_MANIFEST = parseGeoManifest(manifestJson, "datasets/eeoc-charges.json");

export const EEOC_HOST = "www.eeoc.gov";
export const EEOC_ALLOWED_HOSTS: readonly string[] = Object.freeze([EEOC_HOST]);

// ---------------------------------------------------------------------------
// Shared, prototype-pollution-safe row helpers (also used by dol-ofccp.ts)
// ---------------------------------------------------------------------------

/** A row keyed by lower-cased, whitespace-collapsed header. */
export type SafeRow = ReadonlyMap<string, string>;

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function normalizeHeader(raw: string): string {
  return raw.replace(/^﻿/, "").trim().replace(/\s+/g, " ").toLowerCase();
}

function cellString(v: unknown): string | null {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "true" : "false";
  // Nested objects/arrays are not table cells.
  return null;
}

/**
 * Copy plain objects into `Map`s. Only own enumerable string keys are read;
 * forbidden or duplicate (after normalisation) headers throw.
 */
export function safeRowsFromObjects(rows: readonly unknown[], label: string): SafeRow[] {
  return rows.map((row, i) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`${label} row ${i} is not an object`);
    }
    const out = new Map<string, string>();
    for (const key of Object.keys(row)) {
      const norm = normalizeHeader(key);
      if (FORBIDDEN_KEYS.has(norm)) throw new Error(`${label} row ${i} has forbidden key "${key}"`);
      if (!norm) continue;
      if (out.has(norm)) throw new Error(`${label} row ${i} has duplicate column "${key}"`);
      const cell = cellString((row as Record<string, unknown>)[key]);
      if (cell === null) continue;
      out.set(norm, cell);
    }
    return out;
  });
}

/** Parse CSV/TSV (header row) or a JSON array of objects into safe rows. */
export function safeRowsFromText(text: string, label: string, skipRows = 0): SafeRow[] {
  const trimmed = text.replace(/^﻿/, "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let json: unknown;
    try {
      json = JSON.parse(trimmed);
    } catch {
      throw new Error(`${label} JSON could not be parsed`);
    }
    if (!Array.isArray(json)) throw new Error(`${label} JSON was not an array of rows`);
    return safeRowsFromObjects(json, label);
  }
  const rows = parseDelimitedRows(trimmed, { skipRows });
  if (rows.length === 0) return [];
  const header = rows[0].map(normalizeHeader);
  const seen = new Set<string>();
  for (const h of header) {
    if (FORBIDDEN_KEYS.has(h)) throw new Error(`${label} has forbidden column "${h}"`);
    if (h && seen.has(h)) throw new Error(`${label} has duplicate column "${h}"`);
    seen.add(h);
  }
  return rows.slice(1).map((cells) => {
    const out = new Map<string, string>();
    header.forEach((h, idx) => {
      if (h) out.set(h, cells[idx] ?? "");
    });
    return out;
  });
}

export function cell(row: SafeRow, column: string): string {
  return (row.get(normalizeHeader(column)) ?? "").trim();
}

/** Extra upstream markers that mean "withheld", never zero. */
export const COUNT_SENTINELS: Readonly<Record<string, SuppressionReason>> = Object.freeze({
  "*": "SUPPRESSED",
  "**": "SUPPRESSED",
  "(S)": "SUPPRESSED",
  S: "SUPPRESSED",
  "N/A": "NOT_REPORTED",
  NA: "NOT_REPORTED",
  "-": "NOT_REPORTED",
});

export interface StrictCount {
  value: number | null;
  suppression: SuppressionReason;
  /** Numeric text that broke the count contract (negative / fractional / huge). */
  malformed: boolean;
}

/** Own-property sentinel lookup (never walks the prototype chain). */
export function countSentinel(raw: string): SuppressionReason | null {
  const key = raw.trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(COUNT_SENTINELS, key) ? COUNT_SENTINELS[key] : null;
}

const INTEGER_RE = /^\+?(\d{1,3}(,\d{3})+|\d+)$/;
const DECIMAL_RE = /^\+?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/;

/**
 * Strict non-negative number. Blanks and suppression markers map to a
 * suppression code; negative, fractional (for counts), exponent, unsafe or
 * non-numeric text is malformed and stored as NOT_REPORTED. Never returns 0
 * for anything but a literal zero.
 */
export function parseStrictNumber(raw: string, opts: { integer: boolean }): StrictCount {
  const s = raw.trim();
  if (s === "") return { value: null, suppression: "NOT_REPORTED", malformed: false };
  const marker = countSentinel(s);
  if (marker) return { value: null, suppression: marker, malformed: false };
  if (!(opts.integer ? INTEGER_RE : DECIMAL_RE).test(s)) {
    return { value: null, suppression: "NOT_REPORTED", malformed: true };
  }
  const n = Number(s.replace(/^\+/, "").replace(/,/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > Number.MAX_SAFE_INTEGER || (opts.integer && !Number.isSafeInteger(n))) {
    return { value: null, suppression: "NOT_REPORTED", malformed: true };
  }
  return { value: n, suppression: "NONE", malformed: false };
}

export function parseStrictCount(raw: string): StrictCount {
  return parseStrictNumber(raw, { integer: true });
}

/** Strict four-digit year in a sane range; anything else is NaN. */
export function strictYear(raw: string): number {
  const s = raw.trim().replace(/^FY\s*/i, "");
  if (!/^\d{4}$/.test(s)) return Number.NaN;
  const n = Number(s);
  return n >= 1960 && n <= 2100 ? n : Number.NaN;
}

/** Explicit https host allowlist on top of `safeFetch`'s own policy. */
export function assertAllowedHttpsUrl(raw: string, hosts: readonly string[], label: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} source URL is not a valid URL`);
  }
  // Match `validateFetchUrl`: https, default port 443, no userinfo, exact host
  // (trailing-dot / case-insensitive) with no subdomain or userinfo bypass.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port !== "" ||
    !isHostAllowed(url.hostname, hosts)
  ) {
    throw new Error(`${label} source host ${url.hostname} is not on the allowlist (${hosts.join(", ")})`);
  }
}

// ---------------------------------------------------------------------------
// EEOC parsing
// ---------------------------------------------------------------------------

export interface EeocColumns {
  state: string;
  fiscalYear: string;
  /** metric code → header; defaults to each metric's manifest `sourceColumn`. */
  metrics: Readonly<Record<string, string>>;
}

export const DEFAULT_EEOC_COLUMNS: EeocColumns = Object.freeze({
  state: "state",
  fiscalYear: "fiscal year",
  metrics: Object.freeze(
    Object.fromEntries(
      EEOC_CHARGES_MANIFEST.metrics
        .filter((m) => m.sourceColumn)
        .map((m) => [m.code, m.sourceColumn as string])
    )
  ),
});

export interface EeocParseOptions {
  columns?: Partial<Omit<EeocColumns, "metrics">> & { metrics?: Readonly<Record<string, string>> };
  /** Keep only this fiscal year; default the latest year present. */
  fiscalYear?: number;
}

const TOTAL_CODE = "charges_total";

export function parseEeocRows(rows: readonly SafeRow[], options: EeocParseOptions = {}): GeoAdapterPayload {
  const metricCodes = new Set(EEOC_CHARGES_MANIFEST.metrics.map((m) => m.code));
  const metricMap: Record<string, string> = { ...DEFAULT_EEOC_COLUMNS.metrics };
  for (const [code, column] of Object.entries(options.columns?.metrics ?? {})) {
    if (!metricCodes.has(code)) throw new Error(`Unknown EEOC metric code "${code}" in columns.metrics`);
    metricMap[code] = column;
  }
  const stateCol = options.columns?.state ?? DEFAULT_EEOC_COLUMNS.state;
  const yearCol = options.columns?.fiscalYear ?? DEFAULT_EEOC_COLUMNS.fiscalYear;

  const years = rows.map((r) => strictYear(cell(r, yearCol))).filter(Number.isInteger);
  if (options.fiscalYear !== undefined && !Number.isInteger(options.fiscalYear)) {
    throw new Error("fiscalYear must be an integer");
  }
  const year = options.fiscalYear ?? (years.length ? Math.max(...years) : undefined);
  if (year === undefined) throw new Error("No EEOC charge rows with a fiscal year supplied");

  const headers = new Set(rows.flatMap((r) => [...r.keys()]));
  const missing = Object.entries(metricMap)
    .filter(([, col]) => !headers.has(normalizeHeader(col)))
    .map(([code, col]) => `${code} ("${col}")`);

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const seenStates = new Set<string>();
  const unmapped = new Set<string>();
  let dropped = 0;
  let malformed = 0;

  for (const row of rows) {
    if (strictYear(cell(row, yearCol)) !== year) continue;
    const rawState = cell(row, stateCol);
    // National rows are context, not a state; skip them quietly.
    if (/^(total|national|u\.?s\.?|united states|all states)$/i.test(rawState)) continue;
    const state = lookupState(rawState);
    if (!state) {
      unmapped.add(rawState || "(blank)");
      dropped++;
      continue;
    }
    const unitId = units.addState(state);
    if (seenStates.has(unitId)) {
      dropped++;
      continue;
    }
    seenStates.add(unitId);

    const total = metricMap[TOTAL_CODE] ? parseStrictCount(cell(row, metricMap[TOTAL_CODE])) : null;
    for (const [code, column] of Object.entries(metricMap)) {
      if (!headers.has(normalizeHeader(column))) continue;
      const parsed = parseStrictCount(cell(row, column));
      if (parsed.malformed) malformed++;
      const suppressed = parsed.suppression !== "NONE";
      const denominator =
        !suppressed && code !== TOTAL_CODE && total && total.value !== null && total.value > 0
          ? total.value
          : null;
      observations.push({
        metricCode: code,
        geoUnitId: unitId,
        value: suppressed ? null : parsed.value,
        numerator: suppressed || denominator === null ? null : parsed.value,
        denominator,
        suppression: parsed.suppression,
        periodStart: year,
        periodEnd: year,
        footnote: parsed.malformed ? "Malformed upstream count stored as NULL" : null,
      });
    }
  }

  const warnings: string[] = [];
  if (missing.length) warnings.push(`EEOC columns not found in the table: ${missing.join(", ")}`);
  if (unmapped.size) warnings.push(`EEOC rows without a state mapping: ${[...unmapped].sort().join(", ")}`);
  if (malformed) warnings.push(`${malformed} malformed EEOC count cell(s) stored as NULL`);

  return {
    units: units.list(),
    observations,
    dropped,
    release: { label: `FY${year}`, vintage: String(year) },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export type EeocChargesSource =
  | { kind: "rows"; rows: readonly unknown[] }
  | { kind: "text"; text: string; sourceUrl?: string; skipRows?: number }
  | { kind: "url"; url: string; skipRows?: number; fetchOptions?: SafeFetchOptions };

export interface EeocChargesAdapterOptions extends EeocParseOptions {
  source: EeocChargesSource;
}

export function createEeocChargesAdapter(options: EeocChargesAdapterOptions): GeoAdapter {
  return {
    manifest: EEOC_CHARGES_MANIFEST,
    async load() {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseEeocRows(safeRowsFromObjects(source.rows, "EEOC"), options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) },
        };
      }
      if (source.kind === "text") {
        const payload = parseEeocRows(safeRowsFromText(source.text, "EEOC", source.skipRows), options);
        return {
          ...payload,
          release: {
            ...payload.release,
            contentSha256: sha256Hex(source.text),
            sourceUrl: source.sourceUrl ?? null,
          },
        };
      }
      assertAllowedHttpsUrl(source.url, EEOC_ALLOWED_HOSTS, "EEOC");
      const requestedBytes = source.fetchOptions?.maxBytes;
      const dl = await safeFetchDataset(source.url, {
        ...source.fetchOptions,
        allowedHosts: EEOC_ALLOWED_HOSTS,
        additionalAllowedHosts: [],
        trustedByProvenance: false,
        maxBytes:
          typeof requestedBytes === "number" && Number.isFinite(requestedBytes) && requestedBytes > 0
            ? Math.min(requestedBytes, DEFAULT_MAX_BYTES)
            : DEFAULT_MAX_BYTES,
      });
      // Defense in depth: never parse or attribute a response that ended up
      // outside the allowlist, even if a caller-supplied transport followed a
      // redirect without applying safeFetch's normal redirect policy.
      assertAllowedHttpsUrl(dl.finalUrl, EEOC_ALLOWED_HOSTS, "EEOC final");
      const payload = parseEeocRows(safeRowsFromText(dl.text, "EEOC", source.skipRows), options);
      return {
        ...payload,
        release: { ...payload.release, contentSha256: dl.contentSha256, sourceUrl: dl.finalUrl },
      };
    },
  };
}
