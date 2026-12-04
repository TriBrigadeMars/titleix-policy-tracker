import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";

/**
 * A model delegate as these tests see it: every method is a Vitest mock.
 * The PGlite suite swaps in the real PrismaClient delegates, which it only
 * calls (never inspects as mocks), so the swap narrows through `unknown`.
 */
type MockDelegate = Record<string, Mock>;

type PrismaTestDouble = {
  instrument: MockDelegate;
  ingestRun: MockDelegate;
  jurisdiction: MockDelegate;
  cellNote: MockDelegate;
  issueTag: MockDelegate;
  $queryRaw: Mock;
};

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    instrument: { groupBy: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    ingestRun: { findFirst: vi.fn() },
    jurisdiction: { findMany: vi.fn() },
    cellNote: { groupBy: vi.fn() },
    issueTag: { count: vi.fn() },
    $queryRaw: vi.fn(),
  } as PrismaTestDouble,
}));

/** Install a real PrismaClient delegate where the tests expect a mock. */
function asTestDouble<T>(real: unknown): T {
  return real as T;
}

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import { Prisma } from "@prisma/client";
import {
  cellNoteComparisonWhere,
  getComparisonFilterSummary,
  getHeatmapSummaries,
  getInstrumentsForComparison,
  getPublicFreshness,
  instrumentComparisonWhere,
  instrumentTriageWhere,
  instrumentViewSql,
  instrumentViewWhere,
  isEmptyViewFilter,
  MAX_INSTRUMENT_LIST_FILTER_TOKENS,
  matrixIssueTags,
  parseInstrumentListFilter,
  userListWhere,
} from "./queries";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "./local-runtime/pglite-bootstrap";

type Status = "RELEVANT" | "UNREVIEWED" | "NOT_RELEVANT";
const one = <T,>(values: T[]) => (values.length === 1 ? values[0] : { in: values });

/**
 * Expected pillar scope: Title IX rows, plus — only when UNREVIEWED is in
 * scope — rows with no pillar state at all (implicitly Title IX UNREVIEWED).
 */
function ixScope(...statuses: Status[]) {
  const scoped = { pillars: { some: { pillarId: "title_ix", triageStatus: one(statuses) } } };
  if (!statuses.includes("UNREVIEWED")) return scoped;
  return { OR: [scoped, { pillars: { none: {} } }] };
}

/** A tag id matches itself or any of its sub-tags. */
function tagSome(...ids: string[]) {
  return { some: { OR: [{ issueTagId: one(ids) }, { issueTag: { parentId: one(ids) } }] } };
}

describe("instrumentComparisonWhere", () => {
  it("always scopes to the named jurisdictions and Title IX-relevant rows", () => {
    expect(
      instrumentComparisonWhere({
        jurisdictionIds: ["j1", "j2"],
        issueTagIds: [],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1", "j2"] },
      AND: [ixScope("RELEVANT")],
    });
  });

  it("adds an issue-tag filter (rolling up sub-tags) when provided", () => {
    expect(
      instrumentComparisonWhere({
        jurisdictionIds: ["j1"],
        issueTagIds: ["t1"],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT")],
      issueTags: tagSome("t1"),
    });
  });

  it("scopes a non-Title-IX pillar to its InstrumentPillar rows only", () => {
    expect(
      instrumentComparisonWhere({
        jurisdictionIds: ["j1"],
        issueTagIds: [],
        pillarIds: ["title_vii"],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [{ pillars: { some: { pillarId: "title_vii", triageStatus: "RELEVANT" } } }],
    });
  });
});

describe("relevance invariant", () => {
  it("derives relevance from per-pillar triage in every reader", () => {
    expect(
      instrumentComparisonWhere({ jurisdictionIds: ["j1"], issueTagIds: [] })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT")],
    });
    expect(instrumentTriageWhere({ relevance: "relevant" })).toEqual({
      AND: [ixScope("RELEVANT")],
    });
  });
});

describe("cellNoteComparisonWhere", () => {
  it("requires jurisdiction ids", () => {
    expect(
      cellNoteComparisonWhere({
        jurisdictionIds: ["j1"],
        issueTagIds: [],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
    });
  });

  it("adds an issue-tag filter when provided", () => {
    expect(
      cellNoteComparisonWhere({
        jurisdictionIds: ["j1"],
        issueTagIds: ["t1"],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      issueTagId: { in: ["t1"] },
    });
  });

  it("limits notes to the requested pillars' tags", () => {
    expect(
      cellNoteComparisonWhere({
        jurisdictionIds: ["j1"],
        issueTagIds: [],
        pillarIds: ["title_ix", "title_vii"],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      issueTag: { pillarId: { in: ["title_ix", "title_vii"] } },
    });
  });
});

describe("instrumentTriageWhere", () => {
  it("builds where filter for unreviewed items", () => {
    expect(instrumentTriageWhere({ relevance: "unreviewed" })).toEqual({
      AND: [ixScope("UNREVIEWED")],
    });
  });

  it("builds where filter for relevant items", () => {
    expect(
      instrumentTriageWhere({
        jurisdictionId: "jur_1",
        status: "PROPOSED",
        relevance: "relevant",
      })
    ).toEqual({
      jurisdictionId: "jur_1",
      status: "PROPOSED",
      AND: [ixScope("RELEVANT")],
    });
  });

  it("builds where filter for not_relevant items", () => {
    expect(instrumentTriageWhere({ relevance: "not_relevant" })).toEqual({
      AND: [ixScope("NOT_RELEVANT")],
    });
  });

  it("builds where filter for all items in the pillar queue", () => {
    expect(
      instrumentTriageWhere({ jurisdictionId: "jur_2", relevance: "all" })
    ).toEqual({
      jurisdictionId: "jur_2",
      AND: [ixScope("UNREVIEWED", "RELEVANT", "NOT_RELEVANT")],
    });
  });

  it("selects relevant instruments with no issue tags of the pillar", () => {
    expect(instrumentTriageWhere({ relevance: "relevant_untagged" })).toEqual({
      AND: [
        ixScope("RELEVANT"),
        { issueTags: { none: { issueTag: { pillarId: "title_ix" } } } },
      ],
    });
  });

  it("reads another pillar's queue from InstrumentPillar only", () => {
    expect(
      instrumentTriageWhere({ relevance: "unreviewed", pillarId: "title_vii" })
    ).toEqual({
      AND: [{ pillars: { some: { pillarId: "title_vii", triageStatus: "UNREVIEWED" } } }],
    });
  });
});

describe("userListWhere", () => {
  it("returns empty where when no filter provided", () => {
    expect(userListWhere({})).toEqual({});
  });

  it("filters by role when provided", () => {
    expect(userListWhere({ role: "ADMIN" })).toEqual({
      role: "ADMIN",
    });
  });

  it("filters by search term in name and email", () => {
    expect(userListWhere({ search: "alice" })).toEqual({
      OR: [
        { name: { contains: "alice", mode: "insensitive" } },
        { email: { contains: "alice", mode: "insensitive" } },
      ],
    });
  });

  it("combines role and search filters", () => {
    expect(userListWhere({ search: "bob", role: "EDITOR" })).toEqual({
      role: "EDITOR",
      OR: [
        { name: { contains: "bob", mode: "insensitive" } },
        { email: { contains: "bob", mode: "insensitive" } },
      ],
    });
  });
});


describe("instrumentViewWhere", () => {
  it("matches the legacy comparison WHERE when no filter is set", () => {
    expect(instrumentViewWhere({ jurisdictionIds: ["j1", "j2"] })).toEqual(
      instrumentComparisonWhere({ jurisdictionIds: ["j1", "j2"], issueTagIds: [] })
    );
  });

  it("compiles status, type and source filters", () => {
    expect(
      instrumentViewWhere({
        jurisdictionIds: ["j1"],
        statuses: ["PASSED", "EFFECTIVE"],
        types: ["STATUTE"],
        sources: ["legiscan"],
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT")],
      status: { in: ["PASSED", "EFFECTIVE"] },
      type: { in: ["STATUTE"] },
      source: { in: ["legiscan"] },
    });
  });

  it("includes unreviewed (never not-relevant) rows for rv=all", () => {
    expect(
      instrumentViewWhere({ jurisdictionIds: ["j1"], reviewState: "all" })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT", "UNREVIEWED")],
    });
  });

  it("uses one some clause for OR tag logic", () => {
    expect(
      instrumentViewWhere({
        jurisdictionIds: ["j1"],
        tagIds: ["t1", "t2"],
        tagLogic: "or",
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT")],
      issueTags: tagSome("t1", "t2"),
    });
  });

  it("rolls a sub-tag into its parent for matrix cells", () => {
    const parent = {
      id: "harassment",
      slug: "harassment",
      label: "Harassment",
      sortOrder: 4,
      description: null,
    };
    const child = {
      id: "campus-sa-clery",
      slug: "campus-sa-clery",
      label: "Campus SA / Clery",
      sortOrder: 1,
      description: null,
      parent,
    };
    expect(matrixIssueTags([{ issueTag: child }])).toEqual([
      { issueTag: { id: "campus-sa-clery", slug: "campus-sa-clery", label: "Campus SA / Clery", sortOrder: 1, description: null } },
      { issueTag: parent },
    ]);
  });

  it("uses N ANDed some clauses (never every) for AND tag logic", () => {
    const where = instrumentViewWhere({
      jurisdictionIds: ["j1"],
      tagIds: ["t1", "t2", "t3"],
      tagLogic: "and",
    });
    expect(where).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [
        ixScope("RELEVANT"),
        { issueTags: tagSome("t1") },
        { issueTags: tagSome("t2") },
        { issueTags: tagSome("t3") },
      ],
    });
    expect(JSON.stringify(where)).not.toContain("every");
  });

  it("combines AND tag logic with status and source filters", () => {
    expect(
      instrumentViewWhere({
        jurisdictionIds: ["j1"],
        statuses: ["PASSED"],
        sources: ["legiscan"],
        tagIds: ["t1", "t2"],
        tagLogic: "and",
      })
    ).toEqual({
      jurisdictionId: { in: ["j1"] },
      status: { in: ["PASSED"] },
      source: { in: ["legiscan"] },
      AND: [ixScope("RELEVANT"), { issueTags: tagSome("t1") }, { issueTags: tagSome("t2") }],
    });
  });

  it("omits the jurisdiction clause when no ids are given (heatmap)", () => {
    expect(instrumentViewWhere({ statuses: ["PROPOSED"] })).toEqual({
      AND: [ixScope("RELEVANT")],
      status: { in: ["PROPOSED"] },
    });
  });

  it("filters settings with hasSome and stance on the same pillar row", () => {
    expect(
      instrumentViewWhere({
        pillarIds: ["title_vii"],
        settings: ["employment", "bogus" as never],
        stances: ["PROTECTIVE"],
      })
    ).toEqual({
      AND: [
        {
          pillars: {
            some: { pillarId: "title_vii", triageStatus: "RELEVANT", stance: { in: ["PROTECTIVE"] } },
          },
        },
      ],
      settings: { hasSome: ["employment"] },
    });
  });

  it("unions several pillars; pillar-less rows are never RELEVANT", () => {
    expect(instrumentViewWhere({ pillarIds: ["title_ix", "ada_504"] })).toEqual({
      AND: [
        {
          pillars: {
            some: { pillarId: { in: ["title_ix", "ada_504"] }, triageStatus: "RELEVANT" },
          },
        },
      ],
    });
  });
});

describe("parseInstrumentListFilter", () => {
  const parse = (q: string, opts?: { enabledPillars?: readonly string[] }) =>
    parseInstrumentListFilter(new URLSearchParams(q), opts);

  it("returns no filter when it / st / p are absent so the legacy WHERE is kept", () => {
    expect(parse("jurisdictionIds=a,b")).toEqual({ ok: true, filter: null });
    expect(parse("it=&st=,")).toEqual({ ok: true, filter: null });
  });

  it("parses ordinance and other types, statuses and pillar tokens", () => {
    expect(parse("it=ordinance")).toEqual({ ok: true, filter: { types: ["ORDINANCE"], statuses: [] } });
    expect(parse("it=Ordinance,regulation&it=ordinance&st=effective&p=vii&p=ix,vii")).toEqual({
      ok: true,
      filter: {
        types: ["ORDINANCE", "REGULATION"],
        statuses: ["EFFECTIVE"],
        pillarIds: ["title_vii", "title_ix"],
      },
    });
  });

  it("rejects unknown values instead of widening the result", () => {
    expect(parse("it=ordnance")).toEqual({ ok: false, error: 'Unknown it value "ordnance"' });
    expect(parse("st=enacted").ok).toBe(false);
    expect(parse("p=title_vii").ok).toBe(false);
    const long = parse(`it=${"x".repeat(500)}`);
    expect(long.ok).toBe(false);
    if (!long.ok) expect(long.error.length).toBeLessThan(80);
  });

  it("rejects disabled pillars and ignores rv / triage query params", () => {
    expect(parse("p=vii", { enabledPillars: ["ix"] })).toEqual({
      ok: false,
      error: 'Pillar "vii" is not enabled',
    });
    expect(parse("p=vii", { enabledPillars: ["ix", "vii"] }).ok).toBe(true);
    expect(parse("p=vii,vii", { enabledPillars: ["ix", "vii"] })).toEqual({
      ok: true,
      filter: { types: [], statuses: [], pillarIds: ["title_vii"] },
    });
    expect(parse("rv=all&it=ordinance")).toEqual({
      ok: true,
      filter: { types: ["ORDINANCE"], statuses: [] },
    });
    expect(parse("st=unreviewed").ok).toBe(false);
  });

  it("rejects the implicit Title IX scope when that pillar is disabled", () => {
    for (const query of ["", "it=ordinance"]) {
      expect(parse(query, { enabledPillars: ["vii"] })).toEqual({
        ok: false,
        error: 'Pillar "ix" is not enabled',
      });
    }
    expect(parse("p=vii", { enabledPillars: ["vii"] }).ok).toBe(true);
    expect(parse("", { enabledPillars: ["ix", "vii"] })).toEqual({ ok: true, filter: null });
  });

  it("caps the number of filter tokens", () => {
    const many = Array.from({ length: MAX_INSTRUMENT_LIST_FILTER_TOKENS + 1 }, () => "ordinance").join(",");
    expect(parse(`it=${many}`).ok).toBe(false);
  });

  it("compiles an ordinance filter into the view WHERE", () => {
    const parsed = parse("it=ordinance&p=vii");
    if (!parsed.ok || !parsed.filter) throw new Error("expected a filter");
    const where = instrumentViewWhere({ jurisdictionIds: ["county-1", "city-1"], ...parsed.filter });
    expect(where.type).toEqual({ in: ["ORDINANCE"] });
    expect(where.jurisdictionId).toEqual({ in: ["county-1", "city-1"] });
    expect(JSON.stringify(where.AND)).toContain("title_vii");
    expect(JSON.stringify(where.AND)).not.toContain("title_ix");
  });
});

describe("isEmptyViewFilter", () => {
  it("treats missing and default filters as empty", () => {
    expect(isEmptyViewFilter(undefined)).toBe(true);
    expect(
      isEmptyViewFilter({ statuses: [], reviewState: "verified", tagLogic: "and" })
    ).toBe(true);
    expect(isEmptyViewFilter({ sources: ["fixture"] })).toBe(false);
    expect(isEmptyViewFilter({ reviewState: "all" })).toBe(false);
    expect(isEmptyViewFilter({ pillarIds: ["title_ix"] })).toBe(true);
    expect(isEmptyViewFilter({ pillarIds: ["title_vii"] })).toBe(false);
    expect(isEmptyViewFilter({ settings: ["k12"] })).toBe(false);
    expect(isEmptyViewFilter({ stances: ["PROTECTIVE"] })).toBe(false);
  });
});

describe("query functions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("getInstrumentsForComparison keeps the legacy WHERE without a filter", async () => {
    prismaMock.instrument.findMany.mockResolvedValue([]);
    await getInstrumentsForComparison({ jurisdictionIds: ["j1", "j2"] });
    expect(prismaMock.instrument.findMany.mock.calls[0][0].where).toEqual({
      jurisdictionId: { in: ["j1", "j2"] },
      AND: [ixScope("RELEVANT")],
    });
  });

  it("getInstrumentsForComparison pushes a filter into the WHERE", async () => {
    prismaMock.instrument.findMany.mockResolvedValue([]);
    await getInstrumentsForComparison({
      jurisdictionIds: ["j1"],
      filter: { statuses: ["ENJOINED"] },
    });
    expect(prismaMock.instrument.findMany.mock.calls[0][0].where).toEqual({
      jurisdictionId: { in: ["j1"] },
      AND: [ixScope("RELEVANT")],
      status: { in: ["ENJOINED"] },
    });
  });

  it("getComparisonFilterSummary returns total and shown per jurisdiction", async () => {
    prismaMock.instrument.groupBy
      .mockResolvedValueOnce([
        { jurisdictionId: "j1", _count: { id: 5 } },
        { jurisdictionId: "j2", _count: { id: 2 } },
      ])
      .mockResolvedValueOnce([{ jurisdictionId: "j2", _count: { id: 1 } }]);

    const summary = await getComparisonFilterSummary(["j1", "j2", "j3"], {
      statuses: ["ENJOINED"],
    });

    expect(summary).toEqual([
      { jurisdictionId: "j1", total: 5, shown: 0, untaggedHidden: 0 },
      { jurisdictionId: "j2", total: 2, shown: 1, untaggedHidden: 0 },
      { jurisdictionId: "j3", total: 0, shown: 0, untaggedHidden: 0 },
    ]);
    // Only the two groupBy calls run without a tag filter.
    expect(prismaMock.instrument.groupBy).toHaveBeenCalledTimes(2);
    expect(prismaMock.instrument.groupBy.mock.calls[0][0].where).toEqual({
      jurisdictionId: { in: ["j1", "j2", "j3"] },
      AND: [ixScope("RELEVANT")],
    });
  });

  it("getComparisonFilterSummary counts untagged rows hidden by a tag filter", async () => {
    prismaMock.instrument.groupBy
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 4 } }])
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 1 } }])
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 2 } }]);

    const summary = await getComparisonFilterSummary(["j1"], {
      tagIds: ["t1"],
    });

    expect(summary).toEqual([
      { jurisdictionId: "j1", total: 4, shown: 1, untaggedHidden: 2 },
    ]);
    expect(prismaMock.instrument.groupBy.mock.calls[2][0].where).toEqual({
      AND: [
        { jurisdictionId: { in: ["j1"] }, AND: [ixScope("RELEVANT")] },
        { issueTags: { none: { issueTag: { pillarId: "title_ix" } } } },
      ],
    });
  });

  it("getComparisonFilterSummary skips the database for no jurisdictions", async () => {
    expect(await getComparisonFilterSummary([], {})).toEqual([]);
    expect(prismaMock.instrument.groupBy).not.toHaveBeenCalled();
  });

  it("getPublicFreshness excludes geo: ingest runs", async () => {
    prismaMock.ingestRun.findFirst.mockResolvedValue(null);
    prismaMock.instrument.findFirst.mockResolvedValue(null);

    await getPublicFreshness();

    const wheres = prismaMock.ingestRun.findFirst.mock.calls.map(
      (call) => (call[0] as { where: { NOT: unknown } }).where
    );
    expect(wheres).toHaveLength(2);
    for (const where of wheres) {
      expect(where.NOT).toEqual({ source: { startsWith: "geo:" } });
    }
  });

  it("getHeatmapSummaries with no filter keeps the original unfiltered queries", async () => {
    prismaMock.jurisdiction.findMany.mockResolvedValue([
      { id: "j1", code: "CA", name: "California", level: "STATE" },
    ]);
    prismaMock.instrument.groupBy
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 3 } }])
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 1 } }]);
    prismaMock.$queryRaw.mockResolvedValue([
      { jurisdiction_id: "j1", tag_count: BigInt(2) },
    ]);
    prismaMock.cellNote.groupBy.mockResolvedValue([]);
    prismaMock.issueTag.count.mockResolvedValue(8);

    const [row] = await getHeatmapSummaries();

    expect(row).toEqual({
      jurisdictionId: "j1",
      jurisdiction: { id: "j1", code: "CA", name: "California", level: "STATE" },
      relevantCount: 3,
      pendingCount: 1,
      issueTagCount: 2,
      cellNoteCount: 0,
      totalIssueTags: 8,
    });
    expect(prismaMock.instrument.groupBy.mock.calls[0][0].where).toEqual(
      ixScope("RELEVANT")
    );
  });

  it("getHeatmapSummaries with a filter reports filtered and unfiltered counts", async () => {
    prismaMock.jurisdiction.findMany.mockResolvedValue([
      { id: "j1", code: "CA", name: "California", level: "STATE" },
    ]);
    prismaMock.instrument.groupBy
      .mockResolvedValueOnce([{ jurisdictionId: "j1", _count: { id: 5 } }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    prismaMock.$queryRaw.mockResolvedValue([]);
    prismaMock.cellNote.groupBy.mockResolvedValue([]);

    const [row] = await getHeatmapSummaries({
      statuses: ["ENJOINED"],
      tagIds: ["t1", "t2"],
    });

    expect(row).toMatchObject({
      relevantCount: 0,
      unfilteredCount: 5,
      totalIssueTags: 2,
    });
    expect(prismaMock.issueTag.count).not.toHaveBeenCalled();
    expect(prismaMock.instrument.groupBy.mock.calls[1][0].where).toEqual({
      AND: [ixScope("RELEVANT")],
      status: { in: ["ENJOINED"] },
      issueTags: tagSome("t1", "t2"),
    });
  });
});

function sqlLeaves(sql: Prisma.Sql): { text: string; values: unknown[] } {
  const chunks: string[] = [];
  const values: unknown[] = [];
  const walk = (node: Prisma.Sql) => {
    const strings = node.strings;
    const nodeValues = node.values;
    for (let i = 0; i < strings.length; i++) {
      chunks.push(strings[i]);
      if (i < nodeValues.length) {
        const value = nodeValues[i];
        if (
          value &&
          typeof value === "object" &&
          "strings" in value &&
          "values" in value
        ) {
          walk(value as Prisma.Sql);
        } else {
          chunks.push("?");
          values.push(value);
        }
      }
    }
  };
  walk(sql);
  return { text: chunks.join(""), values };
}

describe("instrumentViewSql", () => {
  it("parameterizes filter values instead of interpolating them", () => {
    const injection = "PASSED'; DROP TABLE instruments; --";
    const { text, values } = sqlLeaves(
      instrumentViewSql({
        statuses: ["ENJOINED"],
        types: ["BILL"],
        sources: [injection],
        tagIds: ["tag-a", "tag-b"],
        tagLogic: "or",
      })
    );
    expect(text).toContain("i.status::text IN");
    expect(text).toContain("i.type::text IN");
    expect(text).toContain("EXISTS");
    expect(text).not.toContain("DROP TABLE");
    expect(values).toContain("ENJOINED");
    expect(values).toContain("BILL");
    expect(values).toContain(injection);
    expect(values).toEqual(expect.arrayContaining(["tag-a", "tag-b"]));
  });

  it("emits AND EXISTS clauses for tagLogic=and", () => {
    const { text, values } = sqlLeaves(
      instrumentViewSql({ tagIds: ["t1", "t2"], tagLogic: "and" })
    );
    // One pillar-scope EXISTS (RELEVANT never matches pillar-less rows) plus one per tag.
    expect(text.match(/EXISTS \(SELECT 1 FROM instrument_issue_tags/g)).toHaveLength(2);
    expect(text).toContain(" AND ");
    expect(text).not.toContain("ip0");
    expect(values).toEqual(["title_ix", "RELEVANT", "t1", "t1", "t2", "t2"]);
  });

  it("ignores statuses that are not instrument enums", () => {
    const { text, values } = sqlLeaves(
      instrumentViewSql({
        statuses: ["ENJOINED", "NOT_A_STATUS" as never],
      })
    );
    expect(values).toEqual(["title_ix", "RELEVANT", "ENJOINED"]);
    expect(text).not.toContain("NOT_A_STATUS");
  });

  it("parameterizes settings array bindings and per-pillar stances", () => {
    const { text, values } = sqlLeaves(
      instrumentViewSql({
        settings: ["k12", "postsec", "bogus" as never],
        stances: ["PROTECTIVE"],
      })
    );
    expect(text).toContain("i.settings && ARRAY[");
    expect(text).toContain("ip.stance::text IN");
    // RELEVANT scope has no implicit (pillar-less) clause, so no instrument stance.
    expect(text).not.toContain("i.stance::text IN");
    expect(values).toEqual(
      expect.arrayContaining(["k12", "postsec", "PROTECTIVE"])
    );
    expect(text).not.toContain("k12");
    expect(text).not.toContain("PROTECTIVE");
  });
});

function restorePrismaMock() {
  prismaMock.instrument = {
    groupBy: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
  };
  prismaMock.ingestRun = { findFirst: vi.fn() };
  prismaMock.jurisdiction = { findMany: vi.fn() };
  prismaMock.cellNote = { groupBy: vi.fn() };
  prismaMock.issueTag = { count: vi.fn() };
  prismaMock.$queryRaw = vi.fn();
}

describe("getHeatmapSummaries against in-memory PGlite", () => {
  let handle: LocalDatabaseHandle;

  beforeAll(async () => {
    handle = await bootstrapLocalPGlite({
      inMemory: true,
      seedOnFirstRun: false,
    });
    const db = handle.prisma;
    prismaMock.instrument = asTestDouble<MockDelegate>(db.instrument);
    prismaMock.jurisdiction = asTestDouble<MockDelegate>(db.jurisdiction);
    prismaMock.cellNote = asTestDouble<MockDelegate>(db.cellNote);
    prismaMock.issueTag = asTestDouble<MockDelegate>(db.issueTag);
    prismaMock.ingestRun = asTestDouble<MockDelegate>(db.ingestRun);
    prismaMock.$queryRaw = asTestDouble<Mock>(db.$queryRaw.bind(db));

    const ca = await db.jurisdiction.create({
      data: { id: "j-ca", code: "CA", name: "California", level: "STATE" },
    });
    await db.jurisdiction.create({
      data: { id: "j-tx", code: "TX", name: "Texas", level: "STATE" },
    });
    // Migrations insert the canonical tag catalog; this suite controls its
    // own two-tag universe so tag totals stay deterministic.
    await db.issueTag.deleteMany();
    const coverage = await db.issueTag.create({
      data: {
        id: "tag-cov",
        slug: "coverage",
        label: "Coverage",
        sortOrder: 1,
      },
    });
    const athletics = await db.issueTag.create({
      data: {
        id: "tag-ath",
        slug: "athletics",
        label: "Athletics",
        sortOrder: 2,
      },
    });

    const add = (data: {
      identifier: string;
      status?: "PASSED" | "ENJOINED" | "PROPOSED";
      triageStatus?: "RELEVANT" | "UNREVIEWED" | "NOT_RELEVANT";
      tagIds?: string[];
    }) =>
      db.instrument.create({
        data: {
          jurisdictionId: ca.id,
          type: "BILL",
          identifier: data.identifier,
          title: data.identifier,
          status: data.status ?? "PASSED",
          pillars: {
            create: [
              { pillarId: "title_ix", triageStatus: data.triageStatus ?? "RELEVANT" },
            ],
          },
          source: "fixture",
          sourceId: data.identifier,
          issueTags: data.tagIds
            ? { create: data.tagIds.map((issueTagId) => ({ issueTagId })) }
            : undefined,
        },
      });

    await add({ identifier: "HB-COV", tagIds: [coverage.id] });
    await add({
      identifier: "HB-ATH-ENJ",
      status: "ENJOINED",
      tagIds: [athletics.id],
    });
    await add({
      identifier: "HB-BOTH",
      tagIds: [coverage.id, athletics.id],
    });
    await add({ identifier: "HB-UNTAGGED" });
    await add({
      identifier: "HB-UNREV",
      triageStatus: "UNREVIEWED",
      tagIds: [coverage.id],
    });
    await add({
      identifier: "HB-NR",
      triageStatus: "NOT_RELEVANT",
      tagIds: [coverage.id],
    });
    await add({
      identifier: "HB-PROP",
      status: "PROPOSED",
      tagIds: [coverage.id],
    });
  }, 120_000);

  afterAll(async () => {
    // try/finally: `restorePrismaMock()` must run even if closing the handle
    // throws, and the handle must close even if a seed or test failed —
    // otherwise an open PGlite instance can hang the Vitest worker and the
    // real client methods can leak into any later mocked assertions.
    try {
      await handle?.close();
    } finally {
      restorePrismaMock();
    }
  });

  it("filters heatmap counts with real enum-cast SQL (OR tags, AND tags, review clamp)", async () => {
    const byCode = async (filter?: Parameters<typeof getHeatmapSummaries>[0]) => {
      const rows = await getHeatmapSummaries(filter);
      return Object.fromEntries(rows.map((r) => [r.jurisdiction.code, r]));
    };

    const enjoined = await byCode({ statuses: ["ENJOINED"] });
    expect(enjoined.CA.relevantCount).toBe(1);
    // RELEVANT rows: coverage, enjoined-athletics, both, untagged, proposed
    expect(enjoined.CA.unfilteredCount).toBe(5);
    expect(enjoined.TX.relevantCount).toBe(0);

    const orTags = await byCode({
      tagIds: ["tag-cov", "tag-ath"],
      tagLogic: "or",
    });
    // coverage, athletics-enjoined, both, proposed — not untagged / unreviewed / not-relevant
    expect(orTags.CA.relevantCount).toBe(4);
    expect(orTags.CA.unfilteredCount).toBe(5);

    const andTags = await byCode({
      tagIds: ["tag-cov", "tag-ath"],
      tagLogic: "and",
    });
    expect(andTags.CA.relevantCount).toBe(1);
    expect(andTags.CA.issueTagCount).toBe(2);

    const verifiedCoverage = await byCode({ tagIds: ["tag-cov"] });
    expect(verifiedCoverage.CA.relevantCount).toBe(3);

    const allReview = await byCode({
      tagIds: ["tag-cov"],
      reviewState: "all",
    });
    expect(allReview.CA.relevantCount).toBe(4);
    // RELEVANT + UNREVIEWED (not NOT_RELEVANT)
    expect(allReview.CA.unfilteredCount).toBe(6);
  });

  it("combines tag AND logic with status and source filters end to end", async () => {
    const byCode = async (filter: Parameters<typeof getHeatmapSummaries>[0]) => {
      const rows = await getHeatmapSummaries(filter);
      return Object.fromEntries(rows.map((r) => [r.jurisdiction.code, r]));
    };

    const combined = await byCode({
      statuses: ["PASSED"],
      sources: ["fixture"],
      tagIds: ["tag-cov", "tag-ath"],
      tagLogic: "and",
    });
    // Only HB-BOTH is PASSED + fixture + both tags.
    expect(combined.CA.relevantCount).toBe(1);
    expect(combined.CA.unfilteredCount).toBe(5);

    const none = await byCode({
      statuses: ["ENJOINED"],
      sources: ["fixture"],
      tagIds: ["tag-cov", "tag-ath"],
      tagLogic: "and",
    });
    // HB-ATH-ENJ is ENJOINED but lacks coverage; HB-BOTH has both tags but is PASSED.
    expect(none.CA.relevantCount).toBe(0);
    expect(none.CA.unfilteredCount).toBe(5);
  });

  it("getComparisonFilterSummary reports shown and untaggedHidden on the real schema", async () => {
    const summary = await getComparisonFilterSummary(["j-ca"], {
      tagIds: ["tag-cov"],
    });
    // total: 5 RELEVANT; shown: HB-COV, HB-BOTH, HB-PROP (coverage tag);
    // untaggedHidden: HB-UNTAGGED passes the non-tag filters but has no tag.
    expect(summary).toEqual([
      { jurisdictionId: "j-ca", total: 5, shown: 3, untaggedHidden: 1 },
    ]);

    const combined = await getComparisonFilterSummary(["j-ca"], {
      statuses: ["PROPOSED"],
      sources: ["fixture"],
      tagIds: ["tag-cov"],
    });
    // Only HB-PROP is PROPOSED with the coverage tag. HB-UNTAGGED is PASSED,
    // so the status filter already hides it: the tag filter hides nothing new
    // and untaggedHidden must stay 0.
    expect(combined).toEqual([
      { jurisdictionId: "j-ca", total: 5, shown: 1, untaggedHidden: 0 },
    ]);
  });
});
