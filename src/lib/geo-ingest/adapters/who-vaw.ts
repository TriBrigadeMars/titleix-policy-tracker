/**
 * WHO / UN Women violence-against-women country estimates (lifetime and
 * past-12-month intimate partner violence, lifetime non-partner sexual
 * violence) with 95% uncertainty intervals.
 *
 * Sources:
 * - `gho`: WHO Global Health Observatory OData indicator endpoints at
 *   ghoapi.azureedge.net. GHO indicator codes are NOT baked in; pass
 *   `indicatorCodes` (metric code → GHO IndicatorCode) verified against the
 *   GHO indicator list.
 * - `url`: a JSON/CSV download from www.who.int or data.who.int.
 * - `rows` / `text`: local fixtures. Rows may use the metric code itself as
 *   the indicator value.
 *
 * COUNTRY scale only (`ISO3:<alpha-3>`); see `un-sdg-521.ts` for the shared
 * scale-isolation guard, strict 0–100 / interval checks and the
 * prototype-pollution-safe row reader. Every fetch uses `safeFetch` with an
 * exact host allowlist and `maxRedirects: 0`.
 */
import manifestJson from "../../../../datasets/who-vaw.json";
import { sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type { GeoAdapter, GeoAdapterPayload } from "../types";
import { cell, strictYear, type SafeRow } from "./eeoc-charges";
import {
  CountryPrevalenceCollector,
  assertCountryManifest,
  countryByIso3,
  countryByName,
  extractRecordArray,
  fetchAllowlisted,
  globalRowsFromText,
  parseJsonSafely,
  resolveAllowlistedHttpsUrl,
  resolveMaxPages,
  safeNestedRows,
  type CountryInfo,
} from "./un-sdg-521";

export const WHO_VAW_MANIFEST = parseGeoManifest(manifestJson, "datasets/who-vaw.json");
assertCountryManifest(WHO_VAW_MANIFEST);

export const WHO_GHO_HOST = "ghoapi.azureedge.net";
export const WHO_VAW_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  WHO_GHO_HOST,
  "www.who.int",
  "data.who.int",
]);
export const WHO_GHO_API_BASE = "https://ghoapi.azureedge.net/api/";
const GHO_CODE_RE = /^[A-Za-z0-9_]{1,64}$/;

export interface WhoVawFields {
  indicator: string;
  country: string;
  countryName: string;
  /** Rows whose spatial type is present and not "COUNTRY" are aggregates. */
  spatialType: string;
  year: string;
  value: string;
  ciLow: string;
  ciHigh: string;
  /** Optional breakdown column filtered by `dim1`. */
  dim1: string;
  footnote: string;
}

export const DEFAULT_WHO_VAW_FIELDS: WhoVawFields = Object.freeze({
  indicator: "IndicatorCode",
  country: "SpatialDim",
  countryName: "Country",
  spatialType: "SpatialDimType",
  year: "TimeDim",
  value: "NumericValue",
  ciLow: "Low",
  ciHigh: "High",
  dim1: "Dim1",
  footnote: "Comments",
});

export interface WhoVawParseOptions {
  fields?: Partial<WhoVawFields>;
  /**
   * metric code → upstream indicator code. Required for live GHO runs.
   * Unmapped metrics fall back to their own metric code (fixtures).
   */
  indicatorCodes?: Readonly<Record<string, string>>;
  /** Keep only rows whose `dim1` equals this (e.g. an age group); default no filter. */
  dim1?: string;
  /** Pin one year; default each country's latest year. */
  year?: number;
}

function indicatorToMetric(indicatorCodes: Readonly<Record<string, string>> | undefined): Map<string, string> {
  const known = new Set(WHO_VAW_MANIFEST.metrics.map((m) => m.code));
  const out = new Map<string, string>();
  const set = (upstream: string, code: string) => {
    const key = upstream.toUpperCase();
    const existing = out.get(key);
    if (existing && existing !== code) throw new Error(`WHO VAW indicator "${upstream}" is mapped to more than one metric`);
    out.set(key, code);
  };
  for (const code of Object.keys(indicatorCodes ?? {})) {
    if (!known.has(code)) throw new Error(`Unknown WHO VAW metric code "${code}"`);
    const upstream = (indicatorCodes as Record<string, string>)[code];
    if (typeof upstream !== "string" || !GHO_CODE_RE.test(upstream.trim())) {
      throw new Error(`WHO VAW indicator code for "${code}" must match ${GHO_CODE_RE}`);
    }
    set(upstream.trim(), code);
  }
  for (const code of known) {
    if (!Object.prototype.hasOwnProperty.call(indicatorCodes ?? {}, code)) set(code, code);
  }
  return out;
}

export function parseWhoVawRows(rows: readonly SafeRow[], options: WhoVawParseOptions = {}): GeoAdapterPayload {
  const f = { ...DEFAULT_WHO_VAW_FIELDS, ...options.fields };
  const toMetric = indicatorToMetric(options.indicatorCodes);
  const collector = new CountryPrevalenceCollector("WHO VAW", options.year);

  for (const row of rows) {
    const metricCode = toMetric.get(cell(row, f.indicator).toUpperCase());
    if (!metricCode) continue;
    const spatialType = cell(row, f.spatialType);
    if (spatialType && spatialType.toUpperCase() !== "COUNTRY") {
      collector.aggregateRow();
      continue;
    }
    if (options.dim1 !== undefined && cell(row, f.dim1) !== options.dim1) continue;
    const rawCountry = cell(row, f.country);
    const country: CountryInfo | null = countryByIso3(rawCountry) ?? countryByName(cell(row, f.countryName)) ?? countryByName(rawCountry);
    if (!country) {
      collector.unmappedRow(rawCountry || cell(row, f.countryName));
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

export function whoGhoIndicatorUrl(code: string): string {
  if (!GHO_CODE_RE.test(code)) throw new Error(`Invalid GHO indicator code "${code}"`);
  return `${WHO_GHO_API_BASE}${encodeURIComponent(code)}`;
}

export type WhoVawSource =
  | { kind: "rows"; rows: readonly unknown[] }
  | { kind: "text"; text: string; sourceUrl?: string }
  | { kind: "url"; url: string; fetchOptions?: SafeFetchOptions }
  | { kind: "gho"; maxPages?: number; fetchOptions?: SafeFetchOptions };

export interface WhoVawAdapterOptions extends WhoVawParseOptions {
  source: WhoVawSource;
}

const WHO_RECORD_KEYS = ["value", "data", "Data", "fact"] as const;

/** OData `@odata.nextLink`, own property only. */
function readNextLink(json: unknown): string | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  if (!Object.hasOwn(json, "@odata.nextLink")) return null;
  const v = (json as Record<string, unknown>)["@odata.nextLink"];
  return typeof v === "string" && v ? v : null;
}

/**
 * Resolve an OData nextLink against the page it came from, then enforce the
 * GHO https/443 host allowlist (relative URLs, userinfo, non-443 ports and
 * off-host links are refused).
 */
export function resolveWhoGhoNextLink(raw: string, currentUrl: string): string {
  return resolveAllowlistedHttpsUrl(raw, [WHO_GHO_HOST], "WHO GHO nextLink", currentUrl);
}

export function createWhoVawAdapter(options: WhoVawAdapterOptions): GeoAdapter {
  return {
    manifest: WHO_VAW_MANIFEST,
    async load(ctx) {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseWhoVawRows(safeNestedRows(source.rows, "WHO VAW"), options);
        return { ...payload, release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) } };
      }
      if (source.kind === "text") {
        const payload = parseWhoVawRows(globalRowsFromText(source.text, "WHO VAW", WHO_RECORD_KEYS), options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(source.text), sourceUrl: source.sourceUrl ?? null },
        };
      }
      if (source.kind === "url") {
        const dl = await fetchAllowlisted(source.url, WHO_VAW_ALLOWED_HOSTS, "WHO VAW", source.fetchOptions, ctx?.signal);
        const payload = parseWhoVawRows(globalRowsFromText(dl.text, "WHO VAW", WHO_RECORD_KEYS), options);
        return { ...payload, release: { ...payload.release, contentSha256: dl.contentSha256, sourceUrl: dl.finalUrl } };
      }

      const codes = Object.entries(options.indicatorCodes ?? {});
      if (codes.length === 0) {
        throw new Error("WHO GHO runs require indicatorCodes (metric code -> GHO IndicatorCode)");
      }
      indicatorToMetric(options.indicatorCodes); // validates codes before any request
      const maxPages = resolveMaxPages(source.maxPages);
      const rows: SafeRow[] = [];
      const hashes: string[] = [];
      const warnings: string[] = [];
      for (const [, ghoCode] of codes) {
        let next: string | null = whoGhoIndicatorUrl(ghoCode.trim());
        let currentUrl = WHO_GHO_API_BASE;
        const seen = new Set<string>();
        for (let page = 1; next && page <= maxPages; page++) {
          // Every page, including relative OData nextLinks, must stay on GHO.
          const href = resolveWhoGhoNextLink(next, currentUrl);
          if (seen.has(href)) {
            warnings.push(`WHO GHO paging for ${ghoCode} stopped: repeated nextLink (possible loop)`);
            break;
          }
          seen.add(href);
          const dl = await fetchAllowlisted(href, [WHO_GHO_HOST], "WHO GHO", source.fetchOptions, ctx?.signal);
          const json = parseJsonSafely(dl.text, "WHO GHO");
          hashes.push(dl.contentSha256);
          rows.push(...safeNestedRows(extractRecordArray(json, WHO_RECORD_KEYS, "WHO GHO"), "WHO GHO"));
          currentUrl = dl.finalUrl;
          next = readNextLink(json);
          if (next && page === maxPages) {
            warnings.push(`WHO GHO paging for ${ghoCode} stopped at the ${maxPages}-page cap; results may be incomplete`);
          }
        }
      }
      const payload = parseWhoVawRows(rows, options);
      return {
        ...payload,
        warnings: [...(payload.warnings ?? []), ...warnings],
        release: { ...payload.release, contentSha256: sha256Hex(hashes.join("")), sourceUrl: WHO_GHO_API_BASE },
      };
    },
  };
}
