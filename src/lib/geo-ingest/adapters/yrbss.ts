/**
 * CDC YRBSS (high school) from the Socrata API at data.cdc.gov, with a
 * curated crosswalk from YRBS large-district site codes to NCES LEAIDs.
 *
 * The Socrata field names below are defaults; pass `fields` to override them
 * if the live resource metadata differs.
 */
import manifestJson from "../../../../datasets/yrbss.json";
import { padCode, safeFetchDataset, sha256Hex } from "../bulk";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoCrosswalkInput,
  GeoObservationInput,
} from "../types";
import { geoUnitId, lookupState, numOrNull, UnitSet } from "./common";

export const YRBSS_MANIFEST = parseGeoManifest(manifestJson, "datasets/yrbss.json");
export const YRBSS_SOCRATA_URL = "https://data.cdc.gov/resource/q6p7-56au.json";

export type SocrataRow = Record<string, unknown>;

export interface YrbssFields {
  year: string;
  location: string;
  locationName: string;
  question: string;
  value: string;
  ciLow: string;
  ciHigh: string;
  footnote: string;
  /** Rows are kept only when this field is absent or reads "Total". */
  stratification: string;
}

export const DEFAULT_YRBSS_FIELDS: YrbssFields = {
  year: "year",
  location: "locationabbr",
  locationName: "locationdesc",
  question: "shortquestiontext",
  value: "greater_risk_data_value",
  ciLow: "greater_risk_low_confidence_limit",
  ciHigh: "greater_risk_high_confidence_limit",
  footnote: "greater_risk_data_value_footnote",
  stratification: "stratificationtype",
};

export interface YrbssDistrict {
  /** 7-digit NCES LEAID; its first two digits are the state FIPS. */
  leaid: string;
  name: string;
}

export interface YrbssParseOptions {
  fields?: Partial<YrbssFields>;
  /** YRBS district site code (e.g. "BO") → NCES LEAID. */
  districtLeaids?: Readonly<Record<string, YrbssDistrict>>;
  /** Keep only this survey year; default: the latest year present. */
  year?: number;
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

/** Strict survey-year parse: blank or non-integer text is NaN, never 0. */
function yearOf(v: unknown): number {
  const s = str(v);
  if (s === "") return Number.NaN;
  const n = Number(s);
  return Number.isInteger(n) ? n : Number.NaN;
}

export function parseYrbssRows(
  rows: readonly SocrataRow[],
  options: YrbssParseOptions = {}
): GeoAdapterPayload {
  const f = { ...DEFAULT_YRBSS_FIELDS, ...options.fields };
  const matchers = YRBSS_MANIFEST.metrics
    .filter((m) => m.sourceColumn)
    .map((m) => ({ code: m.code, phrase: (m.sourceColumn as string).toLowerCase() }));

  const years = rows.map((r) => yearOf(r[f.year])).filter(Number.isInteger);
  const year = options.year ?? (years.length ? Math.max(...years) : undefined);
  if (year === undefined) throw new Error("No YRBSS rows with a survey year supplied");

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const crosswalks: GeoCrosswalkInput[] = [];
  const unmapped = new Set<string>();
  let dropped = 0;

  for (const row of rows) {
    if (yearOf(row[f.year]) !== year) continue;
    const strat = str(row[f.stratification]);
    if (strat && !/^total$/i.test(strat)) continue;
    const question = str(row[f.question]).toLowerCase();
    const metric = matchers.find((m) => question.includes(m.phrase));
    if (!metric) continue;

    const loc = str(row[f.location]).toUpperCase();
    let unitId: string;
    if (loc === "US" || loc === "XX") {
      unitId = units.add({ id: "US", scale: "COUNTRY", code: "US", name: "United States" });
    } else if (loc.length === 2 && lookupState(loc)) {
      unitId = units.addState(lookupState(loc)!);
    } else {
      const district = options.districtLeaids?.[loc];
      if (!district) {
        unmapped.add(loc);
        dropped++;
        continue;
      }
      const leaid = padCode(district.leaid, 7);
      const stateFips = leaid.slice(0, 2);
      const state = lookupState(stateFips);
      const parentId = state ? units.addState(state) : null;
      unitId = units.add({
        id: geoUnitId("LEA", leaid),
        scale: "LEA",
        code: leaid,
        name: district.name,
        stateCode: stateFips,
        parentId,
        metadata: { yrbsSiteCode: loc, yrbsSiteName: str(row[f.locationName]) || null },
      });
      if (parentId) {
        crosswalks.push({ fromGeoUnitId: unitId, toGeoUnitId: parentId, relationship: "within" });
      }
    }

    const { value, suppression } = mapSentinel(str(row[f.value]));
    observations.push({
      metricCode: metric.code,
      geoUnitId: unitId,
      value,
      suppression,
      ciLow: numOrNull(str(row[f.ciLow])),
      ciHigh: numOrNull(str(row[f.ciHigh])),
      periodStart: year,
      periodEnd: year,
      footnote: str(row[f.footnote]) || null,
    });
  }

  return {
    units: units.list(),
    observations,
    crosswalks,
    dropped,
    release: { label: String(year), vintage: String(year) },
    warnings: unmapped.size
      ? [`YRBS district codes without an LEAID crosswalk: ${[...unmapped].sort().join(", ")}`]
      : [],
  };
}

export type YrbssSource =
  | { kind: "rows"; rows: readonly SocrataRow[] }
  | {
      kind: "socrata";
      url?: string;
      pageSize?: number;
      maxPages?: number;
      appToken?: string;
      fetchOptions?: SafeFetchOptions;
    };

export interface YrbssAdapterOptions extends YrbssParseOptions {
  source: YrbssSource;
}

async function fetchSocrataRows(
  src: Extract<YrbssSource, { kind: "socrata" }>
): Promise<{ rows: SocrataRow[]; sha: string; url: string }> {
  const base = src.url ?? YRBSS_SOCRATA_URL;
  const pageSize = src.pageSize ?? 50_000;
  const maxPages = src.maxPages ?? 20;
  const rows: SocrataRow[] = [];
  const hashes: string[] = [];
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(base);
    url.searchParams.set("$limit", String(pageSize));
    url.searchParams.set("$offset", String(page * pageSize));
    url.searchParams.set("$order", ":id");
    const dl = await safeFetchDataset(url.href, {
      ...src.fetchOptions,
      headers: {
        Accept: "application/json",
        ...(src.appToken ? { "X-App-Token": src.appToken } : {}),
        ...src.fetchOptions?.headers,
      },
    });
    const batch = JSON.parse(dl.text) as unknown;
    if (!Array.isArray(batch)) throw new Error("YRBSS Socrata response was not a JSON array");
    hashes.push(dl.contentSha256);
    rows.push(...(batch as SocrataRow[]));
    if (batch.length < pageSize) break;
  }
  return { rows, sha: sha256Hex(hashes.join("")), url: base };
}

export function createYrbssAdapter(options: YrbssAdapterOptions): GeoAdapter {
  return {
    manifest: YRBSS_MANIFEST,
    async load() {
      if (options.source.kind === "rows") {
        const payload = parseYrbssRows(options.source.rows, options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(options.source.rows)) },
        };
      }
      const { rows, sha, url } = await fetchSocrataRows(options.source);
      const payload = parseYrbssRows(rows, options);
      return { ...payload, release: { ...payload.release, contentSha256: sha, sourceUrl: url } };
    },
  };
}
