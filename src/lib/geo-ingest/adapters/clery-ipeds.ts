/**
 * ED Campus Safety and Security (Clery) on-campus crime file joined to IPEDS
 * HD (institutional characteristics) for location.
 *
 * Clery rows are per campus (UNITID_P = 6-digit UNITID + campus suffix) and
 * are summed per institution. Metric columns are `<prefix><yy>` (RAPE22).
 * Every metric is REPORTED_INCIDENT: higherIsWorse is null and the pipeline
 * blocks it from rankings and bivariate risk maps.
 */
import manifestJson from "../../../../datasets/clery-ipeds.json";
import { padCode, parseDelimitedRecords, resolveTextSource, sha256Hex, type TextSource } from "../bulk";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { geoUnitId, lookupState, metricColumns, numOrNull, UnitSet } from "./common";

export const CLERY_MANIFEST = parseGeoManifest(manifestJson, "datasets/clery-ipeds.json");

export interface CleryParseOptions {
  /** Four-digit calendar year whose columns to read (e.g. 2022 → RAPE22). */
  year: number;
}

interface IpedsInstitution {
  unitid: string;
  name: string;
  stateAbbr: string;
  countyFips: string | null;
  countyName: string | null;
  lat: number | null;
  lon: number | null;
}

export function indexIpedsHd(hdText: string): Map<string, IpedsInstitution> {
  const out = new Map<string, IpedsInstitution>();
  for (const rec of parseDelimitedRecords(hdText)) {
    const raw = (rec.UNITID ?? "").trim();
    if (!/^\d{1,6}$/.test(raw)) continue;
    const unitid = padCode(raw, 6);
    const county = (rec.COUNTYCD ?? "").trim();
    const lat = numOrNull(rec.LATITUDE);
    const lon = numOrNull(rec.LONGITUD);
    out.set(unitid, {
      unitid,
      name: (rec.INSTNM ?? "").trim(),
      stateAbbr: (rec.STABBR ?? "").trim(),
      countyFips: /^\d{4,5}$/.test(county) ? padCode(county, 5) : null,
      countyName: (rec.COUNTYNM ?? "").trim() || null,
      lat: lat !== null && lat >= -90 && lat <= 90 ? lat : null,
      lon: lon !== null && lon >= -180 && lon <= 180 ? lon : null,
    });
  }
  return out;
}

function cleryUnitid(rec: Record<string, string>): string | null {
  const direct = (rec.UNITID ?? "").trim();
  if (/^\d{1,6}$/.test(direct)) return padCode(direct, 6);
  const p = (rec.UNITID_P ?? "").trim();
  if (/^\d{7,9}$/.test(p)) return padCode(p, 9).slice(0, 6);
  return null;
}

export function parseCleryWithIpeds(
  cleryText: string,
  hdText: string,
  options: CleryParseOptions
): GeoAdapterPayload {
  if (!Number.isInteger(options.year) || options.year < 2000) {
    throw new RangeError(`Clery year must be a four-digit year (got ${options.year})`);
  }
  const yy = String(options.year % 100).padStart(2, "0");
  const columns = metricColumns(CLERY_MANIFEST).map((c) => ({ ...c, column: `${c.column}${yy}` }));
  const ipeds = indexIpedsHd(hdText);

  // unitid → metric code → { sum, reportedCells, campuses }
  const totals = new Map<string, { campuses: number; sums: Map<string, number | null> }>();
  let dropped = 0;
  const unmatched = new Set<string>();
  for (const rec of parseDelimitedRecords(cleryText)) {
    const unitid = cleryUnitid(rec);
    if (!unitid) {
      dropped++;
      continue;
    }
    if (!ipeds.has(unitid)) {
      unmatched.add(unitid);
      dropped++;
      continue;
    }
    const entry = totals.get(unitid) ?? { campuses: 0, sums: new Map() };
    entry.campuses++;
    for (const { code, column } of columns) {
      const n = numOrNull(rec[column]);
      const prev = entry.sums.get(code) ?? null;
      entry.sums.set(code, n === null ? prev : (prev ?? 0) + n);
    }
    totals.set(unitid, entry);
  }

  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  for (const [unitid, { campuses, sums }] of totals) {
    const inst = ipeds.get(unitid)!;
    const state = lookupState(inst.stateAbbr);
    const parentId = inst.countyFips
      ? units.addCounty(inst.countyFips, inst.countyName)
      : state
        ? units.addState(state)
        : null;
    const id = units.add({
      id: geoUnitId("CAMPUS", unitid),
      scale: "CAMPUS",
      code: unitid,
      name: inst.name,
      stateCode: state?.fips ?? inst.countyFips?.slice(0, 2) ?? null,
      parentId,
      lat: inst.lat,
      lon: inst.lon,
      metadata: { unitid },
    });
    for (const { code } of columns) {
      const value = sums.get(code) ?? null;
      observations.push({
        metricCode: code,
        geoUnitId: id,
        value,
        suppression: value === null ? "NOT_REPORTED" : "NONE",
        periodStart: options.year,
        periodEnd: options.year,
        footnote: campuses > 1 ? `Summed across ${campuses} reported campuses` : null,
      });
    }
  }
  return {
    units: units.list(),
    observations,
    dropped,
    release: { label: String(options.year), vintage: String(options.year) },
    warnings: unmatched.size ? [`${unmatched.size} Clery UNITIDs not found in IPEDS HD`] : [],
  };
}

export interface CleryAdapterOptions extends CleryParseOptions {
  clery: TextSource;
  ipedsHd: TextSource;
}

export function createCleryIpedsAdapter(options: CleryAdapterOptions): GeoAdapter {
  return {
    manifest: CLERY_MANIFEST,
    async load() {
      const clery = await resolveTextSource(options.clery);
      const hd = await resolveTextSource(options.ipedsHd);
      const payload = parseCleryWithIpeds(clery.text, hd.text, options);
      return {
        ...payload,
        release: {
          ...payload.release,
          contentSha256: sha256Hex(clery.contentSha256 + hd.contentSha256),
          sourceUrl: clery.sourceUrl,
        },
      };
    },
  };
}
