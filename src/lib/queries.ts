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
import { triageWhere } from "@/lib/triage";
import { Prisma } from "@prisma/client";
import {
  INSTRUMENT_STATUS_VALUES,
  INSTRUMENT_TYPE_VALUES,
  type ReviewState,
} from "@/lib/view-state";

export { viewStateToFilter } from "@/lib/view-state";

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
  issueTags: { include: { issueTag: true } },
} satisfies Prisma.InstrumentInclude;

export const instrumentWithNotesInclude = {
  jurisdiction: true,
  issueTags: { include: { issueTag: true } },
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
type InstrumentRow = Prisma.InstrumentGetPayload<{
  include: typeof instrumentInclude;
}> & {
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

export function toInstrument(row: InstrumentRow): Instrument {
  return {
    id: row.id,
    jurisdictionId: row.jurisdictionId,
    type: row.type,
    identifier: row.identifier,
    title: row.title,
    status: row.status,
    triageStatus: row.triageStatus,
    source: row.source,
    sourceId: row.sourceId,
    introducedAt: iso(row.introducedAt),
    passedAt: iso(row.passedAt),
    effectiveAt: iso(row.effectiveAt),
    sourceUrl: row.sourceUrl,
    rawSummary: row.rawSummary,
    relevanceConfidence: row.relevanceConfidence,
    jurisdiction: toJurisdiction(row.jurisdiction),
    issueTags: row.issueTags.map((link) => ({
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

export async function getIssueTags(): Promise<IssueTag[]> {
  const rows = await prisma.issueTag.findMany({
    orderBy: { sortOrder: "asc" },
  });
  return rows.map(toIssueTag);
}

export function instrumentComparisonWhere(input: {
  jurisdictionIds: string[];
  issueTagIds: string[];
}): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {
    jurisdictionId: { in: input.jurisdictionIds },
    triageStatus: "RELEVANT",
  };

  if (input.issueTagIds.length > 0) {
    where.issueTags = {
      some: { issueTagId: { in: input.issueTagIds } },
    };
  }

  return where;
}

export function cellNoteComparisonWhere(input: {
  jurisdictionIds: string[];
  issueTagIds: string[];
}): Prisma.CellNoteWhereInput {
  const where: Prisma.CellNoteWhereInput = {
    jurisdictionId: { in: input.jurisdictionIds },
  };

  if (input.issueTagIds.length > 0) {
    where.issueTagId = { in: input.issueTagIds };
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
}

function reviewStateWhere(
  reviewState: ReviewState | undefined
): Prisma.InstrumentWhereInput["triageStatus"] {
  return reviewState === "all"
    ? { in: ["RELEVANT", "UNREVIEWED"] }
    : "RELEVANT";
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
 */
export function instrumentViewWhere(
  input: { jurisdictionIds?: string[] } & InstrumentViewFilter
): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {};

  if (input.jurisdictionIds) {
    where.jurisdictionId = { in: input.jurisdictionIds };
  }
  where.triageStatus = reviewStateWhere(input.reviewState);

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

  const tagIds = input.tagIds ?? [];
  if (tagIds.length === 1 || (tagIds.length > 1 && input.tagLogic !== "and")) {
    where.issueTags = { some: { issueTagId: { in: tagIds } } };
  } else if (tagIds.length > 1) {
    where.AND = tagIds.map((id) => ({
      issueTags: { some: { issueTagId: id } },
    }));
  }

  return where;
}

/** True when the filter would not narrow the default comparison. */
export function isEmptyViewFilter(filter: InstrumentViewFilter | undefined): boolean {
  return (
    !filter ||
    ((filter.statuses?.length ?? 0) === 0 &&
      (filter.types?.length ?? 0) === 0 &&
      (filter.sources?.length ?? 0) === 0 &&
      (filter.tagIds?.length ?? 0) === 0 &&
      (filter.reviewState ?? "verified") === "verified")
  );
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
  const rows = await prisma.instrument.findMany({
    where,
    include: instrumentInclude,
    orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
  });
  return rows.map(toInstrument);
}

export async function getCellNotesForComparison(input: {
  jurisdictionIds: string[];
  issueTagIds?: string[];
}): Promise<CellNote[]> {
  const rows = await prisma.cellNote.findMany({
    where: cellNoteComparisonWhere({
      jurisdictionIds: input.jurisdictionIds,
      issueTagIds: input.issueTagIds ?? [],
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
  const base = {
    jurisdictionId: { in: jurisdictionIds },
    triageStatus: reviewStateWhere(filter.reviewState),
  } satisfies Prisma.InstrumentWhereInput;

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
            ...instrumentViewWhere({ jurisdictionIds, ...filter, tagIds: [] }),
            issueTags: { none: {} },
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
      ? { triageStatus: "RELEVANT" }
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

export function instrumentTriageWhere(input: {
  jurisdictionId?: string;
  status?: InstrumentStatus;
  relevance: TriageRelevanceFilter;
}): Prisma.InstrumentWhereInput {
  const where: Prisma.InstrumentWhereInput = {};

  if (input.jurisdictionId) {
    where.jurisdictionId = input.jurisdictionId;
  }

  if (input.status) {
    where.status = input.status;
  }

  if (input.relevance === "relevant_untagged") {
    where.triageStatus = "RELEVANT";
    where.issueTags = { none: {} };
    return where;
  }

  if (input.relevance !== "all") {
    Object.assign(where, triageWhere(input.relevance));
  }

  return where;
}

export async function getInstrumentsForTriage(input: {
  jurisdictionCode?: string;
  status?: InstrumentStatus;
  relevance: TriageRelevanceFilter;
  limit?: number;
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
    }),
    include: instrumentWithNotesInclude,
    orderBy: [{ lastCheckedAt: "desc" }, { createdAt: "desc" }],
    take: input.limit ?? 50,
  });

  return rows.map(toInstrument);
}

export interface TriageQueueCounts {
  unreviewed: number;
  relevantUntagged: number;
}

export async function getTriageQueueCounts(): Promise<TriageQueueCounts> {
  const [unreviewed, relevantUntagged] = await Promise.all([
    prisma.instrument.count({ where: { triageStatus: "UNREVIEWED" } }),
    prisma.instrument.count({
      where: { triageStatus: "RELEVANT", issueTags: { none: {} } },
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
 * SQL predicate over alias `i` (instruments) matching `instrumentViewWhere`
 * minus the jurisdiction clause. Used by the raw tag-count aggregate.
 */
export function instrumentViewSql(filter: InstrumentViewFilter): Prisma.Sql {
  const parts: Prisma.Sql[] = [
    filter.reviewState === "all"
      ? Prisma.sql`i.triage_status::text IN ('RELEVANT', 'UNREVIEWED')`
      : Prisma.sql`i.triage_status::text = 'RELEVANT'`,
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
  const tagIds = filter.tagIds ?? [];
  if (tagIds.length === 1 || (tagIds.length > 1 && filter.tagLogic !== "and")) {
    parts.push(
      Prisma.sql`EXISTS (SELECT 1 FROM instrument_issue_tags f WHERE f.instrument_id = i.id AND f.issue_tag_id IN (${sqlInList(tagIds)}))`
    );
  } else if (tagIds.length > 1) {
    for (const id of tagIds) {
      parts.push(
        Prisma.sql`EXISTS (SELECT 1 FROM instrument_issue_tags f WHERE f.instrument_id = i.id AND f.issue_tag_id = ${id})`
      );
    }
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
      where: { triageStatus: "RELEVANT" },
      _count: { id: true },
    }),
    prisma.instrument.groupBy({
      by: ["jurisdictionId"],
      where: { triageStatus: "RELEVANT", status: "PROPOSED" },
      _count: { id: true },
    }),
    // Distinct issue tags per jurisdiction, aggregated in SQL. Loading every
    // link row into memory does not scale with the instrument table.
    prisma.$queryRaw<{ jurisdiction_id: string; tag_count: bigint }[]>`
        SELECT i.jurisdiction_id, COUNT(DISTINCT iit.issue_tag_id) AS tag_count
        FROM instrument_issue_tags iit
        JOIN instruments i ON i.id = iit.instrument_id
        WHERE i.triage_status = 'RELEVANT'
        GROUP BY i.jurisdiction_id
      `,
    prisma.cellNote.groupBy({
      by: ["jurisdictionId"],
      _count: { id: true },
    }),
    prisma.issueTag.count(),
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
  const tagScope =
    tagIds.length > 0
      ? Prisma.sql`AND iit.issue_tag_id IN (${sqlInList(tagIds)})`
      : Prisma.empty;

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
      where: { triageStatus: reviewStateWhere(filter.reviewState) },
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
    prisma.$queryRaw<{ jurisdiction_id: string; tag_count: bigint }[]>`
        SELECT i.jurisdiction_id, COUNT(DISTINCT iit.issue_tag_id) AS tag_count
        FROM instrument_issue_tags iit
        JOIN instruments i ON i.id = iit.instrument_id
        WHERE ${instrumentViewSql(filter)} ${tagScope}
        GROUP BY i.jurisdiction_id
      `,
    prisma.cellNote.groupBy({
      by: ["jurisdictionId"],
      ...(tagIds.length > 0 ? { where: { issueTagId: { in: tagIds } } } : {}),
      _count: { id: true },
    }),
    tagIds.length > 0 ? Promise.resolve(tagIds.length) : prisma.issueTag.count(),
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



