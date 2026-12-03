/**
 * CDC Disability and Health Data System (DHDS) state prevalence, from the
 * key-free Socrata API at data.cdc.gov.
 *
 * The Socrata resource ID is intentionally not baked in: it changes between
 * DHDS releases. Pass `resourceId` (or `url`) on the live source, or set
 * `CDC_DHDS_RESOURCE_ID`. Field names below are defaults and can be
 * overridden through `fields` when the live metadata differs.
 *
 * Suppressed or missing cells are stored as NULL with a suppression code,
 * never 0: a blank `data_value` is not a zero-prevalence state. A cell that
 * is numeric but outside 0–100 for a percent metric is malformed upstream
 * data and is stored the same way.
 */
import manifestJson from "../../../../datasets/cdc-dhds.json";
import { parseDelimitedRecords, safeFetchDataset, sha256Hex } from "../bulk";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { lookupState, numOrNull, UnitSet } from "./common";

export const CDC_DHDS_MANIFEST = parseGeoManifest(manifestJson, "datasets/cdc-dhds.json");

export const CDC_DHDS_SOCRATA_HOST = "data.cdc.gov";
export const CDC_DHDS_ALLOWED_HOSTS: readonly string[] = [CDC_DHDS_SOCRATA_HOST];
export const CDC_DHDS_RESOURCE_ID_ENV = "CDC_DHDS_RESOURCE_ID";
/** Default and hard ceiling for Socrata `$limit` paging. */
export const CDC_DHDS_DEFAULT_MAX_PAGES = 20;

export interface DhdsFields {
  year: string;
  location: string;
  locationName: string;
  /** Indicator text matched against each metric's `sourceColumn` phrase. */
  indicator: string;
  value: string;
  ciLow: string;
  ciHigh: string;
  footnote: string;
  /** Rows are kept when these are blank or read "Total"/"Overall". */
  stratificationCategory: string;
  stratification: string;
}

export const DEFAULT_DHDS_FIELDS: DhdsFields = {
  year: "year",
  location: "locationabbr",
  locationName: "locationdesc",
  indicator: "indicator",
  value: "data_value",
  ciLow: "low_confidence_limit",
  ciHigh: "high_confidence_limit",
  footnote: "data_value_footnote",
  stratificationCategory: "stratificationcategory1",
  stratification: "stratification1",
};

export type DhdsRow = Record<string, unknown>;

export interface DhdsParseOptions {
  fields?: Partial<DhdsFields>;
  /** Keep only this survey year; default: the latest year present. */
  year?: number;
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v).trim();
}

/** Strict year parse: blank or non-integer text is NaN, never 0. */
function yearOf(v: unknown): number {
  const s = str(v);
  if (s === "") return Number.NaN;
  const n = Number(s);
  return Number.isInteger(n) ? n : Number.NaN;
}

function isTotalLabel(value: string): boolean {
  return value === "" || /^(total|overall)$/i.test(value);
}

export function parseDhdsRows(
  rows: readonly DhdsRow[],
  options: DhdsParseOptions = {}
): GeoAdapterPayload {
  const f = { ...DEFAULT_DHDS_FIELDS, ...options.fields };
  // Longest phrase first so "independent living disability" wins over the
  // shorter "disability" phrase a future metric might declare.
  const matchers = CDC_DHDS_MANIFEST.metrics
    .filter((m) => m.sourceColumn)
    .map((m) => ({
      code: m.code,
      phrase: (m.sourceColumn as string).toLowerCase(),
      unit: m.unit,
    }))
    .sort((a, b) => b.phrase.length - a.phrase.length);

  const years = rows.map((r) => yearOf(r[f.year])).filter(Number.isInteger);
  const year = options.year ?? (years.length ? Math.max(...years) : undefined);
  if (year === undefined) throw new Error("No CDC DHDS rows with a survey year supplied");

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const seen = new Set<string>();
  const unmapped = new Set<string>();
  let dropped = 0;

  for (const row of rows) {
    if (yearOf(row[f.year]) !== year) continue;
    if (!isTotalLabel(str(row[f.stratificationCategory])) || !isTotalLabel(str(row[f.stratification]))) {
      continue;
    }
    const indicator = str(row[f.indicator]).toLowerCase();
    const metric = matchers.find((m) => indicator.includes(m.phrase));
    if (!metric) continue;

    const loc = str(row[f.location]).toUpperCase();
    let unitId: string | null = null;
    if (loc === "US" || loc === "XX") {
      unitId = units.add({ id: "US", scale: "COUNTRY", code: "US", name: "United States" });
    } else {
      const state = lookupState(loc);
      if (state) unitId = units.addState(state);
    }
    if (!unitId) {
      unmapped.add(loc || "(blank)");
      dropped++;
      continue;
    }

    const key = `${metric.code}\u0000${unitId}`;
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);

    const mapped = mapSentinel(str(row[f.value]));
    // Percent metrics can never be negative or above 100; such cells are
    // malformed upstream data, stored as NULL with a suppression code.
    const { value, suppression } =
      mapped.value !== null && metric.unit === "percent" && (mapped.value < 0 || mapped.value > 100)
        ? { value: null, suppression: "NOT_REPORTED" as const }
        : mapped;
    observations.push({
      metricCode: metric.code,
      geoUnitId: unitId,
      value,
      ciLow: numOrNull(str(row[f.ciLow])),
      ciHigh: numOrNull(str(row[f.ciHigh])),
      suppression,
      periodStart: year,
      periodEnd: year,
      footnote: str(row[f.footnote]) || null,
    });
  }

  return {
    units: units.list(),
    observations,
    dropped,
    release: { label: String(year), vintage: String(year) },
    warnings: unmapped.size
      ? [`DHDS locations without a state/country mapping: ${[...unmapped].sort().join(", ")}`]
      : [],
  };
}

/** Parse an inline DHDS fixture: a Socrata JSON array or delimited CSV/TSV. */
export function parseDhdsText(text: string): DhdsRow[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    const json = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(json)) throw new Error("CDC DHDS JSON fixture was not an array");
    return json as DhdsRow[];
  }
  return parseDelimitedRecords(trimmed);
}

/** One Socrata page URL; exported so tests can route the exact request. */
export function cdcDhdsPageUrl(base: string, page: number, pageSize: number): string {
  const url = new URL(base);
  url.searchParams.set("$limit", String(pageSize));
  url.searchParams.set("$offset", String(page * pageSize));
  url.searchParams.set("$order", ":id");
  return url.href;
}

export type CdcDhdsSource =
  | { kind: "rows"; rows: readonly DhdsRow[] }
  | { kind: "text"; text: string; sourceUrl?: string }
  | {
      kind: "socrata";
      /** Full resource URL; overrides `resourceId`. */
      url?: string;
      /** Socrata resource ID; defaults to `CDC_DHDS_RESOURCE_ID`. */
      resourceId?: string;
      pageSize?: number;
      maxPages?: number;
      appToken?: string;
      fetchOptions?: SafeFetchOptions;
    };

export interface CdcDhdsAdapterOptions extends DhdsParseOptions {
  source: CdcDhdsSource;
}

function resolveSocrataBase(src: Extract<CdcDhdsSource, { kind: "socrata" }>): string {
  if (src.url) {
    assertAllowedHost(src.url);
    return src.url;
  }
  const resourceId = (src.resourceId ?? process.env[CDC_DHDS_RESOURCE_ID_ENV] ?? "").trim();
  if (!resourceId) {
    throw new Error(
      `CDC DHDS Socrata resource ID is required: pass resourceId/url or set ${CDC_DHDS_RESOURCE_ID_ENV}`
    );
  }
  const base = `https://${CDC_DHDS_SOCRATA_HOST}/resource/${resourceId}.json`;
  assertAllowedHost(base);
  return base;
}

function resolveMaxPages(raw: number | undefined): number {
  const n = raw ?? CDC_DHDS_DEFAULT_MAX_PAGES;
  if (!Number.isFinite(n) || n < 1) return CDC_DHDS_DEFAULT_MAX_PAGES;
  return Math.min(Math.floor(n), CDC_DHDS_DEFAULT_MAX_PAGES);
}

/** Explicit host allowlist: the adapter never fetches anywhere else. */
function assertAllowedHost(raw: string): void {
  const url = new URL(raw);
  if (url.protocol !== "https:" || !CDC_DHDS_ALLOWED_HOSTS.includes(url.hostname)) {
    throw new Error(
      `CDC DHDS source host ${url.hostname} is not on the allowlist (${CDC_DHDS_ALLOWED_HOSTS.join(", ")})`
    );
  }
}

async function fetchSocrataRows(
  src: Extract<CdcDhdsSource, { kind: "socrata" }>
): Promise<{ rows: DhdsRow[]; sha: string; url: string }> {
  const base = resolveSocrataBase(src);
  const pageSize = src.pageSize ?? 50_000;
  const maxPages = resolveMaxPages(src.maxPages);
  const rows: DhdsRow[] = [];
  const hashes: string[] = [];
  for (let page = 0; page < maxPages; page++) {
    const href = cdcDhdsPageUrl(base, page, pageSize);
    assertAllowedHost(href);
    const dl = await safeFetchDataset(href, {
      ...src.fetchOptions,
      allowedHosts: CDC_DHDS_ALLOWED_HOSTS,
      headers: {
        Accept: "application/json",
        ...(src.appToken ? { "X-App-Token": src.appToken } : {}),
        ...src.fetchOptions?.headers,
      },
    });
    const batch = JSON.parse(dl.text) as unknown;
    if (!Array.isArray(batch)) throw new Error("CDC DHDS Socrata response was not a JSON array");
    hashes.push(dl.contentSha256);
    rows.push(...(batch as DhdsRow[]));
    if (batch.length < pageSize) break;
  }
  return { rows, sha: sha256Hex(hashes.join("")), url: base };
}

export function createCdcDhdsAdapter(options: CdcDhdsAdapterOptions): GeoAdapter {
  return {
    manifest: CDC_DHDS_MANIFEST,
    async load() {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseDhdsRows(source.rows, options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) },
        };
      }
      if (source.kind === "text") {
        const rows = parseDhdsText(source.text);
        const payload = parseDhdsRows(rows, options);
        return {
          ...payload,
          release: {
            ...payload.release,
            contentSha256: sha256Hex(source.text),
            sourceUrl: source.sourceUrl ?? null,
          },
        };
      }
      const { rows, sha, url } = await fetchSocrataRows(source);
      const payload = parseDhdsRows(rows, options);
      return { ...payload, release: { ...payload.release, contentSha256: sha, sourceUrl: url } };
    },
  };
}
