import { prisma } from "@/lib/db";
import type {
  CellNote,
  HeatmapSummary,
  Instrument,
  InstrumentStatus,
  InstrumentType,
  IssueTag,
  Jurisdiction,
  UserSummary,
} from "@/types";
import type { UserRole } from "@/lib/roles";
import type { TriageRelevanceFilter, UserListQuery } from "@/lib/search-params";
import {
  DEFAULT_PILLAR_ID,
  effectivePillarTriage,
  normalizePillarIds,
  pillarIdsFromTokens,
  pillarScopeWhere,
  triageWhere,
  type PolicyStanceValue,
} from "@/lib/triage";
import { Prisma } from "@prisma/client";
import {
  INSTRUMENT_STATUS_VALUES,
  INSTRUMENT_TYPE_VALUES,
  INSTRUMENT_TYPES,
  PILLARS,
  STATUSES,
  type Pillar,
  type ReviewState,
  type ViewState,
  viewStateToFilter as baseViewStateToFilter,
} from "@/lib/view-state";

export const INSTRUMENT_SETTINGS = ["k12", "postsec", "employment"] as const;
export type InstrumentSetting = (typeof INSTRUMENT_SETTINGS)[number];
export const POLICY_STANCES = [
  "PROTECTIVE",
  "RESTRICTIVE",
  "PROCEDURAL",
  "UNCODED",
] as const satisfies readonly PolicyStanceValue[];

/**
 * `ViewState` → query filter, adding the pillar scope from `p` (and the
 * setting / stance filters when a view state carries them as `e` / `sd`).
 */
export function viewStateToFilter(
  state: ViewState,
  issueTags: readonly { id: string; slug: string }[]
): InstrumentViewFilter {
  const filter: InstrumentViewFilter = {
    ...baseViewStateToFilter(state, issueTags),
    pillarIds: pillarIdsFromTokens(state.p),
  };
  const extra = state as ViewState & { e?: readonly string[]; sd?: readonly string[] };
  const settings = (extra.e ?? []).filter((v): v is InstrumentSetting =>
    (INSTRUMENT_SETTINGS as readonly string[]).includes(v)
  );
  if (settings.length > 0) filter.settings = settings;
  const stances = (extra.sd ?? [])
    .map((v) => v.toUpperCase())
    .filter((v): v is PolicyStanceValue =>
      (POLICY_STANCES as readonly string[]).includes(v)
    );
  if (stances.length > 0) filter.stances = stances;
  return filter;
}

export const cellNoteInclude = {
  jurisdiction: true,
  issueTag: true,
  author: { select: { id: true, name: true } },
} satisfies Prisma.CellNoteInclude;

export const instrumentNoteInclude = {
  author: { select: { id: true, name: true } },
} satisfies Prisma.InstrumentNoteInclude;

export const instrumentInclude = {
  jurisdiction: true,
  issueTags: { include: { issueTag: { include: { parent: true } } } },
  pillars: true,
} satisfies Prisma.InstrumentInclude;

export const instrumentWithNotesInclude = {
  jurisdiction: true,
  issueTags: { include: { issueTag: { include: { parent: true } } } },
  pillars: true,
  notes: {
    include: instrumentNoteInclude,
    orderBy: { createdAt: "desc" },
  },
} satisfies Prisma.InstrumentInclude;

/**
 * Widening of the no-notes payload used by comparison views: `notes` is absent
 * there but present (ordered) on triage/editor rows. Access stays
 * optional-chained so both shapes flow through `toInstrument`.
 */
type InstrumentRow = Omit<
  Prisma.InstrumentGetPayload<{ include: typeof instrumentInclude }>,
  "pillars" | "issueTags"
> & {
  /**
   * Required: per-pillar triage lives only on `InstrumentPillar`, so a row
   * loaded without it would silently map every pillar to UNREVIEWED.
   */
  pillars: Prisma.InstrumentPillarGetPayload<object>[];
  issueTags: Array<{
    issueTag: Prisma.IssueTagGetPayload<object> & {
      parent?: Prisma.IssueTagGetPayload<object> | null;
    };
  }>;
  notes?: Prisma.InstrumentNoteGetPayload<{
    include: typeof instrumentNoteInclude;
  }>[];
};

function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function toJurisdiction(row: {
  id: string;
  code: string;
  name: string;
  level: Jurisdiction["level"];
}): Jurisdiction {
  return { id: row.id, code: row.code, name: row.name, level: row.level };
}

function toIssueTag(row: {
  id: string;
  slug: string;
  label: string;
  sortOrder: number;
  description: string | null;
}): IssueTag {
  return {
    id: row.id,
    slug: row.slug,
    label: row.label,
    sortOrder: row.sortOrder,
    description: row.description,
  };
}

type IssueTagLink = {
  issueTag: Parameters<typeof toIssueTag>[0] & {
    parent?: Parameters<typeof toIssueTag>[0] | null;
  };
};

/**
 * Matrix cells key on top-level tag ids. An instrument tagged only with a
 * sub-tag (`campus-sa-clery`) must also appear in the parent row (`harassment`).
 * Actual child links are kept so filters and triage still see the sub-tag.
 */
export function matrixIssueTags(links: IssueTagLink[]): { issueTag: IssueTag }[] {
  const byId = new Map<string, IssueTag>();
  for (const link of links) {
    const tag = toIssueTag(link.issueTag);
    byId.set(tag.id, tag);
    if (link.issueTag.parent) {
      const parent = toIssueTag(link.issueTag.parent);
      byId.set(parent.id, parent);
    }
  }
  return [...byId.values()].map((issueTag) => ({ issueTag }));
}

/**
 * Map a row to the API shape. `triageStatus` / `relevanceConfidence` are the
 * effective values for `pillarId` (its `InstrumentPillar` row, else the
 * implicit UNREVIEWED default).
 */
export function toInstrument(
  row: InstrumentRow,
  pillarId: string = DEFAULT_PILLAR_ID,
  opts: { rollupSubtags?: boolean } = {}
): Instrument {
  const triage = effectivePillarTriage(row, pillarId);
  return {
    id: row.id,
    jurisdictionId: row.jurisdictionId,
    type: row.type,
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    triageStatus: triage.triageStatus,
    source: row.source,
    sourceId: row.sourceId,
    introducedAt: iso(row.introducedAt),
    passedAt: iso(row.passedAt),
    effectiveAt: iso(row.effectiveAt),
    sourceUrl: row.sourceUrl,
    rawSummary: row.rawSummary,
    relevanceConfidence: triage.relevanceConfidence,
    jurisdiction: toJurisdiction(row.jurisdiction),
    issueTags: opts.rollupSubtags
      ? matrixIssueTags(row.issueTags)
      : row.issueTags.map((link) => ({
          issueTag: toIssueTag(link.issueTag),
        })),
    notes: row.notes?.map((n) => ({
      id: n.id,
      instrumentId: n.instrumentId,
      authorId: n.authorId,
      body: n.body,
      createdAt: n.createdAt.toISOString(),
      updatedAt: n.updatedAt.toISOString(),
      author: n.author ? { id: n.author.id, name: n.author.name } : null,
    })),
  };
}

export function toCellNote(
  row: Prisma.CellNoteGetPayload<{ include: typeof cellNoteInclude }>
): CellNote {
  return {
    id: row.id,
    jurisdictionId: row.jurisdictionId,
    issueTagId: row.issueTagId,
    authorId: row.authorId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    jurisdiction: toJurisdiction(row.jurisdiction),
    issueTag: toIssueTag(row.issueTag),
    author: row.author ? { id: row.author.id, name: row.author.name } : null,
  };
}

export async function getJurisdictions(): Promise<Jurisdiction[]> {
  const rows = await prisma.jurisdiction.findMany({
    orderBy: [{ level: "asc" }, { code: "asc" }],
  });
  return rows.map(toJurisdiction);
}

/**
 * Matrix rows: top-level tags of the requested pillars. SV/DV/SA sub-tags
 * (`parentId`) are never matrix rows; they ride along as `children`.
 */
export function matrixIssueTagWhere(
  pillarIds?: readonly string[]
): Prisma.IssueTagWhereInput {
  const ids = normalizePillarIds(pillarIds);
  return {
    pillarId: ids.length === 1 ? ids[0] : { in: ids },
    parentId: null,
  };
}

/** Title IX matrix rows (the Phase 0 default). */
export const MATRIX_ISSUE_TAG_WHERE = matrixIssueTagWhere([DEFAULT_PILLAR_ID]);

export interface IssueTagWithChildren extends IssueTag {
  pillarId: string;
  parentId: string | null;
  /** SV/DV/SA-style sub-tags, in sort order. */
  children: IssueTag[];
}

/**
 * Top-level tags for `pillarIds` (default Title IX), ordered by pillar then
 * tag sort order, each with its sub-tags. Matrix row counts are unchanged
 * because sub-tags are nested rather than returned as rows.
 */
export async function getIssueTags(
  pillarIds?: readonly string[]
): Promise<IssueTagWithChildren[]> {
  const rows = await prisma.issueTag.findMany({
    where: matrixIssueTagWhere(pillarIds),
    orderBy: [{ pillar: { sortOrder: "asc" } }, { sortOrder: "asc" }],
    include: { children: { orderBy: { sortOrder: "asc" } } },
  });
  return rows.map((row) => ({
    ...toIssueTag(row),
    pillarId: row.pillarId,
    parentId: row.parentId,
    children: (row.children ?? []).map(toIssueTag),
  }));
}

/** Untagged within the pillar scope: no tag (or sub-tag) of these pillars. */
function untaggedInPillarsWhere(
  pillarIds: readonly string[]
): Prisma.InstrumentWhereInput {
  const ids = normalizePillarIds(pillarIds);
  return {
    issueTags: {
      none: { issueTag: { pillarId: ids.length === 1 ? ids[0] : { in: ids } } },
    },
  };
}

/** A tag id matches itself or any of its sub-tags (`harassment` ⊇ `campus-sa-clery`). */
function tagMatchWhere(tagIds: readonly string[]): Prisma.InstrumentIssueTagWhereInput {
  const ids = [...tagIds];
  return {
    OR: [
      { issueTagId: ids.length === 1 ? ids[0] : { in: ids } },
      { issueTag: { parentId: ids.length === 1 ? ids[0] : { in: ids } } },
    ],
  };
}

export function instrumentComparisonWhere(input: {
  jurisdictionIds: string[];
  issueTagIds: string[];
  pillarIds?: string[];
}): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {
    jurisdictionId: { in: input.jurisdictionIds },
    AND: [pillarScopeWhere({ pillarIds: input.pillarIds, statuses: ["RELEVANT"] })],
  };

  if (input.issueTagIds.length > 0) {
    where.issueTags = { some: tagMatchWhere(input.issueTagIds) };
  }

  return where;
}

export function cellNoteComparisonWhere(input: {
  jurisdictionIds: string[];
  issueTagIds: string[];
  /** When given (and no tag filter), notes are limited to these pillars' tags. */
  pillarIds?: string[];
}): Prisma.CellNoteWhereInput {
  const where: Prisma.CellNoteWhereInput = {
    jurisdictionId: { in: input.jurisdictionIds },
  };

  if (input.issueTagIds.length > 0) {
    where.issueTagId = { in: input.issueTagIds };
  } else if (input.pillarIds && input.pillarIds.length > 0) {
    const ids = normalizePillarIds(input.pillarIds);
    where.issueTag = { pillarId: ids.length === 1 ? ids[0] : { in: ids } };
  }

  return where;
}

/**
 * Non-jurisdiction filters compiled by `instrumentViewWhere`. Every field is
 * optional; an empty filter compiles to the same WHERE as
 * `instrumentComparisonWhere` with no tags.
 */
export interface InstrumentViewFilter {
  /** `st` — Prisma status enum values. Empty/undefined = all. */
  statuses?: InstrumentStatus[];
  /** `it` — Prisma type enum values. Empty/undefined = all. */
  types?: InstrumentType[];
  /** `src` — ingest source names. Empty/undefined = all. */
  sources?: string[];
  /**
   * `rv` — must already be role-clamped by `parseView`. `"verified"` (default)
   * = triaged RELEVANT; `"all"` also includes UNREVIEWED rows (never
   * NOT_RELEVANT).
   */
  reviewState?: ReviewState;
  /** Issue-tag ids resolved from `t` slugs. Empty/undefined = all. */
  tagIds?: string[];
  /** `tl` — `"or"` (default): any tag; `"and"`: every tag. */
  tagLogic?: "or" | "and";
  /** Pillar ids (`p` mapped through `pillarIdsFromTokens`). Default Title IX. */
  pillarIds?: string[];
  /** `e` — settings the instrument reaches (any of). Empty/undefined = all. */
  settings?: InstrumentSetting[];
  /** `sd` — per-pillar editor stance (any of). Empty/undefined = all. */
  stances?: PolicyStanceValue[];
}

function reviewStatuses(
  reviewState: ReviewState | undefined
): ("RELEVANT" | "UNREVIEWED")[] {
  return reviewState === "all" ? ["RELEVANT", "UNREVIEWED"] : ["RELEVANT"];
}

/** Pillar-scoped review-state predicate (with optional per-pillar stance). */
function reviewScopeWhere(
  filter: Pick<InstrumentViewFilter, "reviewState" | "pillarIds" | "stances">
): Prisma.InstrumentWhereInput {
  return pillarScopeWhere({
    pillarIds: filter.pillarIds,
    statuses: reviewStatuses(filter.reviewState),
    stances: filter.stances,
  });
}

function knownSettings(values: readonly string[] | undefined): InstrumentSetting[] {
  return [...new Set(values ?? [])].filter((v): v is InstrumentSetting =>
    (INSTRUMENT_SETTINGS as readonly string[]).includes(v)
  );
}

function knownStances(values: readonly string[] | undefined): PolicyStanceValue[] {
  return [...new Set(values ?? [])].filter((v): v is PolicyStanceValue =>
    (POLICY_STANCES as readonly string[]).includes(v)
  );
}

function knownStatuses(values: InstrumentStatus[] | undefined): InstrumentStatus[] {
  return (values ?? []).filter((s) =>
    (INSTRUMENT_STATUS_VALUES as readonly string[]).includes(s)
  );
}

function knownTypes(values: InstrumentType[] | undefined): InstrumentType[] {
  return (values ?? []).filter((t) =>
    (INSTRUMENT_TYPE_VALUES as readonly string[]).includes(t)
  );
}

/** Parameterized `IN (...)` list; never interpolates values into SQL text. */
function sqlInList(values: readonly string[]): Prisma.Sql {
  return Prisma.join(
    values.map((value) => Prisma.sql`${value}`),
    ", "
  );
}

/**
 * Single WHERE builder for the filtered public view. AND-of-tags is N ANDed
 * `some` clauses: Prisma `every` would mean "all of the instrument's tags are
 * in the set", which also matches untagged rows.
 *
 * Triage (and stance) are read per pillar from `InstrumentPillar`; a row with
 * no pillar state is implicitly Title IX UNREVIEWED (see `pillarScopeWhere`).
 */
export function instrumentViewWhere(
  input: { jurisdictionIds?: string[] } & InstrumentViewFilter
): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {};
  const and: Prisma.InstrumentWhereInput[] = [
    reviewScopeWhere({ ...input, stances: knownStances(input.stances) }),
  ];

  if (input.jurisdictionIds) {
    where.jurisdictionId = { in: input.jurisdictionIds };
  }

  const statuses = knownStatuses(input.statuses);
  if (statuses.length > 0) {
    where.status = { in: statuses };
  }
  const types = knownTypes(input.types);
  if (types.length > 0) {
    where.type = { in: types };
  }
  if (input.sources && input.sources.length > 0) {
    where.source = { in: input.sources };
  }
  const settings = knownSettings(input.settings);
  if (settings.length > 0) {
    where.settings = { hasSome: settings };
  }

  const tagIds = input.tagIds ?? [];
  if (tagIds.length === 1 || (tagIds.length > 1 && input.tagLogic !== "and")) {
    where.issueTags = { some: tagMatchWhere(tagIds) };
  } else if (tagIds.length > 1) {
    for (const id of tagIds) {
      and.push({ issueTags: { some: tagMatchWhere([id]) } });
    }
  }

  where.AND = and;
  return where;
}

/** Cap on `it` / `st` / `p` tokens accepted by the list API. */
export const MAX_INSTRUMENT_LIST_FILTER_TOKENS = 16;

export type InstrumentListFilterQuery =
  | { ok: true; filter: InstrumentViewFilter | null }
  | { ok: false; error: string };

function readListTokens(params: URLSearchParams, name: string): string[] {
  return params
    .getAll(name)
    .flatMap((v) => v.split(","))
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Optional `GET /api/instruments` filters, using the public view's URL
 * vocabulary: `it` (instrument types, e.g. `it=ordinance`), `st` (statuses)
 * and `p` (pillar tokens `ix`, `vi`, `vii`, `ada`; default Title IX). Each
 * accepts repeated or comma-separated values. Unknown values are rejected
 * rather than silently widening the result. `filter: null` means none were
 * given, so callers keep the legacy comparison WHERE unchanged.
 */
export function parseInstrumentListFilter(
  params: URLSearchParams,
  opts: { enabledPillars?: readonly string[] } = {}
): InstrumentListFilterQuery {
  const enabledTokens =
    opts.enabledPillars === undefined
      ? null
      : new Set(opts.enabledPillars.filter((t): t is Pillar => (PILLARS as readonly string[]).includes(t)));
  const lists = {
    it: { values: readListTokens(params, "it"), allowed: INSTRUMENT_TYPES as readonly string[] },
    st: { values: readListTokens(params, "st"), allowed: STATUSES as readonly string[] },
    p: { values: readListTokens(params, "p"), allowed: PILLARS as readonly string[] },
  };
  let total = 0;
  for (const [name, { values, allowed }] of Object.entries(lists)) {
    total += values.length;
    const unknown = values.find((v) => !allowed.includes(v));
    if (unknown !== undefined) {
      return { ok: false, error: `Unknown ${name} value "${unknown.slice(0, 40)}"` };
    }
    if (name === "p" && enabledTokens) {
      const disabled = values.find((v) => !enabledTokens.has(v as Pillar));
      if (disabled !== undefined) {
        return { ok: false, error: `Pillar "${disabled.slice(0, 40)}" is not enabled` };
      }
    }
  }
  if (total > MAX_INSTRUMENT_LIST_FILTER_TOKENS) {
    return { ok: false, error: `At most ${MAX_INSTRUMENT_LIST_FILTER_TOKENS} it/st/p values` };
  }
  // Omitting `p` means the legacy Title IX scope. Do not let that implicit
  // default bypass feature flags when Title IX is disabled.
  if (lists.p.values.length === 0 && enabledTokens && !enabledTokens.has("ix")) {
    return { ok: false, error: 'Pillar "ix" is not enabled' };
  }
  if (total === 0) return { ok: true, filter: null };

  const uniq = (values: string[]) => [...new Set(values)];
  const filter: InstrumentViewFilter = {
    types: uniq(lists.it.values).map((t) => t.toUpperCase() as InstrumentType),
    statuses: uniq(lists.st.values).map((s) => s.toUpperCase() as InstrumentStatus),
  };
  if (lists.p.values.length > 0) filter.pillarIds = pillarIdsFromTokens(uniq(lists.p.values));
  return { ok: true, filter };
}

/** True when the filter would not narrow the default comparison. */
export function isEmptyViewFilter(filter: InstrumentViewFilter | undefined): boolean {
  return (
    !filter ||
    ((filter.statuses?.length ?? 0) === 0 &&
      (filter.types?.length ?? 0) === 0 &&
      (filter.sources?.length ?? 0) === 0 &&
      (filter.tagIds?.length ?? 0) === 0 &&
      knownSettings(filter.settings).length === 0 &&
      knownStances(filter.stances).length === 0 &&
      isDefaultPillarScope(filter.pillarIds) &&
      (filter.reviewState ?? "verified") === "verified")
  );
}

function isDefaultPillarScope(pillarIds: readonly string[] | undefined): boolean {
  const ids = normalizePillarIds(pillarIds);
  return ids.length === 1 && ids[0] === DEFAULT_PILLAR_ID;
}

export async function getInstrumentsForComparison(input: {
  jurisdictionIds: string[];
  issueTagIds?: string[];
  filter?: InstrumentViewFilter;
}): Promise<Instrument[]> {
  const where = input.filter
    ? instrumentViewWhere({
        jurisdictionIds: input.jurisdictionIds,
        ...input.filter,
        tagIds: input.filter.tagIds ?? input.issueTagIds,
      })
    : instrumentComparisonWhere({
        jurisdictionIds: input.jurisdictionIds,
        issueTagIds: input.issueTagIds ?? [],
      });
  const pillarId = normalizePillarIds(input.filter?.pillarIds)[0];
  const rows = await prisma.instrument.findMany({
    where,
    include: instrumentInclude,
    orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
  });
  return rows.map((row) => toInstrument(row, pillarId, { rollupSubtags: true }));
}

export async function getCellNotesForComparison(input: {
  jurisdictionIds: string[];
  issueTagIds?: string[];
  pillarIds?: string[];
}): Promise<CellNote[]> {
  const rows = await prisma.cellNote.findMany({
    where: cellNoteComparisonWhere({
      jurisdictionIds: input.jurisdictionIds,
      issueTagIds: input.issueTagIds ?? [],
      pillarIds: input.pillarIds,
    }),
    include: cellNoteInclude,
  });
  return rows.map(toCellNote);
}

export interface ComparisonFilterSummary {
  jurisdictionId: string;
  /** Rows matching only the jurisdiction and (role-clamped) review state. */
  total: number;
  /** Rows matching every active filter. */
  shown: number;
  /**
   * Untagged rows that pass every non-tag filter but are hidden because a tag
   * filter is active. Always 0 without a tag filter.
   */
  untaggedHidden: number;
}

/**
 * Per-jurisdiction counts behind the honest empty states. Runs the `groupBy`
 * calls in parallel with `Promise.all` (`db.ts` rejects batch `$transaction`).
 */
export async function getComparisonFilterSummary(
  jurisdictionIds: string[],
  filter: InstrumentViewFilter = {}
): Promise<ComparisonFilterSummary[]> {
  if (jurisdictionIds.length === 0) return [];

  const tagFiltered = (filter.tagIds?.length ?? 0) > 0;
  const base: Prisma.InstrumentWhereInput = {
    jurisdictionId: { in: jurisdictionIds },
    AND: [reviewScopeWhere({ pillarIds: filter.pillarIds, reviewState: filter.reviewState })],
  };

  const [totals, shown, untagged] = await Promise.all([
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: base,
      _count: { id: true },
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: instrumentViewWhere({ jurisdictionIds, ...filter }),
      _count: { id: true },
    }),
    tagFiltered
      ? prisma.instrument.groupBy({
          by: ["jurisdictionId"],
          where: {
            AND: [
              instrumentViewWhere({ jurisdictionIds, ...filter, tagIds: [] }),
              untaggedInPillarsWhere(normalizePillarIds(filter.pillarIds)),
            ],
          },
          _count: { id: true },
        })
      : Promise.resolve([] as { jurisdictionId: string; _count: { id: number } }[]),
  ]);

  const totalMap = new Map(totals.map((g) => [g.jurisdictionId, g._count.id]));
  const shownMap = new Map(shown.map((g) => [g.jurisdictionId, g._count.id]));
  const untaggedMap = new Map(
    untagged.map((g) => [g.jurisdictionId, g._count.id])
  );

  return jurisdictionIds.map((jurisdictionId) => ({
    jurisdictionId,
    total: totalMap.get(jurisdictionId) ?? 0,
    shown: shownMap.get(jurisdictionId) ?? 0,
    untaggedHidden: untaggedMap.get(jurisdictionId) ?? 0,
  }));
}

const FALLBACK_DEFAULT_STATE_CODES = ["CA", "TX"] as const;

/**
 * Cold-open comparison when `?j=` is absent: federal plus two states. Prefers
 * two state jurisdictions that already have relevant instruments; otherwise
 * falls back to CA and TX when those rows exist.
 */
export async function getDefaultComparisonCodes(
  jurisdictions: Jurisdiction[],
  filter?: InstrumentViewFilter
): Promise<string[]> {
  const byCode = new Map(jurisdictions.map((j) => [j.code, j]));
  const federal = byCode.get("US");

  const stateList = jurisdictions.filter((j) => j.level === "STATE");

  const counts = await prisma.instrument.groupBy({
    by: ["jurisdictionId"],
    where: isEmptyViewFilter(filter)
      ? pillarScopeWhere({ statuses: ["RELEVANT"] })
      : instrumentViewWhere({ ...filter }),
    _count: { id: true },
  });
  const countById = new Map(
    counts.map((c) => [c.jurisdictionId, c._count.id])
  );

  const statesWithData = stateList
    .filter((j) => (countById.get(j.id) ?? 0) > 0)
    .sort(
      (a, b) =>
        (countById.get(b.id) ?? 0) - (countById.get(a.id) ?? 0)
    );

  const picked = new Map<string, Jurisdiction>();

  for (const j of statesWithData) {
    if (picked.size >= 2) break;
    picked.set(j.code, j);
  }

  if (picked.size < 2) {
    for (const code of FALLBACK_DEFAULT_STATE_CODES) {
      const j = byCode.get(code);
      if (j && j.level === "STATE" && !picked.has(code)) {
        picked.set(code, j);
      }
      if (picked.size >= 2) break;
    }
  }

  if (picked.size < 2) {
    for (const j of stateList) {
      if (!picked.has(j.code)) picked.set(j.code, j);
      if (picked.size >= 2) break;
    }
  }

  const stateCodes = [...picked.keys()].slice(0, 2);

  if (federal && stateCodes.length >= 2) {
    return ["US", ...stateCodes];
  }
  if (federal && stateCodes.length === 1) {
    return ["US", stateCodes[0]];
  }
  if (stateCodes.length >= 2) {
    return stateCodes.slice(0, 2);
  }
  if (federal) {
    const one =
      stateCodes[0] ?? stateList.find((j) => j.code !== "US")?.code;
    return one ? ["US", one] : [federal.code];
  }
  return stateCodes;
}

const TRIAGE_STATUSES = ["UNREVIEWED", "RELEVANT", "NOT_RELEVANT"] as const;

/**
 * Triage queue predicate for one pillar (default Title IX). Status comes from
 * that pillar's `InstrumentPillar` row; "untagged" means no tag of that
 * pillar, so another pillar's tags never hide a row from this queue.
 */
export function instrumentTriageWhere(input: {
  jurisdictionId?: string;
  status?: InstrumentStatus;
  relevance: TriageRelevanceFilter;
  pillarId?: string;
}): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {};
  const pillarIds = [input.pillarId ?? DEFAULT_PILLAR_ID];

  if (input.jurisdictionId) {
    where.jurisdictionId = input.jurisdictionId;
  }

  if (input.status) {
    where.status = input.status;
  }

  if (input.relevance === "relevant_untagged") {
    where.AND = [
      pillarScopeWhere({ pillarIds, statuses: ["RELEVANT"] }),
      untaggedInPillarsWhere(pillarIds),
    ];
    return where;
  }

  if (input.relevance !== "all") {
    const status = triageWhere(input.relevance).triageStatus;
    if (typeof status === "string") {
      where.AND = [pillarScopeWhere({ pillarIds, statuses: [status] })];
    }
  } else {
    // "All" means every row in this pillar's queue, never other pillars' rows.
    where.AND = [pillarScopeWhere({ pillarIds, statuses: [...TRIAGE_STATUSES] })];
  }

  return where;
}

export async function getInstrumentsForTriage(input: {
  jurisdictionCode?: string;
  status?: InstrumentStatus;
  relevance: TriageRelevanceFilter;
  limit?: number;
  pillarId?: string;
}): Promise<Instrument[]> {
  let jurisdictionId: string | undefined;

  if (input.jurisdictionCode) {
    const jur = await prisma.jurisdiction.findUnique({
      where: { code: input.jurisdictionCode },
      select: { id: true },
    });
    if (!jur) return [];
    jurisdictionId = jur.id;
  }

  const rows = await prisma.instrument.findMany({
    where: instrumentTriageWhere({
      jurisdictionId,
      status: input.status,
      relevance: input.relevance,
      pillarId: input.pillarId,
    }),
    include: instrumentWithNotesInclude,
    orderBy: [{ lastCheckedAt: "desc" }, { createdAt: "desc" }],
    take: input.limit ?? 50,
  });

  return rows.map((row) => toInstrument(row, input.pillarId));
}

export interface TriageQueueCounts {
  unreviewed: number;
  relevantUntagged: number;
}

export async function getTriageQueueCounts(
  pillarId: string = DEFAULT_PILLAR_ID
): Promise<TriageQueueCounts> {
  const [unreviewed, relevantUntagged] = await Promise.all([
    prisma.instrument.count({
      where: instrumentTriageWhere({ relevance: "unreviewed", pillarId }),
    }),
    prisma.instrument.count({
      where: instrumentTriageWhere({ relevance: "relevant_untagged", pillarId }),
    }),
  ]);
  return { unreviewed, relevantUntagged };
}

export interface PublicFreshness {
  lastSuccessfulRunAt: string | null;
  lastSuccessfulSource: string | null;
  lastFailedRunAt: string | null;
  lastFailedErrorClass: string | null;
  oldestLastCheckedAt: string | null;
  newestLastCheckedAt: string | null;
}

/**
 * Freshness is a stored ingest run when one exists. Instrument timestamps are
 * the fallback for a fixture-only database that has not run adapters yet.
 */
export async function getPublicFreshness(): Promise<PublicFreshness> {
  const [successful, failed, oldest, newest] = await Promise.all([
    // Geo/reference runs (source "geo:*") are not legislative refreshes and
    // must not mark legislative data as current.
    prisma.ingestRun.findFirst({
      where: {
        status: "SUCCESS",
        finishedAt: { not: null },
        NOT: { source: { startsWith: "geo:" } },
      },
      orderBy: { finishedAt: "desc" },
      select: { finishedAt: true, source: true },
    }),
    prisma.ingestRun.findFirst({
      where: {
        status: "FAILED",
        finishedAt: { not: null },
        NOT: { source: { startsWith: "geo:" } },
      },
      orderBy: { finishedAt: "desc" },
      select: { finishedAt: true, errorClass: true },
    }),
    prisma.instrument.findFirst({
      where: { lastCheckedAt: { not: null } },
      orderBy: { lastCheckedAt: "asc" },
      select: { lastCheckedAt: true },
    }),
    prisma.instrument.findFirst({
      where: { lastCheckedAt: { not: null } },
      orderBy: { lastCheckedAt: "desc" },
      select: { lastCheckedAt: true },
    }),
  ]);

  return {
    lastSuccessfulRunAt: successful?.finishedAt?.toISOString() ?? null,
    lastSuccessfulSource: successful?.source ?? null,
    lastFailedRunAt: failed?.finishedAt?.toISOString() ?? null,
    lastFailedErrorClass: failed?.errorClass ?? null,
    oldestLastCheckedAt: oldest?.lastCheckedAt?.toISOString() ?? null,
    newestLastCheckedAt: newest?.lastCheckedAt?.toISOString() ?? null,
  };
}

/**
 * SQL twin of `pillarScopeWhere` over alias `i` (instruments): a matching
 * `instrument_pillars` row, or — for Title IX UNREVIEWED only — an instrument
 * with no pillar row at all (implicitly Title IX UNREVIEWED).
 */
export function pillarScopeSql(input: {
  pillarIds?: readonly string[];
  statuses: readonly string[];
  stances?: readonly string[];
}): Prisma.Sql {
  const pillarIds = normalizePillarIds(input.pillarIds);
  const stances = input.stances && input.stances.length > 0 ? input.stances : null;
  const rowStance = stances
    ? Prisma.sql` AND ip.stance::text IN (${sqlInList(stances)})`
    : Prisma.empty;
  const scoped = Prisma.sql`EXISTS (SELECT 1 FROM instrument_pillars ip WHERE ip.instrument_id = i.id AND ip.pillar_id IN (${sqlInList(pillarIds)}) AND ip.triage_status::text IN (${sqlInList(input.statuses)})${rowStance})`;
  if (!pillarIds.includes(DEFAULT_PILLAR_ID) || !input.statuses.includes("UNREVIEWED")) {
    return scoped;
  }
  const implicitStance = stances
    ? Prisma.sql` AND i.stance::text IN (${sqlInList(stances)})`
    : Prisma.empty;
  return Prisma.sql`(${scoped} OR (NOT EXISTS (SELECT 1 FROM instrument_pillars ip0 WHERE ip0.instrument_id = i.id)${implicitStance}))`;
}

/** Tag-link predicate over alias `t` (issue_tags): the tag or one of its sub-tags. */
function tagMatchSql(tagIds: readonly string[]): Prisma.Sql {
  return Prisma.sql`(t.id IN (${sqlInList(tagIds)}) OR t.parent_id IN (${sqlInList(tagIds)}))`;
}

/**
 * Distinct matrix rows (sub-tags roll up to their parent) per jurisdiction,
 * counting only tags of the pillars in scope.
 */
function tagCountSql(
  filter: InstrumentViewFilter,
  tagIds: readonly string[]
): Prisma.Sql {
  const pillarIds = normalizePillarIds(filter.pillarIds);
  const tagScope =
    tagIds.length > 0 ? Prisma.sql` AND ${tagMatchSql(tagIds)}` : Prisma.empty;
  return Prisma.sql`
        SELECT i.jurisdiction_id, COUNT(DISTINCT COALESCE(t.parent_id, t.id)) AS tag_count
        FROM instrument_issue_tags iit
        JOIN instruments i ON i.id = iit.instrument_id
        JOIN issue_tags t ON t.id = iit.issue_tag_id
        WHERE ${instrumentViewSql(filter)}
          AND t.pillar_id IN (${sqlInList(pillarIds)})${tagScope}
        GROUP BY i.jurisdiction_id
      `;
}

/**
 * SQL predicate over alias `i` (instruments) matching `instrumentViewWhere`
 * minus the jurisdiction clause. Used by the raw tag-count aggregate.
 */
export function instrumentViewSql(filter: InstrumentViewFilter): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    pillarScopeSql({
      pillarIds: filter.pillarIds,
      statuses: reviewStatuses(filter.reviewState),
      stances: knownStances(filter.stances),
    }),
  ];
  const statuses = knownStatuses(filter.statuses);
  if (statuses.length > 0) {
    parts.push(Prisma.sql`i.status::text IN (${sqlInList(statuses)})`);
  }
  const types = knownTypes(filter.types);
  if (types.length > 0) {
    parts.push(Prisma.sql`i.type::text IN (${sqlInList(types)})`);
  }
  if (filter.sources && filter.sources.length > 0) {
    parts.push(Prisma.sql`i.source IN (${sqlInList(filter.sources)})`);
  }
  const settings = knownSettings(filter.settings);
  if (settings.length > 0) {
    parts.push(Prisma.sql`i.settings && ARRAY[${sqlInList(settings)}]::text[]`);
  }
  const tagIds = filter.tagIds ?? [];
  const tagExists = (ids: readonly string[]) =>
    Prisma.sql`EXISTS (SELECT 1 FROM instrument_issue_tags f JOIN issue_tags t ON t.id = f.issue_tag_id WHERE f.instrument_id = i.id AND ${tagMatchSql(ids)})`;
  if (tagIds.length === 1 || (tagIds.length > 1 && filter.tagLogic !== "and")) {
    parts.push(tagExists(tagIds));
  } else if (tagIds.length > 1) {
    for (const id of tagIds) parts.push(tagExists([id]));
  }
  return Prisma.join(parts, " AND ");
}

/**
 * Heatmap tiles. With no filter (or an empty one) this is exactly the
 * original unfiltered query set. With a filter, counts honour it,
 * `unfilteredCount` carries the review-state-only total, and
 * `totalIssueTags` is the number of tags in scope.
 */
export async function getHeatmapSummaries(
  filter?: InstrumentViewFilter
): Promise<HeatmapSummary[]> {
  if (!isEmptyViewFilter(filter)) {
    return getFilteredHeatmapSummaries(filter!);
  }
  const relevant = pillarScopeWhere({ statuses: ["RELEVANT"] });
  const [
    jurisdictions,
    relevantGroups,
    pendingGroups,
    tagCounts,
    noteGroups,
    issueTagCount,
  ] = await Promise.all([
    prisma.jurisdiction.findMany({
      orderBy: [{ level: "asc" }, { code: "asc" }],
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: relevant,
      _count: { id: true },
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: { AND: [relevant, { status: "PROPOSED" }] },
      _count: { id: true },
    }),
    // Distinct issue tags per jurisdiction, aggregated in SQL. Loading every
    // link row into memory does not scale with the instrument table.
    prisma.$queryRaw<{ jurisdiction_id: string; tag_count: bigint }[]>(
      tagCountSql({}, [])
    ),
    prisma.cellNote.groupBy({
      by: ["jurisdictionId"],
      where: { issueTag: { pillarId: DEFAULT_PILLAR_ID } },
      _count: { id: true },
    }),
    prisma.issueTag.count({ where: MATRIX_ISSUE_TAG_WHERE }),
  ]);

  const tagCountMap = new Map(
    tagCounts.map((row) => [row.jurisdiction_id, Number(row.tag_count)])
  );

  const relevantMap = new Map(
    relevantGroups.map((g) => [g.jurisdictionId, g._count.id])
  );
  const pendingMap = new Map(
    pendingGroups.map((g) => [g.jurisdictionId, g._count.id])
  );
  const noteMap = new Map(
    noteGroups.map((g) => [g.jurisdictionId, g._count.id])
  );

  return jurisdictions.map((j) => ({
    jurisdictionId: j.id,
    jurisdiction: toJurisdiction(j),
    relevantCount: relevantMap.get(j.id) ?? 0,
    pendingCount: pendingMap.get(j.id) ?? 0,
    issueTagCount: tagCountMap.get(j.id) ?? 0,
    cellNoteCount: noteMap.get(j.id) ?? 0,
    totalIssueTags: issueTagCount,
  }));
}

async function getFilteredHeatmapSummaries(
  filter: InstrumentViewFilter
): Promise<HeatmapSummary[]> {
  const where = instrumentViewWhere({ ...filter });
  const tagIds = filter.tagIds ?? [];
  const pillarIds = normalizePillarIds(filter.pillarIds);
  const pillarTagWhere: Prisma.IssueTagWhereInput = {
    pillarId: pillarIds.length === 1 ? pillarIds[0] : { in: pillarIds },
  };

  const [
    jurisdictions,
    unfilteredGroups,
    relevantGroups,
    pendingGroups,
    tagCounts,
    noteGroups,
    issueTagCount,
  ] = await Promise.all([
    prisma.jurisdiction.findMany({
      orderBy: [{ level: "asc" }, { code: "asc" }],
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: reviewScopeWhere({
        pillarIds: filter.pillarIds,
        reviewState: filter.reviewState,
      }),
      _count: { id: true },
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where,
      _count: { id: true },
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: { AND: [where, { status: "PROPOSED" }] },
      _count: { id: true },
    }),
    prisma.$queryRaw<{ jurisdiction_id: string; tag_count: bigint }[]>(
      tagCountSql(filter, tagIds)
    ),
    prisma.cellNote.groupBy({
      by: ["jurisdictionId"],
      where:
        tagIds.length > 0
          ? { issueTagId: { in: tagIds } }
          : { issueTag: pillarTagWhere },
      _count: { id: true },
    }),
    tagIds.length > 0
      ? Promise.resolve(tagIds.length)
      : prisma.issueTag.count({ where: matrixIssueTagWhere(pillarIds) }),
  ]);

  const toMap = (groups: { jurisdictionId: string; _count: { id: number } }[]) =>
    new Map(groups.map((g) => [g.jurisdictionId, g._count.id]));
  const unfilteredMap = toMap(unfilteredGroups);
  const relevantMap = toMap(relevantGroups);
  const pendingMap = toMap(pendingGroups);
  const noteMap = toMap(noteGroups);
  const tagCountMap = new Map(
    tagCounts.map((row) => [row.jurisdiction_id, Number(row.tag_count)])
  );

  return jurisdictions.map((j) => ({
    jurisdictionId: j.id,
    jurisdiction: toJurisdiction(j),
    relevantCount: relevantMap.get(j.id) ?? 0,
    pendingCount: pendingMap.get(j.id) ?? 0,
    issueTagCount: tagCountMap.get(j.id) ?? 0,
    cellNoteCount: noteMap.get(j.id) ?? 0,
    totalIssueTags: issueTagCount,
    unfilteredCount: unfilteredMap.get(j.id) ?? 0,
  }));
}

export const userSummarySelect = {
  id: true,
  email: true,
  name: true,
  image: true,
  role: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

export function toUserSummary(row: {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role: UserRole;
  createdAt: Date;
  updatedAt: Date;
}): UserSummary {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    image: row.image,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function userListWhere(input: {
  search?: string;
  role?: UserRole;
}): Prisma.UserWhereInput {
  const where: Prisma.UserWhereInput = {};

  if (input.role) {
    where.role = input.role;
  }

  if (input.search) {
    where.OR = [
      { name: { contains: input.search, mode: "insensitive" } },
      { email: { contains: input.search, mode: "insensitive" } },
    ];
  }

  return where;
}

export async function getUsers(
  input: UserListQuery
): Promise<UserSummary[]> {
  const rows = await prisma.user.findMany({
    where: userListWhere({ search: input.search, role: input.role }),
    select: userSummarySelect,
    orderBy: [{ role: "desc" }, { createdAt: "desc" }],
    take: input.limit ?? 50,
  });
  return rows.map(toUserSummary);
}



