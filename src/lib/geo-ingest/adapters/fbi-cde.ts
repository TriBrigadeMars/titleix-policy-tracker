/**
 * FBI Crime Data Explorer (NIBRS) — reported sex offenses and intimate-partner
 * aggravated assaults with agency population coverage.
 *
 * Every metric is REPORTED_INCIDENT (higherIsWorse null, blocked from
 * rankings). The pipeline suppresses any observation whose coverage is below
 * the configured floor (default 0.8) as LOW_COVERAGE with a NULL value.
 *
 * The adapter does not hard-code CDE endpoint paths: callers pass a URL and
 * a `mapResponse` that turns the JSON body into `CdeRecord`s.
 */
import manifestJson from "../../../../datasets/fbi-cde.json";
import { padCode, safeFetchDataset, sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { SafeFetchOptions } from "@/lib/net/safe-fetch";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { lookupState, numOrNull, UnitSet } from "./common";

export const FBI_CDE_MANIFEST = parseGeoManifest(manifestJson, "datasets/fbi-cde.json");

export interface CdeRecord {
  /** State FIPS/USPS/name — or `countyFips` for county rows. */
  state?: string | null;
  countyFips?: string | null;
  countyName?: string | null;
  /** Metric sourceColumn (e.g. "rape") or metric code. */
  offense: string;
  year: number;
  count: number | string | null;
  /** 0–1 share of population covered by NIBRS-reporting agencies. */
  coverage?: number | null;
  populationCovered?: number | null;
  totalPopulation?: number | null;
}

export function parseCdeRecords(records: readonly CdeRecord[]): GeoAdapterPayload {
  const byKey = new Map<string, string>();
  for (const m of FBI_CDE_MANIFEST.metrics) {
    byKey.set(m.code, m.code);
    if (m.sourceColumn) byKey.set(m.sourceColumn.toLowerCase(), m.code);
  }
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const warnings: string[] = [];
  let dropped = 0;

  for (const r of records) {
    const metricCode = byKey.get(String(r.offense).trim().toLowerCase());
    let unitId: string | null = null;
    if (r.countyFips && /^\d{4,5}$/.test(String(r.countyFips).trim())) {
      unitId = units.addCounty(padCode(String(r.countyFips), 5), r.countyName ?? null);
    } else {
      const state = lookupState(r.state ?? null);
      if (state) unitId = units.addState(state);
    }
    if (!metricCode || !unitId || !Number.isInteger(r.year)) {
      dropped++;
      continue;
    }

    let coverage = numOrNull(r.coverage ?? null);
    if (coverage === null) {
      const covered = numOrNull(r.populationCovered ?? null);
      const total = numOrNull(r.totalPopulation ?? null);
      if (covered !== null && total !== null && total > 0) coverage = covered / total;
    }
    if (coverage !== null && (coverage < 0 || coverage > 1)) {
      warnings.push(`coverage ${coverage} for ${unitId} clamped to [0, 1]`);
      coverage = Math.min(1, Math.max(0, coverage));
    }

    const value = numOrNull(r.count);
    observations.push({
      metricCode,
      geoUnitId: unitId,
      value,
      suppression: value === null ? "NOT_REPORTED" : "NONE",
      coverage,
      periodStart: r.year,
      periodEnd: r.year,
      footnote: coverage === null ? "NIBRS population coverage unknown" : null,
    });
  }
  return { units: units.list(), observations, dropped, warnings };
}

export type CdeSource =
  | { kind: "records"; records: readonly CdeRecord[] }
  | {
      kind: "api";
      urls: readonly string[];
      mapResponse: (json: unknown, url: string) => CdeRecord[];
      /** api.data.gov key; sent as the X-Api-Key header. */
      apiKey?: string;
      fetchOptions?: SafeFetchOptions;
    };

export function createFbiCdeAdapter(options: { source: CdeSource }): GeoAdapter {
  return {
    manifest: FBI_CDE_MANIFEST,
    async load() {
      const src = options.source;
      if (src.kind === "records") {
        return {
          ...parseCdeRecords(src.records),
          release: { contentSha256: sha256Hex(JSON.stringify(src.records)) },
        };
      }
      const apiKey = src.apiKey ?? process.env.DATA_GOV_API_KEY;
      if (!apiKey) throw new Error("FBI CDE requires DATA_GOV_API_KEY");
      const records: CdeRecord[] = [];
      const hashes: string[] = [];
      for (const url of src.urls) {
        const dl = await safeFetchDataset(url, {
          ...src.fetchOptions,
          headers: { Accept: "application/json", "X-Api-Key": apiKey, ...src.fetchOptions?.headers },
        });
        hashes.push(dl.contentSha256);
        records.push(...src.mapResponse(JSON.parse(dl.text) as unknown, url));
      }
      const years = records.map((r) => r.year).filter(Number.isInteger);
      const latest = years.length ? String(Math.max(...years)) : undefined;
      return {
        ...parseCdeRecords(records),
        release: {
          label: latest,
          vintage: latest,
          contentSha256: sha256Hex(hashes.join("")),
        },
      };
    },
  };
}
