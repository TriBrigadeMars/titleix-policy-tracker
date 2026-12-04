import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

/**
 * Pillar-aware ingest upsert and `IngestRun` metadata against in-memory PGlite
 * with the real migrations. `@/lib/db` is a proxy onto the PGlite client.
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
} from "@/lib/local-runtime/pglite-bootstrap";
import { upsertInstruments, type RawInstrument } from "./index";
import { getLastSuccessfulRun, runIngest } from "./pipeline";
import { decodeIngestCursor, planScan } from "./schedule";

let handle: LocalDatabaseHandle;
let db: PrismaClient;

const ALL = ["title_ix", "title_vi", "title_vii", "ada_504"] as const;

function raw(identifier: string, title: string, extra: Partial<RawInstrument> = {}): RawInstrument {
  return {
    jurisdictionCode: "US",
    type: "BILL",
    identifier,
    title,
    status: "PROPOSED",
    source: "test",
    sourceId: identifier,
    introducedAt: null,
    passedAt: null,
    effectiveAt: null,
    sourceUrl: null,
    rawSummary: null,
    ...extra,
  };
}

async function pillarRows(identifier: string) {
  const inst = await db.instrument.findFirstOrThrow({
    where: { identifier },
    include: { pillars: { orderBy: { pillarId: "asc" } } },
  });
  return inst;
}

beforeAll(async () => {
  handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  db = handle.prisma;
  holder.prisma = db;
  await db.jurisdiction.create({
    data: { id: "j-us", code: "US", name: "United States", level: "FEDERAL" },
  });
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe("upsertInstruments pillar rows (PGlite)", () => {
  it("records matchScore and matchedTerms for every matched pillar", async () => {
    const result = await upsertInstruments(
      [raw("HR-1", "Title IX athletics eligibility; Title VII employment discrimination")],
      { enabledPillars: ALL }
    );
    const inst = await pillarRows("HR-1");
    const ids = inst.pillars.map((p) => p.pillarId);
    expect(ids).toContain("title_ix");
    expect(ids).toContain("title_vii");
    for (const row of inst.pillars) {
      expect(row.triageStatus).toBe("UNREVIEWED");
      expect(row.matchScore).toBeGreaterThan(0);
      expect(row.matchedTerms.length).toBeGreaterThan(0);
    }
    expect(result.pillarCounts).toMatchObject({ title_ix: 1, title_vii: 1 });
  });

  it("never overwrites an editor's per-pillar decision on re-ingest", async () => {
    const inst = await pillarRows("HR-1");
    await db.instrumentPillar.update({
      where: { instrumentId_pillarId: { instrumentId: inst.id, pillarId: "title_vii" } },
      data: { triageStatus: "NOT_RELEVANT", relevanceConfidence: 10, matchScore: 1 },
    });
    await db.instrumentPillar.update({
      where: { instrumentId_pillarId: { instrumentId: inst.id, pillarId: "title_ix" } },
      data: { triageStatus: "RELEVANT", stance: "PROTECTIVE" },
    });

    await upsertInstruments(
      [raw("HR-1", "Title IX athletics eligibility; Title VII employment discrimination")],
      { enabledPillars: ALL }
    );

    const after = await pillarRows("HR-1");
    const vii = after.pillars.find((p) => p.pillarId === "title_vii")!;
    const ix = after.pillars.find((p) => p.pillarId === "title_ix")!;
    expect(vii).toMatchObject({ triageStatus: "NOT_RELEVANT", relevanceConfidence: 10 });
    expect(vii.matchScore).toBeGreaterThan(1); // machine-owned score refreshed
    expect(ix).toMatchObject({ triageStatus: "RELEVANT", stance: "PROTECTIVE" });
  });

  it("creates a new title_ix row as UNREVIEWED for a pillar-less instrument", async () => {
    await db.instrument.create({
      data: {
        jurisdictionId: "j-us",
        type: "BILL",
        identifier: "HR-LEGACY",
        title: "old",
        status: "PASSED",
        source: "test",
        sourceId: "HR-LEGACY",
      },
    });
    await upsertInstruments([raw("HR-LEGACY", "Title IX athletics eligibility")], {
      enabledPillars: ALL,
    });
    const inst = await pillarRows("HR-LEGACY");
    expect(inst.pillars.map((p) => [p.pillarId, p.triageStatus, p.relevanceConfidence])).toEqual([
      ["title_ix", "UNREVIEWED", null],
    ]);
  });

  it("keeps an existing Title IX decision when only another pillar matches", async () => {
    await db.instrument.create({
      data: {
        jurisdictionId: "j-us",
        type: "BILL",
        identifier: "HR-LEGACY-7",
        title: "old",
        status: "PASSED",
        source: "test",
        sourceId: "HR-LEGACY-7",
        pillars: { create: [{ pillarId: "title_ix", triageStatus: "NOT_RELEVANT" }] },
      },
    });
    await upsertInstruments([raw("HR-LEGACY-7", "Title VII employment discrimination")], {
      enabledPillars: ALL,
    });
    const inst = await pillarRows("HR-LEGACY-7");
    expect(inst.pillars.map((p) => [p.pillarId, p.triageStatus])).toEqual([
      ["title_ix", "NOT_RELEVANT"],
      ["title_vii", "UNREVIEWED"],
    ]);
  });

  it("lets a pillar-less unreviewed row leave the Title IX queue when only another pillar matches", async () => {
    await db.instrument.create({
      data: {
        jurisdictionId: "j-us",
        type: "BILL",
        identifier: "HR-IMPLICIT-7",
        title: "old",
        status: "PASSED",
        source: "test",
        sourceId: "HR-IMPLICIT-7",
      },
    });
    await upsertInstruments([raw("HR-IMPLICIT-7", "Title VII employment discrimination")], {
      enabledPillars: ALL,
    });
    const inst = await pillarRows("HR-IMPLICIT-7");
    expect(inst.pillars.map((p) => [p.pillarId, p.triageStatus])).toEqual([
      ["title_vii", "UNREVIEWED"],
    ]);
  });

  it("honours adapter pillar hints and new instrument fields", async () => {
    await upsertInstruments(
      [
        raw("FR-1", "Nondiscrimination in health programs", {
          type: "REGULATION",
          pillars: ["ada_504"],
          settings: ["postsec"],
          commentsCloseAt: new Date("2027-03-01T00:00:00Z"),
        }),
      ],
      { enabledPillars: ALL }
    );
    const inst = await pillarRows("FR-1");
    expect(inst.pillars.map((p) => [p.pillarId, p.matchScore, p.matchedTerms])).toEqual([
      ["ada_504", 90, []],
    ]);
    expect(inst.settings).toEqual(["postsec"]);
    expect(inst.commentsCloseAt?.toISOString()).toBe("2027-03-01T00:00:00.000Z");
  });

  it("keeps a known commentsCloseAt when the source stops reporting it, and refreshes a reported one", async () => {
    const fr = (commentsCloseAt: RawInstrument["commentsCloseAt"], identifier: string) =>
      upsertInstruments(
        [
          raw(identifier, "Nondiscrimination in health programs", {
            type: "REGULATION",
            commentsCloseAt,
          }),
        ],
        { enabledPillars: ALL }
      );

    await fr(new Date("2027-03-01T00:00:00Z"), "FR-CC");
    // Absent (`null`) means "the source did not report it", not "clear it".
    await fr(null, "FR-CC");
    let inst = await pillarRows("FR-CC");
    expect(inst.commentsCloseAt?.toISOString()).toBe("2027-03-01T00:00:00.000Z");

    // A reported date always overwrites the previously known value.
    await fr(new Date("2027-04-01T00:00:00Z"), "FR-CC");
    inst = await pillarRows("FR-CC");
    expect(inst.commentsCloseAt?.toISOString()).toBe("2027-04-01T00:00:00.000Z");
  });
});

describe("runIngest run metadata (PGlite)", () => {
  it("persists stopReason, pillarCounts and cursorAt and resumes from them", async () => {
    const cursorAt = JSON.stringify({
      v: 1,
      windowStart: "2026-11-25T00:00:00.000Z",
      since: null,
      next: { page: 3, skip: 1 },
    });
    const result = await runIngest("test:cursor", async (run) => {
      expect(run.startedAt).toBeInstanceOf(Date);
      return {
        kept: [raw("HR-RUN", "Title IX athletics eligibility")],
        scanned: 40,
        stopReason: "cap_reached",
        cursorAt,
      };
    });

    const row = await db.ingestRun.findUniqueOrThrow({ where: { id: result.runId } });
    expect(row).toMatchObject({
      status: "SUCCESS",
      stopReason: "cap_reached",
      cursorAt,
      dropped: 39,
    });
    expect(row.pillarCounts).toMatchObject({ title_ix: 1 });

    const last = await getLastSuccessfulRun("test:cursor");
    expect(last?.cursorAt).toBe(cursorAt);
    const plan = await planScan("test:cursor", new Date(), {
      lastSuccessfulRunAt: async () => null,
      lastSuccessfulRun: getLastSuccessfulRun,
    });
    expect(plan).toMatchObject({ startPage: 3, skipCandidates: 1, since: null });
    expect(decodeIngestCursor(last?.cursorAt)?.windowStart).toBe("2026-11-25T00:00:00.000Z");
  });
});
