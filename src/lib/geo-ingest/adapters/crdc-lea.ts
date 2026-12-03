/**
 * ED OCR Civil Rights Data Collection 2021–22, summed from school rows to the
 * school district (LEA). Ships Title IX, Title VI and ADA/§504 metrics: the
 * three harassment-allegation counts plus §504 enrollment, §504 harassment and
 * §504 suspension counts. School-level rows stay hosted-only; LEA and state
 * aggregates are what ship to desktop.
 *
 * Negative CRDC values are reserve codes, never counts. Codes listed in
 * `notApplicableCodes` are skipped; any other negative code makes the
 * district total SUPPRESSED (NULL), because the sum would be incomplete.
 */
import manifestJson from "../../../../datasets/crdc-lea.json";
import { padCode, parseDelimitedRecords, resolveTextSource, type TextSource } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { geoUnitId, lookupState, metricColumns, numOrNull, UnitSet } from "./common";

export const CRDC_MANIFEST = parseGeoManifest(manifestJson, "datasets/crdc-lea.json");

export interface CrdcParseOptions {
  /** Reserve codes meaning "not applicable" (skipped). Default [-9]. */
  notApplicableCodes?: readonly number[];
}

interface LeaAgg {
  name: string;
  stateAbbr: string;
  schools: number;
  sums: Map<string, number | null>;
  reserved: Map<string, number>;
}

export function parseCrdcToLea(text: string, options: CrdcParseOptions = {}): GeoAdapterPayload {
  const notApplicable = new Set(options.notApplicableCodes ?? [-9]);
  const columns = metricColumns(CRDC_MANIFEST);
  const leas = new Map<string, LeaAgg>();
  let dropped = 0;

  for (const rec of parseDelimitedRecords(text)) {
    const raw = (rec.LEAID ?? "").trim();
    if (!/^\d{6,7}$/.test(raw)) {
      dropped++;
      continue;
    }
    const leaid = padCode(raw, 7);
    const agg: LeaAgg = leas.get(leaid) ?? {
      name: (rec.LEA_NAME ?? "").trim() || `District ${leaid}`,
      stateAbbr: (rec.LEA_STATE ?? "").trim(),
      schools: 0,
      sums: new Map(),
      reserved: new Map(),
    };
    agg.schools++;
    for (const { code, column } of columns) {
      const n = numOrNull(rec[column]);
      if (n === null || notApplicable.has(n)) continue;
      if (n < 0) {
        agg.reserved.set(code, (agg.reserved.get(code) ?? 0) + 1);
        continue;
      }
      agg.sums.set(code, (agg.sums.get(code) ?? 0) + n);
    }
    leas.set(leaid, agg);
  }

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  for (const [leaid, agg] of leas) {
    const state = lookupState(agg.stateAbbr) ?? lookupState(leaid.slice(0, 2));
    const parentId = state ? units.addState(state) : null;
    const id = units.add({
      id: geoUnitId("LEA", leaid),
      scale: "LEA",
      code: leaid,
      name: agg.name,
      stateCode: state?.fips ?? leaid.slice(0, 2),
      parentId,
    });
    for (const { code } of columns) {
      const reserved = agg.reserved.get(code) ?? 0;
      const sum = agg.sums.get(code) ?? null;
      if (reserved > 0) {
        observations.push({
          metricCode: code,
          geoUnitId: id,
          value: null,
          suppression: "SUPPRESSED",
          periodStart: 2021,
          periodEnd: 2022,
          footnote: `${reserved} of ${agg.schools} schools reported a reserve code`,
        });
      } else {
        observations.push({
          metricCode: code,
          geoUnitId: id,
          value: sum,
          suppression: sum === null ? "NOT_REPORTED" : "NONE",
          periodStart: 2021,
          periodEnd: 2022,
          footnote: null,
        });
      }
    }
  }
  return { units: units.list(), observations, dropped };
}

export function createCrdcLeaAdapter(options: { source: TextSource } & CrdcParseOptions): GeoAdapter {
  return {
    manifest: CRDC_MANIFEST,
    async load() {
      const { text, contentSha256, sourceUrl } = await resolveTextSource(options.source);
      const payload = parseCrdcToLea(text, options);
      return { ...payload, release: { contentSha256, sourceUrl } };
    },
  };
}
