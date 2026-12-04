import type { RawInstrument } from "./index";
import {
  isPillarId,
  matchPillars,
  normalizeCandidateText,
  PILLAR_IDS,
  scorePillar,
  TITLE_IX_TERMS,
  type PillarId,
  type PillarMatch,
} from "./pillar-rules";

// Re-exported so existing imports from this module keep working.
export { normalizeCandidateText, TITLE_IX_TERMS };

/**
 * Title IX candidate test. Phrases match on whole words (so `title 9` no
 * longer matches `title 90`), and Title IX's statutory and regulatory
 * citations (20 U.S.C. § 1681, 34 C.F.R. Part 106) also count.
 */
export function matchesTitleIxTerms(
  title: string,
  summary?: string | null
): boolean {
  const haystack = normalizeCandidateText(`${title} ${summary ?? ""}`);
  if (!haystack) return false;
  return scorePillar(haystack, "title_ix") !== null;
}

/** Title IX only, independent of `INGEST_PILLARS`, as before. */
export function selectCandidates(rows: RawInstrument[]): {
  kept: RawInstrument[];
  dropped: number;
} {
  const kept: RawInstrument[] = [];
  let dropped = 0;
  for (const row of rows) {
    if (matchesTitleIxTerms(row.title, row.rawSummary)) {
      kept.push(row);
    } else {
      dropped += 1;
    }
  }
  return { kept, dropped };
}

/**
 * Rows that passed the Title IX candidate filter, plus how many raw rows were
 * examined to find them. `scanned - kept.length` is what a run records as
 * `dropped`.
 */
export interface CandidateScan {
  kept: RawInstrument[];
  scanned: number;
}

/** Filter an already-fetched list. For callers that fetch a single page. */
export function filterCandidates(rows: RawInstrument[]): CandidateScan {
  return { kept: selectCandidates(rows).kept, scanned: rows.length };
}

/**
 * Per-pillar kept-row quotas. A pillar without an entry is unlimited. Like
 * {@link parsePillarCaps}, a non-positive cap is ignored rather than treated
 * as a zero quota, so the two never disagree about the same value.
 */
export type PillarCaps = Partial<Record<PillarId, number>>;

/**
 * Parse `INGEST_PILLAR_CAPS`-style text, e.g. `title_ix:100,ada_504:50`.
 * Unknown pillars and non-positive or non-numeric caps are ignored. A later
 * entry for the same pillar wins.
 */
export function parsePillarCaps(raw?: string): PillarCaps {
  const caps: PillarCaps = {};
  if (!raw?.trim()) return caps;
  for (const part of raw.split(",")) {
    const [rawId, rawCap, ...rest] = part.split(":");
    if (rest.length || rawCap === undefined) continue;
    const id = rawId.trim().toLowerCase();
    const capText = rawCap.trim();
    if (!isPillarId(id) || !/^\d+$/.test(capText)) continue;
    const cap = Number.parseInt(capText, 10);
    if (cap > 0) caps[id] = cap;
  }
  return caps;
}

export interface PillarSelection {
  kept: RawInstrument[];
  /** `matches[i]` are the pillar matches for `kept[i]`. */
  matches: PillarMatch[][];
  /** Rows that matched no enabled pillar or were over every matched quota. */
  dropped: number;
  /** Rows that matched at least one pillar but every matched quota was full. */
  overCap: number;
  /** Quota used per pillar. Never exceeds that pillar's positive cap. */
  pillarCounts: Record<PillarId, number>;
}

/**
 * Keep a row if ANY of its matched pillars still has quota left, so a new
 * pillar can never crowd Title IX out (and vice versa). A kept row uses one
 * slot from each matched pillar that still has room; pillars already full
 * are not charged.
 */
export function selectPillarCandidates(
  rows: readonly RawInstrument[],
  caps: PillarCaps,
  enabled: readonly PillarId[]
): PillarSelection {
  const pillarCounts = Object.fromEntries(
    PILLAR_IDS.map((id) => [id, 0])
  ) as Record<PillarId, number>;
  const hasRoom = (id: PillarId) => {
    const cap = caps[id];
    // Non-positive caps are ignored like missing ones, matching parsePillarCaps.
    if (cap === undefined || cap < 1) return true;
    return pillarCounts[id] < cap;
  };

  const kept: RawInstrument[] = [];
  const matches: PillarMatch[][] = [];
  let dropped = 0;
  let overCap = 0;

  for (const row of rows) {
    const rowMatches = matchPillars(row.title, row.rawSummary, enabled);
    if (!rowMatches.length) {
      dropped += 1;
      continue;
    }
    const withRoom = rowMatches.filter((m) => hasRoom(m.pillarId));
    if (!withRoom.length) {
      dropped += 1;
      overCap += 1;
      continue;
    }
    for (const m of withRoom) pillarCounts[m.pillarId] += 1;
    kept.push(row);
    matches.push(rowMatches);
  }

  return { kept, matches, dropped, overCap, pillarCounts };
}
