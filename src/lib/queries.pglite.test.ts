import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

/**
 * Pillar-scoped reader semantics against in-memory PGlite with the real
 * migrations: tag AND vs OR (and sub-tag roll-up), settings, stance, pillar
 * isolation, the implicit Title IX UNREVIEWED state of pillar-less rows, and
 * the matching raw-SQL heatmap counts.
 */
const { holder } = vi.hoisted(() => ({
  holder: { prisma: null as unknown as PrismaClient },
}));

vi.mock("@/lib/db", () => ({
  prisma: new Proxy(
    {},
    {
      get(_target, key) {
        const client = holder.prisma as unknown as Record<string | symbol, unknown>;
        const value = client[key];
        return typeof value === "function" ? value.bind(client) : value;
      },
    }
  ),
}));

import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "./local-runtime/pglite-bootstrap";
import {
  getComparisonFilterSummary,
  getHeatmapSummaries,
  getInstrumentsForComparison,
  viewStateToFilter,
  type InstrumentViewFilter,
} from "./queries";
import { defaultViewState } from "./view-state";
import { Prisma } from "@prisma/client";
import { pillarScopeSql } from "./queries";
import { effectivePillarTriage, pillarScopeWhere } from "./triage";

let handle: LocalDatabaseHandle;
let db: PrismaClient;
const J = "j-ny";

async function ids(filter: InstrumentViewFilter): Promise<string[]> {
  const rows = await getInstrumentsForComparison({ jurisdictionIds: [J], filter });
  return rows.map((r) => r.identifier).sort();
}

beforeAll(async () => {
  handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  db = handle.prisma;
  holder.prisma = db;

  await db.jurisdiction.create({ data: { id: J, code: "NY", name: "New York", level: "STATE" } });
  await db.issueTag.createMany({
    data: [
      { id: "q-a", slug: "q-a", label: "A", sortOrder: 901 },
      { id: "q-b", slug: "q-b", label: "B", sortOrder: 902 },
      { id: "q-a1", slug: "q-a1", label: "A child", sortOrder: 1, parentId: "q-a" },
      { id: "q-7", slug: "q-7", label: "VII", sortOrder: 1, pillarId: "title_vii" },
    ],
  });

  const make = async (
    identifier: string,
    opts: {
      tags?: string[];
      settings?: string[];
      pillars?: { pillarId: string; triageStatus: "RELEVANT" | "UNREVIEWED" | "NOT_RELEVANT"; stance?: "PROTECTIVE" | "RESTRICTIVE" }[];
      stance?: "PROTECTIVE" | "RESTRICTIVE";
    }
  ) =>
    db.instrument.create({
      data: {
        jurisdictionId: J,
        type: "BILL",
        identifier,
        title: identifier,
        status: "PROPOSED",
        ...(opts.stance ? { stance: opts.stance } : {}),
        settings: opts.settings ?? [],
        issueTags: opts.tags ? { create: opts.tags.map((issueTagId) => ({ issueTagId })) } : undefined,
        pillars: opts.pillars ? { create: opts.pillars } : undefined,
      },
    });

  const ixRelevant = [{ pillarId: "title_ix", triageStatus: "RELEVANT" as const }];
  await make("A", { tags: ["q-a"], settings: ["k12"], pillars: ixRelevant });
  await make("B", { tags: ["q-b"], settings: ["postsec"], pillars: ixRelevant });
  await make("AB", { tags: ["q-a", "q-b"], pillars: [{ pillarId: "title_ix", triageStatus: "RELEVANT", stance: "PROTECTIVE" }] });
  await make("A1", { tags: ["q-a1", "q-b"], pillars: ixRelevant });
  // A pre-Phase-5 legacy decision, as 20261203060000 carries it over.
  await make("LEGACY", { tags: ["q-a"], pillars: ixRelevant });
  await make("SEVEN", {
    tags: ["q-7"],
    settings: ["employment"],
    pillars: [{ pillarId: "title_vii", triageStatus: "RELEVANT", stance: "RESTRICTIVE" }],
  });
  await make("IX-NOT", { tags: ["q-a"], pillars: [{ pillarId: "title_ix", triageStatus: "NOT_RELEVANT" }] });
  // No pillar row at all: implicitly Title IX UNREVIEWED, never RELEVANT.
  await make("PILLARLESS", { tags: ["q-a"], stance: "PROTECTIVE" });
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe("pillar-scoped comparison readers (PGlite)", () => {
  it("reads Title IX only from InstrumentPillar", async () => {
    expect(await ids({})).toEqual(["A", "A1", "AB", "B", "LEGACY"]);
  });

  it("isolates another pillar", async () => {
    expect(await ids({ pillarIds: ["title_vii"] })).toEqual(["SEVEN"]);
    expect(await ids({ pillarIds: ["title_ix", "title_vii"] })).toEqual([
      "A", "A1", "AB", "B", "LEGACY", "SEVEN",
    ]);
  });

  it("OR matches any tag; AND requires every tag (sub-tags roll up)", async () => {
    expect(await ids({ tagIds: ["q-a", "q-b"], tagLogic: "or" })).toEqual([
      "A", "A1", "AB", "B", "LEGACY",
    ]);
    expect(await ids({ tagIds: ["q-a", "q-b"], tagLogic: "and" })).toEqual(["A1", "AB"]);
    expect(await ids({ tagIds: ["q-a1"] })).toEqual(["A1"]);
  });

  it("places a sub-tag-only instrument in the parent matrix row", async () => {
    const rows = await getInstrumentsForComparison({
      jurisdictionIds: [J],
      filter: { tagIds: ["q-a1"] },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].identifier).toBe("A1");
    expect(rows[0].issueTags.map((l) => l.issueTag.id).sort()).toEqual(["q-a", "q-a1", "q-b"]);
  });

  it("filters settings (any of) and per-pillar stance", async () => {
    expect(await ids({ settings: ["k12", "postsec"] })).toEqual(["A", "B"]);
    expect(await ids({ stances: ["PROTECTIVE"] })).toEqual(["AB"]);
    expect(await ids({ pillarIds: ["title_vii"], stances: ["RESTRICTIVE"], settings: ["employment"] })).toEqual(["SEVEN"]);
    expect(await ids({ pillarIds: ["title_vii"], stances: ["PROTECTIVE"] })).toEqual([]);
  });

  it("counts untagged-in-pillar rows hidden by a tag filter", async () => {
    const [row] = await getComparisonFilterSummary([J], {
      pillarIds: ["title_vii"],
      tagIds: ["q-7"],
    });
    expect(row).toEqual({ jurisdictionId: J, total: 1, shown: 1, untaggedHidden: 0 });
  });

  it("keeps heatmap SQL counts in step with the Prisma readers", async () => {
    const [ny] = (await getHeatmapSummaries()).filter((r) => r.jurisdictionId === J);
    expect(ny.relevantCount).toBe(5);
    // q-a and q-b only: the q-a1 sub-tag rolls up into q-a.
    expect(ny.issueTagCount).toBe(2);

    const [filtered] = (
      await getHeatmapSummaries({ tagIds: ["q-a", "q-b"], tagLogic: "and" })
    ).filter((r) => r.jurisdictionId === J);
    expect(filtered.relevantCount).toBe(2);
    expect(filtered.unfilteredCount).toBe(5);

    const [seven] = (await getHeatmapSummaries({ pillarIds: ["title_vii"] })).filter(
      (r) => r.jurisdictionId === J
    );
    expect(seven.relevantCount).toBe(1);
    expect(seven.issueTagCount).toBe(1);
  });

  it("runs the settings / stance raw SQL on PGlite in step with the Prisma readers", async () => {
    const ny = async (filter: InstrumentViewFilter) =>
      (await getHeatmapSummaries(filter)).find((r) => r.jurisdictionId === J)!;

    // Settings overlap (`i.settings && ARRAY[...]::text[]`) in raw SQL.
    const k12 = await ny({ settings: ["k12"] });
    expect(k12.relevantCount).toBe(1); // A
    expect(k12.unfilteredCount).toBe(5);
    expect(k12.issueTagCount).toBe(1); // q-a
    expect(
      await getInstrumentsForComparison({
        jurisdictionIds: [J],
        filter: { settings: ["k12"] },
      })
    ).toHaveLength(1);

    // Per-pillar stance binding (the pillar-less PROTECTIVE row is UNREVIEWED, so not counted).
    const protective = await ny({ stances: ["PROTECTIVE"] });
    expect(protective.relevantCount).toBe(1); // AB
    expect(protective.issueTagCount).toBe(2); // q-a + q-b
    const restrictive = await ny({ stances: ["RESTRICTIVE"] });
    expect(restrictive.relevantCount).toBe(0);

    // Combined multi-pillar + stance + settings through the raw SQL.
    const seven = await ny({
      pillarIds: ["title_vii"],
      stances: ["RESTRICTIVE"],
      settings: ["employment"],
    });
    expect(seven.relevantCount).toBe(1); // SEVEN
    expect(seven.unfilteredCount).toBe(1);
    expect(seven.issueTagCount).toBe(1); // q-7
    // q-7 plus the 8 Title VII matrix rows from
    // 20261203050000_activate_title_vii_and_title_vi.
    expect(seven.totalIssueTags).toBe(1 + 8);
  });

  it("treats pillar-less rows as Title IX UNREVIEWED in both Prisma and raw SQL", async () => {
    const prismaIds = async (where: Prisma.InstrumentWhereInput) =>
      (
        await db.instrument.findMany({
          where: { AND: [{ jurisdictionId: J }, where] },
          select: { identifier: true },
        })
      )
        .map((r) => r.identifier)
        .sort();
    const sqlIds = async (scope: Prisma.Sql) =>
      (
        await db.$queryRaw<{ identifier: string }[]>`
          SELECT i.identifier FROM instruments i WHERE i.jurisdiction_id = ${J} AND ${scope}`
      )
        .map((r) => r.identifier)
        .sort();

    const unreviewed = { statuses: ["UNREVIEWED" as const] };
    expect(await prismaIds(pillarScopeWhere(unreviewed))).toEqual(["PILLARLESS"]);
    expect(await sqlIds(pillarScopeSql(unreviewed))).toEqual(["PILLARLESS"]);

    // The implicit row's stance is the instrument's own.
    const protective = { ...unreviewed, stances: ["PROTECTIVE" as const] };
    expect(await prismaIds(pillarScopeWhere(protective))).toEqual(["PILLARLESS"]);
    expect(await sqlIds(pillarScopeSql(protective))).toEqual(["PILLARLESS"]);
    const restrictive = { ...unreviewed, stances: ["RESTRICTIVE" as const] };
    expect(await prismaIds(pillarScopeWhere(restrictive))).toEqual([]);
    expect(await sqlIds(pillarScopeSql(restrictive))).toEqual([]);

    // Never in another pillar's queue, and never decided.
    const vii = { pillarIds: ["title_vii"], statuses: ["UNREVIEWED" as const] };
    expect(await prismaIds(pillarScopeWhere(vii))).toEqual([]);
    expect(await sqlIds(pillarScopeSql(vii))).toEqual([]);
    const decided = { statuses: ["RELEVANT" as const, "NOT_RELEVANT" as const] };
    expect(await prismaIds(pillarScopeWhere(decided))).not.toContain("PILLARLESS");
    expect(await sqlIds(pillarScopeSql(decided))).not.toContain("PILLARLESS");

    const row = await db.instrument.findFirstOrThrow({
      where: { identifier: "PILLARLESS" },
      include: { pillars: true },
    });
    expect(effectivePillarTriage(row)).toEqual({ triageStatus: "UNREVIEWED", relevanceConfidence: null });
  });

  it("treats a hostile source string as a literal parameter, never SQL text", async () => {
    const ny = (
      await getHeatmapSummaries({ sources: ["legiscan' OR '1'='1 --"] })
    ).find((r) => r.jurisdictionId === J)!;
    // Parameterized: no instrument carries that source, so nothing matches —
    // interpolated SQL would have matched every relevant row instead.
    expect(ny.relevantCount).toBe(0);
    expect(ny.unfilteredCount).toBe(5);
  });

  it("maps view pillar tokens through viewStateToFilter", () => {
    const state = { ...defaultViewState(), p: ["ix", "vii"] as ("ix" | "vii")[] };
    expect(viewStateToFilter(state, []).pillarIds).toEqual(["title_ix", "title_vii"]);
  });
});
