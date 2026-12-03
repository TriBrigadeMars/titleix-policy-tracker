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
  getLastSuccessfulRun,
  getLastSuccessfulRunAt,
  recordSkippedIngest,
  runIngest,
  type IngestPipelineResult,
  type IngestScan,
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
  /**
   * Newest successful run with its resume cursor. When provided, capped runs
   * resume where they stopped instead of skipping the rest of the window.
   * Without it, scans restart from page 0 since `lastSuccessfulRunAt`.
   */
  lastSuccessfulRun?: (
    source: string
  ) => Promise<{ startedAt: Date; cursorAt: string | null } | null>;
}

const defaultDeps: ScheduleDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  lastSuccessfulRunAt: getLastSuccessfulRunAt,
  lastSuccessfulRun: getLastSuccessfulRun,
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
  /**
   * Where an incomplete scan should resume: absolute page index plus how many
   * of that page's candidates were already kept. Absent when `exhausted`.
   */
  resume?: { page: number; skip: number };
}

// ── Resume cursors (`IngestRun.cursorAt`) ──────────────────

/**
 * Opaque cursor persisted on `IngestRun.cursorAt` (JSON, versioned).
 *
 * A "window" is every row updated since `since`. A capped or page-budgeted
 * run leaves `next` set, and the following run resumes the same window at
 * that page instead of moving `since` forward (which would silently skip the
 * unread pages). Once a window is read to the end, `next` is null and the
 * following window starts at `windowStart` — the start of the first run in
 * the chain — so rows updated while the chain was in flight are not lost.
 *
 * Paging is newest-updated first, so rows updated mid-chain shift later
 * pages; re-reading overlap is harmless because upserts are idempotent.
 */
export interface IngestCursor {
  v: 1;
  windowStart: string;
  since: string | null;
  next: { page: number; skip: number } | null;
}

export function encodeIngestCursor(cursor: Omit<IngestCursor, "v">): string {
  return JSON.stringify({ v: 1, ...cursor });
}

export function decodeIngestCursor(raw: string | null | undefined): IngestCursor | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<IngestCursor>;
    if (value?.v !== 1 || typeof value.windowStart !== "string") return null;
    if (Number.isNaN(Date.parse(value.windowStart))) return null;
    const since =
      typeof value.since === "string" && !Number.isNaN(Date.parse(value.since))
        ? value.since
        : null;
    const next =
      value.next &&
      Number.isInteger(value.next.page) &&
      value.next.page >= 0 &&
      Number.isInteger(value.next.skip) &&
      value.next.skip >= 0
        ? { page: value.next.page, skip: value.next.skip }
        : null;
    return { v: 1, windowStart: value.windowStart, since, next };
  } catch {
    return null;
  }
}

export interface ScanPlan {
  since: Date | null;
  startPage: number;
  skipCandidates: number;
  windowStart: Date;
}

/** Decide where this run's scan starts from the previous run's cursor. */
export async function planScan(
  source: string,
  runStartedAt: Date,
  deps: Pick<ScheduleDeps, "lastSuccessfulRunAt" | "lastSuccessfulRun">
): Promise<ScanPlan> {
  const fresh = (since: Date | null): ScanPlan => ({
    since,
    startPage: 0,
    skipCandidates: 0,
    windowStart: runStartedAt,
  });
  if (!deps.lastSuccessfulRun) {
    return fresh(await deps.lastSuccessfulRunAt(source));
  }
  const last = await deps.lastSuccessfulRun(source);
  if (!last) return fresh(null);
  const cursor = decodeIngestCursor(last.cursorAt);
  if (!cursor) return fresh(last.startedAt);
  if (!cursor.next) return fresh(new Date(cursor.windowStart));
  return {
    since: cursor.since ? new Date(cursor.since) : null,
    startPage: cursor.next.page,
    skipCandidates: cursor.next.skip,
    windowStart: new Date(cursor.windowStart),
  };
}

/** Attach the persisted stop reason and next cursor to a finished scan. */
export function withCursor(plan: ScanPlan, scan: ScanResult): IngestScan {
  return {
    ...scan,
    stopReason: scan.stopReason,
    cursorAt: encodeIngestCursor({
      windowStart: plan.windowStart.toISOString(),
      since: plan.since ? plan.since.toISOString() : null,
      next: scan.stopReason === "exhausted" ? null : (scan.resume ?? null),
    }),
  };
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
  /** Absolute page index to start at (resume). Default 0. */
  startPage?: number;
  /** Candidates on the first page already kept by a previous run. */
  skipCandidates?: number;
}): Promise<ScanResult> {
  const { fetchPage, pageSize, cap, maxPages, delayMs = 0 } = opts;
  const sleep = opts.sleep ?? defaultDeps.sleep;
  const kept: RawInstrument[] = [];
  let scanned = 0;
  let pages = 0;
  let pageIndex = Math.max(0, opts.startPage ?? 0);
  let skip = Math.max(0, opts.skipCandidates ?? 0);
  const finish = (
    stopReason: ScanStopReason,
    resume?: { page: number; skip: number }
  ): ScanResult => {
    const result: ScanResult = { kept, scanned, pages, stopReason };
    if (resume) result.resume = resume;
    warnIfIncompleteScan(opts.source ?? "scan", result, { cap, maxPages });
    return result;
  };

  if (maxPages <= 0) return finish("page_budget", { page: pageIndex, skip });
  if (cap <= 0) return finish("cap_reached", { page: pageIndex, skip });

  while (pages < maxPages) {
    if (pages > 0 && delayMs > 0) await sleep(delayMs);
    const batch = await fetchPage(pageIndex);
    pages += 1;
    scanned += batch.length;

    const candidates = selectCandidates(batch).kept;
    const alreadyKept = Math.min(skip, candidates.length);
    skip = 0;
    let taken = 0;
    let overflow = 0;
    for (const row of candidates.slice(alreadyKept)) {
      if (kept.length >= cap) {
        overflow += 1;
        continue;
      }
      kept.push(row);
      taken += 1;
    }
    if (overflow > 0) {
      return finish("cap_reached", { page: pageIndex, skip: alreadyKept + taken });
    }
    if (batch.length < pageSize) return finish("exhausted");
    pageIndex += 1;
    if (kept.length >= cap) return finish("cap_reached", { page: pageIndex, skip: 0 });
  }
  return finish("page_budget", { page: pageIndex, skip: 0 });
}

/**
 * Congress.gov has no documented sort parameter on `/bill/{congress}` (it
 * returns bills by latest action date), so incremental runs rely on
 * `fromDateTime`, which filters by update date server-side.
 */
export async function fetchCongressUntilCap(
  congress: number,
  cap: number,
  opts: {
    maxPages: number;
    since?: Date | null;
    sleep?: ScheduleDeps["sleep"];
    startPage?: number;
    skipCandidates?: number;
  }
): Promise<ScanResult> {
  const fromDateTime = opts.since ? toCongressDateTime(opts.since) : undefined;
  return scanForCandidates({
    pageSize: CONGRESS_PAGE_SIZE,
    cap,
    maxPages: opts.maxPages,
    sleep: opts.sleep,
    startPage: opts.startPage,
    skipCandidates: opts.skipCandidates,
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
    startPage?: number;
    skipCandidates?: number;
  }
): Promise<ScanResult> {
  const updatedSince = opts.since ? toOpenStatesDateTime(opts.since) : undefined;
  return scanForCandidates({
    pageSize: OPENSTATES_PAGE_SIZE,
    cap,
    maxPages: opts.maxPages,
    delayMs: opts.delayMs ?? OPENSTATES_PAGE_DELAY_MS,
    sleep: opts.sleep,
    startPage: opts.startPage,
    skipCandidates: opts.skipCandidates,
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
  fetchedBody?: unknown,
  opts: { skipCandidates?: number } = {}
): Promise<CandidateScan & { stopReason: ScanStopReason; nextSkip: number | null }> {
  const { kept, scanned } = filterCandidates(
    fetchedBody === undefined ? await legiScanAdapter.fetch({ id: sessionId }) : mapLegiScanMasterList(fetchedBody)
  );
  const limit = cap > 0 ? cap : 0;
  // Resume past candidates a capped earlier run already kept; start over once
  // the offset runs past the (possibly shrunk) list.
  const requested = Math.max(0, opts.skipCandidates ?? 0);
  const skip = requested < kept.length ? requested : 0;
  const end = skip + limit;
  const capped = kept.length > end;
  const result = {
    kept: kept.slice(skip, end),
    scanned,
    stopReason: (capped ? "cap_reached" : "exhausted") as ScanStopReason,
    nextSkip: capped ? end : null,
  };
  if (capped) {
    warnIfIncompleteScan(
      "legiscan",
      { ...result, pages: 1, stopReason: "cap_reached" },
      { cap: limit, maxPages: 1 }
    );
  }
  return result;
}

/** LegiScan cursor: candidate offset into the session master list. */
export function legiScanCursor(nextSkip: number | null): string | null {
  return nextSkip === null ? null : JSON.stringify({ v: 1, skip: nextSkip });
}

export function decodeLegiScanCursor(raw: string | null | undefined): number {
  if (!raw) return 0;
  try {
    const value = JSON.parse(raw) as { v?: number; skip?: unknown };
    return value?.v === 1 && Number.isInteger(value.skip) && (value.skip as number) >= 0
      ? (value.skip as number)
      : 0;
  } catch {
    return 0;
  }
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
    await runOne(congressSource, async (run) => {
      const plan = await planScan(congressSource, run.startedAt, deps);
      const scan = await fetchCongressUntilCap(config.congress, config.congressCap, {
        maxPages,
        since: plan.since,
        sleep: deps.sleep,
        startPage: plan.startPage,
        skipCandidates: plan.skipCandidates,
      });
      return withCursor(plan, scan);
    })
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
      await runOne(source, async (run) => {
        const plan = await planScan(source, run.startedAt, deps);
        const scan = await fetchOpenStatesUntilCap(jurisdiction, config.openStatesCap, {
          maxPages,
          since: plan.since,
          sleep: deps.sleep,
          startPage: plan.startPage,
          skipCandidates: plan.skipCandidates,
        });
        const conflicts = await findSourceConflicts("openstates", scan.kept.map((row) => row.jurisdictionCode));
        if (conflicts.length) throw new SourceOverlapError(conflicts);
        return withCursor(plan, scan);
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
        results.push(await runOne("legiscan", async () => {
          const last = deps.lastSuccessfulRun
            ? await deps.lastSuccessfulRun("legiscan")
            : null;
          const scan = await fetchLegiScanUntilCap(sessionId, config.legiscanCap, body, {
            skipCandidates: decodeLegiScanCursor(last?.cursorAt),
          });
          return {
            kept: scan.kept,
            scanned: scan.scanned,
            stopReason: scan.stopReason,
            cursorAt: legiScanCursor(scan.nextSkip),
          };
        }));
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
  fetchCandidates: (run: { id: string; startedAt: Date }) => Promise<IngestScan>
): Promise<ScheduledSourceResult> {
  try {
    const result = await runIngest(source, fetchCandidates);
    return { source, ok: true, result };
  } catch (error) {
    console.error(`[ingest:${source}] failed`, error);
    return { source, ok: false, errorClass: classifyIngestError(error) };
  }
}
