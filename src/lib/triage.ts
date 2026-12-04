import type { Prisma, TriageStatus as PrismaTriageStatus } from "@prisma/client";

/**
 * Relevance determination for one policy pillar, represented as a single
 * authoritative status on `InstrumentPillar`:
 *
 *   - UNREVIEWED
 *   - RELEVANT
 *   - NOT_RELEVANT
 *
 * `relevanceConfidence` is optional metadata, not the status discriminator.
 * (The legacy `Instrument.triageStatus` / `relevanceConfidence` columns were
 * dropped in 20261203060000_drop_legacy_instrument_triage.)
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
 * The `InstrumentPillar` predicate that selects a triage status.
 * Uses `InstrumentPillar.triageStatus` as the single source of truth.
 */
export function triageWhere(
  status: string
): Prisma.InstrumentPillarWhereInput {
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
 * Per-pillar state lives only on `InstrumentPillar`. An instrument with no
 * pillar row at all (e.g. an ingested row that matched no pillar rules) is
 * implicitly Title IX UNREVIEWED, so it stays in the Title IX review queue.
 * An instrument that already carries any pillar row is fully pillar-managed,
 * so a Title VII-only row never leaks into the Title IX queue.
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

  if (!pillarIds.includes(DEFAULT_PILLAR_ID) || !input.statuses.includes("UNREVIEWED")) {
    return scoped;
  }

  // Implicit Title IX UNREVIEWED row. Its stance is the instrument's own.
  const implicit: Prisma.InstrumentWhereInput = { pillars: { none: {} } };
  if (stances) implicit.stance = { in: stances };
  return { OR: [scoped, implicit] };
}

/**
 * Effective triage for one pillar: its `InstrumentPillar` row, else the
 * implicit default (UNREVIEWED, no confidence).
 */
export function effectivePillarTriage(
  row: {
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
  return { triageStatus: "UNREVIEWED", relevanceConfidence: null };
}

/**
 * Before a non-Title-IX pillar row is added to an instrument that has no
 * pillar rows yet, materialise its implicit Title IX UNREVIEWED state as a
 * real `title_ix` row, so the instrument does not silently drop out of the
 * Title IX queue once it becomes pillar-managed (see {@link pillarScopeWhere}).
 * The row inherits the instrument's stance, matching the implicit predicate.
 */
export async function materializeImplicitTitleIxRow(
  tx: Prisma.TransactionClient,
  instrumentId: string
): Promise<boolean> {
  const existing = await tx.instrumentPillar.count({
    where: { instrumentId },
  });
  if (existing > 0) return false;
  const instrument = await tx.instrument.findUnique({
    where: { id: instrumentId },
    select: { stance: true },
  });
  if (!instrument) return false;
  await tx.instrumentPillar.create({
    data: {
      instrumentId,
      pillarId: DEFAULT_PILLAR_ID,
      triageStatus: "UNREVIEWED",
      relevanceConfidence: null,
      stance: instrument.stance,
    },
  });
  return true;
}
