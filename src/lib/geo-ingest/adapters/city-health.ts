/**
 * City Health Dashboard — city (Census place) and census-tract estimates.
 *
 * NOT redistributable: the manifest sets `redistributable: false` so desktop
 * packs never bundle it. API access uses the operator's own
 * `CITY_HEALTH_DASHBOARD_TOKEN` (option or env). The token is sent as a
 * query parameter and is stripped from every recorded URL and error message.
 *
 * Input is the Dashboard's long format: one row per geography × metric
 * (`metric_name`, `est`, `lci`, `uci`, `geo_level`, `stpl_fips` /
 * `stcotr_fips`, …). Column names are configurable.
 */
import manifestJson from "../../../../datasets/city-health-dashboard.json";
import { padCode, safeFetchDataset, sha256Hex } from "../bulk";
import { field, parseRecordText, resolveRecordSource, type RecordSource, type SourceRecord } from "../arcgis";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { geoUnitId, lookupState, numOrNull, UnitSet } from "./common";
import { normalizeTractGeoid, tractUnit } from "./eji";

export const CITY_HEALTH_MANIFEST = parseGeoManifest(manifestJson, "datasets/city-health-dashboard.json");

export const CITY_HEALTH_TOKEN_ENV = "CITY_HEALTH_DASHBOARD_TOKEN";
export const CITY_HEALTH_HOSTS: readonly string[] = ["cityhealthdashboard.com", "www.cityhealthdashboard.com"];

export interface CityHealthColumns {
  metric: string;
  estimate: string;
  ciLow: string;
  ciHigh: string;
  geoLevel: string;
  placeFips: string;
  tractFips: string;
  cityName: string;
  group: string;
  year: string;
}

export const DEFAULT_CITY_HEALTH_COLUMNS: CityHealthColumns = {
  metric: "metric_name",
  estimate: "est",
  ciLow: "lci",
  ciHigh: "uci",
  geoLevel: "geo_level",
  placeFips: "stpl_fips",
  tractFips: "stcotr_fips",
  cityName: "city_name",
  group: "group_name",
  year: "data_yr_type",
};

function parsePeriod(raw: string | number | null): { periodStart: number | null; periodEnd: number | null } {
  const years = String(raw ?? "").match(/\b(19|20)\d{2}\b/g)?.map(Number) ?? [];
  if (years.length === 0) return { periodStart: null, periodEnd: null };
  return { periodStart: Math.min(...years), periodEnd: Math.max(...years) };
}

export function parseCityHealthRecords(
  records: readonly SourceRecord[],
  columns: CityHealthColumns = DEFAULT_CITY_HEALTH_COLUMNS
): GeoAdapterPayload {
  const byName = new Map<string, string>();
  for (const m of CITY_HEALTH_MANIFEST.metrics) {
    byName.set(m.code, m.code);
    if (m.sourceColumn) byName.set(m.sourceColumn.toLowerCase(), m.code);
  }
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const rec of records) {
    const metricCode = byName.get(String(field(rec, columns.metric) ?? "").trim().toLowerCase());
    const group = String(field(rec, columns.group) ?? "").trim();
    if (!metricCode || (group !== "" && !/^total/i.test(group))) {
      dropped++;
      continue;
    }
    const level = String(field(rec, columns.geoLevel) ?? "").trim().toLowerCase();
    let unitId: string | null = null;
    if (level === "tract") {
      const geoid = normalizeTractGeoid(field(rec, columns.tractFips));
      if (geoid) unitId = units.add(tractUnit(geoid));
    } else if (level === "city" || level === "place" || level === "") {
      const raw = String(field(rec, columns.placeFips) ?? "").trim();
      if (/^\d{6,7}$/.test(raw)) {
        const code = padCode(raw, 7);
        const state = lookupState(code.slice(0, 2));
        if (state) {
          units.addState(state);
          const name = field(rec, columns.cityName);
          unitId = units.add({
            id: geoUnitId("PLACE", code),
            scale: "PLACE",
            code,
            name: name === null ? `Place ${code}` : `${String(name).trim()}, ${state.abbr}`,
            stateCode: state.fips,
            parentId: geoUnitId("STATE", state.fips),
            vintage: "2020",
          });
        }
      }
    }
    if (!unitId) {
      dropped++;
      continue;
    }
    const key = `${metricCode}\u0000${unitId}`;
    if (seen.has(key)) {
      dropped++;
      continue;
    }
    seen.add(key);
    const { value, suppression } = mapSentinel(field(rec, columns.estimate));
    observations.push({
      metricCode,
      geoUnitId: unitId,
      value,
      suppression,
      ciLow: numOrNull(field(rec, columns.ciLow)),
      ciHigh: numOrNull(field(rec, columns.ciHigh)),
      ...parsePeriod(field(rec, columns.year)),
    });
  }
  return { units: units.list(), observations, dropped };
}

export type CityHealthSource =
  | RecordSource
  | {
      kind: "api";
      /** Dashboard API URL without the token. */
      url: string;
      /** Defaults to `process.env.CITY_HEALTH_DASHBOARD_TOKEN`. */
      token?: string;
      /** Query parameter carrying the token; default `token`. */
      tokenParam?: string;
      fetchOptions?: SafeFetchOptions;
    };

/** Remove a secret from text (URLs, error messages). */
function redact(text: string, secret: string): string {
  if (!secret) return text;
  return text
    .split(secret).join("[REDACTED]")
    .split(encodeURIComponent(secret)).join("[REDACTED]");
}

export function createCityHealthAdapter(options: {
  source: CityHealthSource;
  columns?: Partial<CityHealthColumns>;
}): GeoAdapter {
  const columns = { ...DEFAULT_CITY_HEALTH_COLUMNS, ...options.columns };
  return {
    manifest: CITY_HEALTH_MANIFEST,
    async load() {
      const source = options.source;
      if (source.kind !== "api") {
        const { records, contentSha256, sourceUrl } = await resolveRecordSource(source, {
          allowedHosts: CITY_HEALTH_HOSTS,
        });
        if (records.length === 0) throw new Error("City Health Dashboard source contained no records");
        return { ...parseCityHealthRecords(records, columns), release: { contentSha256, sourceUrl } };
      }
      const token = (source.token ?? process.env[CITY_HEALTH_TOKEN_ENV] ?? "").trim();
      if (!token) {
        throw new Error(`City Health Dashboard API requires a per-user token (${CITY_HEALTH_TOKEN_ENV})`);
      }
      const clean = new URL(source.url);
      const param = source.tokenParam ?? "token";
      clean.searchParams.delete(param);
      const withToken = new URL(clean.href);
      withToken.searchParams.set(param, token);
      try {
        const dl = await safeFetchDataset(withToken.href, {
          ...source.fetchOptions,
          allowedHosts: source.fetchOptions?.allowedHosts ?? CITY_HEALTH_HOSTS,
        });
        const text = dl.text;
        const json = JSON.parse(text) as unknown;
        // The API wraps rows in `{ rows: [...] }` or `{ data: [...] }`; exports
        // are arrays. A present-but-non-array `rows`/`data` value must fail as
        // an adapter error, never a `TypeError` deep in the parser.
        const rows: SourceRecord[] | null = Array.isArray(json)
          ? (json as SourceRecord[])
          : (Array.isArray((json as { rows?: unknown }).rows)
              ? (json as { rows: SourceRecord[] }).rows
              : Array.isArray((json as { data?: unknown }).data)
                ? (json as { data: SourceRecord[] }).data
                : null);
        const parsed = rows ?? parseRecordText(text);
        if (parsed.length === 0) {
          throw new Error("City Health Dashboard API returned no records");
        }
        return {
          ...parseCityHealthRecords(parsed, columns),
          release: { contentSha256: sha256Hex(text), sourceUrl: redact(clean.href, token) },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes(token) && !msg.includes(encodeURIComponent(token))) {
          if (err instanceof Error) throw err;
          throw new Error(msg);
        }
        throw new Error(`City Health Dashboard request failed: ${redact(msg, token)}`);
      }
    },
  };
}
