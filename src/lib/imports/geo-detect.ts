/**
 * Geo / bill key auto-detection for user-supplied imports.
 *
 * Decides which column carries the geographic (or bill) identifier and which
 * kind of identifier it is: state, county FIPS, census tract, block group,
 * ZCTA, IPEDS campus, or a bill number. The caller never gets a silent guess
 * for the one genuinely ambiguous case — a plain 5-digit numeric column can be
 * a county FIPS *and* a ZCTA — so `needsDisambiguation` forces the wizard to
 * ask before anything is joined.
 *
 * Detection is shape-first, header second:
 *   - shape: does every sampled value normalise under this kind?
 *   - header: does the column name name the kind (strong) or lean that way (weak)?
 * A shape match below `MIN_MATCH_RATE` never qualifies, so a metric column that
 * happens to hold six-digit numbers is not mistaken for a UNITID column.
 */
import { US_STATE_RECORDS } from "@/lib/geo/us-states-svg";
import { normalizeBillNumber } from "@/lib/ingest/probable-duplicates";

export const DETECTED_GEO_KINDS = [
  "NONE",
  "STATE",
  "COUNTY",
  "TRACT",
  "BLOCK_GROUP",
  "ZCTA",
  "CAMPUS",
  "BILL",
] as const;

export type DetectedGeoKind = (typeof DETECTED_GEO_KINDS)[number];

/** A 5-digit column that could be either a county FIPS or a ZCTA. */
export type AmbiguousGeoKind = Extract<DetectedGeoKind, "COUNTY" | "ZCTA">;

export interface GeoDetectionResult {
  /** Header name of the detected column, or `null` when nothing matched. */
  column: string | null;
  /** Tentative kind; when `needsDisambiguation`, the user must confirm. */
  detectedKind: DetectedGeoKind;
  needsDisambiguation: boolean;
  /** Only populated when `needsDisambiguation`; otherwise empty. */
  candidates: AmbiguousGeoKind[];
  /** Values whose leading zeros had to be restored (spreadsheet damage). */
  zeroPadRecoveredCount: number;
  /** Share of non-empty values in the winning column that normalise (0–1). */
  matchRate: number;
}

/** Share of sampled values that must normalise for a kind to be considered. */
export const MIN_MATCH_RATE = 0.9;
/** Rows inspected while ranking columns; the winner is then scored on all rows. */
const SAMPLE_LIMIT = 1_000;

// ---------------------------------------------------------------------------
// State tables (Census FIPS ↔ USPS)
// ---------------------------------------------------------------------------

export interface StateCodeRecord {
  usps: string;
  fips: string;
}

const stateRecords = US_STATE_RECORDS.filter(
  (record): record is (typeof US_STATE_RECORDS)[number] & { fips: string } => Boolean(record.fips)
);

export const STATE_FIPS_BY_USPS: ReadonlyMap<string, string> = new Map(
  stateRecords.map((record) => [record.code, record.fips])
);
export const USPS_BY_STATE_FIPS: ReadonlyMap<string, string> = new Map(
  stateRecords.map((record) => [record.fips, record.code])
);

/**
 * State prefixes a county FIPS may carry: `01`–`56` plus `72` (Puerto Rico).
 * The narrower set is deliberate — it is the one the import contract promises,
 * and it is what makes a 4-digit zero-pad recovery safe to attempt.
 */
const COUNTY_STATE_PREFIXES: ReadonlySet<string> = new Set(
  [...USPS_BY_STATE_FIPS.keys()].filter((fips) => Number(fips) <= 56 || fips === "72")
);

/** ZCTA numbers run from Holtsville, NY (00501) to Ketchikan, AK (99950). */
const ZCTA_MIN = 501;
const ZCTA_MAX = 99_950;

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

const INTEGER_RE = /^\d+$/;

function digitString(raw: string, min: number, max: number): string | null {
  const value = raw.trim();
  if (value.length < min || value.length > max || !INTEGER_RE.test(value)) return null;
  return value;
}

/** Normalised bare code (`06037`, `CA`→`06`, `HB1234`), or `null` if invalid. */
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;

export function normalizeGeoCode(raw: unknown, kind: DetectedGeoKind): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value || kind === "NONE") return null;
  if (CONTROL_CHARS_RE.test(value)) return null;

  switch (kind) {
    case "STATE": {
      const upper = value.toUpperCase().replace(/^STATE:/, "");
      if (/^[A-Z]{2}$/.test(upper)) return STATE_FIPS_BY_USPS.get(upper) ?? null;
      const digits = digitString(upper, 1, 2);
      if (!digits) return null;
      const fips = digits.padStart(2, "0");
      return USPS_BY_STATE_FIPS.has(fips) ? fips : null;
    }
    case "COUNTY": {
      const digits = digitString(value, 4, 5);
      if (!digits) return null;
      const code = digits.padStart(5, "0");
      return COUNTY_STATE_PREFIXES.has(code.slice(0, 2)) ? code : null;
    }
    case "TRACT": {
      const digits = digitString(value, 10, 11);
      return digits ? digits.padStart(11, "0") : null;
    }
    case "BLOCK_GROUP": {
      const digits = digitString(value, 11, 12);
      return digits ? digits.padStart(12, "0") : null;
    }
    case "ZCTA": {
      const digits = digitString(value, 3, 5);
      if (!digits) return null;
      const code = digits.padStart(5, "0");
      const n = Number(code);
      return n >= ZCTA_MIN && n <= ZCTA_MAX ? code : null;
    }
    case "CAMPUS": {
      // 6-digit IPEDS UNITID, or 8-digit OPEID (the two are never mixed in one
      // column; callers that need UNITID must resolve the OPEID crosswalk).
      return digitString(value, 6, 6) ?? digitString(value, 8, 8);
    }
    case "BILL": {
      const normalized = normalizeBillNumber(value);
      if (normalized.length < 2 || normalized.length > 24) return null;
      if (!/[A-Z]/.test(normalized) || !/\d/.test(normalized)) return null;
      return normalized;
    }
    default:
      return null;
  }
}

/**
 * Canonical join key for a raw cell, shaped like a `GeoUnit.id`
 * (`STATE:06`, `COUNTY:06037`, `ZCTA:02134`, `CAMPUS:110635`, `BILL:HB1234`).
 * Returns `null` for anything that does not normalise as `kind`.
 */
export function normalizeGeoKey(raw: unknown, kind: DetectedGeoKind): string | null {
  if (kind === "NONE") return null;
  const code = normalizeGeoCode(typeof raw === "string" ? raw : null, kind);
  return code === null ? null : `${kind}:${code}`;
}

// ---------------------------------------------------------------------------
// Header hints
// ---------------------------------------------------------------------------

type KeyKind = Exclude<DetectedGeoKind, "NONE">;

/** Column names that unambiguously name a kind (and so defeat disambiguation). */
const STRONG_HINTS: Record<KeyKind, readonly string[]> = {
  STATE: ["state", "statefp", "statefips", "statecode", "stusps", "usps"],
  COUNTY: ["county", "counties", "cty", "fips", "countyfp", "countyfips", "countycode", "fipscode"],
  TRACT: ["tract", "ctract", "censustract", "tractid"],
  BLOCK_GROUP: ["blockgroup", "blkgrp", "bg", "blockgroupid"],
  ZCTA: ["zcta", "zcta5", "zip", "zipcode", "zip5", "postal", "postalcode"],
  CAMPUS: ["unitid", "opeid", "ipeds", "campus", "institution", "college", "school"],
  BILL: ["bill", "bills", "billnum", "billnumber", "billid", "instrument", "measure", "legislation"],
};

/** Column names that only lean toward a kind (never enough to disambiguate). */
const WEAK_HINTS: Partial<Record<KeyKind, readonly string[]>> = {
  STATE: ["st"],
  COUNTY: ["geo", "geoid", "geocode", "code"],
  CAMPUS: ["id"],
  BILL: ["id", "number", "num", "no", "identifier"],
};

/**
 * Column names that name a measurement rather than an identifier. A 4-digit
 * metric ("count: 2134") has the same shape as a zero-damaged county FIPS, so
 * without a geo header the recovery is not attempted for these columns.
 */
const METRIC_TOKENS: ReadonlySet<string> = new Set([
  "count",
  "counts",
  "total",
  "sum",
  "value",
  "rate",
  "pct",
  "percent",
  "mean",
  "median",
  "avg",
  "average",
  "score",
  "index",
  "amount",
  "price",
  "cost",
  "income",
  "population",
  "pop",
  "enrollment",
  "students",
  "cases",
  "incidents",
  "year",
  "years",
  "month",
  "day",
]);

function isMetricHeader(header: string): boolean {
  return headerTokens(header).some((token) => METRIC_TOKENS.has(token));
}

function headerTokens(header: string): string[] {
  return header
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function hintsFor(header: string): { strong: Set<KeyKind>; weak: Set<KeyKind> } {
  const strong = new Set<KeyKind>();
  const weak = new Set<KeyKind>();
  const tokens = headerTokens(header);
  const joined = tokens.join("");
  for (const kind of Object.keys(STRONG_HINTS) as KeyKind[]) {
    if (STRONG_HINTS[kind].some((hint) => tokens.includes(hint) || hint === joined)) strong.add(kind);
    const weakHints = WEAK_HINTS[kind];
    if (weakHints && weakHints.some((hint) => tokens.includes(hint))) weak.add(kind);
  }
  return { strong, weak };
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

/** Ranking order for ties: most specific identifier first. */
const KIND_ORDER: readonly KeyKind[] = [
  "BLOCK_GROUP",
  "TRACT",
  "COUNTY",
  "CAMPUS",
  "BILL",
  "ZCTA",
  "STATE",
];

const SPECIFICITY: Record<KeyKind, number> = {
  BLOCK_GROUP: 5,
  TRACT: 6,
  COUNTY: 4,
  CAMPUS: 2,
  BILL: 2,
  ZCTA: 3,
  STATE: 1,
};

interface Candidate {
  kind: KeyKind;
  score: number;
  rate: number;
}

interface ColumnProfile {
  header: string;
  strong: Set<KeyKind>;
  weak: Set<KeyKind>;
  best: Candidate | null;
}

function sampleValues(header: string, rows: readonly Record<string, string>[], limit: number): string[] {
  const values: string[] = [];
  for (const row of rows) {
    const raw = row[header];
    if (raw === undefined) continue;
    const value = raw.trim();
    if (!value) continue;
    values.push(value);
    if (values.length >= limit) break;
  }
  return values;
}

/** A bare 4-digit value that reads as a calendar year, not a truncated FIPS. */
function isYearLike(value: string): boolean {
  return /^(19|20)\d{2}$/.test(value);
}

/**
 * County shape test.
 *
 * A 4-digit value may be a zero-damaged FIPS, but it may equally be a year or a
 * count: without a county/FIPS header the recovery is only attempted when the
 * header is not a metric name, and a year-like value never counts.
 */
function matchesCounty(value: string, allowFourDigitRecovery: boolean): boolean {
  if (value.length === 4) {
    if (!allowFourDigitRecovery) return false;
    // Calendar years share the 4-digit shape of a zero-stripped FIPS (e.g. 2024
    // vs 6037) and must never be recovered, even when the header names county.
    if (isYearLike(value)) return false;
  }
  return normalizeGeoCode(value, "COUNTY") !== null;
}

function allowFourDigitCountyRecovery(header: string): boolean {
  return hintsFor(header).strong.has("COUNTY") || !isMetricHeader(header);
}

/**
 * ZCTA shape test. Only an exactly-5-digit value counts without a ZCTA header:
 * a 3- or 4-digit number is far more likely a count than a zero-damaged ZIP,
 * and guessing one would quietly mis-join it.
 */
function matchesZcta(value: string, trustedHeader: boolean): boolean {
  if (normalizeGeoCode(value, "ZCTA") === null) return false;
  return trustedHeader || value.length === 5;
}

/**
 * State shape test. A real FIPS state code is always two characters (`06`), so
 * a bare 1-digit value is not read as a state — that is what keeps a row-number
 * column (`seq` = 1, 2, 3) from looking like state FIPS 01, 02, 03.
 */
function matchesState(value: string): boolean {
  if (/^[A-Za-z]{2}$/.test(value)) return normalizeGeoCode(value, "STATE") !== null;
  return /^\d{2}$/.test(value) && normalizeGeoCode(value, "STATE") !== null;
}

function matchesKind(
  kind: KeyKind,
  value: string,
  strong: ReadonlySet<KeyKind>,
  allowFourDigitRecovery: boolean
): boolean {
  switch (kind) {
    case "STATE":
      return matchesState(value);
    case "COUNTY":
      return matchesCounty(value, allowFourDigitRecovery);
    case "ZCTA":
      return matchesZcta(value, strong.has("ZCTA"));
    default:
      return normalizeGeoCode(value, kind) !== null;
  }
}

function profileColumn(header: string, rows: readonly Record<string, string>[]): ColumnProfile {
  const { strong, weak } = hintsFor(header);
  const values = sampleValues(header, rows, SAMPLE_LIMIT);
  if (values.length === 0) return { header, strong, weak, best: null };

  const fourDigitRecovery = allowFourDigitCountyRecovery(header);
  const hinted = (kind: KeyKind) => strong.has(kind) || weak.has(kind);
  let best: Candidate | null = null;
  for (const kind of KIND_ORDER) {
    // A 6-digit UNITID / OPEID or a free-form bill number looks like any other
    // number without a column name that says so, so those two kinds need a hint.
    if ((kind === "CAMPUS" || kind === "BILL") && !hinted(kind)) continue;
    let matched = 0;
    for (const value of values) if (matchesKind(kind, value, strong, fourDigitRecovery)) matched++;
    const rate = matched / values.length;
    if (rate < MIN_MATCH_RATE) continue;
    const score =
      rate * 100 +
      (strong.has(kind) ? 60 : 0) +
      (weak.has(kind) ? 25 : 0) +
      SPECIFICITY[kind];
    if (!best || score > best.score) best = { kind, score, rate };
  }
  return { header, strong, weak, best };
}

/** All non-empty trimmed values of one column, un-sampled. */
function columnValues(header: string, rows: readonly Record<string, string>[]): string[] {
  const values: string[] = [];
  for (const row of rows) {
    const raw = row[header];
    if (raw === undefined) continue;
    const value = raw.trim();
    if (value) values.push(value);
  }
  return values;
}

function countZeroPadRecoveries(values: readonly string[], kind: KeyKind): number {
  const digits = /^\d+$/;
  let recovered = 0;
  for (const value of values) {
    if (!digits.test(value)) continue;
    const code = normalizeGeoCode(value, kind);
    if (code && code.length > value.length) recovered++;
  }
  return recovered;
}

const twoDecimals = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * Pick the column that carries the geo / bill key and say which kind it is.
 *
 * Returns `{ column: null, detectedKind: "NONE" }` when no column matches at
 * `MIN_MATCH_RATE`, which the wizard renders as "choose the key column
 * yourself" rather than guessing.
 */
export function detectGeoColumn(
  headers: readonly string[],
  rows: readonly Record<string, string>[]
): GeoDetectionResult {
  const empty: GeoDetectionResult = {
    column: null,
    detectedKind: "NONE",
    needsDisambiguation: false,
    candidates: [],
    zeroPadRecoveredCount: 0,
    matchRate: 0,
  };
  if (headers.length === 0 || rows.length === 0) return empty;

  let winner: ColumnProfile | null = null;
  for (const header of headers) {
    const profile = profileColumn(header, rows);
    if (!profile.best) continue;
    if (
      !winner ||
      !winner.best ||
      profile.best.score > winner.best.score ||
      // Ties go to the column whose header names the kind, then to the
      // left-most column in the file.
      (profile.best.score === winner.best.score &&
        profile.strong.has(profile.best.kind) &&
        !winner.strong.has(winner.best.kind))
    ) {
      winner = profile;
    }
  }
  if (!winner || !winner.best) return empty;

  const kind = winner.best.kind;
  const values = columnValues(winner.header, rows);
  if (values.length === 0) return empty;

  const fourDigitRecovery = allowFourDigitCountyRecovery(winner.header);
  let matched = 0;
  for (const value of values) {
    if (matchesKind(kind, value, winner.strong, fourDigitRecovery)) matched++;
  }
  const matchRate = twoDecimals(matched / values.length);

  const fiveDigit = values.filter((value) => /^\d{5}$/.test(value));
  const hasFourDigitCounty = values.some(
    (value) => /^\d{4}$/.test(value) && matchesCounty(value, true)
  );
  const countyPlausible =
    fiveDigit.length > 0 &&
    fiveDigit.every((value) => matchesCounty(value, fourDigitRecovery));
  const zctaPlausible =
    fiveDigit.length > 0 && fiveDigit.every((value) => normalizeGeoCode(value, "ZCTA") !== null);
  const ambiguous =
    (kind === "COUNTY" || kind === "ZCTA") &&
    !winner.strong.has(kind) &&
    !hasFourDigitCounty &&
    countyPlausible &&
    zctaPlausible;

  return {
    column: winner.header,
    detectedKind: kind,
    needsDisambiguation: ambiguous,
    candidates: ambiguous ? ["COUNTY", "ZCTA"] : [],
    zeroPadRecoveredCount: countZeroPadRecoveries(values, kind),
    matchRate,
  };
}
