/**
 * DOL / OFCCP compliance evaluations, aggregated to states.
 *
 * Input is one record per closed OFCCP compliance evaluation (DOL
 * enforcement bulk data): inline rows, inline CSV/TSV/JSON text, or a URL
 * downloaded through `safeFetch` with an allowlist of exactly
 * `enforcedata.dol.gov` and `www.dol.gov`.
 *
 * Ethics rules enforced here:
 * - Every metric has `higherIsWorse: null`. Evaluation counts are
 *   ENFORCEMENT_PROCESS (OFCCP picks whom to audit); remedies and class
 *   members are ADMIN_COUNT outcomes.
 * - Sums never hide bad data: when any contributing amount for a state is
 *   blank, a suppression marker or malformed (negative, non-finite,
 *   non-numeric), that state's sum is stored as NULL with a suppression
 *   code rather than a partial sum or 0.
 * - Rows are read through the prototype-pollution-safe `SafeRow` maps.
 */
import manifestJson from "../../../../datasets/dol-ofccp.json";
import { safeFetchDataset, sha256Hex } from "../bulk";
import { parseGeoManifest } from "../manifest";
import { DEFAULT_MAX_BYTES, type SafeFetchOptions } from "@/lib/net/safe-fetch";
import type {
  GeoAdapter,
  GeoAdapterPayload,
  GeoObservationInput,
  SuppressionReason,
} from "../types";
import { lookupState, UnitSet } from "./common";
import {
  assertAllowedHttpsUrl,
  cell,
  normalizeHeader,
  parseStrictNumber,
  safeRowsFromObjects,
  safeRowsFromText,
  strictYear,
  type SafeRow,
  type StrictCount,
} from "./eeoc-charges";

export const DOL_OFCCP_MANIFEST = parseGeoManifest(manifestJson, "datasets/dol-ofccp.json");

export const DOL_OFCCP_ALLOWED_HOSTS: readonly string[] = Object.freeze([
  "enforcedata.dol.gov",
  "www.dol.gov",
]);

export interface OfccpColumns {
  state: string;
  /** Federal fiscal year; when blank, derived from `closeDate`. */
  fiscalYear: string;
  closeDate: string;
  violationFound: string;
  violationType: string;
  financialRemedy: string;
  classMembers: string;
}

export const DEFAULT_OFCCP_COLUMNS: OfccpColumns = Object.freeze({
  state: "state",
  fiscalYear: "fiscal year",
  closeDate: "close_date",
  violationFound: "violation_found",
  violationType: "violation_type",
  financialRemedy: "financial_remedy",
  classMembers: "class_members",
});

export interface OfccpParseOptions {
  columns?: Partial<OfccpColumns>;
  /** Keep only this federal fiscal year; default the latest year present. */
  fiscalYear?: number;
  /**
   * Treat a blank remedy / class-member cell as 0. Off by default: a blank
   * is unknown, not zero. Only enable when the data dictionary says so.
   */
  blankAmountIsZero?: boolean;
}

/**
 * Federal fiscal year of a `YYYY-MM-DD` (optionally with a time part) or
 * `M/D/YYYY` date: October–December belong to the next FY. Invalid or
 * rolled-over dates return NaN.
 */
export function federalFiscalYear(raw: string): number {
  const s = raw.trim();
  let y: number;
  let m: number;
  let d: number;
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ][\d:.]+Z?)?$/.exec(s);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
    if (!match) return Number.NaN;
    [m, d, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return Number.NaN;
  }
  const fy = m >= 10 ? y + 1 : y;
  return fy >= 1960 && fy <= 2100 ? fy : Number.NaN;
}

const YES = /^(y|yes|true|1|violation|violations found)$/i;
const NO = /^(n|no|false|0|no violation|no violations|nvf)$/i;
const COMPENSATION = /\b(compensation|pay|wages?|salary)\b/i;

interface AmountState {
  sum: number;
  suppression: SuppressionReason;
  malformed: boolean;
}

/** Non-negative finite amount (a leading `$` is allowed for remedies). */
function parseAmount(raw: string, currency: boolean, blankIsZero: boolean): StrictCount {
  const s = currency ? raw.trim().replace(/^\$/, "") : raw.trim();
  if (s === "" && blankIsZero) return { value: 0, suppression: "NONE", malformed: false };
  return parseStrictNumber(s, { integer: !currency });
}

function accumulate(state: AmountState, parsed: StrictCount): void {
  if (parsed.malformed) state.malformed = true;
  if (state.suppression !== "NONE") return;
  if (parsed.value === null) {
    state.suppression = parsed.suppression === "NONE" ? "NOT_REPORTED" : parsed.suppression;
    return;
  }
  const next = state.sum + parsed.value;
  if (!Number.isFinite(next) || next > Number.MAX_SAFE_INTEGER) {
    state.malformed = true;
    state.suppression = "NOT_REPORTED";
    return;
  }
  state.sum = next;
}

interface StateAgg {
  unitId: string;
  evaluations: number;
  withViolations: number;
  /** Rows whose violation flag was blank or unrecognised. */
  unknownViolation: number;
  compensation: number;
  remedies: AmountState;
  classMembers: AmountState;
}

export function parseOfccpRows(rows: readonly SafeRow[], options: OfccpParseOptions = {}): GeoAdapterPayload {
  const col = { ...DEFAULT_OFCCP_COLUMNS, ...options.columns };
  const blankIsZero = options.blankAmountIsZero === true;
  if (options.fiscalYear !== undefined && !Number.isInteger(options.fiscalYear)) {
    throw new Error("fiscalYear must be an integer");
  }

  const fyOf = (row: SafeRow): number => {
    const explicit = cell(row, col.fiscalYear);
    return explicit ? strictYear(explicit) : federalFiscalYear(cell(row, col.closeDate));
  };
  const years = rows.map(fyOf).filter(Number.isInteger);
  const year = options.fiscalYear ?? (years.length ? Math.max(...years) : undefined);
  if (year === undefined) throw new Error("No OFCCP evaluation rows with a fiscal year or closure date supplied");

  const headers = new Set(rows.flatMap((r) => [...r.keys()]));
  const has = (c: string) => headers.has(normalizeHeader(c));

  const units = new UnitSet();
  const aggs = new Map<string, StateAgg>();
  const unmapped = new Set<string>();
  let dropped = 0;
  let undated = 0;

  for (const row of rows) {
    const fy = fyOf(row);
    if (!Number.isInteger(fy)) {
      undated++;
      dropped++;
      continue;
    }
    if (fy !== year) continue;
    const rawState = cell(row, col.state);
    const state = lookupState(rawState);
    if (!state) {
      unmapped.add(rawState || "(blank)");
      dropped++;
      continue;
    }
    const unitId = units.addState(state);
    let agg = aggs.get(unitId);
    if (!agg) {
      agg = {
        unitId,
        evaluations: 0,
        withViolations: 0,
        unknownViolation: 0,
        compensation: 0,
        remedies: { sum: 0, suppression: "NONE", malformed: false },
        classMembers: { sum: 0, suppression: "NONE", malformed: false },
      };
      aggs.set(unitId, agg);
    }
    agg.evaluations++;

    const flag = cell(row, col.violationFound);
    const violationFound = YES.test(flag);
    if (violationFound) agg.withViolations++;
    else if (!NO.test(flag)) agg.unknownViolation++;
    // An explicit no-violation row must not become a compensation violation
    // merely because it carries a compensation category. An unknown flag is
    // retained as a citation: the separate violations metric stays NULL.
    if ((!has(col.violationFound) || !NO.test(flag)) && COMPENSATION.test(cell(row, col.violationType))) {
      agg.compensation++;
    }

    if (has(col.financialRemedy)) {
      accumulate(agg.remedies, parseAmount(cell(row, col.financialRemedy), true, blankIsZero));
    }
    if (has(col.classMembers)) {
      accumulate(agg.classMembers, parseAmount(cell(row, col.classMembers), false, blankIsZero));
    }
  }

  const observations: GeoObservationInput[] = [];
  const base = { periodStart: year, periodEnd: year };
  const countObs = (code: string, unitId: string, value: number, footnote: string | null = null) =>
    observations.push({ metricCode: code, geoUnitId: unitId, value, suppression: "NONE", footnote, ...base });
  const sumObs = (code: string, unitId: string, s: AmountState) =>
    observations.push({
      metricCode: code,
      geoUnitId: unitId,
      value: s.suppression === "NONE" ? s.sum : null,
      suppression: s.suppression,
      footnote: s.malformed ? "Malformed upstream amount: state total stored as NULL" : null,
      ...base,
    });

  let malformedStates = 0;
  for (const agg of [...aggs.values()].sort((a, b) => a.unitId.localeCompare(b.unitId))) {
    countObs("ofccp_evaluations_closed", agg.unitId, agg.evaluations);
    if (has(col.violationFound)) {
      if (agg.unknownViolation > 0) {
        observations.push({
          metricCode: "ofccp_evaluations_with_violations",
          geoUnitId: agg.unitId,
          value: null,
          suppression: "NOT_REPORTED",
          footnote: `${agg.unknownViolation} evaluation(s) had no recognisable violation flag`,
          ...base,
        });
      } else {
        countObs("ofccp_evaluations_with_violations", agg.unitId, agg.withViolations);
      }
    }
    if (has(col.violationType)) countObs("ofccp_compensation_violations", agg.unitId, agg.compensation);
    if (has(col.financialRemedy)) sumObs("ofccp_financial_remedies", agg.unitId, agg.remedies);
    if (has(col.classMembers)) sumObs("ofccp_class_members", agg.unitId, agg.classMembers);
    if (agg.remedies.malformed || agg.classMembers.malformed) malformedStates++;
  }

  const warnings: string[] = [];
  if (unmapped.size) warnings.push(`OFCCP rows without a state mapping: ${[...unmapped].sort().join(", ")}`);
  if (undated) warnings.push(`${undated} OFCCP row(s) without a valid fiscal year or closure date`);
  if (malformedStates) warnings.push(`${malformedStates} state(s) had malformed OFCCP amounts stored as NULL`);
  for (const [label, c] of [
    ["violation flag", col.violationFound],
    ["violation type", col.violationType],
    ["financial remedy", col.financialRemedy],
    ["class members", col.classMembers],
  ] as const) {
    if (!has(c)) warnings.push(`OFCCP ${label} column "${c}" not found; metric skipped`);
  }

  return {
    units: units.list(),
    observations,
    dropped,
    release: { label: `FY${year}`, vintage: String(year) },
    warnings,
  };
}

export type DolOfccpSource =
  | { kind: "rows"; rows: readonly unknown[] }
  | { kind: "text"; text: string; sourceUrl?: string; skipRows?: number }
  | { kind: "url"; url: string; skipRows?: number; fetchOptions?: SafeFetchOptions };

export interface DolOfccpAdapterOptions extends OfccpParseOptions {
  source: DolOfccpSource;
}

export function createDolOfccpAdapter(options: DolOfccpAdapterOptions): GeoAdapter {
  return {
    manifest: DOL_OFCCP_MANIFEST,
    async load() {
      const source = options.source;
      if (source.kind === "rows") {
        const payload = parseOfccpRows(safeRowsFromObjects(source.rows, "OFCCP"), options);
        return {
          ...payload,
          release: { ...payload.release, contentSha256: sha256Hex(JSON.stringify(source.rows)) },
        };
      }
      if (source.kind === "text") {
        const payload = parseOfccpRows(safeRowsFromText(source.text, "OFCCP", source.skipRows), options);
        return {
          ...payload,
          release: {
            ...payload.release,
            contentSha256: sha256Hex(source.text),
            sourceUrl: source.sourceUrl ?? null,
          },
        };
      }
      assertAllowedHttpsUrl(source.url, DOL_OFCCP_ALLOWED_HOSTS, "DOL OFCCP");
      const requestedBytes = source.fetchOptions?.maxBytes;
      const dl = await safeFetchDataset(source.url, {
        ...source.fetchOptions,
        allowedHosts: DOL_OFCCP_ALLOWED_HOSTS,
        additionalAllowedHosts: [],
        trustedByProvenance: false,
        maxBytes:
          typeof requestedBytes === "number" && Number.isFinite(requestedBytes) && requestedBytes > 0
            ? Math.min(requestedBytes, DEFAULT_MAX_BYTES)
            : DEFAULT_MAX_BYTES,
      });
      assertAllowedHttpsUrl(dl.finalUrl, DOL_OFCCP_ALLOWED_HOSTS, "DOL OFCCP final");
      const payload = parseOfccpRows(safeRowsFromText(dl.text, "OFCCP", source.skipRows), options);
      return {
        ...payload,
        release: { ...payload.release, contentSha256: dl.contentSha256, sourceUrl: dl.finalUrl },
      };
    },
  };
}
