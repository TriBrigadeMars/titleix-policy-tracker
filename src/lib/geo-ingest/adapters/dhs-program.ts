/**
 * DHS Program Indicator Data API: domestic violence module indicators
 * (physical / sexual violence experienced by women) by country.
 *
 * Only national total rows are kept (blank or "Total" characteristic
 * category); each country keeps its most recent survey year unless a year is
 * pinned. Countries resolve by an explicit `countryCodes` map
 * (DHS_CountryCode → ISO3) first, then by CountryName.
 *
 * COUNTRY scale only (`ISO3:<alpha-3>`); see `un-sdg-521.ts` for the shared
 * scale-isolation guard, strict 0–100 / interval checks and the
 * prototype-pollution-safe row reader. Live fetches use `safeFetch` with an
 * allowlist of exactly `api.dhsprogram.com`, `maxRedirects: 0` and a hard
 * page cap.
 */
import manifestJson from "../../../../datasets/dhs-program.json";
import { sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type { GeoAdapter, GeoAdapterPayload } from "../types";
import { assertAllowedHttpsUrl, cell, strictYear, type SafeRow } from "./eeoc-charges";
import {
  CountryPrevalenceCollector,
  assertCountryManifest,
  countryByIso3,
  countryByName,
  extractRecordArray,
  fetchAllowlisted,
  globalRowsFromText,
  parseJsonSafely,
  resolveMaxPages,
  resolveSourceMap,
  safeNestedRows,
  type CountryInfo,
} from "./un-sdg-521";

export const DHS_PROGRAM_MANIFEST = parseGeoManifest(manifestJson, "datasets/dhs-program.json");
assertCountryManifest(DHS_PROGRAM_MANIFEST);

export const DHS_API_HOST = "api.dhsprogram.com";
export const DHS_ALLOWED_HOSTS: readonly string[] = Object.freeze([DHS_API_HOST]);
export const DHS_DATA_URL = "https://api.dhsprogram.com/rest/dhs/data";
export const DHS_DEFAULT_PAGE_SIZE = 1000;
export const DHS_MAX_PAGE_SIZE = 5000;
export const DHS_DEFAULT_MAX_PAGES = 10;
const DHS_ID_RE = /^[A-Za-z0-9_]{1,32}$/;

export interface DhsFields {
  indicator: string;
  countryCode: string;
  countryName: string;
  year: string;
  value: string;
  ciLow: string;
  ciHigh: string;
  characteristicCategory: string;
  surveyId: string;
}

export const DEFAULT_DHS_FIELDS: DhsFields = Object.freeze({
  indicator: "IndicatorId",
  countryCode: "DHS_CountryCode",
  countryName: "CountryName",
  year: "SurveyYear",
  value: "Value",
  ciLow: "CILow",
  ciHigh: "CIHigh",
  characteristicCategory: "CharacteristicCategory",
  surveyId: "SurveyId",
});

export interface DhsParseOptions {
  fields?: Partial<DhsFields>;
  /** metric code → DHS IndicatorId; defaults to each metric's sourceColumn. */
  indicatorMap?: Readonly<Record<string, string>>;
  /** DHS_CountryCode → ISO3, checked against the ISO table. */
  countryCodes?: Readonly<Record<string, string>>;
  /** Pin one survey year; default each country's latest survey. */
  year?: number;
}

function resolveCountryCodes(map: Readonly<Record<string, string>> | undefined): Map<string, CountryInfo> {
  const out = new Map<string, CountryInfo>();
  for (const key of Object.keys(map ?? {})) {
    const iso3 = (map as Record<string, string>)[key];
    const c = typeof iso3 === "string" ? countryByIso3(iso3) : null;
    if (!c) throw new Error(`DHS countryCodes["${key}"] is not a known ISO3 code`);
    out.set(key.trim().toUpperCase(), c);
  }
  return out;
}

function isNationalTotal(category: string): boolean {
  return category === "" || /^total$/i.test(category);
}

export function parseDhsRows(rows: readonly SafeRow[], options: DhsParseOptions = {}): GeoAdapterPayload {
  const f = { ...DEFAULT_DHS_FIELDS, ...options.fields };
  const toMetric = resolveSourceMap(DHS_PROGRAM_MANIFEST, options.indicatorMap, "DHS");
  const codes = resolveCountryCodes(options.countryCodes);
  const collector = new CountryPrevalenceCollector("DHS", options.year);

  for (const row of rows) {
    const metricCode = toMetric.get(cell(row, f.indicator).toUpperCase());
    if (!metricCode) continue;
    if (!isNationalTotal(cell(row, f.characteristicCategory))) continue;
    const code = cell(row, f.countryCode).toUpperCase();
    const name = cell(row, f.countryName);
    const country = (code ? codes.get(code) : undefined) ?? countryByName(name);
    if (!country) {
      collector.unmappedRow(name || code);
      continue;
    }
    const surveyId = cell(row, f.surveyId);
    collector.add({
      country,
      metricCode,
      year: strictYear(cell(row, f.year)),
      cells: { value: cell(row, f.value), ciLow: cell(row, f.ciLow), ciHigh: cell(row, f.ciHigh) },
      footnote: surveyId ? `DHS survey ${surveyId}` : null,
    });
  }
  return collector.toPayload();
}

export function dhsPageUrl(
  base: string,
  indicatorIds: readonly string[],
  page: number,
  pageSize: number,
  countryIds?: readonly string[]
): string {
  for (const id of [...indicatorIds, ...(countryIds ?? [])]) {
    if (!DHS_ID_RE.test(id)) throw new Error(`Invalid DHS id "${id}"`);
  }
  const url = new URL(base);
  url.searchParams.set("indicatorIds", indicatorIds.join(","));
  if (countryIds && countryIds.length) url.searchParams.set("countryIds", countryIds.join(","));
  url.searchParams.set("f", "json");
  url.searchParams.set("perpage", String(pageSize));
  url.searchParams.set("page", String(page));
  return url.href;
}

export type DhsSource =
  | { kind: "rows"; rows: readonly unknown[] }
  | { kind: "text"; text: string; sourceUrl?: string }
  | {
      kind: "api";
      url?: string;
      countryIds?: readonly string[];
      pageSize?: number;
      maxPages?: number;
      fetchOptions?: SafeFetchOptions;
    };

export interface DhsAdapterOptions extends DhsParseOptions {
  source: DhsSource;
}

const DHS_RECORD_KEYS = ["Data", "data"] as const;

function readTotalPages(json: unknown): number | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  if (!Object.hasOwn(json, "TotalPages")) return null;
  const n = (json as Record<string, unknown>).TotalPages;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

export function createDhsProgramAdapter(options: DhsAdapterOptions): GeoAdapter {
  return {
    manifest: DHS_PROGRAM_MANIFEST,
    async load(ctx) {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseDhsRows(safeNestedRows(source.rows, "DHS"), options);
        return { ...payload, release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) } };
      }
      if (source.kind === "text") {
        const payload = parseDhsRows(globalRowsFromText(source.text, "DHS", DHS_RECORD_KEYS), options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(source.text), sourceUrl: source.sourceUrl ?? null },
        };
      }
      const base = source.url ?? DHS_DATA_URL;
      assertAllowedHttpsUrl(base, DHS_ALLOWED_HOSTS, "DHS");
      const indicatorIds = [...resolveSourceMap(DHS_PROGRAM_MANIFEST, options.indicatorMap, "DHS").keys()];
      const pageSize =
        source.pageSize && Number.isInteger(source.pageSize) && source.pageSize > 0
          ? Math.min(source.pageSize, DHS_MAX_PAGE_SIZE)
          : DHS_DEFAULT_PAGE_SIZE;
      const maxPages = resolveMaxPages(source.maxPages, DHS_DEFAULT_MAX_PAGES);
      const rows: SafeRow[] = [];
      const hashes: string[] = [];
      const warnings: string[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const href = dhsPageUrl(base, indicatorIds, page, pageSize, source.countryIds);
        const dl = await fetchAllowlisted(href, DHS_ALLOWED_HOSTS, "DHS", source.fetchOptions, ctx?.signal);
        const json = parseJsonSafely(dl.text, "DHS");
        const batch = extractRecordArray(json, DHS_RECORD_KEYS, "DHS");
        hashes.push(dl.contentSha256);
        rows.push(...safeNestedRows(batch, "DHS"));
        const total = readTotalPages(json);
        if (batch.length === 0 || (total !== null && page >= total) || (total === null && batch.length < pageSize)) break;
        if (page === maxPages) warnings.push(`DHS paging stopped at the ${maxPages}-page cap; results may be incomplete`);
      }
      const payload = parseDhsRows(rows, options);
      return {
        ...payload,
        warnings: [...(payload.warnings ?? []), ...warnings],
        release: { ...payload.release, contentSha256: sha256Hex(hashes.join("")), sourceUrl: base },
      };
    },
  };
}
