import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

/**
 * Per-pillar triage PATCH / POST against an in-memory PGlite database with the
 * real migrations (policy pillars and the issue-tag catalog included). Only
 * `auth` is mocked; `@/lib/db` is a proxy onto the PGlite-backed client.
 */
const { holder, auth } = vi.hoisted(() => ({
  holder: { prisma: null as unknown as PrismaClient },
  auth: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth }));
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
import {
  getInstrumentsForComparison,
  getInstrumentsForTriage,
  getIssueTags,
  getTriageQueueCounts,
} from "@/lib/queries";
import { POST } from "../route";
import { PATCH } from "./route";

const EDITOR = { id: "ed", role: "EDITOR", name: "Ed", email: "ed@example.com", image: null };

function patchReq(id: string, body: unknown) {
  return PATCH(
    new Request(`http://localhost/api/instruments/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
}

let handle: LocalDatabaseHandle;
let db: PrismaClient;
let ixTagA: string;
let ixTagB: string;
let viiTag: string;
let jurisdictionId: string;

beforeAll(async () => {
  handle = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  db = handle.prisma;
  holder.prisma = db;

  jurisdictionId = (
    await db.jurisdiction.create({
      data: { id: "j-ca", code: "CA", name: "California", level: "STATE" },
    })
  ).id;
  ixTagA = (await db.issueTag.create({
    data: { id: "ix-a", slug: "pt-ix-a", label: "IX A", sortOrder: 901 },
  })).id;
  ixTagB = (await db.issueTag.create({
    data: { id: "ix-b", slug: "pt-ix-b", label: "IX B", sortOrder: 902 },
  })).id;
  viiTag = (await db.issueTag.create({
    data: { id: "vii-a", slug: "pt-t7-a", label: "VII A", sortOrder: 1, pillarId: "title_vii" },
  })).id;
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

beforeEach(() => {
  auth.mockResolvedValue({ user: EDITOR });
});

async function makeInstrument(identifier: string) {
  return db.instrument.create({
    data: {
      jurisdictionId,
      type: "BILL",
      identifier,
      title: identifier,
      status: "PROPOSED",
      source: "fixture",
      sourceId: identifier,
    },
  });
}

describe("PATCH /api/instruments/[id] per pillar (PGlite)", () => {
  it("keeps Title IX triage and tags when Title VII is triaged", async () => {
    const inst = await makeInstrument("HB-ISO");

    let res = await patchReq(inst.id, {
      triageStatus: "RELEVANT",
      relevanceConfidence: 80,
      issueTagIds: [ixTagA],
    });
    expect(res.status).toBe(200);

    res = await patchReq(inst.id, {
      pillarId: "title_vii",
      triageStatus: "NOT_RELEVANT",
      issueTagIds: [viiTag],
      stance: "RESTRICTIVE",
      settings: ["employment"],
    });
    expect(res.status).toBe(200);
    expect((await res.json()).triageStatus).toBe("NOT_RELEVANT");

    const rows = await db.instrumentPillar.findMany({
      where: { instrumentId: inst.id },
      orderBy: { pillarId: "asc" },
    });
    expect(rows.map((r) => [r.pillarId, r.triageStatus, r.stance])).toEqual([
      ["title_ix", "RELEVANT", "UNCODED"],
      ["title_vii", "NOT_RELEVANT", "RESTRICTIVE"],
    ]);

    const fresh = await db.instrument.findUniqueOrThrow({
      where: { id: inst.id },
      include: { issueTags: true },
    });
    // Triage lives only on the pillar rows; the instrument has no legacy columns.
    expect(fresh).not.toHaveProperty("triageStatus");
    expect(fresh).not.toHaveProperty("relevanceConfidence");
    expect(rows.find((r) => r.pillarId === "title_ix")?.relevanceConfidence).toBe(80);
    expect(fresh.settings).toEqual(["employment"]);
    expect(fresh.issueTags.map((t) => t.issueTagId).sort()).toEqual([ixTagA, viiTag].sort());
  });

  it("replaces only the patched pillar's tags", async () => {
    const inst = await makeInstrument("HB-TAGS");
    await patchReq(inst.id, { pillarId: "title_vii", triageStatus: "RELEVANT", issueTagIds: [viiTag] });
    await patchReq(inst.id, { triageStatus: "RELEVANT", issueTagIds: [ixTagA] });
    await patchReq(inst.id, { triageStatus: "RELEVANT", issueTagIds: [ixTagB] });

    const links = await db.instrumentIssueTag.findMany({ where: { instrumentId: inst.id } });
    expect(links.map((l) => l.issueTagId).sort()).toEqual([ixTagB, viiTag].sort());

    // Clearing Title IX tags leaves Title VII's.
    await patchReq(inst.id, { triageStatus: "RELEVANT", issueTagIds: [] });
    const after = await db.instrumentIssueTag.findMany({ where: { instrumentId: inst.id } });
    expect(after.map((l) => l.issueTagId)).toEqual([viiTag]);
  });

  it("refuses a tag from another pillar without changing anything", async () => {
    const inst = await makeInstrument("HB-CROSS");
    const res = await patchReq(inst.id, {
      pillarId: "title_vii",
      triageStatus: "RELEVANT",
      issueTagIds: [ixTagA],
    });
    expect(res.status).toBe(400);
    expect(await db.instrumentPillar.count({ where: { instrumentId: inst.id } })).toBe(0);
  });

  it("keeps a pillar-less row in the Title IX queue when another pillar is triaged first", async () => {
    const inst = await db.instrument.create({
      data: {
        jurisdictionId,
        type: "BILL",
        identifier: "HB-LEGACY",
        title: "HB-LEGACY",
        status: "PASSED",
        stance: "PROTECTIVE",
      },
    });
    await patchReq(inst.id, { pillarId: "ada_504", triageStatus: "RELEVANT", issueTagIds: [] });
    const ix = await db.instrumentPillar.findUnique({
      where: { instrumentId_pillarId: { instrumentId: inst.id, pillarId: "title_ix" } },
    });
    // The implicit Title IX UNREVIEWED state is materialised, with the instrument's stance.
    expect(ix).toMatchObject({
      triageStatus: "UNREVIEWED",
      relevanceConfidence: null,
      stance: "PROTECTIVE",
    });
  });

  it("materialises the implicit Title IX row only once", async () => {
    const inst = await makeInstrument("HB-MANAGED");
    await patchReq(inst.id, { pillarId: "title_vii", triageStatus: "RELEVANT", issueTagIds: [] });
    await patchReq(inst.id, { pillarId: "ada_504", triageStatus: "RELEVANT", issueTagIds: [] });
    const rows = await db.instrumentPillar.findMany({
      where: { instrumentId: inst.id },
      orderBy: { pillarId: "asc" },
    });
    expect(rows.map((r) => r.pillarId)).toEqual(["ada_504", "title_ix", "title_vii"]);
    expect(rows.find((r) => r.pillarId === "title_ix")?.triageStatus).toBe("UNREVIEWED");
  });

  it("isolates triage queues and comparison reads per pillar", async () => {
    // As ingest leaves a Title VII-only match: a title_vii row, no title_ix row.
    const inst = await makeInstrument("HB-QUEUE");
    await db.instrumentPillar.create({
      data: { instrumentId: inst.id, pillarId: "title_vii", matchScore: 90 },
    });
    await patchReq(inst.id, { pillarId: "title_vii", triageStatus: "RELEVANT", issueTagIds: [] });

    const ixQueue = await getInstrumentsForTriage({ relevance: "all" });
    expect(ixQueue.map((i) => i.identifier)).not.toContain("HB-QUEUE");

    const viiRelevant = await getInstrumentsForTriage({
      relevance: "relevant_untagged",
      pillarId: "title_vii",
    });
    expect(viiRelevant.map((i) => i.identifier)).toContain("HB-QUEUE");
    expect(viiRelevant.find((i) => i.identifier === "HB-QUEUE")?.triageStatus).toBe("RELEVANT");

    const ixCounts = await getTriageQueueCounts();
    const viiCounts = await getTriageQueueCounts("title_vii");
    expect(viiCounts.relevantUntagged).toBeGreaterThanOrEqual(1);
    expect(ixCounts.unreviewed).toBeGreaterThanOrEqual(0);

    const viiView = await getInstrumentsForComparison({
      jurisdictionIds: [jurisdictionId],
      filter: { pillarIds: ["title_vii"] },
    });
    expect(viiView.map((i) => i.identifier)).toContain("HB-QUEUE");
    const ixView = await getInstrumentsForComparison({ jurisdictionIds: [jurisdictionId] });
    expect(ixView.map((i) => i.identifier)).not.toContain("HB-QUEUE");
  });
});

describe("POST /api/instruments (PGlite)", () => {
  it("creates InstrumentPillar rows for each requested pillar", async () => {
    const res = await POST(
      new Request("http://localhost/api/instruments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jurisdictionId,
          type: "REGULATION",
          identifier: "45 CFR 92-test",
          title: "Section 1557 nondiscrimination",
          status: "PROPOSED",
          pillarIds: ["title_ix", "ada_504"],
          triageStatus: "RELEVANT",
          settings: ["postsec"],
          commentsCloseAt: "2027-02-01",
          issueTagIds: [ixTagA],
        }),
      })
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    const rows = await db.instrumentPillar.findMany({
      where: { instrumentId: body.id },
      orderBy: { pillarId: "asc" },
    });
    expect(rows.map((r) => [r.pillarId, r.triageStatus])).toEqual([
      ["ada_504", "RELEVANT"],
      ["title_ix", "RELEVANT"],
    ]);
    const inst = await db.instrument.findUniqueOrThrow({ where: { id: body.id } });
    expect(inst).not.toHaveProperty("triageStatus");
    expect(inst.settings).toEqual(["postsec"]);
    expect(inst.commentsCloseAt?.toISOString()).toBe("2027-02-01T00:00:00.000Z");
  });

  it("returns 409 for a duplicate and 400 for a cross-pillar tag", async () => {
    const payload = {
      jurisdictionId,
      type: "BILL",
      identifier: "HB-DUP",
      title: "Dup",
      status: "PROPOSED",
    };
    const post = (body: unknown) =>
      POST(
        new Request("http://localhost/api/instruments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );
    expect((await post(payload)).status).toBe(201);
    expect((await post(payload)).status).toBe(409);
    expect(
      (await post({ ...payload, identifier: "HB-X", pillarIds: ["title_vii"], issueTagIds: [ixTagA] }))
        .status
    ).toBe(400);
  });

  it("rejects an impossible commentsCloseAt date", async () => {
    const res = await POST(
      new Request("http://localhost/api/instruments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jurisdictionId,
          type: "REGULATION",
          identifier: "bad-date",
          title: "Bad date",
          status: "PROPOSED",
          commentsCloseAt: "2027-02-31",
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 (never 500) for a malformed JSON body and writes nothing", async () => {
    const before = await db.instrument.count();
    const res = await POST(
      new Request("http://localhost/api/instruments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{not valid json",
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid JSON body");
    expect(await db.instrument.count()).toBe(before);
  });

  it("returns 400 for an unknown settings value or pillar id without writing", async () => {
    const post = (body: unknown) =>
      POST(
        new Request("http://localhost/api/instruments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );

    const badSettings = await post({
      jurisdictionId,
      type: "BILL",
      identifier: "HB-BAD-SETTINGS",
      title: "Bad settings",
      status: "PROPOSED",
      settings: ["highschool"],
    });
    expect(badSettings.status).toBe(400);

    const badPillar = await post({
      jurisdictionId,
      type: "BILL",
      identifier: "HB-BAD-PILLAR",
      title: "Bad pillar",
      status: "PROPOSED",
      pillarIds: ["title_xx"],
    });
    expect(badPillar.status).toBe(400);

    expect(
      await db.instrument.count({
        where: { identifier: { in: ["HB-BAD-SETTINGS", "HB-BAD-PILLAR"] } },
      })
    ).toBe(0);
  });

  it("rejects readers", async () => {
    auth.mockResolvedValue({ user: { ...EDITOR, role: "READER" } });
    const res = await POST(
      new Request("http://localhost/api/instruments", { method: "POST", body: "{}" })
    );
    expect(res.status).toBe(403);
  });
});

describe("getIssueTags with sub-tags (PGlite)", () => {
  it("nests children under their parent and keeps matrix rows top-level", async () => {
    await db.issueTag.create({
      data: { id: "ix-a-child", slug: "pt-ix-a-child", label: "IX A child", sortOrder: 1, parentId: ixTagA },
    });
    const tags = await getIssueTags();
    const ids = tags.map((t) => t.id);
    expect(ids).toContain(ixTagA);
    expect(ids).not.toContain("ix-a-child");
    expect(ids).not.toContain(viiTag);
    expect(tags.find((t) => t.id === ixTagA)?.children.map((c) => c.id)).toEqual(["ix-a-child"]);

    const both = await getIssueTags(["title_ix", "title_vii"]);
    expect(both.map((t) => t.id)).toContain(viiTag);
    // Title IX rows sort before Title VII rows.
    expect(both.findIndex((t) => t.id === ixTagA)).toBeLessThan(
      both.findIndex((t) => t.id === viiTag)
    );
  });
});
