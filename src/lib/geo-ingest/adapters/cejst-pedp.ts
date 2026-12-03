/**
 * CEJST v2.0 from the Public Environmental Data Partners community mirror.
 *
 * The federal CEJST site was taken down on January 22, 2025; the manifest
 * marks this dataset `isCommunityMirror` with a frozen date and provenance
 * note so the UI shows a "community mirror" badge.
 *
 * Source rows are 2010 census tracts (`TRACT:<geoid>@2010`). With the Census
 * 2020↔2010 tract relationship file, the adapter also emits weighted
 * `GeoCrosswalk` rows (2010 → 2020, weight = share of the 2010 tract's land
 * in the 2020 tract) and a derived 2020-tract metric
 * `cejst_disadvantaged_area_share`.
 */
import manifestJson from "../../../../datasets/cejst-pedp.json";
import { field, resolveRecordSource, type RecordSource, type SourceRecord } from "../arcgis";
import { parseGeoManifest } from "../manifest";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoCrosswalkInput,
  GeoObservationInput,
  GeoUnitInput,
} from "../types";
import { numOrNull } from "./common";
import { normalizeTractGeoid, tractUnit } from "./eji";

export const CEJST_MANIFEST = parseGeoManifest(manifestJson, "datasets/cejst-pedp.json");

export const CEJST_TRACT_COLUMN = "Census tract 2010 ID";
export const CEJST_CROSSWALK_RELATIONSHIP = "tract2010_to_tract2020";

/** Columns of the Census `tab20_tract20_tract10_natl.txt` relationship file. */
export interface TractRelColumns {
  tract20: string;
  tract10: string;
  areaPart: string;
  areaTract10: string;
  areaTract20: string;
}

export const DEFAULT_TRACT_REL_COLUMNS: TractRelColumns = {
  tract20: "GEOID_TRACT_20",
  tract10: "GEOID_TRACT_10",
  areaPart: "AREALAND_PART",
  areaTract10: "AREALAND_TRACT_10",
  areaTract20: "AREALAND_TRACT_20",
};

function parseFlag(raw: string | number | null): number | null {
  if (raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "true" || s === "1" || s === "yes") return 1;
  if (s === "false" || s === "0" || s === "no") return 0;
  return null;
}

interface TractRow {
  geoid: string;
  disadvantaged: number | null;
}

export function parseCejstTracts(
  records: readonly SourceRecord[],
  crosswalkRecords: readonly SourceRecord[] | null = null,
  relColumns: TractRelColumns = DEFAULT_TRACT_REL_COLUMNS
): GeoAdapterPayload {
  const units = new Map<string, GeoUnitInput>();
  const observations: GeoObservationInput[] = [];
  const rows = new Map<string, TractRow>();
  let dropped = 0;
  const thresholdsColumn =
    CEJST_MANIFEST.metrics.find((m) => m.code === "cejst_thresholds_exceeded")?.sourceColumn ?? "";
  const flagColumn = CEJST_MANIFEST.metrics.find((m) => m.code === "cejst_disadvantaged")?.sourceColumn ?? "";

  for (const rec of records) {
    const geoid = normalizeTractGeoid(field(rec, CEJST_TRACT_COLUMN) ?? field(rec, "GEOID10"));
    if (!geoid || rows.has(geoid)) {
      dropped++;
      continue;
    }
    const unit = tractUnit(geoid, "2010");
    units.set(unit.id, unit);
    const flag = parseFlag(field(rec, flagColumn));
    const thresholds = numOrNull(field(rec, thresholdsColumn));
    rows.set(geoid, { geoid, disadvantaged: flag });
    observations.push({
      metricCode: "cejst_disadvantaged",
      geoUnitId: unit.id,
      value: flag,
      suppression: flag === null ? "NOT_REPORTED" : "NONE",
    });
    observations.push({
      metricCode: "cejst_thresholds_exceeded",
      geoUnitId: unit.id,
      value: thresholds,
      suppression: thresholds === null ? "NOT_REPORTED" : "NONE",
    });
  }

  const crosswalks: GeoCrosswalkInput[] = [];
  const warnings: string[] = [];
  if (crosswalkRecords) {
    // 2020 tract → accumulated land area by disadvantaged status of its 2010 parts.
    const acc = new Map<string, { area20: number; dis: number; known: number }>();
    let skipped = 0;
    for (const rec of crosswalkRecords) {
      const g10 = normalizeTractGeoid(field(rec, relColumns.tract10));
      const g20 = normalizeTractGeoid(field(rec, relColumns.tract20));
      const part = numOrNull(field(rec, relColumns.areaPart));
      const area10 = numOrNull(field(rec, relColumns.areaTract10));
      const area20 = numOrNull(field(rec, relColumns.areaTract20));
      if (!g10 || !g20 || part === null || part < 0) {
        skipped++;
        continue;
      }
      const src = rows.get(g10);
      if (!src) continue; // relationship rows for tracts outside this extract
      if (area10 !== null && area10 > 0 && part > 0) {
        crosswalks.push({
          fromGeoUnitId: tractUnit(g10, "2010").id,
          toGeoUnitId: tractUnit(g20, "2020").id,
          relationship: CEJST_CROSSWALK_RELATIONSHIP,
          weight: Math.min(1, part / area10),
          vintage: "2020",
        });
      }
      if (area20 === null || area20 <= 0) continue; // water-only 2020 tract
      const a = acc.get(g20) ?? { area20, dis: 0, known: 0 };
      if (src.disadvantaged !== null) {
        a.known += part;
        a.dis += part * src.disadvantaged;
      }
      acc.set(g20, a);
    }
    for (const [g20, a] of [...acc.entries()].sort()) {
      const unit = tractUnit(g20, "2020");
      if (!units.has(unit.id)) units.set(unit.id, unit);
      // Every part of the 2020 tract must come from a 2010 tract with a known flag.
      const complete = a.known >= a.area20 * 0.999;
      observations.push({
        metricCode: "cejst_disadvantaged_area_share",
        geoUnitId: unit.id,
        value: complete ? Math.min(1, a.dis / a.area20) : null,
        suppression: complete ? "NONE" : "NOT_REPORTED",
        footnote: "Land-area-weighted from CEJST v2.0 2010 tracts via the Census 2020-2010 tract relationship file",
      });
    }
    if (skipped > 0) warnings.push(`${skipped} tract relationship rows were unparseable`);
  }
  return { units: [...units.values()], observations, crosswalks, dropped, warnings };
}

export function createCejstPedpAdapter(options: {
  source: RecordSource;
  /** Census tab20_tract20_tract10 relationship file (pipe-delimited) or records. */
  tractCrosswalk?: RecordSource;
  crosswalkColumns?: Partial<TractRelColumns>;
  /** Hosts the mirror download may come from (PEDP hosts are not in the default allowlist). */
  allowedHosts?: readonly string[];
}): GeoAdapter {
  const allowedHosts = options.allowedHosts ?? ["screening-tools.com", "*.screening-tools.com"];
  return {
    manifest: CEJST_MANIFEST,
    async load() {
      const { records, contentSha256, sourceUrl } = await resolveRecordSource(options.source, { allowedHosts });
      if (records.length === 0) throw new Error("CEJST mirror source contained no records");
      const xw = options.tractCrosswalk
        ? (
            await resolveRecordSource(options.tractCrosswalk, {
              allowedHosts: ["www2.census.gov"],
              delimiter: "|",
            })
          ).records
        : null;
      return {
        ...parseCejstTracts(records, xw, { ...DEFAULT_TRACT_REL_COLUMNS, ...options.crosswalkColumns }),
        release: { contentSha256, sourceUrl },
      };
    },
  };
}
