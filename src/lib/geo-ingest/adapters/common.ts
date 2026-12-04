import { padCode } from "../bulk";
import type { GeoScale, GeoUnitInput } from "../types";

/** [FIPS, USPS, name] for the states, DC and the territories. */
export const STATES: ReadonlyArray<readonly [string, string, string]> = [
  ["01", "AL", "Alabama"],
  ["02", "AK", "Alaska"],
  ["04", "AZ", "Arizona"],
  ["05", "AR", "Arkansas"],
  ["06", "CA", "California"],
  ["08", "CO", "Colorado"],
  ["09", "CT", "Connecticut"],
  ["10", "DE", "Delaware"],
  ["11", "DC", "District of Columbia"],
  ["12", "FL", "Florida"],
  ["13", "GA", "Georgia"],
  ["15", "HI", "Hawaii"],
  ["16", "ID", "Idaho"],
  ["17", "IL", "Illinois"],
  ["18", "IN", "Indiana"],
  ["19", "IA", "Iowa"],
  ["20", "KS", "Kansas"],
  ["21", "KY", "Kentucky"],
  ["22", "LA", "Louisiana"],
  ["23", "ME", "Maine"],
  ["24", "MD", "Maryland"],
  ["25", "MA", "Massachusetts"],
  ["26", "MI", "Michigan"],
  ["27", "MN", "Minnesota"],
  ["28", "MS", "Mississippi"],
  ["29", "MO", "Missouri"],
  ["30", "MT", "Montana"],
  ["31", "NE", "Nebraska"],
  ["32", "NV", "Nevada"],
  ["33", "NH", "New Hampshire"],
  ["34", "NJ", "New Jersey"],
  ["35", "NM", "New Mexico"],
  ["36", "NY", "New York"],
  ["37", "NC", "North Carolina"],
  ["38", "ND", "North Dakota"],
  ["39", "OH", "Ohio"],
  ["40", "OK", "Oklahoma"],
  ["41", "OR", "Oregon"],
  ["42", "PA", "Pennsylvania"],
  ["44", "RI", "Rhode Island"],
  ["45", "SC", "South Carolina"],
  ["46", "SD", "South Dakota"],
  ["47", "TN", "Tennessee"],
  ["48", "TX", "Texas"],
  ["49", "UT", "Utah"],
  ["50", "VT", "Vermont"],
  ["51", "VA", "Virginia"],
  ["53", "WA", "Washington"],
  ["54", "WV", "West Virginia"],
  ["55", "WI", "Wisconsin"],
  ["56", "WY", "Wyoming"],
  ["60", "AS", "American Samoa"],
  ["66", "GU", "Guam"],
  ["69", "MP", "Northern Mariana Islands"],
  ["72", "PR", "Puerto Rico"],
  ["78", "VI", "U.S. Virgin Islands"],
];

const BY_FIPS = new Map(STATES.map(([f, a, n]) => [f, { fips: f, abbr: a, name: n }]));
const BY_ABBR = new Map(STATES.map(([f, a, n]) => [a, { fips: f, abbr: a, name: n }]));
const BY_NAME = new Map(STATES.map(([f, a, n]) => [n.toLowerCase(), { fips: f, abbr: a, name: n }]));

export interface StateInfo {
  fips: string;
  abbr: string;
  name: string;
}

/** Resolve a state from FIPS ("6" / "06"), USPS ("CA") or full name. */
export function lookupState(raw: string | null | undefined): StateInfo | null {
  if (!raw) return null;
  const s = raw.trim();
  if (/^\d{1,2}$/.test(s)) return BY_FIPS.get(padCode(s, 2)) ?? null;
  return BY_ABBR.get(s.toUpperCase()) ?? BY_NAME.get(s.toLowerCase()) ?? null;
}

export function geoUnitId(scale: GeoScale, code: string): string {
  return `${scale}:${code}`;
}

export function stateUnit(state: StateInfo): GeoUnitInput {
  return {
    id: geoUnitId("STATE", state.fips),
    scale: "STATE",
    code: state.fips,
    name: state.name,
    stateCode: state.fips,
    metadata: { usps: state.abbr },
  };
}

export function countyUnit(fips5: string, name: string | null): GeoUnitInput {
  const code = padCode(fips5, 5);
  const stateFips = code.slice(0, 2);
  return {
    id: geoUnitId("COUNTY", code),
    scale: "COUNTY",
    code,
    name: name?.trim() || `County ${code}`,
    stateCode: stateFips,
    parentId: BY_FIPS.has(stateFips) ? geoUnitId("STATE", stateFips) : null,
  };
}

/** Collects geo units by id; later adds only fill gaps (first name wins). */
export class UnitSet {
  private readonly units = new Map<string, GeoUnitInput>();

  add(unit: GeoUnitInput): string {
    if (!this.units.has(unit.id)) this.units.set(unit.id, unit);
    return unit.id;
  }

  addState(state: StateInfo): string {
    return this.add(stateUnit(state));
  }

  /** Adds the county and its parent state. */
  addCounty(fips5: string, name: string | null): string {
    const county = countyUnit(fips5, name);
    const state = BY_FIPS.get(county.stateCode as string);
    if (state) this.addState(state);
    return this.add(county);
  }

  has(id: string): boolean {
    return this.units.has(id);
  }

  list(): GeoUnitInput[] {
    return [...this.units.values()];
  }
}

/** Parse a cell that must be numeric or blank (no suppression semantics). */
export function numOrNull(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = raw.trim().replace(/,/g, "");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function metricColumns(
  manifest: { metrics: ReadonlyArray<{ code: string; sourceColumn: string | null }> }
): Array<{ code: string; column: string }> {
  return manifest.metrics
    .filter((m): m is { code: string; sourceColumn: string } => m.sourceColumn !== null)
    .map((m) => ({ code: m.code, column: m.sourceColumn }));
}

/** Trim any cell value to string; null/undefined become empty string. */
export function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

/** Strict survey-year parse: blank or non-integer text is NaN, never 0. */
export function yearOf(v: unknown): number {
  const s = str(v);
  if (s === "") return Number.NaN;
  const n = Number(s);
  return Number.isInteger(n) ? n : Number.NaN;
}

/** Clamp a caller-supplied pagination cap into `[1, defaultMax]`. */
export function resolveMaxPages(raw: number | undefined, defaultMax: number): number {
  const n = raw ?? defaultMax;
  if (!Number.isFinite(n) || n < 1) return defaultMax;
  return Math.min(Math.floor(n), defaultMax);
}

/** Remove a secret from text (URLs, error messages), including URL-encoded forms. */
export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  const variants = new Set([
    secret,
    encodeURIComponent(secret),
    encodeURIComponent(secret).replace(/%20/g, "+"),
  ]);
  let out = text;
  for (const variant of variants) {
    if (variant) out = out.split(variant).join("[REDACTED]");
  }
  return out;
}

/** Read a non-negative integer page-count property from a JSON object envelope. */
export function readTotalPages(json: unknown, key: string): number | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  if (!Object.hasOwn(json, key)) return null;
  const n = (json as Record<string, unknown>)[key];
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}
