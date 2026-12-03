// Real PGlite integration test: chunked unnest() upserts on PGlite 0.5.16 via
// pglite-prisma-adapter, and runGeoIngest writing `geo:<slug>` IngestRun rows
// that getPublicFreshness ignores. All data values are SYNTHETIC.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";
import { createFbiCdeAdapter } from "./adapters/fbi-cde";
import { createSviAdapter } from "./adapters/svi";
import { registerGeoDataset, runGeoIngest } from "./pipeline";
import type { GeoAdapter, GeoMetricManifest } from "./types";
import {
  bboxLiteral,
  chunk,
  dedupeBy,
  orderUnitsParentsFirst,
  upsertGeoCrosswalks,
  upsertGeoObservations,
  upsertGeoUnits,
  writeGeoRows,
  type GeoObservationRow,
} from "./upsert";

const dbRef = vi.hoisted(() => ({ prisma: null as PrismaClient | null }));
vi.mock("@/lib/db", () => ({
  get prisma() {
    if (!dbRef.prisma) throw new Error("test prisma not ready");
    return dbRef.prisma;
  },
}));

function row(p: Partial<GeoObservationRow> & Pick<GeoObservationRow, "metricId" | "geoUnitId">): GeoObservationRow {
  return {
    value: null,
    ciLow: null,
    ciHigh: null,
    numerator: null,
    denominator: null,
    coverage: null,
    suppression: "NONE",
    periodStart: null,
    periodEnd: null,
    footnote: null,
    ...p,
  };
}

describe("upsert helpers (no database)", () => {
  it("formats a finite bbox as a Postgres array literal and rejects non-finite values", () => {
    expect(bboxLiteral([-105.1, 39.6, -104.6, 39.9])).toBe("{-105.1,39.6,-104.6,39.9}");
    expect(bboxLiteral(undefined)).toBeNull();
    expect(() => bboxLiteral([1, 2, Number.NaN, 4])).toThrow(/bbox/);
    expect(() => bboxLiteral([1, 2, Number.POSITIVE_INFINITY, 4])).toThrow(/bbox/);
    expect(() => bboxLiteral([1, 2, 3])).toThrow(/bbox/);
  });

  it("chunks, last-write-wins dedupes, and orders parents before children", () => {
    expect(chunk(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
    expect(dedupeBy([{ id: "a", n: 1 }, { id: "a", n: 2 }, { id: "b", n: 3 }], (x) => x.id)).toEqual([
      { id: "a", n: 2 },
      { id: "b", n: 3 },
    ]);
    const ordered = orderUnitsParentsFirst([
      { id: "COUNTY:08", scale: "COUNTY", code: "08031", name: "Denver", parentId: "STATE:08" },
      { id: "STATE:08", scale: "STATE", code: "08", name: "Colorado" },
    ]);
    expect(ordered.map((u) => u.id)).toEqual(["STATE:08", "COUNTY:08"]);
  });

  it("rejects parent cycles and self-references", () => {
    expect(() =>
      orderUnitsParentsFirst([
        { id: "A", scale: "STATE", code: "a", name: "A", parentId: "B" },
        { id: "B", scale: "STATE", code: "b", name: "B", parentId: "A" },
      ])
    ).toThrow(/Cycle/);
    expect(() =>
      orderUnitsParentsFirst([{ id: "A", scale: "STATE", code: "a", name: "A", parentId: "A" }])
    ).toThrow(/Cycle/);
  });

  it("refuses non-finite observation numbers before SQL", async () => {
    const tx = { $executeRaw: async () => 1 };
    await expect(
      upsertGeoObservations(tx as never, "unit-test:r1", [
        row({ metricId: "unit-test:m", geoUnitId: "STATE:08", value: Number.NaN }),
      ])
    ).rejects.toThrow(/finite/);
    await expect(
      upsertGeoCrosswalks(tx as never, [
        {
          fromGeoUnitId: "COUNTY:08",
          toGeoUnitId: "STATE:08",
          relationship: "within",
          weight: Number.POSITIVE_INFINITY,
        },
      ])
    ).rejects.toThrow(/finite/);
  });

  it("writes empty batches without touching the database", async () => {
    let calls = 0;
    const tx = { $executeRaw: async () => {
      calls++;
      return 0;
    } };
    await expect(upsertGeoUnits(tx as never, [])).resolves.toBe(0);
    await expect(upsertGeoObservations(tx as never, "unit-test:r1", [])).resolves.toBe(0);
    await expect(upsertGeoCrosswalks(tx as never, [])).resolves.toBe(0);
    expect(calls).toBe(0);
  });

  it("rejects NUL (U+0000) characters that PostgreSQL text/jsonb cannot store", async () => {
    const tx = { $executeRaw: async () => 1 };
    await expect(
      upsertGeoUnits(tx as never, [
        { id: "STATE:08", scale: "STATE", code: "08", name: "Colo\u0000rado" },
      ])
    ).rejects.toThrow(/NUL/);
    // A raw NUL inside metadata becomes the `\u0000` escape in JSON, which a
    // ::jsonb cast rejects on Postgres and PGlite alike.
    await expect(
      upsertGeoUnits(tx as never, [
        { id: "STATE:08", scale: "STATE", code: "08", name: "Colorado", metadata: { note: "a\u0000b" } },
      ])
    ).rejects.toThrow(/NUL/);
    await expect(
      upsertGeoObservations(tx as never, "unit-test:r1", [
        row({ metricId: "unit-test:m", geoUnitId: "STATE:08", value: 1, footnote: "bad\u0000note" }),
      ])
    ).rejects.toThrow(/NUL/);
    await expect(
      upsertGeoCrosswalks(tx as never, [
        {
          fromGeoUnitId: "COUNTY:08031",
          toGeoUnitId: "STATE:08",
          relationship: "with\u0000in",
        },
      ])
    ).rejects.toThrow(/NUL/);
  });

  it("rejects non-integer or inverted period bounds before the integer[] cast", async () => {
    const tx = { $executeRaw: async () => 1 };
    await expect(
      upsertGeoObservations(tx as never, "unit-test:r1", [
        row({ metricId: "unit-test:m", geoUnitId: "STATE:08", value: 1, periodStart: 2023.5 }),
      ])
    ).rejects.toThrow(/periodStart/);
    await expect(
      upsertGeoObservations(tx as never, "unit-test:r1", [
        row({ metricId: "unit-test:m", geoUnitId: "STATE:08", value: 1, periodStart: 2024, periodEnd: 2023 }),
      ])
    ).rejects.toThrow(/periodStart/);
    await expect(
      upsertGeoObservations(tx as never, "unit-test:r1", [
        row({ metricId: "unit-test:m", geoUnitId: "STATE:08", value: 1, periodStart: 2016, periodEnd: 2017 }),
      ])
    ).resolves.toBe(1);
  });
});

describe("geo-ingest on PGlite", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    dbRef.prisma = db.prisma;
  }, 120_000);

  afterAll(async () => {
    dbRef.prisma = null;
    await db?.close();
  });

  describe("chunked unnest upserts", () => {
    beforeAll(async () => {
      await db.prisma.geoDataset.create({
        data: {
          id: "unit-test",
          slug: "unit-test",
          name: "Unit test",
          sourceAgency: "Test",
          sourceUrl: "https://example.gov",
          defaultScale: "COUNTY",
        },
      });
      await db.prisma.geoMetric.create({
        data: { id: "unit-test:m", datasetId: "unit-test", code: "m", label: "M", measureType: "COMPOSITE_INDEX", higherIsWorse: true },
      });
      await db.prisma.geoDatasetRelease.create({
        data: { id: "unit-test:r1", datasetId: "unit-test", releaseLabel: "r1", vintage: "2022" },
      });
    });

    it("upserts units across chunks with children listed before parents", async () => {
      const units = [
        { id: "COUNTY:08031", scale: "COUNTY" as const, code: "08031", name: "Denver", stateCode: "08", parentId: "STATE:08", lat: 39.7, lon: -104.9, bbox: [-105.1, 39.6, -104.6, 39.9], metadata: { note: "x" } },
        { id: "COUNTY:08001", scale: "COUNTY" as const, code: "08001", name: "Adams", stateCode: "08", parentId: "STATE:08" },
        { id: "COUNTY:01001", scale: "COUNTY" as const, code: "01001", name: "Autauga", stateCode: "01", parentId: "STATE:01" },
        { id: "STATE:08", scale: "STATE" as const, code: "08", name: "Colorado", stateCode: "08" },
        { id: "STATE:01", scale: "STATE" as const, code: "01", name: "Alabama", stateCode: "01" },
      ];
      const n = await db.prisma.$transaction((tx) => upsertGeoUnits(tx, units, { chunkSize: 2 }));
      expect(n).toBe(5);

      const denver = await db.prisma.geoUnit.findUniqueOrThrow({ where: { id: "COUNTY:08031" } });
      expect(denver).toMatchObject({
        scale: "COUNTY", code: "08031", stateCode: "08", parentId: "STATE:08", vintage: "2022",
        lat: 39.7, lon: -104.9, bbox: [-105.1, 39.6, -104.6, 39.9], metadata: { note: "x" },
      });
      const adams = await db.prisma.geoUnit.findUniqueOrThrow({ where: { id: "COUNTY:08001" } });
      expect(adams).toMatchObject({ lat: null, bbox: [], metadata: null });

      // Re-upsert: name changes; omitted lat/bbox/metadata are preserved.
      await db.prisma.$transaction((tx) =>
        upsertGeoUnits(tx, [{ id: "COUNTY:08031", scale: "COUNTY", code: "08031", name: "Denver County" }])
      );
      const again = await db.prisma.geoUnit.findUniqueOrThrow({ where: { id: "COUNTY:08031" } });
      expect(again).toMatchObject({ name: "Denver County", lat: 39.7, parentId: "STATE:08", bbox: [-105.1, 39.6, -104.6, 39.9] });
      expect(await db.prisma.geoUnit.count({ where: { id: { startsWith: "COUNTY:0" } } })).toBe(3);
    });

    it("upserts observations with NULL elements, enum casts and integer arrays", async () => {
      const rows = [
        row({ metricId: "unit-test:m", geoUnitId: "COUNTY:08031", value: 0.5, ciLow: 0.4, ciHigh: 0.6, periodStart: 2018, periodEnd: 2022, footnote: "f" }),
        row({ metricId: "unit-test:m", geoUnitId: "COUNTY:08001", value: null, suppression: "NOT_REPORTED" }),
        row({ metricId: "unit-test:m", geoUnitId: "COUNTY:01001", value: 0, coverage: 0.9 }),
        // Duplicate key in the same batch: last one wins instead of erroring.
        row({ metricId: "unit-test:m", geoUnitId: "COUNTY:08031", value: 0.55, periodStart: 2018, periodEnd: 2022 }),
      ];
      const n = await db.prisma.$transaction((tx) => upsertGeoObservations(tx, "unit-test:r1", rows, { chunkSize: 2 }));
      expect(n).toBe(3);

      const stored = await db.prisma.geoObservation.findMany({
        where: { releaseId: "unit-test:r1" },
        orderBy: { geoUnitId: "asc" },
      });
      expect(stored.map((o) => [o.geoUnitId, o.value, o.suppression, o.periodStart])).toEqual([
        ["COUNTY:01001", 0, "NONE", null],
        ["COUNTY:08001", null, "NOT_REPORTED", null],
        ["COUNTY:08031", 0.55, "NONE", 2018],
      ]);
      expect(stored[0].coverage).toBe(0.9);

      // Re-run updates in place (no duplicate rows).
      await db.prisma.$transaction((tx) =>
        upsertGeoObservations(tx, "unit-test:r1", [
          row({ metricId: "unit-test:m", geoUnitId: "COUNTY:01001", value: null, suppression: "SMALL_CELL" }),
        ])
      );
      const updated = await db.prisma.geoObservation.findFirstOrThrow({ where: { geoUnitId: "COUNTY:01001" } });
      expect(updated).toMatchObject({ value: null, suppression: "SMALL_CELL", coverage: null });
      expect(await db.prisma.geoObservation.count({ where: { releaseId: "unit-test:r1" } })).toBe(3);
    });

    it("refuses to write a suppressed observation that carries a value", async () => {
      await expect(
        db.prisma.$transaction((tx) =>
          upsertGeoObservations(tx, "unit-test:r1", [
            row({ metricId: "unit-test:m", geoUnitId: "COUNTY:08031", value: 0, suppression: "SMALL_CELL" }),
          ])
        )
      ).rejects.toThrow(/NULL value/);
    });

    it("upserts crosswalks idempotently", async () => {
      const cw = [
        { fromGeoUnitId: "COUNTY:08031", toGeoUnitId: "STATE:08", relationship: "within" },
        { fromGeoUnitId: "COUNTY:08001", toGeoUnitId: "STATE:08", relationship: "within", weight: 0.5 },
      ];
      await db.prisma.$transaction((tx) => upsertGeoCrosswalks(tx, cw, { chunkSize: 1 }));
      await db.prisma.$transaction((tx) =>
        upsertGeoCrosswalks(tx, [{ ...cw[1], weight: 0.75 }])
      );
      const rows = await db.prisma.geoCrosswalk.findMany({ orderBy: { fromGeoUnitId: "asc" } });
      expect(rows.map((r) => [r.fromGeoUnitId, r.weight, r.vintage])).toEqual([
        ["COUNTY:08001", 0.75, "2022"],
        ["COUNTY:08031", 1, "2022"],
      ]);
    });

    it("writes a large batch in many chunks inside one transaction", async () => {
      const units = Array.from({ length: 2500 }, (_, i) => ({
        id: `TRACT:T${String(i).padStart(5, "0")}`,
        scale: "TRACT" as const,
        code: `T${String(i).padStart(5, "0")}`,
        name: `Tract ${i}`,
        parentId: "COUNTY:08031",
      }));
      const observations = units.map((u, i) =>
        row({ metricId: "unit-test:m", geoUnitId: u.id, value: i % 7 === 0 ? null : i / 2500, suppression: i % 7 === 0 ? "NOT_REPORTED" : "NONE" })
      );
      const res = await writeGeoRows(
        db.prisma,
        { units, releaseId: "unit-test:r1", observations, crosswalks: [] },
        { chunkSize: 400 }
      );
      expect(res).toEqual({ units: 2500, observations: 2500, crosswalks: 0 });
      expect(await db.prisma.geoObservation.count({ where: { geoUnitId: { startsWith: "TRACT:" }, value: null } })).toBe(
        Math.ceil(2500 / 7)
      );
    });

    it("rolls back the whole payload when a chunk fails", async () => {
      const before = await db.prisma.geoUnit.count();
      await expect(
        writeGeoRows(db.prisma, {
          units: [{ id: "PLACE:ok", scale: "PLACE", code: "ok", name: "OK" }],
          releaseId: "unit-test:r1",
          observations: [row({ metricId: "unit-test:missing", geoUnitId: "PLACE:ok", value: 1 })],
          crosswalks: [],
        })
      ).rejects.toThrow();
      expect(await db.prisma.geoUnit.count()).toBe(before);
    });
  });

  describe("runGeoIngest", () => {
    const sviCsv = [
      "ST,STATE,ST_ABBR,COUNTY,FIPS,LOCATION,RPL_THEMES,RPL_THEME1,RPL_THEME2,RPL_THEME3,RPL_THEME4",
      '01,Alabama,AL,Autauga County,01001,"Autauga County, Alabama",0.4,0.3,0.5,0.6,0.7',
      '06,California,CA,Alpine County,06003,"Alpine County, California",-999,-999,0.1,0.2,0.3',
    ].join("\n");

    it("registers the dataset, writes the release and logs a geo:<slug> run", async () => {
      const result = await runGeoIngest(
        createSviAdapter({ source: { kind: "text", text: sviCsv } }),
        { prisma: db.prisma, chunkSize: 3 }
      );
      expect(result).toMatchObject({
        datasetId: "svi-2022",
        releaseId: "svi-2022:2022",
        observations: 10,
        suppressed: 2,
        dropped: 0,
      });

      const run = await db.prisma.ingestRun.findUniqueOrThrow({ where: { id: result.runId } });
      expect(run).toMatchObject({ source: "geo:svi-2022", status: "SUCCESS", upserted: 10, skipped: 2, dropped: 0 });
      expect(run.finishedAt).not.toBeNull();

      const ds = await db.prisma.geoDataset.findUniqueOrThrow({
        where: { id: "svi-2022" },
        include: { pillars: true, metrics: true },
      });
      expect(ds).toMatchObject({ slug: "svi-2022", redistributable: true, defaultScale: "COUNTY" });
      expect(ds.pillars.map((p) => p.pillarId)).toEqual(["title_ix"]);
      expect(ds.metrics).toHaveLength(5);

      const release = await db.prisma.geoDatasetRelease.findUniqueOrThrow({ where: { id: "svi-2022:2022" } });
      expect(release).toMatchObject({ isCurrent: true, recordCount: 10, vintage: "2022" });
      expect(release.contentSha256).toMatch(/^[0-9a-f]{64}$/);

      const alpine = await db.prisma.geoObservation.findFirstOrThrow({
        where: { geoUnitId: "COUNTY:06003", metricId: "svi-2022:svi_overall" },
      });
      expect(alpine).toMatchObject({ value: null, suppression: "NOT_REPORTED" });

      // Idempotent re-run: same rows, a second run record.
      await runGeoIngest(createSviAdapter({ source: { kind: "text", text: sviCsv } }), { prisma: db.prisma });
      expect(await db.prisma.geoObservation.count({ where: { releaseId: "svi-2022:2022" } })).toBe(10);
      expect(await db.prisma.ingestRun.count({ where: { source: "geo:svi-2022" } })).toBe(2);
    });

    it("forces reported-incident metrics to higherIsWorse = null and applies the coverage floor", async () => {
      const adapter = createFbiCdeAdapter({
        source: {
          kind: "records",
          records: [
            { state: "CO", offense: "rape", year: 2023, count: 10, coverage: 0.95 },
            { state: "PA", offense: "rape", year: 2023, count: 12, coverage: 0.5 },
            { state: "TX", offense: "rape", year: 2023, count: 0, coverage: 0.79 },
          ],
        },
      });
      // A tampered manifest that claims a direction is rejected before any write.
      const tampered: GeoAdapter = {
        manifest: {
          ...adapter.manifest,
          metrics: adapter.manifest.metrics.map((m) => ({ ...m, higherIsWorse: true })),
        },
        load: adapter.load,
      };
      const runsBefore = await db.prisma.ingestRun.count({ where: { source: "geo:fbi-cde" } });
      await expect(runGeoIngest(tampered, { prisma: db.prisma })).rejects.toThrow(/higherIsWorse to null/);
      expect(await db.prisma.ingestRun.count({ where: { source: "geo:fbi-cde" } })).toBe(runsBefore);
      expect(await db.prisma.geoMetric.count({ where: { datasetId: "fbi-cde" } })).toBe(0);

      const result = await runGeoIngest(adapter, { prisma: db.prisma });
      expect(result.suppressed).toBe(2);

      const metric = await db.prisma.geoMetric.findUniqueOrThrow({ where: { id: "fbi-cde:rape_offenses" } });
      expect(metric.higherIsWorse).toBeNull();

      const tamperedMetric: GeoMetricManifest = {
        ...adapter.manifest.metrics[0],
        higherIsWorse: true,
      };
      await registerGeoDataset(db.prisma, adapter.manifest, [tamperedMetric as never]);
      const forced = await db.prisma.geoMetric.findUniqueOrThrow({ where: { id: "fbi-cde:rape_offenses" } });
      expect(forced.higherIsWorse).toBeNull();
      expect(metric.measureType).toBe("REPORTED_INCIDENT");

      const rows = await db.prisma.geoObservation.findMany({
        where: { metricId: "fbi-cde:rape_offenses" },
        orderBy: { geoUnitId: "asc" },
      });
      expect(rows.map((r) => [r.geoUnitId, r.value, r.suppression, r.coverage])).toEqual([
        ["STATE:08", 10, "NONE", 0.95],
        ["STATE:42", null, "LOW_COVERAGE", 0.5],
        ["STATE:48", null, "LOW_COVERAGE", 0.79],
      ]);
    });

    it("reads the coverage floor from AppFeatureConfig when not given", async () => {
      await db.prisma.appFeatureConfig.update({ where: { id: "default" }, data: { nibrsCoverageFloor: 0.4 } });
      try {
        await runGeoIngest(
          createFbiCdeAdapter({
            source: { kind: "records", records: [{ state: "PA", offense: "fondling", year: 2023, count: 3, coverage: 0.5 }] },
          }),
          { prisma: db.prisma }
        );
        const pa = await db.prisma.geoObservation.findFirstOrThrow({
          where: { metricId: "fbi-cde:fondling_offenses", geoUnitId: "STATE:42" },
        });
        expect(pa).toMatchObject({ value: 3, suppression: "NONE" });
      } finally {
        await db.prisma.appFeatureConfig.update({ where: { id: "default" }, data: { nibrsCoverageFloor: 0.8 } });
      }
    });

    it("records FAILED with an error class and rethrows", async () => {
      const failing: GeoAdapter = {
        manifest: createSviAdapter({ source: { kind: "text", text: "" } }).manifest,
        load: async () => {
          throw new Error("Dataset request failed with status 503 at https://secret.example/key=abc");
        },
      };
      await expect(runGeoIngest(failing, { prisma: db.prisma })).rejects.toThrow(/503/);
      const run = await db.prisma.ingestRun.findFirstOrThrow({
        where: { source: "geo:svi-2022", status: "FAILED" },
      });
      expect(run.errorClass).toBe("UpstreamError");
    });

    it("leaves getPublicFreshness unaffected by geo runs", async () => {
      const { getPublicFreshness } = await import("@/lib/queries");
      const geoOnly = await getPublicFreshness();
      expect(geoOnly.lastSuccessfulRunAt).toBeNull();
      expect(geoOnly.lastSuccessfulSource).toBeNull();
      expect(geoOnly.lastFailedRunAt).toBeNull();

      const legislative = await db.prisma.ingestRun.create({
        data: {
          source: "legiscan",
          status: "SUCCESS",
          finishedAt: new Date("2020-01-01T00:00:00.000Z"),
        },
      });
      // A newer geo run must not shadow the older legislative run.
      await runGeoIngest(
        createSviAdapter({
          source: { kind: "text", text: "FIPS,RPL_THEMES\n01001,0.4\n" },
        }),
        { prisma: db.prisma }
      );
      const after = await getPublicFreshness();
      expect(after.lastSuccessfulSource).toBe("legiscan");
      expect(after.lastSuccessfulRunAt).toBe(legislative.finishedAt!.toISOString());
    });
  });
});
