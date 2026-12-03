/**
 * CDC NISVS 2016/2017 State Report — curated state fixture.
 *
 * Values are transcribed by hand from the published report tables; nothing is
 * scraped at runtime. `--` (estimate too unstable to report) → UNSTABLE with
 * a NULL value.
 */
import * as fs from "node:fs";
import manifestJson from "../../../../datasets/nisvs-2016-17.json";
import { sha256Hex } from "../bulk";
import { mapSentinel } from "../ethics";
import { parseGeoManifest } from "../manifest";
import type { GeoAdapter, GeoAdapterPayload, GeoObservationInput } from "../types";
import { lookupState, numOrNull, UnitSet, geoUnitId } from "./common";

export const NISVS_MANIFEST = parseGeoManifest(manifestJson, "datasets/nisvs-2016-17.json");

export interface NisvsFixtureRow {
  /** FIPS, USPS or state name. */
  state: string;
  /** Metric code from the manifest. */
  metric: string;
  /** Percent, or "--" when the report marks the estimate unstable. */
  estimate: string | number;
  ciLow?: string | number | null;
  ciHigh?: string | number | null;
  footnote?: string | null;
}

export function parseNisvsFixture(rows: readonly NisvsFixtureRow[]): GeoAdapterPayload {
  const codes = new Set(NISVS_MANIFEST.metrics.map((m) => m.code));
  const units = new UnitSet();
  const observations: GeoObservationInput[] = [];
  const warnings: string[] = [];
  let dropped = 0;
  for (const row of rows) {
    const state = lookupState(row.state);
    if (!state || !codes.has(row.metric)) {
      dropped++;
      warnings.push(`NISVS row skipped: state=${row.state} metric=${row.metric}`);
      continue;
    }
    units.addState(state);
    const { value, suppression } = mapSentinel(row.estimate);
    observations.push({
      metricCode: row.metric,
      geoUnitId: geoUnitId("STATE", state.fips),
      value,
      suppression,
      ciLow: numOrNull(row.ciLow),
      ciHigh: numOrNull(row.ciHigh),
      periodStart: 2016,
      periodEnd: 2017,
      footnote: row.footnote ?? null,
    });
  }
  return { units: units.list(), observations, dropped, warnings };
}

export type NisvsAdapterOptions =
  | { rows: readonly NisvsFixtureRow[] }
  | { fixturePath: string };

export function createNisvsAdapter(options: NisvsAdapterOptions): GeoAdapter {
  return {
    manifest: NISVS_MANIFEST,
    async load() {
      let rows: readonly NisvsFixtureRow[];
      let sha: string;
      if ("rows" in options) {
        rows = options.rows;
        sha = sha256Hex(JSON.stringify(rows));
      } else {
        const text = fs.readFileSync(options.fixturePath, "utf8");
        rows = JSON.parse(text) as NisvsFixtureRow[];
        sha = sha256Hex(text);
      }
      if (rows.length === 0) throw new Error("No curated NISVS rows supplied");
      return { ...parseNisvsFixture(rows), release: { contentSha256: sha } };
    },
  };
}
