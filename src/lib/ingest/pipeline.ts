import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { upsertInstruments } from "./index";
import type { CandidateScan } from "./candidate-filter";
import type { PillarMatch } from "./pillar-rules";

export type { CandidateScan } from "./candidate-filter";

/**
 * A candidate scan plus the run metadata persisted on `IngestRun`. Every
 * extra field is optional so plain `CandidateScan` fetchers keep working.
 */
export interface IngestScan extends CandidateScan {
  /** Why the scan stopped (`exhausted`, `cap_reached`, `page_budget`, ...). */
  stopReason?: string | null;
  /** Opaque resume cursor (see `schedule.ts`); null when nothing to resume. */
  cursorAt?: string | null;
  /** Pillar matches aligned with `kept`, if the scan already computed them. */
  matches?: readonly (readonly PillarMatch[])[];
}

export interface IngestPipelineResult {
  total: number;
  upserted: number;
  skipped: number;
  dropped: number;
  runId: string;
  stopReason: string | null;
  pillarCounts: Record<string, number>;
  cursorAt: string | null;
}

export function classifyIngestError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/SourceOverlap/.test(message)) return "SourceOverlap";
  if (/UnmappableResponse/.test(message)) return "UnmappableResponse";
  if (/is not set/i.test(message)) return "MissingApiKey";
  if (/session id/i.test(message)) return "MissingSessionId";
  if (/requires an explicit jurisdiction/i.test(message)) {
    return "MissingJurisdiction";
  }
  if (/timeout|aborted|AbortError/i.test(message)) return "UpstreamTimeout";
  if (/request failed|returned an error|status 5\d\d/i.test(message)) {
    return "UpstreamError";
  }
  if (/P20\d{2}|prisma|database/i.test(message)) return "DatabaseError";
  return "Unknown";
}

/**
 * Fetch already-filtered candidates, upsert them, and persist a run record.
 * Filtering belongs to the fetch step so that caps apply to kept rows, never to
 * raw rows before the keyword filter. Fetch and write failures are recorded as
 * FAILED with an error class (never the raw message, which can carry keys or
 * URLs) and then rethrown.
 */
export async function runIngest(
  source: string,
  fetchCandidates: (run: { id: string; startedAt: Date }) => Promise<IngestScan>
): Promise<IngestPipelineResult> {
  const run = await prisma.ingestRun.create({
    data: { source, status: "RUNNING" },
  });

  try {
    const scan = await fetchCandidates({
      id: run.id,
      startedAt: run.startedAt ?? new Date(),
    });
    const { kept, scanned } = scan;
    const dropped = Math.max(0, scanned - kept.length);
    const result = await upsertInstruments(
      kept,
      scan.matches ? { matches: scan.matches } : {}
    );
    const stopReason = scan.stopReason ?? null;
    const cursorAt = scan.cursorAt ?? null;
    const pillarCounts = result.pillarCounts ?? {};
    const finished = await prisma.ingestRun.update({
      where: { id: run.id },
      data: {
        status: "SUCCESS",
        finishedAt: new Date(),
        upserted: result.upserted,
        skipped: result.skipped,
        dropped,
        stopReason,
        cursorAt,
        pillarCounts: pillarCounts as Prisma.InputJsonObject,
      },
    });
    return {
      total: scanned,
      upserted: result.upserted,
      skipped: result.skipped,
      dropped,
      runId: finished.id,
      stopReason,
      pillarCounts,
      cursorAt,
    };
  } catch (error) {
    await prisma.ingestRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        finishedAt: new Date(),
        errorClass: classifyIngestError(error),
      },
    });
    throw error;
  }
}

export async function recordSkippedIngest(
  source: string,
  errorClass: string
): Promise<void> {
  const now = new Date();
  await prisma.ingestRun.create({
    data: {
      source,
      status: "FAILED",
      startedAt: now,
      finishedAt: now,
      errorClass,
    },
  });
}

/** The newest successful run for `source`, with its resume cursor. */
export async function getLastSuccessfulRun(
  source: string
): Promise<{ startedAt: Date; cursorAt: string | null; stopReason: string | null } | null> {
  const run = await prisma.ingestRun.findFirst({
    where: { source, status: "SUCCESS", finishedAt: { not: null } },
    orderBy: { finishedAt: "desc" },
    select: { startedAt: true, cursorAt: true, stopReason: true },
  });
  return run
    ? {
        startedAt: run.startedAt,
        cursorAt: run.cursorAt ?? null,
        stopReason: run.stopReason ?? null,
      }
    : null;
}

/**
 * Start time of the newest successful run for `source`, or null if there is
 * none. The start time (not the finish time) is the safe lower bound for the
 * next incremental fetch: anything updated while that run was in flight is
 * picked up again rather than missed.
 */
export async function getLastSuccessfulRunAt(
  source: string
): Promise<Date | null> {
  const run = await prisma.ingestRun.findFirst({
    where: { source, status: "SUCCESS", finishedAt: { not: null } },
    orderBy: { finishedAt: "desc" },
    select: { startedAt: true },
  });
  return run?.startedAt ?? null;
}
