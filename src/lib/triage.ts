import type { Prisma, TriageStatus as PrismaTriageStatus } from "@prisma/client";

/**
 * Title IX relevance determination represented as a single authoritative
 * status on `Instrument`:
 *
 *   - UNREVIEWED
 *   - RELEVANT
 *   - NOT_RELEVANT
 *
 * `relevanceConfidence` is optional metadata, not the status discriminator.
 */
export type TriageStatus = "UNREVIEWED" | "RELEVANT" | "NOT_RELEVANT";

export function triageStatus(
  status: PrismaTriageStatus | string
): TriageStatus {
  if (typeof status === "string") {
    const upper = status.toUpperCase();
    if (upper === "RELEVANT") return "RELEVANT";
    if (upper === "NOT_RELEVANT") return "NOT_RELEVANT";
    if (upper === "UNREVIEWED") return "UNREVIEWED";
  }
  return "UNREVIEWED";
}

/**
 * The Prisma `where` predicate that selects a triage status.
 * Uses `triageStatus` as the single source of truth.
 */
export function triageWhere(
  status: string
): Prisma.InstrumentWhereInput {
  const normalized = status.toUpperCase();
  switch (normalized) {
    case "RELEVANT":
      return { triageStatus: "RELEVANT" };
    case "NOT_RELEVANT":
      return { triageStatus: "NOT_RELEVANT" };
    case "UNREVIEWED":
      return { triageStatus: "UNREVIEWED" };
    default:
      return {};
  }
}

// ── Per-pillar triage (InstrumentPillar) ───────────────────

/** Canonical pillar ids (`PolicyPillar.id`). Mirrors `PILLAR_IDS` in pillar-rules. */
export const DEFAULT_PILLAR_ID = "title_ix";

/** `ViewState.p` URL tokens → canonical `PolicyPillar.id`. */
export const PILLAR_TOKEN_TO_ID = {
  ix: "title_ix",
  vi: "title_vi",
  vii: "title_vii",
  ada: "ada_504",
} as const satisfies Record<string, string>;

export type PolicyStanceValue = "PROTECTIVE" | "RESTRICTIVE" | "PROCEDURAL" | "UNCODED";

/**
 * Map view pillar tokens (`ix`, `vii`, ...) to pillar ids. Unknown tokens are
 * ignored; an empty result falls back to Title IX.
 */
export function pillarIdsFromTokens(tokens: readonly string[] | undefined): string[] {
  const ids: string[] = [];
  for (const token of tokens ?? []) {
    const id = (PILLAR_TOKEN_TO_ID as Record<string, string>)[token];
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids.length > 0 ? ids : [DEFAULT_PILLAR_ID];
}

/** Normalize a pillar-id list: unique, non-empty, defaulting to Title IX. */
export function normalizePillarIds(pillarIds: readonly string[] | undefined): string[] {
  const ids = [...new Set((pillarIds ?? []).filter(Boolean))];
  return ids.length > 0 ? ids : [DEFAULT_PILLAR_ID];
}

/**
 * Instruments whose triage for any of `pillarIds` is in `statuses` (and, if
 * given, whose stance for that same pillar is in `stances`).
 *
 * Per-pillar state lives on `InstrumentPillar`. The legacy
 * `Instrument.triageStatus` / `Instrument.stance` columns are Title IX's and
 * are consulted only for instruments that have no `InstrumentPillar` row at
 * all (pre-migration rows the backfill has not reached). An instrument that
 * already carries any pillar row is fully pillar-managed, so a Title VII-only
 * row never leaks into the Title IX queue through the legacy default.
 */
export function pillarScopeWhere(input: {
  pillarIds?: readonly string[];
  statuses: readonly PrismaTriageStatus[];
  stances?: readonly PolicyStanceValue[];
}): Prisma.InstrumentWhereInput {
  const pillarIds = normalizePillarIds(input.pillarIds);
  const stances = input.stances && input.stances.length > 0 ? [...input.stances] : null;

  const pillarRow: Prisma.InstrumentPillarWhereInput = {
    pillarId: pillarIds.length === 1 ? pillarIds[0] : { in: pillarIds },
    triageStatus:
      input.statuses.length === 1 ? input.statuses[0] : { in: [...input.statuses] },
  };
  if (stances) pillarRow.stance = { in: stances };
  const scoped: Prisma.InstrumentWhereInput = { pillars: { some: pillarRow } };

  if (!pillarIds.includes(DEFAULT_PILLAR_ID)) return scoped;

  const legacy: Prisma.InstrumentWhereInput = {
    pillars: { none: {} },
    triageStatus:
      input.statuses.length === 1 ? input.statuses[0] : { in: [...input.statuses] },
  };
  if (stances) legacy.stance = { in: stances };
  return { OR: [scoped, legacy] };
}

/** Effective triage for one pillar: its `InstrumentPillar` row, else legacy (Title IX only). */
export function effectivePillarTriage(
  row: {
    triageStatus: PrismaTriageStatus;
    relevanceConfidence: number | null;
    pillars?: {
      pillarId: string;
      triageStatus: PrismaTriageStatus;
      relevanceConfidence: number | null;
    }[];
  },
  pillarId: string = DEFAULT_PILLAR_ID
): { triageStatus: PrismaTriageStatus; relevanceConfidence: number | null } {
  const pillarRow = row.pillars?.find((p) => p.pillarId === pillarId);
  if (pillarRow) {
    return {
      triageStatus: pillarRow.triageStatus,
      relevanceConfidence: pillarRow.relevanceConfidence,
    };
  }
  // `pillars` undefined = not loaded; empty = legacy row with no pillar state.
  if (pillarId === DEFAULT_PILLAR_ID && (row.pillars?.length ?? 0) === 0) {
    return { triageStatus: row.triageStatus, relevanceConfidence: row.relevanceConfidence };
  }
  return { triageStatus: "UNREVIEWED", relevanceConfidence: null };
}

/**
 * Before a non-Title-IX pillar row is added to an instrument that has no
 * pillar rows yet, copy its legacy Title IX triage into a `title_ix` row so
 * the legacy fallback in {@link pillarScopeWhere} is not silently lost.
 *
 * `onlyDecided` skips the copy when the legacy status is still UNREVIEWED
 * (ingest uses it: an unreviewed legacy row that no longer matches Title IX
 * does not need to stay in the Title IX queue).
 */
export async function preserveLegacyTitleIxTriage(
  tx: Prisma.TransactionClient,
  instrument: {
    id: string;
    triageStatus: PrismaTriageStatus;
    relevanceConfidence: number | null;
  },
  opts: { onlyDecided?: boolean } = {}
): Promise<boolean> {
  const existing = await tx.instrumentPillar.count({
    where: { instrumentId: instrument.id },
  });
  if (existing > 0) return false;
  if (opts.onlyDecided && instrument.triageStatus === "UNREVIEWED") return false;
  await tx.instrumentPillar.create({
    data: {
      instrumentId: instrument.id,
      pillarId: DEFAULT_PILLAR_ID,
      triageStatus: instrument.triageStatus,
      relevanceConfidence: instrument.relevanceConfidence,
    },
  });
  return true;
}
