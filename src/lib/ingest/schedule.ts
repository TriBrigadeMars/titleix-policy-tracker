import type { RawInstrument } from "@/lib/ingest";
import {
  filterCandidates,
  selectCandidates,
  type CandidateScan,
} from "@/lib/ingest/candidate-filter";
import { congressAdapter } from "@/lib/ingest/congress";
import { legiScanAdapter, fetchLegiScanMasterList, getLegiScanSession, mapLegiScanMasterList } from "@/lib/ingest/legiscan";
import { findSourceConflicts, sourceStateCode, SourceOverlapError } from "@/lib/ingest/source-policy";
import { openStatesAdapter } from "@/lib/ingest/openstates";
import {
  classifyIngestError,
  getLastSuccessfulRunAt,
  recordSkippedIngest,
  runIngest,
  type IngestPipelineResult,
} from "@/lib/ingest/pipeline";

export const DEFAULT_CONGRESS = 119;
/** Caps count kept (Title IX candidate) rows, not raw rows fetched. */
export const DEFAULT_CONGRESS_CAP = 100;
export const DEFAULT_OPENSTATES_CAP = 50;
export const DEFAULT_LEGISCAN_CAP = 100;
export const DEFAULT_OPENSTATES_JURISDICTIONS = ["ca", "tx"] as const;
/** Upper bound on pages requested per source per run. */
export const DEFAULT_MAX_PAGES_PER_SOURCE = 20;

/** Congress.gov documents a maximum `limit` of 250 for the bill list. */
export const CONGRESS_PAGE_SIZE = 250;
/** OpenStates v3 rejects `per_page` above 20 for `/bills`. */
export const OPENSTATES_PAGE_SIZE = 20;
/** Minimum gap between OpenStates page requests. */
export const OPENSTATES_PAGE_DELAY_MS = 1_000;

export interface ScheduledIngestConfig {
  congress: number;
  congressCap: number;
  openStatesJurisdictions: string[];
  openStatesCap: number;
  legiscanSessionId?: string;
  legiscanCap: number;
  maxPagesPerSource: number;
}

export interface ScheduledSourceResult {
  source: string;
  ok: boolean;
  result?: IngestPipelineResult;
  errorClass?: string;
}

/** Injectable side effects so tests neither sleep nor touch the database. */
export interface ScheduleDeps {
  sleep: (ms: number) => Promise<void>;
  lastSuccessfulRunAt: (source: string) => Promise<Date | null>;
}

const defaultDeps: ScheduleDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lastSuccessfulRunAt: getLastSuccessfulRunAt,
};

/**
 * Why a paged scan stopped:
 * - `exhausted`: a short page showed the source had nothing more.
 * - `cap_reached`: the kept-row cap filled before the source ran out.
 * - `page_budget`: `maxPages` pages were read and the last one was full.
 *
 * Only `exhausted` means the window was read completely.
 */
export type ScanStopReason = "exhausted" | "cap_reached" | "page_budget";

export interface ScanResult extends CandidateScan {
  pages: number;
  stopReason: ScanStopReason;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envList(name: string, fallback: readonly string[]): string[] {
  const raw = process.env[name];
  if (!raw?.trim()) return [...fallback];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function scheduledIngestConfigFromEnv(): ScheduledIngestConfig {
  const session = process.env.LEGISCAN_SESSION_ID?.trim();
  return {
    congress: envInt("INGEST_CONGRESS", DEFAULT_CONGRESS),
    congressCap: envInt("INGEST_CONGRESS_LIMIT", DEFAULT_CONGRESS_CAP),
    openStatesJurisdictions: envList(
      "INGEST_OPENSTATES_JURISDICTIONS",
      DEFAULT_OPENSTATES_JURISDICTIONS
    ),
    openStatesCap: envInt("INGEST_OPENSTATES_CAP", DEFAULT_OPENSTATES_CAP),
    legiscanSessionId: session || undefined,
    legiscanCap: envInt("INGEST_LEGISCAN_LIMIT", DEFAULT_LEGISCAN_CAP),
    maxPagesPerSource: envInt("INGEST_MAX_PAGES", DEFAULT_MAX_PAGES_PER_SOURCE),
  };
}

/** State codes configured for both providers (session state comes from LegiScan). */
export function findSourceOverlap(config: Pick<ScheduledIngestConfig, "openStatesJurisdictions">, legiscanState: string): string[] {
  const state = sourceStateCode(legiscanState);
  return state && config.openStatesJurisdictions.some((code) => sourceStateCode(code) === state) ? [state] : [];
}

/** `2026-11-12T08:30:00Z` — the Congress.gov `fromDateTime` format. */
export function toCongressDateTime(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** `2026-11-12T08:30:00` (UTC) — what OpenStates' `updated_since` parses. */
export function toOpenStatesDateTime(date: Date): string {
  return date.toISOString().slice(0, 19);
}

/**
 * Warn when a scan stopped before reading the whole window, so an operator
 * sees the incomplete window instead of silently losing rows.
 */
export function warnIfIncompleteScan(
  source: string,
  scan: Partial<ScanResult> & Pick<ScanResult, "stopReason">,
  limits: { cap: number; maxPages?: number }
): void {
  if (scan.stopReason === "exhausted") return;
  console.warn(`[ingest:${source}] scan stopped early (${scan.stopReason}); window is incomplete`, {
    event: "ingest.scan.incomplete",
    source,
    stopReason: scan.stopReason,
    pages: scan.pages ?? 0,
    scanned: scan.scanned ?? 0,
    kept: scan.kept?.length ?? 0,
    cap: limits.cap,
    maxPages: limits.maxPages ?? 0,
  });
}

/**
 * Request pages one at a time, filtering each as it arrives, until the kept
 * cap is reached, the page budget is spent, or a short page shows the source
 * has nothing more. Every call is bounded by `maxPages`.
 *
 * A short page whose candidates all fit under the cap reports `exhausted`
 * even if the cap is now full, because nothing was left unread.
 */
export async function scanForCandidates(opts: {
  fetchPage: (pageIndex: number) => Promise<RawInstrument[]>;
  pageSize: number;
  cap: number;
  maxPages: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Label for the incomplete-window warning. */
  source?: string;
}): Promise<ScanResult> {
  const { fetchPage, pageSize, cap, maxPages, delayMs = 0 } = opts;
  const sleep = opts.sleep ?? defaultDeps.sleep;
  const kept: RawInstrument[] = [];
  let scanned = 0;
  let pages = 0;
  const finish = (stopReason: ScanStopReason): ScanResult => {
    const result: ScanResult = { kept, scanned, pages, stopReason };
    warnIfIncompleteScan(opts.source ?? "scan", result, { cap, maxPages });
    return result;
  };

  if (maxPages <= 0) return finish("page_budget");
  if (cap <= 0) return finish("cap_reached");

  while (pages < maxPages) {
    if (pages > 0 && delayMs > 0) await sleep(delayMs);
    const batch = await fetchPage(pages);
    pages += 1;
    scanned += batch.length;

    let overflow = 0;
    for (const row of selectCandidates(batch).kept) {
      if (kept.length >= cap) {
        overflow += 1;
        continue;
      }
      kept.push(row);
    }
    if (overflow > 0) return finish("cap_reached");
    if (batch.length < pageSize) return finish("exhausted");
    if (kept.length >= cap) return finish("cap_reached");
  }
  return finish("page_budget");
}

/**
 * Congress.gov has no documented sort parameter on `/bill/{congress}` (it
 * returns bills by latest action date), so incremental runs rely on
 * `fromDateTime`, which filters by update date server-side.
 */
export async function fetchCongressUntilCap(
  congress: number,
  cap: number,
  opts: { maxPages: number; since?: Date | null; sleep?: ScheduleDeps["sleep"] }
): Promise<ScanResult> {
  const fromDateTime = opts.since ? toCongressDateTime(opts.since) : undefined;
  return scanForCandidates({
    pageSize: CONGRESS_PAGE_SIZE,
    cap,
    maxPages: opts.maxPages,
    sleep: opts.sleep,
    source: `congress.gov:${congress}`,
    fetchPage: (pageIndex) =>
      congressAdapter.fetch({
        congress,
        limit: CONGRESS_PAGE_SIZE,
        offset: pageIndex * CONGRESS_PAGE_SIZE,
        ...(fromDateTime ? { fromDateTime } : {}),
      }),
  });
}

/** Newest-updated first, optionally limited to bills updated since `since`. */
export async function fetchOpenStatesUntilCap(
  jurisdiction: string,
  cap: number,
  opts: {
    maxPages: number;
    since?: Date | null;
    sleep?: ScheduleDeps["sleep"];
    delayMs?: number;
  }
): Promise<ScanResult> {
  const updatedSince = opts.since ? toOpenStatesDateTime(opts.since) : undefined;
  return scanForCandidates({
    pageSize: OPENSTATES_PAGE_SIZE,
    cap,
    maxPages: opts.maxPages,
    delayMs: opts.delayMs ?? OPENSTATES_PAGE_DELAY_MS,
    sleep: opts.sleep,
    source: `openstates:${jurisdiction}`,
    fetchPage: (pageIndex) =>
      openStatesAdapter.fetch({
        jurisdiction,
        limit: OPENSTATES_PAGE_SIZE,
        page: pageIndex + 1,
        sort: "updated_desc",
        ...(updatedSince ? { updatedSince } : {}),
      }),
  });
}

/**
 * `getMasterList` is one response for the whole session, so filter every row
 * first and only then apply the cap to what was kept.
 */
export async function fetchLegiScanUntilCap(
  sessionId: string,
  cap: number,
  fetchedBody?: unknown
): Promise<CandidateScan> {
  const { kept, scanned } = filterCandidates(
    fetchedBody === undefined ? await legiScanAdapter.fetch({ id: sessionId }) : mapLegiScanMasterList(fetchedBody)
  );
  const limit = cap > 0 ? cap : 0;
  const result = { kept: kept.slice(0, limit), scanned };
  if (kept.length > limit) {
    warnIfIncompleteScan(
      "legiscan",
      { ...result, pages: 1, stopReason: "cap_reached" },
      { cap: limit, maxPages: 1 }
    );
  }
  return result;
}

/**
 * Call each existing adapter with explicit caps. One source failing does not
 * skip the rest. Missing keys fail closed inside the adapters and leave a run
 * record via {@link runIngest}.
 *
 * Run records for Congress.gov carry the congress number so that a since-filter
 * from one congress is never applied to another, and so that a one-page admin
 * ingest (recorded as plain `congress.gov`) never advances the scheduled
 * cursor.
 */
export async function runScheduledIngest(
  config: ScheduledIngestConfig,
  deps: ScheduleDeps = defaultDeps
): Promise<ScheduledSourceResult[]> {
  const results: ScheduledSourceResult[] = [];
  const maxPages = config.maxPagesPerSource;

  const congressSource = `congress.gov:${config.congress}`;
  results.push(
    await runOne(congressSource, async () =>
      fetchCongressUntilCap(config.congress, config.congressCap, {
        maxPages,
        since: await deps.lastSuccessfulRunAt(congressSource),
        sleep: deps.sleep,
      })
    )
  );

  for (const jurisdiction of config.openStatesJurisdictions) {
    const source = `openstates:${jurisdiction}`;
    try {
      const conflicts = await findSourceConflicts("openstates", [jurisdiction]);
      if (conflicts.length) {
        console.warn(`[ingest:${source}] SourceOverlap: ${conflicts.join(", ")}`);
        await recordSkippedIngest(source, "SourceOverlap");
        results.push({ source, ok: false, errorClass: "SourceOverlap" });
        continue;
      }
    } catch (error) {
      await recordSkippedIngest(source, classifyIngestError(error));
      results.push({ source, ok: false, errorClass: classifyIngestError(error) });
      continue;
    }
    results.push(
      await runOne(source, async () => {
        const scan = await fetchOpenStatesUntilCap(jurisdiction, config.openStatesCap, {
          maxPages,
          since: await deps.lastSuccessfulRunAt(source),
          sleep: deps.sleep,
        });
        const conflicts = await findSourceConflicts("openstates", scan.kept.map((row) => row.jurisdictionCode));
        if (conflicts.length) throw new SourceOverlapError(conflicts);
        return scan;
      })
    );
  }

  if (!config.legiscanSessionId) {
    await recordSkippedIngest("legiscan", "MissingSessionId");
    results.push({
      source: "legiscan",
      ok: false,
      errorClass: "MissingSessionId",
    });
  } else {
    const sessionId = config.legiscanSessionId;
    try {
      // A single master-list request supplies metadata and rows. Check source
      // ownership before mapping, filtering or starting the write pipeline.
      const body = await fetchLegiScanMasterList({ id: sessionId });
      const state = getLegiScanSession(body).state;
      if (!state) throw new Error("UnmappableResponse: LegiScan session state is unknown");
      const conflicts = [...new Set([
        ...findSourceOverlap(config, state),
        ...await findSourceConflicts("legiscan", [state]),
      ])];
      if (conflicts.length) {
        console.warn(`[ingest:legiscan] SourceOverlap: ${conflicts.join(", ")}`);
        await recordSkippedIngest("legiscan", "SourceOverlap");
        results.push({ source: "legiscan", ok: false, errorClass: "SourceOverlap" });
      } else {
        results.push(await runOne("legiscan", () =>
          fetchLegiScanUntilCap(sessionId, config.legiscanCap, body)
        ));
      }
    } catch (error) {
      const errorClass = classifyIngestError(error);
      await recordSkippedIngest("legiscan", errorClass);
      results.push({ source: "legiscan", ok: false, errorClass });
    }
  }

  return results;
}

async function runOne(
  source: string,
  fetchCandidates: () => Promise<CandidateScan>
): Promise<ScheduledSourceResult> {
  try {
    const result = await runIngest(source, fetchCandidates);
    return { source, ok: true, result };
  } catch (error) {
    console.error(`[ingest:${source}] failed`, error);
    return { source, ok: false, errorClass: classifyIngestError(error) };
  }
}
