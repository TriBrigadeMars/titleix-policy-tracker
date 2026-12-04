/**
 * UCLA CRT Forward archive importer (one-time, hosted-only).
 *
 * Reads a local or operator-provided copy of the CRT Forward measures archive
 * (CSV, or JSON: an array of row objects or `{ "rows": [...] }`) and counts
 * tracked measures restricting race-conscious curriculum, training and DEI
 * programs per state: total, adopted, pending, state-level and local-level.
 *
 * The manifest is `redistributable: false`: redistribution terms must be
 * confirmed with the publisher before the archive or its aggregates are
 * bundled into the desktop build.
 *
 * Input hardening:
 *  - Every row is copied into a null-prototype record; keys such as
 *    `__proto__`, `constructor` and `prototype` are discarded (`Object.hasOwn`
 *    only), so a crafted header or JSON key cannot reach `Object.prototype`.
 *  - Cell values must be strings, finite numbers or null; anything else
 *    (objects, arrays, booleans) is treated as missing.
 *  - Status / level vocabularies are matched by exact normalised token, not
 *    substring, so "not adopted" never counts as adopted.
 *  - Rows are deduplicated by measure id when the archive provides one.
 *  - Remote sources go through `safeFetch` with a host allowlist that
 *    defaults to the CRT Forward site only.
 */
import manifestJson from "../../../../datasets/crt-forward.json";
import { parseDelimitedRows, resolveTextSource, type TextSource } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { lookupState, STATES, UnitSet, type StateInfo } from "./common";

export const CRT_FORWARD_MANIFEST = parseGeoManifest(manifestJson, "datasets/crt-forward.json");

/** Default hosts a remote CRT Forward source may be fetched from. */
export const CRT_FORWARD_ALLOWED_HOSTS: readonly string[] = Object.freeze(["crtforward.law.ucla.edu"]);

/** Archive files above this size are refused (CSV or JSON). */
export const CRT_FORWARD_MAX_BYTES = 25 * 1024 * 1024;

export const CRT_FORWARD_METRICS = {
  total: "crt_forward_measures_total",
  adopted: "crt_forward_measures_adopted",
  pending: "crt_forward_measures_pending",
  stateLevel: "crt_forward_measures_state_level",
  localLevel: "crt_forward_measures_local_level",
} as const;

/**
 * Column aliases tried in order (case- and punctuation-insensitive). These are
 * defaults pending verification against the archive codebook; pass `columns`
 * to override any of them.
 */
export const CRT_FORWARD_DEFAULT_COLUMNS = {
  id: ["measure_id", "id", "record_id", "measureid"],
  state: ["state", "state_name", "state_abbr", "state_code", "statefip", "state_fips", "jurisdiction_state"],
  status: ["status", "progress", "measure_status", "outcome"],
  level: ["level", "level_of_government", "government_level", "jurisdiction_level", "level_of_activity"],
  date: ["date_introduced", "introduced_date", "date", "date_of_activity", "activity_date"],
} as const;

export type CrtForwardColumnKey = keyof typeof CRT_FORWARD_DEFAULT_COLUMNS;

const ADOPTED_TOKENS: ReadonlySet<string> = new Set([
  "adopted",
  "enacted",
  "passed",
  "signed",
  "signed into law",
  "in effect",
  "effective",
  "implemented",
  "approved",
  "issued",
]);

const PENDING_TOKENS: ReadonlySet<string> = new Set([
  "introduced",
  "pending",
  "proposed",
  "prefiled",
  "pre-filed",
  "in committee",
  "under consideration",
]);

const STATE_LEVEL_TOKENS: ReadonlySet<string> = new Set([
  "state",
  "state government",
  "state legislature",
  "state legislative",
  "legislature",
  "governor",
  "state executive",
  "state agency",
  "state board of education",
  "attorney general",
  "state-level",
]);

const LOCAL_LEVEL_TOKENS: ReadonlySet<string> = new Set([
  "local",
  "local government",
  "school board",
  "school district",
  "district",
  "county",
  "city",
  "municipal",
  "municipality",
  "local-level",
]);

const FEDERAL_LEVEL_TOKENS: ReadonlySet<string> = new Set(["federal", "federal government", "national", "congress"]);

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/** Alternate state spellings seen in archives, → USPS abbreviation. */
const STATE_ALIASES: ReadonlyMap<string, string> = new Map([
  ["d.c.", "DC"],
  ["washington dc", "DC"],
  ["washington, dc", "DC"],
  ["washington d.c.", "DC"],
  ["washington, d.c.", "DC"],
]);

/** Lowercase jurisdiction tokens that mean “no state unit”. */
const FEDERAL_STATE_TOKENS: ReadonlySet<string> = new Set(["us", "usa", "u.s.", "u.s.a.", "united states", "federal"]);

/** A null-prototype row: column key (normalised) → raw cell text. */
export type CrtForwardRow = Readonly<Record<string, string>>;

export interface CrtForwardParseOptions {
  /** Override column aliases (first match wins). */
  columns?: Partial<Record<CrtForwardColumnKey, readonly string[]>>;
  /**
   * Emit 0 for states with no archive rows. Off by default: absence from an
   * archive is a coverage statement the operator must make explicitly.
   */
  zeroFillStates?: boolean;
  /** Override the observation period (otherwise inferred from row dates). */
  periodStart?: number | null;
  periodEnd?: number | null;
}

/** Lowercase and collapse punctuation/whitespace to `_` for header matching. */
export function normalizeCrtKey(raw: string): string {
  return raw
    .replace(/^﻿/, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Lowercase, trim and collapse whitespace for vocabulary matching. */
export function normalizeCrtToken(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_]+/g, " ");
}

/** Collapse internal whitespace/underscore runs: `New_Hampshire` → `New Hampshire`. */
function collapseStateText(raw: string): string {
  return raw.trim().replace(/[\s_]+/g, " ");
}

/**
 * Resolve a state (incl. DC and the territories) from an archive cell: FIPS,
 * USPS abbreviation or full name in any case, with common DC spellings
 * accepted and internal whitespace/underscore runs collapsed.
 */
export function resolveArchiveState(raw: string): StateInfo | null {
  const collapsed = collapseStateText(raw);
  if (!collapsed) return null;
  const alias = STATE_ALIASES.get(collapsed.toLowerCase());
  if (alias) return lookupState(alias);
  return lookupState(collapsed);
}

function cellText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/** Copy an untrusted object into a null-prototype row with normalised keys. */
export function sanitizeCrtRow(input: unknown): CrtForwardRow | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const out = Object.create(null) as Record<string, string>;
  for (const rawKey of Object.keys(input)) {
    if (FORBIDDEN_KEYS.has(rawKey.trim().toLowerCase())) continue;
    const key = normalizeCrtKey(rawKey);
    if (!key || FORBIDDEN_KEYS.has(key)) continue;
    const text = cellText((input as Record<string, unknown>)[rawKey]);
    if (text === null) continue;
    // Duplicate (post-normalisation) keys: first one wins, like UnitSet.
    if (!Object.hasOwn(out, key)) out[key] = text;
  }
  return out;
}

/**
 * Parse archive text into sanitised rows. JSON is detected by its first
 * non-whitespace character; everything else is read as CSV.
 */
export function parseCrtForwardRows(text: string): CrtForwardRow[] {
  const trimmed = text.replace(/^﻿/, "").trimStart();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("CRT Forward archive is not valid JSON");
    }
    const list = crtForwardJsonRows(parsed);
    if (!list) throw new Error('CRT Forward JSON must be an array of rows or an object with a "rows" array');
    return list.map(sanitizeCrtRow).filter((r): r is CrtForwardRow => r !== null);
  }

  const rows = parseDelimitedRows(trimmed);
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => {
    const raw = h.replace(/^﻿/, "").trim();
    if (FORBIDDEN_KEYS.has(raw.toLowerCase())) return "";
    return normalizeCrtKey(h);
  });
  const seen = new Set<string>();
  for (const h of header) {
    if (h && seen.has(h)) throw new Error(`Duplicate CRT Forward column "${h}"`);
    seen.add(h);
  }
  return rows.slice(1).map((r) => {
    const rec = Object.create(null) as Record<string, string>;
    header.forEach((h, idx) => {
      if (h && !FORBIDDEN_KEYS.has(h)) rec[h] = r[idx] ?? "";
    });
    return rec;
  });
}

function resolveColumns(
  sample: readonly CrtForwardRow[],
  overrides: CrtForwardParseOptions["columns"] = {}
): Record<CrtForwardColumnKey, string | null> {
  const present = new Set<string>();
  for (const row of sample) for (const k of Object.keys(row)) present.add(k);
  const out = {} as Record<CrtForwardColumnKey, string | null>;
  for (const key of Object.keys(CRT_FORWARD_DEFAULT_COLUMNS) as CrtForwardColumnKey[]) {
    const aliases = (overrides[key] ?? CRT_FORWARD_DEFAULT_COLUMNS[key]).map(normalizeCrtKey);
    out[key] = aliases.find((a) => present.has(a)) ?? null;
  }
  return out;
}

/** Own `rows` only — never `Object.prototype.rows`. */
function crtForwardJsonRows(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed !== "object" || parsed === null) return null;
  if (!Object.hasOwn(parsed, "rows")) return null;
  const rows = (parsed as { rows: unknown }).rows;
  return Array.isArray(rows) ? rows : null;
}

function get(row: CrtForwardRow, column: string | null): string {
  if (!column || !Object.hasOwn(row, column)) return "";
  return row[column].trim();
}

function yearOf(raw: string): number | null {
  const m = /^(\d{4})(?:[-/]\d{1,2}(?:[-/]\d{1,2})?)?(?:[T ].*)?$/.exec(raw) ?? /^\d{1,2}\/\d{1,2}\/(\d{4})$/.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  return y >= 1900 && y <= 2100 ? y : null;
}

interface StateCounts {
  state: StateInfo;
  total: number;
  adopted: number;
  pending: number;
  stateLevel: number;
  localLevel: number;
}

export function aggregateCrtForward(
  rows: readonly CrtForwardRow[],
  options: CrtForwardParseOptions = {}
): GeoAdapterPayload {
  const columns = resolveColumns(rows, options.columns);
  if (!columns.state) {
    throw new Error("CRT Forward archive has no recognisable state column; pass columns.state");
  }

  const byState = new Map<string, StateCounts>();
  const seenIds = new Set<string>();
  let dropped = 0;
  let federal = 0;
  let duplicates = 0;
  let unknownStatus = 0;
  let minYear: number | null = null;
  let maxYear: number | null = null;

  for (const row of rows) {
    const stateRaw = get(row, columns.state);
    const levelToken = normalizeCrtToken(get(row, columns.level));
    if (FEDERAL_LEVEL_TOKENS.has(levelToken) || FEDERAL_STATE_TOKENS.has(stateRaw.toLowerCase())) {
      federal++;
      dropped++;
      continue;
    }
    const state = resolveArchiveState(stateRaw);
    if (!state) {
      dropped++;
      continue;
    }
    const id = get(row, columns.id);
    if (id) {
      const key = `${state.fips}:${id.toLowerCase()}`;
      if (seenIds.has(key)) {
        duplicates++;
        continue;
      }
      seenIds.add(key);
    }

    const counts = byState.get(state.fips) ?? {
      state,
      total: 0,
      adopted: 0,
      pending: 0,
      stateLevel: 0,
      localLevel: 0,
    };
    counts.total++;
    const status = normalizeCrtToken(get(row, columns.status));
    if (ADOPTED_TOKENS.has(status)) counts.adopted++;
    else if (PENDING_TOKENS.has(status)) counts.pending++;
    else unknownStatus++;
    if (STATE_LEVEL_TOKENS.has(levelToken)) counts.stateLevel++;
    else if (LOCAL_LEVEL_TOKENS.has(levelToken)) counts.localLevel++;
    byState.set(state.fips, counts);

    const year = yearOf(get(row, columns.date));
    if (year !== null) {
      minYear = minYear === null ? year : Math.min(minYear, year);
      maxYear = maxYear === null ? year : Math.max(maxYear, year);
    }
  }

  if (options.zeroFillStates) {
    for (const [fips] of STATES) {
      const state = lookupState(fips);
      if (state && !byState.has(fips)) {
        byState.set(fips, { state, total: 0, adopted: 0, pending: 0, stateLevel: 0, localLevel: 0 });
      }
    }
  }

  const periodStart = options.periodStart !== undefined ? options.periodStart : minYear;
  const periodEnd = options.periodEnd !== undefined ? options.periodEnd : maxYear;
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const levelKnown = columns.level !== null;
  const statusKnown = columns.status !== null;

  for (const counts of [...byState.values()].sort((a, b) => a.state.fips.localeCompare(b.state.fips))) {
    const geoUnitId = units.addState(counts.state);
    const push = (metricCode: string, value: number, available: boolean) =>
      observations.push({
        metricCode,
        geoUnitId,
        value: available ? value : null,
        suppression: available ? "NONE" : "NOT_REPORTED",
        periodStart,
        periodEnd,
        footnote: available ? null : "Archive has no column for this breakdown",
      });
    push(CRT_FORWARD_METRICS.total, counts.total, true);
    push(CRT_FORWARD_METRICS.adopted, counts.adopted, statusKnown);
    push(CRT_FORWARD_METRICS.pending, counts.pending, statusKnown);
    push(CRT_FORWARD_METRICS.stateLevel, counts.stateLevel, levelKnown);
    push(CRT_FORWARD_METRICS.localLevel, counts.localLevel, levelKnown);
  }

  const warnings: string[] = [];
  if (federal > 0) warnings.push(`${federal} federal-level rows dropped (no state unit)`);
  if (duplicates > 0) warnings.push(`${duplicates} duplicate measure ids skipped`);
  if (statusKnown && unknownStatus > 0) {
    warnings.push(`${unknownStatus} rows had an unrecognised status and count only toward the total`);
  }
  return { units: units.list(), observations, dropped, warnings };
}

export function parseCrtForward(text: string, options: CrtForwardParseOptions = {}): GeoAdapterPayload {
  return aggregateCrtForward(parseCrtForwardRows(text), options);
}

/**
 * One-time importer. A `url` source is fetched with `safeFetch`, restricted to
 * {@link CRT_FORWARD_ALLOWED_HOSTS} unless the caller passes its own
 * `allowedHosts`, and capped at {@link CRT_FORWARD_MAX_BYTES}.
 */
export function createCrtForwardAdapter(options: { source: TextSource } & CrtForwardParseOptions): GeoAdapter {
  const source: TextSource =
    options.source.kind === "url"
      ? {
          ...options.source,
          fetchOptions: {
            maxBytes: CRT_FORWARD_MAX_BYTES,
            ...options.source.fetchOptions,
            allowedHosts: options.source.fetchOptions?.allowedHosts ?? CRT_FORWARD_ALLOWED_HOSTS,
            maxRedirects: 0,
          },
        }
      : options.source;
  return {
    manifest: CRT_FORWARD_MANIFEST,
    async load() {
      const { text, contentSha256, sourceUrl } = await resolveTextSource(source);
      if (text.length > CRT_FORWARD_MAX_BYTES) {
        throw new Error("CRT Forward archive exceeds the size limit");
      }
      const payload = parseCrtForward(text, options);
      return { ...payload, release: { contentSha256, sourceUrl } };
    },
  };
}
