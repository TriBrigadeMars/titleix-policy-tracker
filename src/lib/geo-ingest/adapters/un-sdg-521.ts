/**
 * UN SDG indicator 5.2.1 (intimate partner violence against women) by
 * country, from the UNSD SDG API, plus the shared COUNTRY-scale helpers used
 * by every global adapter (`who-vaw.ts`, `dhs-program.ts`).
 *
 * Scale isolation: global surveys describe whole countries. Their units are
 * `GeoUnit.scale = "COUNTRY"` with id `ISO3:<alpha-3>` and no state or parent,
 * and `assertCountryScaleOnly` refuses any payload that is not purely
 * country-scale. `canJoinGeoScales` / `assertCanJoinGeoScales` are the guard
 * for consumers: a COUNTRY observation is never joined to a US sub-national
 * (STATE, COUNTY, PLACE, LEA, SCHOOL, CAMPUS, TRACT, ZCTA, HPSA) metric.
 *
 * Ethics rules enforced here (and again by the pipeline guardrails):
 * - Values are percentages in [0, 100]. Blank, suppressed, malformed,
 *   negative or >100 cells are stored as `value: null` with a suppression
 *   code, never 0.
 * - Uncertainty bounds must satisfy `ciLow <= value <= ciHigh` and lie in
 *   [0, 100]; a row that breaks this is malformed and stored as NULL. A lone
 *   bound is dropped (an interval needs both ends).
 * - Upstream JSON is copied into `Map`s keyed by normalised field name;
 *   `__proto__`, `constructor` and `prototype` keys are refused at any depth.
 * - Live fetches go through `safeFetch` with an exact host allowlist,
 *   `maxRedirects: 0`, a byte cap and a hard page cap.
 */
import manifestJson from "../../../../datasets/un-sdg-521.json";
import { safeFetchDataset, sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import { DEFAULT_MAX_BYTES, type SafeFetchOptions } from "@/lib/net/safe-fetch";
import {
  GEO_SCALES,
  type GeoAdapter,
  type GeoAdapterPayload,
  type GeoDatasetManifest,
  type GeoObservationInput,
  type GeoScale,
  type GeoUnitInput,
  type SuppressionReason,
} from "../types";
import {
  assertAllowedHttpsUrl,
  cell,
  normalizeHeader,
  parseStrictNumber,
  safeRowsFromText,
  strictYear,
  type SafeRow,
} from "./eeoc-charges";

// ===========================================================================
// Shared COUNTRY-scale helpers
// ===========================================================================

// ---------------------------------------------------------------------------
// Countries: ISO 3166-1 alpha-3, M49 (= ISO 3166-1 numeric), UN short name
// ---------------------------------------------------------------------------

export interface CountryInfo {
  iso3: string;
  /** Three-digit M49 / ISO 3166-1 numeric code. */
  m49: string;
  name: string;
}

const COUNTRY_TABLE = `AFG|004|Afghanistan;ALA|248|Åland Islands;ALB|008|Albania;DZA|012|Algeria;ASM|016|American Samoa;AND|020|Andorra;AGO|024|Angola;AIA|660|Anguilla;ATA|010|Antarctica;ATG|028|Antigua and Barbuda;ARG|032|Argentina;ARM|051|Armenia;ABW|533|Aruba;AUS|036|Australia;AUT|040|Austria;AZE|031|Azerbaijan;BHS|044|Bahamas;BHR|048|Bahrain;BGD|050|Bangladesh;BRB|052|Barbados;BLR|112|Belarus;BEL|056|Belgium;BLZ|084|Belize;BEN|204|Benin;BMU|060|Bermuda;BTN|064|Bhutan;BOL|068|Bolivia (Plurinational State of);BES|535|Bonaire, Sint Eustatius and Saba;BIH|070|Bosnia and Herzegovina;BWA|072|Botswana;BVT|074|Bouvet Island;BRA|076|Brazil;IOT|086|British Indian Ocean Territory;VGB|092|British Virgin Islands;BRN|096|Brunei Darussalam;BGR|100|Bulgaria;BFA|854|Burkina Faso;BDI|108|Burundi;CPV|132|Cabo Verde;KHM|116|Cambodia;CMR|120|Cameroon;CAN|124|Canada;CYM|136|Cayman Islands;CAF|140|Central African Republic;TCD|148|Chad;CHL|152|Chile;CHN|156|China;CXR|162|Christmas Island;CCK|166|Cocos (Keeling) Islands;COL|170|Colombia;COM|174|Comoros;COG|178|Congo;COD|180|Democratic Republic of the Congo;COK|184|Cook Islands;CRI|188|Costa Rica;CIV|384|Côte d'Ivoire;HRV|191|Croatia;CUB|192|Cuba;CUW|531|Curaçao;CYP|196|Cyprus;CZE|203|Czechia;DNK|208|Denmark;DJI|262|Djibouti;DMA|212|Dominica;DOM|214|Dominican Republic;ECU|218|Ecuador;EGY|818|Egypt;SLV|222|El Salvador;GNQ|226|Equatorial Guinea;ERI|232|Eritrea;EST|233|Estonia;SWZ|748|Eswatini;ETH|231|Ethiopia;FLK|238|Falkland Islands (Malvinas);FRO|234|Faroe Islands;FJI|242|Fiji;FIN|246|Finland;FRA|250|France;GUF|254|French Guiana;PYF|258|French Polynesia;ATF|260|French Southern Territories;GAB|266|Gabon;GMB|270|Gambia;GEO|268|Georgia;DEU|276|Germany;GHA|288|Ghana;GIB|292|Gibraltar;GRC|300|Greece;GRL|304|Greenland;GRD|308|Grenada;GLP|312|Guadeloupe;GUM|316|Guam;GTM|320|Guatemala;GGY|831|Guernsey;GIN|324|Guinea;GNB|624|Guinea-Bissau;GUY|328|Guyana;HTI|332|Haiti;HMD|334|Heard Island and McDonald Islands;VAT|336|Holy See;HND|340|Honduras;HKG|344|Hong Kong;HUN|348|Hungary;ISL|352|Iceland;IND|356|India;IDN|360|Indonesia;IRN|364|Iran (Islamic Republic of);IRQ|368|Iraq;IRL|372|Ireland;IMN|833|Isle of Man;ISR|376|Israel;ITA|380|Italy;JAM|388|Jamaica;JPN|392|Japan;JEY|832|Jersey;JOR|400|Jordan;KAZ|398|Kazakhstan;KEN|404|Kenya;KIR|296|Kiribati;PRK|408|Democratic People's Republic of Korea;KOR|410|Republic of Korea;KWT|414|Kuwait;KGZ|417|Kyrgyzstan;LAO|418|Lao People's Democratic Republic;LVA|428|Latvia;LBN|422|Lebanon;LSO|426|Lesotho;LBR|430|Liberia;LBY|434|Libya;LIE|438|Liechtenstein;LTU|440|Lithuania;LUX|442|Luxembourg;MAC|446|Macao;MDG|450|Madagascar;MWI|454|Malawi;MYS|458|Malaysia;MDV|462|Maldives;MLI|466|Mali;MLT|470|Malta;MHL|584|Marshall Islands;MTQ|474|Martinique;MRT|478|Mauritania;MUS|480|Mauritius;MYT|175|Mayotte;MEX|484|Mexico;FSM|583|Micronesia (Federated States of);MDA|498|Republic of Moldova;MCO|492|Monaco;MNG|496|Mongolia;MNE|499|Montenegro;MSR|500|Montserrat;MAR|504|Morocco;MOZ|508|Mozambique;MMR|104|Myanmar;NAM|516|Namibia;NRU|520|Nauru;NPL|524|Nepal;NLD|528|Netherlands;NCL|540|New Caledonia;NZL|554|New Zealand;NIC|558|Nicaragua;NER|562|Niger;NGA|566|Nigeria;NIU|570|Niue;NFK|574|Norfolk Island;MKD|807|North Macedonia;MNP|580|Northern Mariana Islands;NOR|578|Norway;OMN|512|Oman;PAK|586|Pakistan;PLW|585|Palau;PSE|275|State of Palestine;PAN|591|Panama;PNG|598|Papua New Guinea;PRY|600|Paraguay;PER|604|Peru;PHL|608|Philippines;PCN|612|Pitcairn;POL|616|Poland;PRT|620|Portugal;PRI|630|Puerto Rico;QAT|634|Qatar;REU|638|Réunion;ROU|642|Romania;RUS|643|Russian Federation;RWA|646|Rwanda;BLM|652|Saint Barthélemy;SHN|654|Saint Helena;KNA|659|Saint Kitts and Nevis;LCA|662|Saint Lucia;MAF|663|Saint Martin (French part);SPM|666|Saint Pierre and Miquelon;VCT|670|Saint Vincent and the Grenadines;WSM|882|Samoa;SMR|674|San Marino;STP|678|Sao Tome and Principe;SAU|682|Saudi Arabia;SEN|686|Senegal;SRB|688|Serbia;SYC|690|Seychelles;SLE|694|Sierra Leone;SGP|702|Singapore;SXM|534|Sint Maarten (Dutch part);SVK|703|Slovakia;SVN|705|Slovenia;SLB|090|Solomon Islands;SOM|706|Somalia;ZAF|710|South Africa;SGS|239|South Georgia and the South Sandwich Islands;SSD|728|South Sudan;ESP|724|Spain;LKA|144|Sri Lanka;SDN|729|Sudan;SUR|740|Suriname;SJM|744|Svalbard and Jan Mayen;SWE|752|Sweden;CHE|756|Switzerland;SYR|760|Syrian Arab Republic;TWN|158|Taiwan;TJK|762|Tajikistan;TZA|834|United Republic of Tanzania;THA|764|Thailand;TLS|626|Timor-Leste;TGO|768|Togo;TKL|772|Tokelau;TON|776|Tonga;TTO|780|Trinidad and Tobago;TUN|788|Tunisia;TUR|792|Türkiye;TKM|795|Turkmenistan;TCA|796|Turks and Caicos Islands;TUV|798|Tuvalu;UGA|800|Uganda;UKR|804|Ukraine;ARE|784|United Arab Emirates;GBR|826|United Kingdom of Great Britain and Northern Ireland;USA|840|United States of America;UMI|581|United States Minor Outlying Islands;VIR|850|United States Virgin Islands;URY|858|Uruguay;UZB|860|Uzbekistan;VUT|548|Vanuatu;VEN|862|Venezuela (Bolivarian Republic of);VNM|704|Viet Nam;WLF|876|Wallis and Futuna;ESH|732|Western Sahara;YEM|887|Yemen;ZMB|894|Zambia;ZWE|716|Zimbabwe`;

/** Common alternative names (as used by DHS, WHO and others) → ISO3. */
const COUNTRY_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["bolivia", "BOL"],
  ["cape verde", "CPV"],
  ["congo brazzaville", "COG"],
  ["republic of the congo", "COG"],
  ["congo democratic republic", "COD"],
  ["democratic republic of congo", "COD"],
  ["dr congo", "COD"],
  ["drc", "COD"],
  ["ivory coast", "CIV"],
  ["czech republic", "CZE"],
  ["swaziland", "SWZ"],
  ["gambia the", "GMB"],
  ["iran", "IRN"],
  ["north korea", "PRK"],
  ["south korea", "KOR"],
  ["korea republic of", "KOR"],
  ["kyrgyz republic", "KGZ"],
  ["laos", "LAO"],
  ["lao pdr", "LAO"],
  ["moldova", "MDA"],
  ["micronesia", "FSM"],
  ["macedonia", "MKD"],
  ["the former yugoslav republic of macedonia", "MKD"],
  ["palestine", "PSE"],
  ["russia", "RUS"],
  ["syria", "SYR"],
  ["tanzania", "TZA"],
  ["east timor", "TLS"],
  ["turkey", "TUR"],
  ["united kingdom", "GBR"],
  ["uk", "GBR"],
  ["united states", "USA"],
  ["usa", "USA"],
  ["venezuela", "VEN"],
  ["vietnam", "VNM"],
  ["burma", "MMR"],
  ["brunei", "BRN"],
  ["sao tome and principe", "STP"],
];

/** Lower-case, strip accents and punctuation, drop a leading "the". */
export function normalizeCountryName(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/\bst\.?\s/g, "saint ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/^the\s+/, "");
}

const COUNTRIES: readonly CountryInfo[] = Object.freeze(
  COUNTRY_TABLE.split(";").map((entry) => {
    const [iso3, m49, name] = entry.split("|");
    return Object.freeze({ iso3, m49, name });
  })
);
const BY_ISO3 = new Map(COUNTRIES.map((c) => [c.iso3, c]));
const BY_M49 = new Map(COUNTRIES.map((c) => [c.m49, c]));
const BY_NAME = new Map<string, CountryInfo>();
for (const c of COUNTRIES) {
  BY_NAME.set(normalizeCountryName(c.name), c);
  // "Bolivia (Plurinational State of)" also answers to "Bolivia".
  const short = normalizeCountryName(c.name.replace(/\s*\([^)]*\)\s*/g, " "));
  if (short && !BY_NAME.has(short)) BY_NAME.set(short, c);
}
for (const [alias, iso3] of COUNTRY_ALIASES) {
  const c = BY_ISO3.get(iso3);
  if (c && !BY_NAME.has(alias)) BY_NAME.set(alias, c);
}

export const COUNTRY_COUNT = COUNTRIES.length;

export function countryByIso3(raw: string | null | undefined): CountryInfo | null {
  if (!raw) return null;
  const s = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(s) ? BY_ISO3.get(s) ?? null : null;
}

/** M49 / ISO numeric code ("4", "004"). Region codes are not countries. */
export function countryByM49(raw: string | null | undefined): CountryInfo | null {
  if (!raw) return null;
  const s = raw.trim();
  return /^\d{1,3}$/.test(s) ? BY_M49.get(s.padStart(3, "0")) ?? null : null;
}

export function countryByName(raw: string | null | undefined): CountryInfo | null {
  if (!raw) return null;
  const key = normalizeCountryName(raw);
  return key ? BY_NAME.get(key) ?? null : null;
}

/** ISO3, then M49, then name. */
export function lookupCountry(raw: string | null | undefined): CountryInfo | null {
  return countryByIso3(raw) ?? countryByM49(raw) ?? countryByName(raw);
}

// ---------------------------------------------------------------------------
// Scale isolation
// ---------------------------------------------------------------------------

export const COUNTRY_GEO_ID_PREFIX = "ISO3:";
export const COUNTRY_GEO_ID_RE = /^ISO3:[A-Z]{3}$/;

/** Every scale that is a US sub-national geography (everything but COUNTRY). */
export const US_SUBNATIONAL_SCALES: readonly GeoScale[] = Object.freeze(
  GEO_SCALES.filter((s) => s !== "COUNTRY")
);

export function countryGeoUnitId(iso3: string): string {
  return `${COUNTRY_GEO_ID_PREFIX}${iso3}`;
}

export function countryUnit(c: CountryInfo): GeoUnitInput {
  return {
    id: countryGeoUnitId(c.iso3),
    scale: "COUNTRY",
    code: c.iso3,
    name: c.name,
    stateCode: null,
    parentId: null,
    metadata: { iso3: c.iso3, m49: c.m49 },
  };
}

/** Canonical scale token: trim + case-fold. Unknown / empty tokens are "". */
function canonicalGeoScale(raw: string): string {
  return raw.trim().toUpperCase();
}

function isKnownGeoScale(token: string): token is GeoScale {
  return (GEO_SCALES as readonly string[]).includes(token);
}

/**
 * Whether metrics at these two scales may ever be joined. COUNTRY joins only
 * COUNTRY: a national estimate is never matched, compared or composited with
 * a US state, county, tract, district, campus or other sub-national metric.
 * Comparison is case-insensitive and ignores surrounding whitespace so
 * `"country"` / `"COUNTRY "` cannot bypass the guard. Unknown tokens never
 * join. Pairs of known sub-national scales return true.
 */
export function canJoinGeoScales(a: string, b: string): boolean {
  const ca = canonicalGeoScale(a);
  const cb = canonicalGeoScale(b);
  if (ca === "COUNTRY" || cb === "COUNTRY") return ca === "COUNTRY" && cb === "COUNTRY";
  return isKnownGeoScale(ca) && isKnownGeoScale(cb);
}

export class GeoScaleIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeoScaleIsolationError";
  }
}

export function assertCanJoinGeoScales(a: string, b: string): void {
  if (!canJoinGeoScales(a, b)) {
    throw new GeoScaleIsolationError(`Refusing to join ${a} metrics with ${b} metrics`);
  }
}

/**
 * Scale implied by a canonical geo unit id: `ISO3:XXX` (and the legacy
 * national `US` unit) are COUNTRY; `<SCALE>:<code>` is that scale; anything
 * else is unknown (null). Prefixes and the `US` token are exact — case
 * tricks (`iso3:USA`, `us`, `country:USA`) do not count as COUNTRY.
 */
export function scaleOfGeoUnitId(id: string): GeoScale | null {
  if (COUNTRY_GEO_ID_RE.test(id) || id === "US") return "COUNTRY";
  const sep = id.indexOf(":");
  if (sep <= 0) return null;
  const prefix = id.slice(0, sep);
  // COUNTRY-scale units must be ISO3:<ALPHA-3> (or the legacy `US` token).
  // A `COUNTRY:` prefix is not a valid country unit id.
  if (prefix === "COUNTRY") return null;
  return isKnownGeoScale(prefix) ? prefix : null;
}

/** Id-level join guard; unknown ids never join. */
export function canJoinGeoUnitIds(a: string, b: string): boolean {
  const sa = scaleOfGeoUnitId(a);
  const sb = scaleOfGeoUnitId(b);
  return sa !== null && sb !== null && canJoinGeoScales(sa, sb);
}

export function assertCountryManifest(manifest: GeoDatasetManifest): void {
  if (manifest.defaultScale !== "COUNTRY") {
    throw new GeoScaleIsolationError(
      `${manifest.slug} is a global dataset but declares defaultScale ${manifest.defaultScale}`
    );
  }
}

/**
 * Refuse any payload that is not purely COUNTRY scale: every unit must be a
 * COUNTRY unit keyed `ISO3:<alpha-3>` with no state or parent, every
 * observation must point at one of those units, and no crosswalk may link a
 * country to anything.
 */
export function assertCountryScaleOnly(payload: GeoAdapterPayload, label: string): void {
  const ids = new Set<string>();
  for (const u of payload.units) {
    if (u.scale !== "COUNTRY") {
      throw new GeoScaleIsolationError(`${label} emitted a ${u.scale} unit (${u.id}); only COUNTRY is allowed`);
    }
    if (!COUNTRY_GEO_ID_RE.test(u.id) || u.id !== countryGeoUnitId(u.code) || !BY_ISO3.has(u.code)) {
      throw new GeoScaleIsolationError(`${label} emitted a COUNTRY unit with a non-ISO3 id (${u.id})`);
    }
    if (u.stateCode || u.parentId) {
      throw new GeoScaleIsolationError(`${label} COUNTRY unit ${u.id} must not carry a state or parent`);
    }
    ids.add(u.id);
  }
  for (const o of payload.observations) {
    if (!ids.has(o.geoUnitId)) {
      throw new GeoScaleIsolationError(
        `${label} observation ${o.metricCode}@${o.geoUnitId} does not point at a COUNTRY unit`
      );
    }
  }
  if (payload.crosswalks && payload.crosswalks.length > 0) {
    throw new GeoScaleIsolationError(`${label} must not emit crosswalks from COUNTRY units`);
  }
}

// ---------------------------------------------------------------------------
// Prototype-pollution-safe nested JSON rows
// ---------------------------------------------------------------------------

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_NEST_DEPTH = 2;
/** Hard cap for the JSON key scanner; throws instead of recursing further. */
const MAX_JSON_DEPTH = 8;

function isForbiddenKey(raw: string): boolean {
  return FORBIDDEN_KEYS.has(normalizeHeader(raw));
}

function scalarString(v: unknown): string | null {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "true" : "false";
  return null;
}

function flattenInto(
  out: Map<string, string>,
  obj: object,
  prefix: string,
  depth: number,
  label: string
): void {
  for (const key of Object.keys(obj)) {
    if (!Object.hasOwn(obj, key)) continue;
    const norm = normalizeHeader(key);
    if (isForbiddenKey(key)) throw new Error(`${label} has forbidden key "${key}"`);
    if (!norm) continue;
    const full = prefix ? `${prefix}.${norm}` : norm;
    const v = (obj as Record<string, unknown>)[key];
    if (v !== null && typeof v === "object") {
      if (Array.isArray(v)) {
        const parts = v.map(scalarString).filter((p): p is string => p !== null && p !== "");
        if (out.has(full)) throw new Error(`${label} has duplicate field "${full}"`);
        out.set(full, parts.join("; "));
      } else if (depth < MAX_NEST_DEPTH) {
        flattenInto(out, v, full, depth + 1, label);
      }
      continue;
    }
    const s = scalarString(v);
    if (s === null) continue;
    if (out.has(full)) throw new Error(`${label} has duplicate field "${full}"`);
    out.set(full, s);
  }
}

/**
 * Copy JSON records into `Map`s. Nested objects become dotted keys
 * (`dimensions.age`), arrays of scalars are joined with "; ", forbidden keys
 * throw at any depth.
 */
export function safeNestedRows(rows: readonly unknown[], label: string): SafeRow[] {
  return rows.map((row, i) => {
    if (row === null || typeof row !== "object" || Array.isArray(row)) {
      throw new Error(`${label} row ${i} is not an object`);
    }
    const out = new Map<string, string>();
    flattenInto(out, row, "", 0, `${label} row ${i}`);
    return out;
  });
}

function hasForbiddenKeyDeep(v: unknown, depth = 0): boolean {
  if (v === null || typeof v !== "object") return false;
  if (depth > MAX_JSON_DEPTH) {
    throw new Error("JSON exceeds maximum nesting depth");
  }
  const rec = v as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!Object.hasOwn(rec, key)) continue;
    if (isForbiddenKey(key)) return true;
    if (hasForbiddenKeyDeep(rec[key], depth + 1)) return true;
  }
  return false;
}

/** Own-property read of the first array under one of `keys` (or the root array). */
export function extractRecordArray(json: unknown, keys: readonly string[], label: string): unknown[] {
  if (Array.isArray(json)) return json;
  if (json !== null && typeof json === "object") {
    const rec = json as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!Object.hasOwn(rec, key)) continue;
      if (isForbiddenKey(key)) throw new Error(`${label} has forbidden key "${key}"`);
    }
    for (const key of keys) {
      if (Object.hasOwn(rec, key)) {
        const v = rec[key];
        if (Array.isArray(v)) return v;
      }
    }
  }
  throw new Error(`${label} JSON did not contain a record array (${keys.join(", ")})`);
}

export function parseJsonSafely(text: string, label: string): unknown {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${label} JSON could not be parsed`);
  }
  try {
    if (hasForbiddenKeyDeep(json)) throw new Error(`${label} JSON has a forbidden key`);
  } catch (err) {
    if (err instanceof Error && err.message === "JSON exceeds maximum nesting depth") {
      throw new Error(`${label} JSON exceeds maximum nesting depth`);
    }
    throw err;
  }
  return json;
}

/** JSON (root array or wrapped under one of `keys`) or CSV/TSV → safe rows. */
export function globalRowsFromText(text: string, label: string, keys: readonly string[]): SafeRow[] {
  const trimmed = text.replace(/^﻿/, "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    return safeNestedRows(extractRecordArray(parseJsonSafely(trimmed, label), keys, label), label);
  }
  return safeRowsFromText(trimmed, label);
}

// ---------------------------------------------------------------------------
// Strict percentages and intervals
// ---------------------------------------------------------------------------

export interface PercentCell {
  value: number | null;
  suppression: SuppressionReason;
  malformed: boolean;
}

/** Strict 0–100 percentage: a trailing "%" is allowed, anything else odd is malformed. */
export function parsePercent(raw: string): PercentCell {
  const s = raw.trim().replace(/\s*%$/, "");
  const p = parseStrictNumber(s, { integer: false });
  if (p.value !== null && (p.value < 0 || p.value > 100 || !Number.isFinite(p.value))) {
    return { value: null, suppression: "NOT_REPORTED", malformed: true };
  }
  return p;
}

export interface PrevalenceCells {
  value: string;
  ciLow?: string;
  ciHigh?: string;
}

export interface PrevalenceResult {
  value: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  suppression: SuppressionReason;
  malformed: boolean;
  note: string | null;
}

/**
 * Value plus 95% interval. Malformed bounds or `ciLow <= value <= ciHigh`
 * violations null the whole observation; a lone bound is dropped.
 */
export function parsePrevalence(cells: PrevalenceCells): PrevalenceResult {
  const v = parsePercent(cells.value);
  if (v.suppression !== "NONE" || v.value === null) {
    return {
      value: null,
      ciLow: null,
      ciHigh: null,
      suppression: v.suppression === "NONE" ? "NOT_REPORTED" : v.suppression,
      malformed: v.malformed,
      note: v.malformed ? "Malformed or out-of-range upstream percentage stored as NULL" : null,
    };
  }
  const rawLo = (cells.ciLow ?? "").trim();
  const rawHi = (cells.ciHigh ?? "").trim();
  const lo = rawLo ? parsePercent(rawLo) : null;
  const hi = rawHi ? parsePercent(rawHi) : null;
  const bad = (p: PercentCell | null) => p !== null && (p.malformed || p.value === null);
  if (bad(lo) || bad(hi)) {
    return {
      value: null,
      ciLow: null,
      ciHigh: null,
      suppression: "NOT_REPORTED",
      malformed: true,
      note: "Malformed or out-of-range uncertainty bound; observation stored as NULL",
    };
  }
  const low = lo?.value ?? null;
  const high = hi?.value ?? null;
  if (low === null || high === null) {
    return {
      value: v.value,
      ciLow: null,
      ciHigh: null,
      suppression: "NONE",
      malformed: false,
      note: low === null && high === null ? null : "Only one uncertainty bound supplied; interval dropped",
    };
  }
  if (!(low <= v.value && v.value <= high)) {
    return {
      value: null,
      ciLow: null,
      ciHigh: null,
      suppression: "NOT_REPORTED",
      malformed: true,
      note: "Uncertainty interval does not contain the estimate; observation stored as NULL",
    };
  }
  return { value: v.value, ciLow: low, ciHigh: high, suppression: "NONE", malformed: false, note: null };
}

// ---------------------------------------------------------------------------
// Latest-year-per-country collector
// ---------------------------------------------------------------------------

export interface CountryRowInput {
  country: CountryInfo;
  metricCode: string;
  year: number;
  cells: PrevalenceCells;
  footnote?: string | null;
}

/**
 * Collects country prevalence rows. Each (metric, country) keeps its most
 * recent year with a reported value (global surveys run on different
 * calendars), falling back to an earlier value when a later row is suppressed
 * or malformed. If no value is reported, the latest NULL row is retained.
 * A pinned `year` disables latest-year selection. Same-year duplicates keep
 * the first row and are counted as dropped.
 */
export class CountryPrevalenceCollector {
  private readonly units = new Map<string, GeoUnitInput>();
  private readonly best = new Map<string, { year: number; obs: GeoObservationInput; malformed: boolean }>();
  private readonly unmapped = new Set<string>();
  private dropped = 0;
  private duplicates = 0;
  private aggregates = 0;

  constructor(
    private readonly label: string,
    private readonly pinnedYear?: number
  ) {
    if (pinnedYear !== undefined && !Number.isInteger(pinnedYear)) {
      throw new Error(`${label} year must be an integer`);
    }
  }

  add(input: CountryRowInput): void {
    if (!Number.isInteger(input.year)) {
      this.dropped++;
      return;
    }
    if (this.pinnedYear !== undefined && input.year !== this.pinnedYear) return;
    const unit = countryUnit(input.country);
    const key = `${input.metricCode}\u0000${unit.id}`;
    const prev = this.best.get(key);
    if (prev && prev.year === input.year) {
      this.duplicates++;
      this.dropped++;
      return;
    }
    const parsed = parsePrevalence(input.cells);
    if (prev) {
      const prevHasValue = prev.obs.value !== null;
      const nextHasValue = parsed.value !== null;
      // A reported value outranks a NULL row even when the NULL row is newer.
      // Within each class, the later year wins; input order never matters.
      if (prevHasValue && (!nextHasValue || prev.year > input.year)) return;
      if (!prevHasValue && !nextHasValue && prev.year > input.year) return;
    }
    const footnote = [input.footnote?.trim() || null, parsed.note].filter(Boolean).join(" | ") || null;
    if (!this.units.has(unit.id)) this.units.set(unit.id, unit);
    this.best.set(key, {
      year: input.year,
      malformed: parsed.malformed,
      obs: {
        metricCode: input.metricCode,
        geoUnitId: unit.id,
        value: parsed.value,
        ciLow: parsed.ciLow,
        ciHigh: parsed.ciHigh,
        numerator: null,
        denominator: null,
        suppression: parsed.suppression,
        periodStart: input.year,
        periodEnd: input.year,
        footnote,
      },
    });
  }

  unmappedRow(raw: string): void {
    this.unmapped.add(raw || "(blank)");
    this.dropped++;
  }

  aggregateRow(): void {
    this.aggregates++;
  }

  toPayload(extraWarnings: readonly string[] = []): GeoAdapterPayload {
    const entries = [...this.best.values()];
    const observations = entries.map((e) => e.obs);
    const years = entries.map((e) => e.year);
    const malformed = entries.filter((e) => e.malformed).length;
    const warnings = [...extraWarnings];
    if (this.unmapped.size) {
      warnings.push(`${this.label} rows without a country mapping: ${[...this.unmapped].sort().join(", ")}`);
    }
    if (this.aggregates) warnings.push(`${this.aggregates} ${this.label} regional/aggregate row(s) skipped`);
    if (this.duplicates) warnings.push(`${this.duplicates} duplicate ${this.label} row(s) for the same country/year dropped`);
    if (malformed) warnings.push(`${malformed} malformed ${this.label} cell(s) stored as NULL`);

    let release: GeoAdapterPayload["release"];
    if (years.length) {
      const min = Math.min(...years);
      const max = Math.max(...years);
      release = { label: min === max ? String(max) : `${min}-${max}`, vintage: String(max) };
    }
    const payload: GeoAdapterPayload = {
      units: [...this.units.values()],
      observations,
      dropped: this.dropped,
      release,
      warnings,
    };
    assertCountryScaleOnly(payload, this.label);
    return payload;
  }
}

// ---------------------------------------------------------------------------
// Fetch helpers
// ---------------------------------------------------------------------------

export const GLOBAL_DEFAULT_MAX_PAGES = 20;
export const GLOBAL_HARD_MAX_PAGES = 50;

export function resolveMaxPages(raw: number | undefined, fallback = GLOBAL_DEFAULT_MAX_PAGES): number {
  const n = raw ?? fallback;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(Math.floor(n), GLOBAL_HARD_MAX_PAGES));
}

export interface GlobalDownload {
  text: string;
  contentSha256: string;
  finalUrl: string;
}

/**
 * Parse `raw` as an https URL on `hosts` (optional `base` for relative
 * OData nextLinks). Rejects userinfo, non-443 ports, lookalike hosts and
 * anything `assertAllowedHttpsUrl` refuses.
 */
export function resolveAllowlistedHttpsUrl(
  raw: string,
  hosts: readonly string[],
  label: string,
  base?: string
): string {
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    throw new Error(`${label} source URL is not a valid URL`);
  }
  assertAllowedHttpsUrl(url.href, hosts, label);
  return url.href;
}

/**
 * Download through `safeFetch` with an exact allowlist, no redirects, no
 * provenance bypass and a capped body size. The URL is checked against the
 * allowlist before the request and the final URL again after it.
 */
export async function fetchAllowlisted(
  url: string,
  hosts: readonly string[],
  label: string,
  fetchOptions: SafeFetchOptions | undefined,
  signal?: AbortSignal
): Promise<GlobalDownload> {
  const href = resolveAllowlistedHttpsUrl(url, hosts, label);
  const requestedBytes = fetchOptions?.maxBytes;
  const dl = await safeFetchDataset(href, {
    ...fetchOptions,
    allowedHosts: hosts,
    additionalAllowedHosts: [],
    trustedByProvenance: false,
    allowPrivateHosts: false,
    maxRedirects: 0,
    signal: fetchOptions?.signal ?? signal,
    headers: { Accept: "application/json", ...fetchOptions?.headers },
    maxBytes:
      typeof requestedBytes === "number" && Number.isFinite(requestedBytes) && requestedBytes > 0
        ? Math.min(requestedBytes, DEFAULT_MAX_BYTES)
        : DEFAULT_MAX_BYTES,
  });
  assertAllowedHttpsUrl(dl.finalUrl, hosts, `${label} final`);
  return { text: dl.text, contentSha256: dl.contentSha256, finalUrl: dl.finalUrl };
}

/** Resolve a metric map: manifest sourceColumn defaults, overridable, codes checked. */
export function resolveSourceMap(
  manifest: GeoDatasetManifest,
  overrides: Readonly<Record<string, string>> | undefined,
  label: string
): Map<string, string> {
  const known = new Set(manifest.metrics.map((m) => m.code));
  const metricToSource = new Map<string, string>();
  for (const m of manifest.metrics) if (m.sourceColumn) metricToSource.set(m.code, m.sourceColumn);
  for (const code of Object.keys(overrides ?? {})) {
    if (!known.has(code)) throw new Error(`Unknown ${label} metric code "${code}"`);
    const source = (overrides as Record<string, string>)[code];
    if (typeof source !== "string" || !source.trim()) throw new Error(`${label} source for "${code}" must be a non-empty string`);
    metricToSource.set(code, source.trim());
  }
  // Upstream code → metric code (case-insensitive).
  const out = new Map<string, string>();
  for (const [code, source] of metricToSource) {
    const key = source.toUpperCase();
    if (out.has(key)) throw new Error(`${label} source "${source}" is mapped to more than one metric`);
    out.set(key, code);
  }
  return out;
}

// ===========================================================================
// UN SDG 5.2.1
// ===========================================================================

export const UN_SDG_521_MANIFEST = parseGeoManifest(manifestJson, "datasets/un-sdg-521.json");
assertCountryManifest(UN_SDG_521_MANIFEST);

export const UN_SDG_HOST = "unstats.un.org";
export const UN_SDG_ALLOWED_HOSTS: readonly string[] = Object.freeze([UN_SDG_HOST]);
export const UN_SDG_DATA_URL = "https://unstats.un.org/sdgapi/v1/sdg/Indicator/Data";
export const UN_SDG_INDICATOR = "5.2.1";
export const UN_SDG_DEFAULT_PAGE_SIZE = 1000;
export const UN_SDG_DEFAULT_AGE = "15+";

export interface UnSdgFields {
  series: string;
  geoAreaCode: string;
  geoAreaName: string;
  year: string;
  value: string;
  ciLow: string;
  ciHigh: string;
  age: string;
  footnote: string;
}

export const DEFAULT_UN_SDG_FIELDS: UnSdgFields = Object.freeze({
  series: "series",
  geoAreaCode: "geoAreaCode",
  geoAreaName: "geoAreaName",
  year: "timePeriodStart",
  value: "value",
  ciLow: "lowerBound",
  ciHigh: "upperBound",
  age: "dimensions.Age",
  footnote: "footnotes",
});

export interface UnSdgParseOptions {
  fields?: Partial<UnSdgFields>;
  /** metric code → SDG series code; defaults to each metric's sourceColumn. */
  seriesMap?: Readonly<Record<string, string>>;
  /** Keep rows whose age dimension equals this; `null` disables the filter. Default "15+". */
  age?: string | null;
  /** Pin one year; default each country's latest year. */
  year?: number;
}

export function parseUnSdgRows(rows: readonly SafeRow[], options: UnSdgParseOptions = {}): GeoAdapterPayload {
  const f = { ...DEFAULT_UN_SDG_FIELDS, ...options.fields };
  const seriesToMetric = resolveSourceMap(UN_SDG_521_MANIFEST, options.seriesMap, "UN SDG");
  const age = options.age === undefined ? UN_SDG_DEFAULT_AGE : options.age;
  const collector = new CountryPrevalenceCollector("UN SDG 5.2.1", options.year);

  for (const row of rows) {
    const metricCode = seriesToMetric.get(cell(row, f.series).toUpperCase());
    if (!metricCode) continue;
    if (age !== null) {
      const rowAge = cell(row, f.age);
      if (rowAge && rowAge.replace(/\s+/g, "") !== age.replace(/\s+/g, "")) continue;
    }
    const code = cell(row, f.geoAreaCode);
    const name = cell(row, f.geoAreaName);
    let country: CountryInfo | null = null;
    if (code) {
      country = countryByM49(code);
      // A numeric M49 code that is not a country is a region/world aggregate.
      if (!country && /^\d{1,3}$/.test(code)) {
        collector.aggregateRow();
        continue;
      }
    }
    country ??= countryByName(name);
    if (!country) {
      collector.unmappedRow(name || code);
      continue;
    }
    collector.add({
      country,
      metricCode,
      year: strictYear(cell(row, f.year)),
      cells: { value: cell(row, f.value), ciLow: cell(row, f.ciLow), ciHigh: cell(row, f.ciHigh) },
      footnote: cell(row, f.footnote) || null,
    });
  }
  return collector.toPayload();
}

export function unSdgPageUrl(base: string, page: number, pageSize: number): string {
  const url = new URL(base);
  url.searchParams.set("indicator", UN_SDG_INDICATOR);
  url.searchParams.set("page", String(page));
  url.searchParams.set("pageSize", String(pageSize));
  return url.href;
}

export type UnSdgSource =
  | { kind: "rows"; rows: readonly unknown[] }
  | { kind: "text"; text: string; sourceUrl?: string }
  | { kind: "api"; url?: string; pageSize?: number; maxPages?: number; fetchOptions?: SafeFetchOptions };

export interface UnSdgAdapterOptions extends UnSdgParseOptions {
  source: UnSdgSource;
}

const UN_SDG_RECORD_KEYS = ["data", "Data"] as const;

function readTotalPages(json: unknown): number | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  if (!Object.hasOwn(json, "totalPages")) return null;
  const n = (json as Record<string, unknown>).totalPages;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

export function createUnSdg521Adapter(options: UnSdgAdapterOptions): GeoAdapter {
  return {
    manifest: UN_SDG_521_MANIFEST,
    async load(ctx) {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseUnSdgRows(safeNestedRows(source.rows, "UN SDG"), options);
        return { ...payload, release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) } };
      }
      if (source.kind === "text") {
        const payload = parseUnSdgRows(globalRowsFromText(source.text, "UN SDG", UN_SDG_RECORD_KEYS), options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(source.text), sourceUrl: source.sourceUrl ?? null },
        };
      }
      const base = source.url ?? UN_SDG_DATA_URL;
      assertAllowedHttpsUrl(base, UN_SDG_ALLOWED_HOSTS, "UN SDG");
      const pageSize =
        source.pageSize && Number.isInteger(source.pageSize) && source.pageSize > 0
          ? Math.min(source.pageSize, 10_000)
          : UN_SDG_DEFAULT_PAGE_SIZE;
      const maxPages = resolveMaxPages(source.maxPages);
      const rows: SafeRow[] = [];
      const hashes: string[] = [];
      const warnings: string[] = [];
      let finalUrl = base;
      for (let page = 1; page <= maxPages; page++) {
        const dl = await fetchAllowlisted(unSdgPageUrl(base, page, pageSize), UN_SDG_ALLOWED_HOSTS, "UN SDG", source.fetchOptions, ctx?.signal);
        const json = parseJsonSafely(dl.text, "UN SDG");
        const batch = extractRecordArray(json, UN_SDG_RECORD_KEYS, "UN SDG");
        hashes.push(dl.contentSha256);
        if (page === 1) finalUrl = dl.finalUrl;
        rows.push(...safeNestedRows(batch, "UN SDG"));
        const total = readTotalPages(json);
        if (batch.length === 0 || (total !== null && page >= total) || (total === null && batch.length < pageSize)) break;
        if (page === maxPages) warnings.push(`UN SDG paging stopped at the ${maxPages}-page cap; results may be incomplete`);
      }
      const payload = parseUnSdgRows(rows, options);
      return {
        ...payload,
        warnings: [...(payload.warnings ?? []), ...warnings],
        release: { ...payload.release, contentSha256: sha256Hex(hashes.join("")), sourceUrl: finalUrl },
      };
    },
  };
}
