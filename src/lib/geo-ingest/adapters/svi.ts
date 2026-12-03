/**
 * CDC/ATSDR SVI 2022, U.S. county file (CSV, or JSON records / ArcGIS
 * `features[].attributes`). `-999` → NOT_REPORTED with a NULL value.
 */
import manifestJson from "../../../../datasets/svi-2022.json";
import { padCode, parseDelimitedRecords, resolveTextSource, type TextSource } from "../bulk";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { metricColumns, UnitSet } from "./common";

export const SVI_MANIFEST = parseGeoManifest(manifestJson, "datasets/svi-2022.json");

type Rec = Record<string, unknown>;

/** Parse CSV text or JSON (array of records, or `{ features: [{ attributes }] }`). */
export function parseSviRecords(text: string): Rec[] {
  const trimmed = text.replace(/^﻿/, "").trimStart();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const json = JSON.parse(trimmed) as unknown;
    if (Array.isArray(json)) return json as Rec[];
    const features = (json as { features?: Array<{ attributes?: Rec }> }).features;
    if (Array.isArray(features)) return features.map((f) => f.attributes ?? {});
    throw new Error("SVI JSON must be an array of records or have features[].attributes");
  }
  return parseDelimitedRecords(text);
}

function cell(rec: Rec, key: string): string | number | null {
  const v = rec[key];
  if (v === undefined || v === null) return null;
  return typeof v === "number" ? v : String(v);
}

export function parseSviCounties(records: readonly Rec[]): GeoAdapterPayload {
  const columns = metricColumns(SVI_MANIFEST);
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  let dropped = 0;
  for (const rec of records) {
    const rawFips = cell(rec, "FIPS");
    if (rawFips === null || !/^\d{4,5}$/.test(String(rawFips).trim())) {
      dropped++;
      continue;
    }
    const fips = padCode(String(rawFips), 5);
    const name = (cell(rec, "LOCATION") ?? cell(rec, "COUNTY")) as string | null;
    const id = units.addCounty(fips, name === null ? null : String(name));
    for (const { code, column } of columns) {
      const { value, suppression } = mapSentinel(cell(rec, column));
      observations.push({
        metricCode: code,
        geoUnitId: id,
        value,
        suppression,
        periodStart: 2018,
        periodEnd: 2022,
        footnote: "ACS 2018-2022 5-year estimates",
      });
    }
  }
  return { units: units.list(), observations, dropped };
}

export function createSviAdapter(options: { source: TextSource }): GeoAdapter {
  return {
    manifest: SVI_MANIFEST,
    async load() {
      const { text, contentSha256, sourceUrl } = await resolveTextSource(options.source);
      const payload = parseSviCounties(parseSviRecords(text));
      return { ...payload, release: { contentSha256, sourceUrl } };
    },
  };
}
