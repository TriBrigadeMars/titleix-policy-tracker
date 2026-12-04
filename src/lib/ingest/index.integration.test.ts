import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prisma } from "@/lib/db";
import { upsertInstruments, INGEST_CHUNK_SIZE, type RawInstrument } from "@/lib/ingest";
import { mapCongressBills } from "@/lib/ingest/congress";

/**
 * Integration coverage for {@link upsertInstruments} against a real Postgres,
 * including the migration-applied schema and the compound unique key. The unit
 * tests in `index.test.ts` mock the client and therefore cannot verify upsert
 * semantics, enum handling, or transaction rollback.
 *
 * Gated on TEST_DATABASE_URL so `npm test` still passes on a machine without a
 * database; CI sets it to the Postgres service container. When it is set the
 * vitest config points DATABASE_URL at the same database, so the module under
 * test uses the real singleton client.
 *
 * Every row written here carries RUN_ID in its identifier or jurisdiction code,
 * so cleanup deletes exactly what this run created and nothing else.
 */
const hasTestDatabase = Boolean(process.env.TEST_DATABASE_URL);
const RUN_ID = `it-${Date.now().toString(36)}-${process.pid}`;

const id = (suffix: string) => `${RUN_ID}-${suffix}`;

function rawRow(
  overrides: Partial<RawInstrument> &
    Pick<RawInstrument, "jurisdictionCode" | "identifier">
): RawInstrument {
  return {
    type: "BILL",
    title: "Untitled instrument",
    status: "PROPOSED",
    introducedAt: null,
    passedAt: null,
    effectiveAt: null,
    sourceUrl: null,
    rawSummary: null,
    ...overrides,
  };
}

describe.skipIf(!hasTestDatabase)("upsertInstruments (Postgres)", () => {
  let fedCode: string;
  let stateCode: string;
  let fedId: string;
  let stateId: string;
  let usId: string;

  const createdJurisdictionIds: string[] = [];

  async function ensureJurisdiction(
    code: string,
    name: string,
    level: "FEDERAL" | "STATE"
  ): Promise<string> {
    const existing = await prisma.jurisdiction.findUnique({ where: { code } });
    if (existing) return existing.id;
    const created = await prisma.jurisdiction.create({
      data: { code, name, level },
    });
    createdJurisdictionIds.push(created.id);
    return created.id;
  }

  function findByKey(
    jurisdictionId: string,
    type: RawInstrument["type"],
    identifier: string
  ) {
    return prisma.instrument.findUnique({
      where: {
        jurisdictionId_type_identifier: { jurisdictionId, type, identifier },
      },
    });
  }

  beforeAll(async () => {
    fedCode = id("fed");
    stateCode = id("state");
    fedId = await ensureJurisdiction(fedCode, "Integration Federal", "FEDERAL");
    stateId = await ensureJurisdiction(stateCode, "Integration State", "STATE");
    // The Congress.gov mapper hardcodes jurisdiction code "US"; reuse the
    // seeded row when a developer has run `db:seed`, otherwise create one and
    // let cleanup remove it.
    usId = await ensureJurisdiction("US", "United States", "FEDERAL");
  });

  afterAll(async () => {
    await prisma.instrument.deleteMany({
      where: { identifier: { contains: RUN_ID } },
    });
    if (createdJurisdictionIds.length > 0) {
      await prisma.jurisdiction.deleteMany({
        where: { id: { in: createdJurisdictionIds } },
      });
    }
    await prisma.$disconnect();
  });

  it("updates a changed identifier by source identity while preserving editor work", async () => {
    const oldIdentifier = id("old-label-AB1");
    const newIdentifier = id("s2213-AB1");
    const original = await prisma.instrument.create({ data: {
      jurisdictionId: stateId, type: "BILL", identifier: oldIdentifier,
      title: "Original", status: "PROPOSED", source: "legiscan", sourceId: id("source"),
      pillars: { create: [{ pillarId: "title_ix", triageStatus: "NOT_RELEVANT", relevanceConfidence: 37 }] },
      notes: { create: { body: "Editor verification" } },
    } });
    const tag = await prisma.issueTag.create({ data: { slug: id("tag"), label: "Test tag", sortOrder: 99 } });
    try {
      await prisma.instrumentIssueTag.create({ data: { instrumentId: original.id, issueTagId: tag.id } });
      const before = await prisma.instrument.count({ where: { jurisdictionId: stateId } });
      await upsertInstruments([rawRow({ jurisdictionCode: stateCode, identifier: newIdentifier,
        source: "legiscan", sourceId: id("source"), title: "Revised source title", status: "PASSED" })]);
      const updated = await prisma.instrument.findUniqueOrThrow({ where: { id: original.id }, include: { issueTags: true, notes: true, pillars: true } });
      expect(updated).toMatchObject({ identifier: newIdentifier, title: "Revised source title", status: "PASSED" });
      expect(updated.pillars.find((p) => p.pillarId === "title_ix")).toMatchObject({ triageStatus: "NOT_RELEVANT", relevanceConfidence: 37 });
      expect(updated.issueTags.map((t) => t.issueTagId)).toEqual([tag.id]);
      expect(updated.notes.map((n) => n.body)).toEqual(["Editor verification"]);
      expect(await prisma.instrument.count({ where: { jurisdictionId: stateId } })).toBe(before);
    } finally {
      await prisma.issueTag.delete({ where: { id: tag.id } });
    }
  });

  it("creates an instrument on first sight with machine fields and untriaged defaults", async () => {
    const identifier = id("create");
    const result = await upsertInstruments([
      rawRow({
        jurisdictionCode: fedCode,
        identifier,
        title: "Campus SaVE Reauthorization",
        status: "PROPOSED",
        introducedAt: "2025-01-15",
        sourceUrl: "https://example.gov/instruments/create",
        rawSummary: "Introduced and referred to committee.",
      }),
    ]);

    expect(result).toEqual({ total: 1, upserted: 1, skipped: 0 });

    const stored = await findByKey(fedId, "BILL", identifier);
    expect(stored).not.toBeNull();
    expect(stored).toMatchObject({
      jurisdictionId: fedId,
      type: "BILL",
      identifier,
      title: "Campus SaVE Reauthorization",
      status: "PROPOSED",
      passedAt: null,
      effectiveAt: null,
      sourceUrl: "https://example.gov/instruments/create",
      rawSummary: "Introduced and referred to committee.",
            relevanceConfidence: null,
          });
    expect(stored?.introducedAt?.toISOString()).toBe(
      new Date("2025-01-15").toISOString()
    );
    expect(stored?.lastCheckedAt).toBeInstanceOf(Date);
  });

  it("updates source-owned fields in place on re-ingest instead of inserting a duplicate", async () => {
    const identifier = id("update");
    await upsertInstruments([
      rawRow({
        jurisdictionCode: fedCode,
        identifier,
        title: "Original title",
        status: "PROPOSED",
        introducedAt: "2025-02-01",
        sourceUrl: "https://example.gov/instruments/update",
        rawSummary: "Original summary.",
      }),
    ]);
    const created = await findByKey(fedId, "BILL", identifier);

    const result = await upsertInstruments([
      rawRow({
        jurisdictionCode: fedCode,
        identifier,
        title: "Amended title",
        status: "PASSED",
        introducedAt: "2025-02-01",
        passedAt: "2025-06-01",
        sourceUrl: "https://example.gov/instruments/update/v2",
        rawSummary: "Amended summary.",
      }),
    ]);

    expect(result).toEqual({ total: 1, upserted: 1, skipped: 0 });

    const rows = await prisma.instrument.findMany({
      where: { jurisdictionId: fedId, identifier },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(created?.id);
    expect(rows[0]).toMatchObject({
      title: "Amended title",
          status: "PASSED",
      sourceUrl: "https://example.gov/instruments/update/v2",
      rawSummary: "Amended summary.",
    });
    expect(rows[0].passedAt?.toISOString()).toBe(
      new Date("2025-06-01").toISOString()
    );
  });

      it("persists an upstream lifecycle advance (PROPOSED => PASSED) on re-ingest", async () => {
        const identifier = id("lifecycle-passed");
        await upsertInstruments([
          rawRow({
            jurisdictionCode: fedCode,
            identifier,
            title: "Advances upstream",
            status: "PROPOSED",
          }),
        ]);
        expect((await findByKey(fedId, "BILL", identifier))?.status).toBe(
          "PROPOSED"
        );

        await upsertInstruments([
          rawRow({
            jurisdictionCode: fedCode,
            identifier,
            title: "Advances upstream",
            status: "PASSED",
            passedAt: "2025-06-01",
          }),
        ]);

        expect((await findByKey(fedId, "BILL", identifier))?.status).toBe("PASSED");
      });

      it("persists an upstream repeal (PASSED => REPEALED) on re-ingest", async () => {
        const identifier = id("lifecycle-repealed");
        await upsertInstruments([
          rawRow({
            jurisdictionCode: fedCode,
            identifier,
            title: "Repealed upstream",
            status: "PASSED",
            passedAt: "2025-06-01",
          }),
        ]);
        expect((await findByKey(fedId, "BILL", identifier))?.status).toBe("PASSED");

        await upsertInstruments([
          rawRow({
            jurisdictionCode: fedCode,
            identifier,
            title: "Repealed upstream",
            status: "REPEALED",
          }),
        ]);

        expect((await findByKey(fedId, "BILL", identifier))?.status).toBe(
          "REPEALED"
        );
      });

  it("preserves editor-owned triage fields when re-ingesting", async () => {
    const identifier = id("triage");
    await upsertInstruments([
      rawRow({ jurisdictionCode: fedCode, identifier, title: "First pass" }),
    ]);
    const created = await findByKey(fedId, "BILL", identifier);
    expect(created).not.toBeNull();

    await prisma.instrumentPillar.upsert({
      where: { instrumentId_pillarId: { instrumentId: created!.id, pillarId: "title_ix" } },
      create: { instrumentId: created!.id, pillarId: "title_ix", triageStatus: "RELEVANT", relevanceConfidence: 85 },
      update: { triageStatus: "RELEVANT", relevanceConfidence: 85 },
    });

    await upsertInstruments([
      rawRow({
        jurisdictionCode: fedCode,
        identifier,
        title: "Re-ingested title",
        status: "EFFECTIVE",
        effectiveAt: "2025-08-01",
      }),
    ]);

    const stored = await findByKey(fedId, "BILL", identifier);
        expect(stored).toMatchObject({
          title: "Re-ingested title",
          status: "EFFECTIVE",
        });
        expect(
          await prisma.instrumentPillar.findUnique({
            where: { instrumentId_pillarId: { instrumentId: created!.id, pillarId: "title_ix" } },
          })
        ).toMatchObject({ triageStatus: "RELEVANT", relevanceConfidence: 85 });
      });

  it("skips rows with an unknown jurisdiction code and ingests the rest", async () => {
    const knownIdentifier = id("known");
    const unknownIdentifier = id("unknown");

    const result = await upsertInstruments([
      rawRow({ jurisdictionCode: fedCode, identifier: knownIdentifier }),
      rawRow({
        jurisdictionCode: id("does-not-exist"),
        identifier: unknownIdentifier,
      }),
    ]);

    expect(result).toEqual({ total: 2, upserted: 1, skipped: 1 });
    expect(await findByKey(fedId, "BILL", knownIdentifier)).not.toBeNull();
    expect(
      await prisma.instrument.count({ where: { identifier: unknownIdentifier } })
    ).toBe(0);
  });

  it("handles an all-unknown batch and an empty batch without error", async () => {
    const result = await upsertInstruments([
      rawRow({
        jurisdictionCode: id("still-missing"),
        identifier: id("nothing"),
      }),
    ]);

    expect(result).toEqual({ total: 1, upserted: 0, skipped: 1 });
    expect(
      await prisma.instrument.count({ where: { identifier: id("nothing") } })
    ).toBe(0);

    expect(await upsertInstruments([])).toEqual({
      total: 0,
      upserted: 0,
      skipped: 0,
    });
  });

  it("treats (jurisdiction, type, identifier) as the instrument identity", async () => {
    const shared = id("shared");
    const result = await upsertInstruments([
      rawRow({ jurisdictionCode: fedCode, identifier: shared, type: "BILL" }),
      rawRow({ jurisdictionCode: fedCode, identifier: shared, type: "STATUTE" }),
      rawRow({ jurisdictionCode: stateCode, identifier: shared, type: "BILL" }),
    ]);

    expect(result).toEqual({ total: 3, upserted: 3, skipped: 0 });
    expect(
      await prisma.instrument.count({ where: { identifier: shared } })
    ).toBe(3);
    expect(await findByKey(stateId, "BILL", shared)).not.toBeNull();
    expect(await findByKey(fedId, "REGULATION", shared)).toBeNull();
  });

  it("rolls back the failing chunk and rethrows when the database rejects one row", async () => {
    const good = rawRow({ jurisdictionCode: fedCode, identifier: id("atomic") });
    // Over Postgres's btree index entry limit for
    // instruments_jurisdiction_id_type_identifier_key, so this row is rejected
    // by the database rather than by client-side validation. Random bytes are
    // used because Postgres TOAST compresses a repeated character away, which
    // would slip back under the limit.
    const oversized = rawRow({
      jurisdictionCode: fedCode,
      identifier: `${RUN_ID}-${randomBytes(3000).toString("hex")}`,
    });

    await expect(upsertInstruments([good, oversized])).rejects.toThrow();

    // Both rows land in the same chunk, so the chunk's transaction rolls back
    // and neither row is committed. (Chunks commit independently: rows in an
    // earlier chunk would stay committed, which is why ingest retries are safe
    // but not all-or-nothing.)
    expect(
      await prisma.instrument.count({ where: { identifier: good.identifier } })
    ).toBe(0);
    expect(
      await prisma.instrument.count({
        where: { identifier: oversized.identifier },
      })
    ).toBe(0);
  });

  it("rolls back a failing identifier migration chunk while keeping earlier chunks committed", async () => {
    const existingIdentifier = id("existing-colliding-row");
    const collisionSource = id("coll-src");
    const collisionSourceId = id("coll-sid");

    await upsertInstruments([
      rawRow({
        jurisdictionCode: fedCode,
        identifier: existingIdentifier,
        source: collisionSource,
        sourceId: collisionSourceId,
      }),
    ]);

        await upsertInstruments([rawRow({
      jurisdictionCode: fedCode, identifier: id("other-existing-row"),
      source: id("other-source"), sourceId: id("other-source-id"),
    })]);

    // Chunk 1 has INGEST_CHUNK_SIZE rows
    const chunk1Rows = Array.from({ length: INGEST_CHUNK_SIZE }, (_, i) =>
      rawRow({
        jurisdictionCode: fedCode,
        identifier: id(`chunk1-${i}`),
      })
    );

    // Chunk 2 migrates a different source row onto an already occupied identity.
    const chunk2GoodIdentifier = id("chunk2-good");
    const chunk2BadIdentifier = existingIdentifier;
    const chunk2Rows = [
      rawRow({
        jurisdictionCode: fedCode,
        identifier: chunk2GoodIdentifier,
        source: id("chunk2-src"),
        sourceId: id("chunk2-sid"),
      }),
      rawRow({
        jurisdictionCode: fedCode,
        identifier: chunk2BadIdentifier,
        source: id("other-source"),
        sourceId: id("other-source-id"),
      }),
    ];

    await expect(
      upsertInstruments([...chunk1Rows, ...chunk2Rows])
    ).rejects.toThrow();

    // Earlier chunk's rows must exist
    const chunk1Count = await prisma.instrument.count({
      where: {
        identifier: { in: chunk1Rows.map((r) => r.identifier) },
      },
    });
    expect(chunk1Count).toBe(INGEST_CHUNK_SIZE);

    // None of chunk 2's rows must exist
    const chunk2GoodCount = await prisma.instrument.count({
      where: { identifier: chunk2GoodIdentifier },
    });
    expect(chunk2GoodCount).toBe(0);

    const chunk2BadCount = await prisma.instrument.count({
      where: { identifier: chunk2BadIdentifier },
    });
    expect(chunk2BadCount).toBe(1);
    expect(await prisma.instrument.count({ where: { identifier: id("other-existing-row") } })).toBe(1);
  });

  it("stores Congress.gov mapper output end to end", async () => {
    const rows = mapCongressBills({
      bills: [
        {
          congress: 119,
          number: RUN_ID,
          type: "hr",
          title: "Title IX Accountability Act",
          introducedDate: "2025-03-04",
          latestAction: {
            actionDate: "2025-03-05",
            text: "Referred to the Committee on Education and the Workforce.",
          },
        },
      ],
    });
    expect(rows).toHaveLength(1);

    const result = await upsertInstruments(rows);
    expect(result).toEqual({ total: 1, upserted: 1, skipped: 0 });

    const stored = await prisma.instrument.findFirst({
      where: { identifier: rows[0].identifier },
    });
    expect(stored).toMatchObject({
      jurisdictionId: usId,
      type: "BILL",
      identifier: `hr-${RUN_ID}-119`,
      title: "Title IX Accountability Act",
      status: "PROPOSED",
      sourceUrl: `https://www.congress.gov/bill/119th-congress/house-bill/${RUN_ID}`,
      rawSummary: "Referred to the Committee on Education and the Workforce.",
          });
    expect(stored?.introducedAt?.toISOString()).toBe(
      new Date("2025-03-04").toISOString()
    );
  });
});
