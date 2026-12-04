import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/db";
import { DEFAULT_PILLAR_ID, preserveLegacyTitleIxTriage } from "@/lib/triage";
import type { Instrument } from "@/types";
import {
  CITATION_SCORE,
  enabledPillarsFromEnv,
  matchPillars,
  PILLAR_IDS,
  type PillarId,
  type PillarMatch,
} from "./pillar-rules";

/**
 * A raw instrument as produced by an ingest adapter, before jurisdiction codes
 * are resolved to database ids. Adapters know jurisdiction codes (e.g. "US"),
 * not the cuid primary keys used internally.
 */
export interface RawInstrument {
  jurisdictionCode: string;
  type: Instrument["type"];
  identifier: string;
  title: string;
  status: Instrument["status"];
  source?: string | null;
  sourceId?: string | null;
  introducedAt: string | null;
  passedAt: string | null;
  effectiveAt: string | null;
  sourceUrl: string | null;
  rawSummary: string | null;
  /** Settings the instrument reaches (`k12`, `postsec`, `employment`), if known. */
  settings?: string[];
  /** Public comment deadline (proposed rules): ISO-8601 text or a Date. */
  commentsCloseAt?: string | Date | null;
  /**
   * Pillars the adapter itself attributes the row to (e.g. a CFR-part map),
   * merged with local text matches. A pillar present only here is recorded
   * with {@link CITATION_SCORE} and no matched terms.
   */
  pillars?: readonly PillarId[];
}

export type IngestOptions = Record<string, string | number>;

/**
 * An ingest adapter fetches raw instrument rows from an external source and
 * maps them to the source-agnostic {@link RawInstrument} shape. It does not
 * touch the database — that is {@link upsertInstruments}'s job.
 */
export interface IngestAdapter {
  readonly name: string;
  fetch(opts?: IngestOptions): Promise<RawInstrument[]>;
}

export interface IngestResult {
  total: number;
  upserted: number;
  skipped: number;
  /** Upserted rows per matched pillar id, e.g. `{ title_ix: 12 }`. */
  pillarCounts: Record<string, number>;
}

export interface UpsertInstrumentsOptions {
  /**
   * Pillar matches aligned with `rows` (`matches[i]` for `rows[i]`), e.g.
   * from `selectPillarCandidates`. When omitted, rows are matched locally
   * against `enabledPillars`.
   */
  matches?: readonly (readonly PillarMatch[])[];
  enabledPillars?: readonly PillarId[];
}

/** Upstream fetch calls are capped so a hung API cannot stall an ingest. */
export const FETCH_TIMEOUT_MS = 10_000;

export function parseSafeDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Rows per `$transaction`. A single unbounded transaction over a whole master
 * list (LegiScan returns tens of thousands of rows) can exceed statement and
 * lock timeouts, so upserts are batched.
 */
export const INGEST_CHUNK_SIZE = 50;

export function chunk<T>(items: T[], size = INGEST_CHUNK_SIZE): T[][] {
  if (size <= 0) throw new Error("chunk size must be positive");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function upsertOperation(
  tx: Prisma.TransactionClient,
  row: RawInstrument & { jurisdictionId: string },
  now: Date,
  existingId?: string
) {
  const introducedAt = parseSafeDate(row.introducedAt);
  const passedAt = parseSafeDate(row.passedAt);
  const effectiveAt = parseSafeDate(row.effectiveAt);
  const commentsCloseAt = parseSafeDate(row.commentsCloseAt);

  const updateData: Prisma.InstrumentUncheckedUpdateInput = {
    identifier: row.identifier,
    title: row.title,
    // Source-owned lifecycle status: refreshed on every re-ingest so a bill
    // that moved from PROPOSED to PASSED upstream is not frozen locally.
    status: row.status,
    sourceUrl: row.sourceUrl,
    rawSummary: row.rawSummary,
    lastCheckedAt: now,
  };

  if (row.source !== undefined) updateData.source = row.source;
  if (row.sourceId !== undefined) updateData.sourceId = row.sourceId;
  // Dates are source-owned and `null` means "the source did not report this
  // date", not "clear it". A reported date always overwrites; an absent one
  // leaves the previously known value intact.
  if (introducedAt) updateData.introducedAt = introducedAt;
  if (passedAt) updateData.passedAt = passedAt;
  if (effectiveAt) updateData.effectiveAt = effectiveAt;
  if (commentsCloseAt) updateData.commentsCloseAt = commentsCloseAt;
  // `settings` is editor-owned after creation: re-ingest never rewrites it.

  if (existingId) {
    return tx.instrument.update({ where: { id: existingId }, data: updateData });
  }

  return tx.instrument.upsert({
    where: {
      jurisdictionId_type_identifier: {
        jurisdictionId: row.jurisdictionId,
        type: row.type,
        identifier: row.identifier,
      },
    },
    create: {
      jurisdictionId: row.jurisdictionId,
      type: row.type,
      identifier: row.identifier,
      title: row.title,
      status: row.status,
      triageStatus: "UNREVIEWED",
      source: row.source ?? null,
      sourceId: row.sourceId ?? null,
      introducedAt,
      passedAt,
      effectiveAt,
      commentsCloseAt,
      settings: row.settings ?? [],
      sourceUrl: row.sourceUrl,
      rawSummary: row.rawSummary,
      lastCheckedAt: now,
    },
    update: updateData,
  });
}

/**
 * Record machine-owned match data for each matched pillar. Editor-owned
 * fields (`triageStatus`, `relevanceConfidence`, `stance`) are written only
 * when the row is first created and are never touched on update, so an
 * editor's RELEVANT / NOT_RELEVANT survives every re-ingest. A new `title_ix`
 * row starts from the legacy Title IX columns so a pre-pillar decision is
 * carried over rather than reset.
 */
async function upsertPillarRows(
  tx: Prisma.TransactionClient,
  instrument: {
    id: string;
    triageStatus: Prisma.InstrumentGetPayload<object>["triageStatus"];
    relevanceConfidence: number | null;
  },
  matches: readonly PillarMatch[]
): Promise<void> {
  if (matches.length === 0) return;
  if (!matches.some((m) => m.pillarId === DEFAULT_PILLAR_ID)) {
    await preserveLegacyTitleIxTriage(tx, instrument, { onlyDecided: true });
  }
  for (const match of matches) {
    const isTitleIx = match.pillarId === DEFAULT_PILLAR_ID;
    await tx.instrumentPillar.upsert({
      where: {
        instrumentId_pillarId: { instrumentId: instrument.id, pillarId: match.pillarId },
      },
      create: {
        instrumentId: instrument.id,
        pillarId: match.pillarId,
        triageStatus: isTitleIx ? instrument.triageStatus : "UNREVIEWED",
        relevanceConfidence: isTitleIx ? instrument.relevanceConfidence : null,
        matchScore: match.score,
        matchedTerms: [...match.terms],
      },
      update: {
        matchScore: match.score,
        matchedTerms: [...match.terms],
      },
    });
  }
}

/**
 * Upsert raw instruments, resolving jurisdiction codes to ids and keying on the
 * source identity `(source, sourceId)` when present, otherwise
 * `(jurisdictionId, type, identifier)`.
 *
 * Machine-owned fields (title, status, dates when the source reports them,
 * sourceUrl, rawSummary, lastCheckedAt) are updated on re-ingest. Ingestion
 * owns `status`: it is the source-of-record lifecycle state and is refreshed
 * every time, so a bill that advanced upstream is not frozen locally. There is
 * no editorial status override in the product, so no override layer is needed.
 * Editor-owned triage fields (triageStatus, relevanceConfidence) are never
 * touched on update. Rows whose jurisdiction code is not in the database are
 * skipped.
 *
 * Writes are batched into {@link INGEST_CHUNK_SIZE}-row `$transaction`s, and
 * each chunk commits on its own. A chunk that throws leaves earlier chunks
 * committed and the error is rethrown (never swallowed) so callers still fail
 * loudly. That is safe because the write is idempotent — it keys on
 * `(jurisdictionId, type, identifier)` and the update path only rewrites
 * source-owned fields — so retrying the same ingest converges instead of
 * duplicating rows.
 *
 * Rows are resolved and mapped one chunk at a time rather than as one array of
 * every pending operation, so a full-session ingest (LegiScan returns tens of
 * thousands of rows) does not hold several copies of the whole batch in memory.
 */
export async function upsertInstruments(
  rows: RawInstrument[],
  opts: UpsertInstrumentsOptions = {}
): Promise<IngestResult> {
  if (rows.length === 0) {
    return { total: 0, upserted: 0, skipped: 0, pillarCounts: {} };
  }
  const enabledPillars = opts.enabledPillars ?? enabledPillarsFromEnv();
  const matchesFor = (row: RawInstrument, index: number): readonly PillarMatch[] => {
    const base =
      opts.matches?.[index] ?? matchPillars(row.title, row.rawSummary, enabledPillars);
    const hinted = (row.pillars ?? []).filter(
      (id) => enabledPillars.includes(id) && !base.some((m) => m.pillarId === id)
    );
    if (hinted.length === 0) return base;
    const merged = [
      ...base,
      ...hinted.map((pillarId) => ({ pillarId, score: CITATION_SCORE, terms: [] })),
    ];
    return PILLAR_IDS.flatMap((id) => merged.filter((m) => m.pillarId === id));
  };
  const pillarCounts: Record<string, number> = {};

  const codes = [...new Set(rows.map((r) => r.jurisdictionCode))];
  const jurisdictions = await prisma.jurisdiction.findMany({
    where: { code: { in: codes } },
    select: { id: true, code: true },
  });
  const codeToId = new Map(jurisdictions.map((j) => [j.code, j.id]));

  const now = new Date();
  let upserted = 0;

  let offset = 0;
  for (const batch of chunk(rows)) {
    const batchOffset = offset;
    offset += batch.length;
    // Resolve jurisdiction ids per chunk; drop rows whose code is unknown.
    const resolved: Array<
      RawInstrument & { jurisdictionId: string; matches: readonly PillarMatch[] }
    > = [];
    batch.forEach((row, i) => {
      const jurisdictionId = codeToId.get(row.jurisdictionCode);
      if (jurisdictionId) {
        resolved.push({ ...row, jurisdictionId, matches: matchesFor(row, batchOffset + i) });
      }
    });

    if (resolved.length === 0) continue;

    await prisma.$transaction(
      async (tx) => {
        const pairs = resolved.flatMap((row) => row.source && row.sourceId
          ? [{ source: row.source, sourceId: row.sourceId }] : []);
        const existing = pairs.length ? await tx.instrument.findMany({
          where: { OR: pairs },
          select: { id: true, source: true, sourceId: true },
        }) : [];
        const bySource = new Map(existing.map((row) => [JSON.stringify([row.source, row.sourceId]), row.id]));
        for (const row of resolved) {
          const key = row.source && row.sourceId ? JSON.stringify([row.source, row.sourceId]) : null;
          const instrument = await upsertOperation(tx, row, now, key ? bySource.get(key) : undefined);
          if (key) bySource.set(key, instrument.id);
          await upsertPillarRows(tx, instrument, row.matches);
        }
      },
      { timeout: 30_000 }
    );

    upserted += resolved.length;
    for (const row of resolved) {
      for (const match of row.matches) {
        pillarCounts[match.pillarId] = (pillarCounts[match.pillarId] ?? 0) + 1;
      }
    }
  }

  return {
    total: rows.length,
    upserted,
    skipped: rows.length - upserted,
    pillarCounts,
  };
}

/**
 * Federal Register adapter. Loaded lazily so this module can keep exporting
 * `FETCH_TIMEOUT_MS` / types that `federal-register.ts` imports.
 */
export const federalRegisterAdapter: IngestAdapter = {
  name: "federalregister",
  async fetch(opts) {
    const { federalRegisterAdapter: adapter } = await import("./federal-register");
    return adapter.fetch(opts);
  },
};

export const courtListenerAdapter: IngestAdapter = {
  name: "courtlistener",
  async fetch(opts) {
    const { courtListenerAdapter: adapter } = await import("./courtlistener");
    return adapter.fetch(opts);
  },
};

export { LITIGATION_REFERENCE_LINKS } from "./courtlistener";
