/**
 * County Health Rankings 2025 analytic CSV. The file has two header rows:
 * human-readable labels, then variable names (statecode, countycode,
 * fipscode, state, county, vNNN_rawvalue, vNNN_numerator, vNNN_denominator,
 * vNNN_cilow, vNNN_cihigh). `countycode` "000" is a state row; fipscode
 * "00000" is the national row.
 *
 * redistributable=false until the license is verified.
 */
import manifestJson from "../../../../datasets/chr-2025.json";
import { padCode, parseDelimitedRecords, resolveTextSource, type TextSource } from "../bulk";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { lookupState, metricColumns, numOrNull, UnitSet } from "./common";

export const CHR_MANIFEST = parseGeoManifest(manifestJson, "datasets/chr-2025.json");

export interface ChrParseOptions {
  /** Header rows before the variable-name row (default 1). */
  labelRows?: number;
}

export function parseChrAnalytic(text: string, options: ChrParseOptions = {}): GeoAdapterPayload {
  const records = parseDelimitedRecords(text, { skipRows: options.labelRows ?? 1 });
  const columns = metricColumns(CHR_MANIFEST);
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  let dropped = 0;

  for (const rec of records) {
    const rawFips = (rec.fipscode ?? "").trim();
    if (!/^\d{4,5}$/.test(rawFips)) {
      dropped++;
      continue;
    }
    const fips = padCode(rawFips, 5);
    let unitId: string;
    if (fips === "00000") {
      unitId = units.add({ id: "US", scale: "COUNTRY", code: "US", name: "United States" });
    } else if (fips.endsWith("000")) {
      const state = lookupState(fips.slice(0, 2));
      if (!state) {
        dropped++;
        continue;
      }
      unitId = units.addState(state);
    } else {
      unitId = units.addCounty(fips, rec.county ?? null);
    }

    for (const { code, column } of columns) {
      const { value, suppression } = mapSentinel(rec[`${column}_rawvalue`]);
      observations.push({
        metricCode: code,
        geoUnitId: unitId,
        value,
        suppression,
        numerator: numOrNull(rec[`${column}_numerator`]),
        denominator: numOrNull(rec[`${column}_denominator`]),
        ciLow: numOrNull(rec[`${column}_cilow`]),
        ciHigh: numOrNull(rec[`${column}_cihigh`]),
      });
    }
  }
  return { units: units.list(), observations, dropped };
}

export function createChrAdapter(options: { source: TextSource } & ChrParseOptions): GeoAdapter {
  return {
    manifest: CHR_MANIFEST,
    async load() {
      const { text, contentSha256, sourceUrl } = await resolveTextSource(options.source);
      const payload = parseChrAnalytic(text, options);
      return { ...payload, release: { contentSha256, sourceUrl } };
    },
  };
}
