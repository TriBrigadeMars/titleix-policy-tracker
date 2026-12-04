/**
 * ED OCR Civil Rights Data Collection 2021–22, summed from school rows to the
 * school district (LEA). Ships Title IX, Title VI and ADA/§504 metrics: the
 * three harassment-allegation counts, §504 enrollment / harassment /
 * suspension counts, and Title VI race/ethnicity counts (enrollment,
 * out-of-school suspension, expulsion, law-enforcement referral, AP and
 * calculus enrollment) so discipline and course-access disparities can be
 * read against each group's enrollment. School-level rows stay hosted-only;
 * LEA and state aggregates are what ship to desktop.
 *
 * Negative CRDC values are reserve codes, never counts. Codes listed in
 * `notApplicableCodes` are skipped; any other negative code makes the
 * district total SUPPRESSED (NULL), because the sum would be incomplete.
 * Counts must be safe integers: a fractional cell (e.g. `2.5`) or a running
 * sum past `Number.MAX_SAFE_INTEGER` is bad data, not a count, and makes the
 * district total SUPPRESSED as well (the footnote says which).
 * Duplicate school rows (the same LEAID + SCHID appearing twice, e.g. from a
 * concatenated or re-exported file) are skipped so they cannot double-count.
 *
 * CRDC splits most race/ethnicity counts by sex. When a metric's
 * `sourceColumn` is not in the file, the school value is the sum of
 * `<sourceColumn>_M` and `<sourceColumn>_F`. A not-applicable code in one half
 * is skipped so the other half can still contribute; any other reserve code
 * in either half is treated as that school's value (the district total then
 * becomes SUPPRESSED). Non-finite / blank cells are ignored.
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
  /** Cells (or running sums) that were not safe integers: fractional or overflowed. */
  badCounts: Map<string, number>;
}

/** Sex-split suffixes CRDC appends to race/ethnicity columns. */
export const CRDC_SEX_SPLIT_SUFFIXES = ["_M", "_F"] as const;

/**
 * One school's value for `column`: the exact column when present, otherwise
 * the sum of its `_M` / `_F` halves. Returns a reserve code (negative) when
 * any contributing cell holds one, and null when nothing was reported.
 */
function ownCell(rec: Readonly<Record<string, string>>, key: string): string | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

export function crdcCellValue(
  rec: Readonly<Record<string, string>>,
  column: string,
  notApplicable: ReadonlySet<number>
): number | null {
  if (ownCell(rec, column) !== undefined) return numOrNull(rec[column]);
  let total: number | null = null;
  let reserve: number | null = null;
  let sawNotApplicable = false;
  for (const suffix of CRDC_SEX_SPLIT_SUFFIXES) {
    const key = `${column}${suffix}`;
    if (ownCell(rec, key) === undefined) continue;
    const n = numOrNull(rec[key]);
    if (n === null) continue;
    if (notApplicable.has(n)) {
      sawNotApplicable = true;
      continue;
    }
    if (n < 0) {
      reserve ??= n;
      continue;
    }
    total = (total ?? 0) + n;
  }
  if (reserve !== null) return reserve;
  if (total === null && sawNotApplicable) {
    // Both halves not-applicable: surface the not-applicable code itself.
    const [first] = notApplicable;
    return first ?? null;
  }
  return total;
}

export function parseCrdcToLea(text: string, options: CrdcParseOptions = {}): GeoAdapterPayload {
  const notApplicable = new Set(options.notApplicableCodes ?? [-9]);
  const columns = metricColumns(CRDC_MANIFEST);
  const leas = new Map<string, LeaAgg>();
  const seenSchools = new Set<string>();
  let dropped = 0;
  let duplicates = 0;

  for (const rec of parseDelimitedRecords(text)) {
    const raw = (rec.LEAID ?? "").trim();
    if (!/^\d{6,7}$/.test(raw)) {
      dropped++;
      continue;
    }
    const leaid = padCode(raw, 7);
    // One row per school: a repeated (LEAID, SCHID) pair is a duplicate school
    // row and must not be summed twice. Files without SCHID keep every row.
    const schid = (rec.SCHID ?? "").trim();
    const schoolKey = schid ? `${leaid}:${schid}` : null;
    if (schoolKey) {
      if (seenSchools.has(schoolKey)) {
        duplicates++;
        dropped++;
        continue;
      }
      seenSchools.add(schoolKey);
    }
    const agg: LeaAgg = leas.get(leaid) ?? {
      name: (rec.LEA_NAME ?? "").trim() || `District ${leaid}`,
      stateAbbr: (rec.LEA_STATE ?? "").trim(),
      schools: 0,
      sums: new Map(),
      reserved: new Map(),
      badCounts: new Map(),
    };
    agg.schools++;
    for (const { code, column } of columns) {
      const n = crdcCellValue(rec, column, notApplicable);
      if (n === null || notApplicable.has(n)) continue;
      if (n < 0) {
        agg.reserved.set(code, (agg.reserved.get(code) ?? 0) + 1);
        continue;
      }
      // Counts are safe integers. Fractional cells and district sums that
      // would overflow Number.MAX_SAFE_INTEGER are suppressed, not summed.
      if (!Number.isSafeInteger(n)) {
        agg.badCounts.set(code, (agg.badCounts.get(code) ?? 0) + 1);
        continue;
      }
      const sum = agg.sums.get(code) ?? 0;
      if (!Number.isSafeInteger(sum + n)) {
        agg.badCounts.set(code, (agg.badCounts.get(code) ?? 0) + 1);
        continue;
      }
      agg.sums.set(code, sum + n);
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
      const badCounts = agg.badCounts.get(code) ?? 0;
      const sum = agg.sums.get(code) ?? null;
      if (reserved > 0 || badCounts > 0) {
        const notes: string[] = [];
        if (reserved > 0) notes.push(`${reserved} of ${agg.schools} schools reported a reserve code`);
        if (badCounts > 0) notes.push(`${badCounts} of ${agg.schools} schools reported a non-integer count`);
        observations.push({
          metricCode: code,
          geoUnitId: id,
          value: null,
          suppression: "SUPPRESSED",
          periodStart: 2021,
          periodEnd: 2022,
          footnote: notes.join("; "),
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
  const warnings: string[] = [];
  if (duplicates > 0) warnings.push(`${duplicates} duplicate school rows (same LEAID + SCHID) skipped`);
  return { units: units.list(), observations, dropped, warnings };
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
