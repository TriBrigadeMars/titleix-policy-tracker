/**
 * HRSA Health Professional Shortage Areas — primary care and mental health.
 *
 * Emits one `HPSA:<id>` unit per designated HPSA (score), `overlaps`
 * crosswalks HPSA → county, and county roll-ups (max score per discipline,
 * designation count). Only `Designated` / `Proposed For Withdrawal` rows
 * count; dental HPSAs are ignored.
 *
 * Ethics: no coordinates are read or stored. Confidential DV shelters and
 * survivor services are never geocoded; HPSAs are an access *proxy* for
 * SANE / forensic-exam deserts at county and HPSA level only.
 */
import manifestJson from "../../../../datasets/hrsa-hpsa.json";
import { padCode } from "../bulk";
import { field, resolveRecordSource, type RecordSource, type SourceRecord } from "../arcgis";
import { parseGeoManifest } from "../manifest";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoCrosswalkInput,
  GeoObservationInput,
  GeoUnitInput,
} from "../types";
import { geoUnitId, lookupState, numOrNull } from "./common";

export const HRSA_HPSA_MANIFEST = parseGeoManifest(manifestJson, "datasets/hrsa-hpsa.json");

export const HRSA_HOSTS: readonly string[] = ["data.hrsa.gov", "gisportal.hrsa.gov", "*.arcgis.com"];

/** Column names in the HRSA HPSA detail download (override for ArcGIS layers). */
export interface HpsaColumns {
  id: string;
  name: string;
  discipline: string;
  status: string;
  score: string;
  countyFips: string;
}

export const DEFAULT_HPSA_COLUMNS: HpsaColumns = {
  id: "HPSA ID",
  name: "HPSA Name",
  discipline: "HPSA Discipline Class",
  status: "HPSA Status",
  score: "HPSA Score",
  countyFips: "Common State County FIPS Code",
};

const ACTIVE_STATUS = new Set(["designated", "proposed for withdrawal"]);

type Discipline = "pc" | "mh";

function discipline(raw: string | number | null): Discipline | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s.startsWith("primary")) return "pc";
  if (s.startsWith("mental")) return "mh";
  return null;
}

export function parseHpsaRecords(
  records: readonly SourceRecord[],
  columns: HpsaColumns = DEFAULT_HPSA_COLUMNS
): GeoAdapterPayload {
  interface Hpsa {
    unit: GeoUnitInput;
    score: number | null;
    discipline: Discipline;
    counties: Set<string>;
  }
  const hpsas = new Map<string, Hpsa>();
  let dropped = 0;
  for (const rec of records) {
    const status = String(field(rec, columns.status) ?? "").trim().toLowerCase();
    const disc = discipline(field(rec, columns.discipline));
    const id = String(field(rec, columns.id) ?? "").trim();
    const fipsRaw = String(field(rec, columns.countyFips) ?? "").trim();
    if (!ACTIVE_STATUS.has(status) || !disc || !/^[A-Za-z0-9]{1,20}$/.test(id)) {
      dropped++;
      continue;
    }
    const county = /^\d{4,5}$/.test(fipsRaw) ? padCode(fipsRaw, 5) : null;
    if (county && !lookupState(county.slice(0, 2))) {
      dropped++;
      continue;
    }
    const score = numOrNull(field(rec, columns.score));
    const unitId = geoUnitId("HPSA", id);
    let h = hpsas.get(unitId);
    if (!h) {
      const name = field(rec, columns.name);
      h = {
        unit: {
          id: unitId,
          scale: "HPSA",
          code: id,
          name: name === null ? `HPSA ${id}` : String(name).trim() || `HPSA ${id}`,
          stateCode: county ? county.slice(0, 2) : null,
          lat: null,
          lon: null,
          metadata: { discipline: disc === "pc" ? "Primary Care" : "Mental Health" },
        },
        score,
        discipline: disc,
        counties: new Set(),
      };
      hpsas.set(unitId, h);
    } else if (score !== null && (h.score === null || score > h.score)) {
      h.score = score;
    }
    if (county) h.counties.add(county);
  }

  const units: GeoUnitInput[] = [];
  const observations: GeoObservationInput[] = [];
  const crosswalks: GeoCrosswalkInput[] = [];
  const countyAgg = new Map<string, { pc: number | null; mh: number | null; n: number }>();
  for (const h of hpsas.values()) {
    const counties = [...h.counties].sort();
    // A multi-county HPSA has no single parent; crosswalks carry the overlap.
    units.push({ ...h.unit, parentId: counties.length === 1 ? geoUnitId("COUNTY", counties[0]) : null });
    observations.push({
      metricCode: "hpsa_score",
      geoUnitId: h.unit.id,
      value: h.score,
      suppression: h.score === null ? "NOT_REPORTED" : "NONE",
    });
    for (const c of counties) {
      crosswalks.push({ fromGeoUnitId: h.unit.id, toGeoUnitId: geoUnitId("COUNTY", c), relationship: "overlaps" });
      const agg = countyAgg.get(c) ?? { pc: null, mh: null, n: 0 };
      agg.n++;
      if (h.score !== null) {
        const prev = agg[h.discipline];
        agg[h.discipline] = prev === null ? h.score : Math.max(prev, h.score);
      }
      countyAgg.set(c, agg);
    }
  }
  for (const [c, agg] of [...countyAgg.entries()].sort()) {
    const id = geoUnitId("COUNTY", c);
    observations.push({ metricCode: "hpsa_designation_count", geoUnitId: id, value: agg.n, suppression: "NONE" });
    if (agg.pc !== null) observations.push({ metricCode: "pc_hpsa_max_score", geoUnitId: id, value: agg.pc, suppression: "NONE" });
    if (agg.mh !== null) observations.push({ metricCode: "mh_hpsa_max_score", geoUnitId: id, value: agg.mh, suppression: "NONE" });
  }
  const warnings =
    countyAgg.size > 0
      ? ["county roll-ups reference existing COUNTY units; load a county dataset (e.g. svi-2022) first"]
      : [];
  return { units, observations, crosswalks, dropped, warnings };
}

export function createHrsaHpsaAdapter(options: { source: RecordSource; columns?: Partial<HpsaColumns> }): GeoAdapter {
  const columns = { ...DEFAULT_HPSA_COLUMNS, ...options.columns };
  return {
    manifest: HRSA_HPSA_MANIFEST,
    async load() {
      const { records, contentSha256, sourceUrl } = await resolveRecordSource(options.source, {
        allowedHosts: HRSA_HOSTS,
      });
      if (records.length === 0) throw new Error("HRSA HPSA source contained no records");
      return { ...parseHpsaRecords(records, columns), release: { contentSha256, sourceUrl } };
    },
  };
}
