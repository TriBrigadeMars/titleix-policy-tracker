/**
 * CDC/ATSDR Environmental Justice Index 2024 — census tracts (2020 vintage).
 *
 * Reads the tract CSV / JSON export or the CDC ArcGIS service (attributes
 * only, via the FeatureServer pager). `-999` → NOT_REPORTED with NULL value.
 * Parent counties are referenced by id, never created here (placeholder
 * names would overwrite real county names); load a county dataset first.
 */
import manifestJson from "../../../../datasets/eji-2024.json";
import { padCode } from "../bulk";
import { field, resolveRecordSource, type RecordSource, type SourceRecord } from "../arcgis";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput, GeoUnitInput } from "../types";
import { geoUnitId, lookupState, metricColumns } from "./common";

export const EJI_MANIFEST = parseGeoManifest(manifestJson, "datasets/eji-2024.json");

/** Hosts the EJI ArcGIS service may be read from unless the caller overrides. */
export const EJI_ARCGIS_HOSTS: readonly string[] = ["onemap.cdc.gov", "*.arcgis.com"];

/** Normalize an 11-digit tract GEOID (10-digit spreadsheet-mangled input is padded). */
export function normalizeTractGeoid(raw: string | number | null): string | null {
  if (raw === null) return null;
  const s = String(raw).trim().replace(/^1400000US/, "");
  if (!/^\d{10,11}$/.test(s)) return null;
  const g = padCode(s, 11);
  return lookupState(g.slice(0, 2)) ? g : null;
}

/** Canonical tract unit. 2020 tracts use `TRACT:<geoid>`; other vintages `TRACT:<geoid>@<vintage>`. */
export function tractUnit(geoid: string, vintage = "2020", name?: string | null): GeoUnitInput {
  const id = vintage === "2020" ? geoUnitId("TRACT", geoid) : `${geoUnitId("TRACT", geoid)}@${vintage}`;
  return {
    id,
    scale: "TRACT",
    code: geoid,
    name: name?.trim() || `Census Tract ${geoid}`,
    stateCode: geoid.slice(0, 2),
    parentId: geoUnitId("COUNTY", geoid.slice(0, 5)),
    vintage,
  };
}

export function parseEjiTracts(records: readonly SourceRecord[]): GeoAdapterPayload {
  const columns = metricColumns(EJI_MANIFEST);
  const units = new Map<string, GeoUnitInput>();
  const observations: GeoObservationInput[] = [];
  let dropped = 0;
  for (const rec of records) {
    const geoid = normalizeTractGeoid(field(rec, "GEOID") ?? field(rec, "GEOID20") ?? field(rec, "FIPS"));
    if (!geoid) {
      dropped++;
      continue;
    }
    const loc = field(rec, "LOCATION");
    const unit = tractUnit(geoid, "2020", loc === null ? null : String(loc));
    if (units.has(unit.id)) {
      dropped++;
      continue;
    }
    units.set(unit.id, unit);
    for (const { code, column } of columns) {
      const { value, suppression } = mapSentinel(field(rec, column));
      observations.push({ metricCode: code, geoUnitId: unit.id, value, suppression });
    }
  }
  return { units: [...units.values()], observations, dropped };
}

export function createEjiAdapter(options: { source: RecordSource }): GeoAdapter {
  return {
    manifest: EJI_MANIFEST,
    async load() {
      const { records, contentSha256, sourceUrl } = await resolveRecordSource(options.source, {
        allowedHosts: EJI_ARCGIS_HOSTS,
      });
      if (records.length === 0) throw new Error("EJI source contained no records");
      return { ...parseEjiTracts(records), release: { contentSha256, sourceUrl } };
    },
  };
}
