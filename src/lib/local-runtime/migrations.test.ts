import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ISSUE_SUBTAGS_CATALOG,
  ISSUE_TAGS_CATALOG,
  POLICY_PILLARS_CATALOG,
  seedCatalog,
} from "../seed-catalog";
import {
  applyCheckedInMigrations,
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "./pglite-bootstrap";

const MIGRATIONS_DIR = path.resolve(process.cwd(), "prisma", "migrations");
const LAST_PRE_PILLAR_MIGRATION = "20261106220000_ingest_runs";
const PHASE1_MIGRATIONS = [
  "20261203000000_expand_enums",
  "20261203010000_multi_pillar_and_views",
  "20261203020000_geo_spatial_schema",
];
const VAULT_MIGRATION = "20261203030000_document_vault_and_fetch_policy";
const CUSTOM_DATA_MIGRATION = "20261203040000_custom_datasets_and_ada_pillar";
const TITLE_VI_VII_MIGRATION = "20261203050000_activate_title_vii_and_title_vi";
const DEFAULT_FETCH_HOSTS = [
  "api.congress.gov",
  "api.legiscan.com",
  "ed.gov",
  "govinfo.gov",
  "ocrcas.ed.gov",
  "storage.courtlistener.com",
  "v3.openstates.org",
  "www.congress.gov",
  "www.courtlistener.com",
  "www.ed.gov",
  "www.federalregister.gov",
  "www.govinfo.gov",
];

function migrationDirs(): string[] {
  return fs
    .readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function readMigration(name: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, name, "migration.sql"), "utf8");
}

async function enumValues(pg: PGlite, typname: string): Promise<string[]> {
  const res = await pg.query<{ v: string }>(
    `SELECT e.enumlabel AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = $1 ORDER BY e.enumsortorder`,
    [typname]
  );
  return res.rows.map((r) => r.v);
}

interface TagRow {
  slug: string;
  label: string;
  sort_order: number;
  description: string | null;
  pillar_id: string;
  theme: string | null;
  parent_slug: string | null;
}

async function issueTagRows(pg: PGlite): Promise<TagRow[]> {
  const res = await pg.query<TagRow>(
    `SELECT t.slug, t.label, t.sort_order, t.description, t.pillar_id, t.theme,
            p.slug AS parent_slug
       FROM issue_tags t LEFT JOIN issue_tags p ON p.id = t.parent_id
      ORDER BY t.slug`
  );
  return res.rows;
}

function expectedTagRows(): TagRow[] {
  return [
    ...ISSUE_TAGS_CATALOG.map((t) => ({
      slug: t.slug,
      label: t.label,
      sort_order: t.sortOrder,
      description: t.description,
      pillar_id: t.pillarId,
      theme: t.theme,
      parent_slug: null,
    })),
    ...ISSUE_SUBTAGS_CATALOG.map((t) => ({
      slug: t.slug,
      label: t.label,
      sort_order: t.sortOrder,
      description: t.description,
      pillar_id: t.pillarId,
      theme: t.theme,
      parent_slug: t.parentSlug,
    })),
  ].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

describe("checked-in migrations (static)", () => {
  it("keeps every Phase 1 migration in its own directory, in order", () => {
    const dirs = migrationDirs();
    const start = dirs.indexOf(LAST_PRE_PILLAR_MIGRATION);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(dirs.slice(start + 1, start + 1 + PHASE1_MIGRATIONS.length)).toEqual(
      PHASE1_MIGRATIONS
    );
    expect(dirs[start + 1 + PHASE1_MIGRATIONS.length]).toBe(VAULT_MIGRATION);
    expect(dirs[start + 2 + PHASE1_MIGRATIONS.length]).toBe(CUSTOM_DATA_MIGRATION);
    expect(dirs[start + 3 + PHASE1_MIGRATIONS.length]).toBe(TITLE_VI_VII_MIGRATION);
  });

  it("defines the chunk search vector as a STORED generated column with a GIN index", () => {
    const sql = readMigration(VAULT_MIGRATION);
    expect(sql).toMatch(
      /"search_vector" tsvector GENERATED ALWAYS AS \(to_tsvector\('english', "content"\)\) STORED/
    );
    expect(sql).toMatch(
      /CREATE INDEX "document_text_chunks_search_vector_idx" ON "document_text_chunks" USING GIN \("search_vector"\)/
    );
  });

  it("never requires PostGIS or any other extension PGlite lacks", () => {
    for (const name of migrationDirs()) {
      const sql = readMigration(name).replace(/--.*$/gm, "");
      expect(sql, name).not.toMatch(/CREATE\s+EXTENSION/i);
      expect(sql, name).not.toMatch(/postgis|geometry\s*\(|geography\s*\(/i);
    }
  });

  it("only adds enum values in the dedicated enum migration", () => {
    for (const name of migrationDirs()) {
      if (!/ADD VALUE/.test(readMigration(name))) continue;
      expect([
        "20260918030000_lifecycle_status_vocabulary",
        "20261203000000_expand_enums",
      ]).toContain(name);
    }
  });
});

describe("migrations on a fresh PGlite database", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  it("applies every checked-in migration", async () => {
    const res = await db.pg.query<{ name: string }>(
      "SELECT name FROM _local_migrations ORDER BY name"
    );
    expect(res.rows.map((r) => r.name)).toEqual(migrationDirs());
  });

  it("expands and creates the enums", async () => {
    expect(await enumValues(db.pg, "instrument_type")).toEqual([
      "BILL",
      "STATUTE",
      "REGULATION",
      "GUIDANCE",
      "EXECUTIVE_ORDER",
      "LITIGATION",
      "ORDINANCE",
    ]);
    expect(await enumValues(db.pg, "jurisdiction_level")).toEqual([
      "FEDERAL",
      "STATE",
      "COUNTY",
      "MUNICIPAL",
      "SCHOOL_DISTRICT",
    ]);
    expect(await enumValues(db.pg, "policy_stance")).toEqual([
      "PROTECTIVE",
      "RESTRICTIVE",
      "PROCEDURAL",
      "UNCODED",
    ]);
    expect(await enumValues(db.pg, "geo_scale")).toHaveLength(10);
    expect(await enumValues(db.pg, "measure_type")).toHaveLength(7);
    expect(await enumValues(db.pg, "suppression_reason")).toHaveLength(8);
    expect(await enumValues(db.pg, "document_kind")).toEqual([
      "BILL_TEXT",
      "STATUTE",
      "REGULATION",
      "GUIDANCE",
      "COURT_FILING",
      "FISCAL_NOTE",
      "REPORT",
      "OTHER",
    ]);
    expect(await enumValues(db.pg, "doc_visibility")).toEqual(["PRIVATE", "INTERNAL", "PUBLIC"]);
    expect(await enumValues(db.pg, "extraction_status")).toEqual([
      "PENDING",
      "EXTRACTED",
      "NO_TEXT_LAYER",
      "FAILED",
    ]);
    expect(await enumValues(db.pg, "blob_storage_kind")).toEqual(["FS", "S3"]);
    expect(await enumValues(db.pg, "custom_source_kind")).toEqual([
      "FILE",
      "URL",
      "ARCGIS",
      "DATAPACKAGE",
    ]);
    expect(await enumValues(db.pg, "custom_import_status")).toEqual([
      "UPLOADED",
      "PREVIEWED",
      "COMMITTED",
      "FAILED",
    ]);
    expect(await enumValues(db.pg, "custom_geo_kind")).toEqual([
      "NONE",
      "STATE",
      "COUNTY",
      "TRACT",
      "BLOCK_GROUP",
      "ZCTA",
      "CAMPUS",
      "BILL",
    ]);
  });

  it("inserts policy pillars that match POLICY_PILLARS_CATALOG (drift)", async () => {
    const rows = await db.prisma.policyPillar.findMany({
      orderBy: { sortOrder: "asc" },
      select: {
        id: true,
        urlToken: true,
        label: true,
        shortLabel: true,
        description: true,
        sortOrder: true,
        enabled: true,
      },
    });
    expect(rows).toEqual(POLICY_PILLARS_CATALOG.map((p) => ({ ...p })));
  }, 15_000);

  it("inserts issue tags + SV/DV/SA sub-tags that match the seed catalog (drift)", async () => {
    expect(await issueTagRows(db.pg)).toEqual(expectedTagRows());
  }, 15_000);

  it("inserts the default AppFeatureConfig row and enables the ADA, Title VI and Title VII pillars", async () => {
    const cfg = await db.prisma.appFeatureConfig.findUniqueOrThrow({
      where: { id: "default" },
    });
    expect(cfg).toMatchObject({
      // Phase 3 appends ada_504 and Phase 4 appends title_vi, title_vii; the
      // column default stays ["title_ix"].
      enabledPillars: ["title_ix", "ada_504", "title_vi", "title_vii"],
      stanceEnabled: false,
      geoEnabled: true,
      libraryEnabled: false,
      customImportsEnabled: false,
      nibrsCoverageFloor: 0.8,
    });
  });

  it("seedCatalog is a no-op over migration-inserted rows", async () => {
    await seedCatalog(db.prisma);
    await seedCatalog(db.prisma);
    expect(await db.prisma.policyPillar.count()).toBe(4);
    expect(await issueTagRows(db.pg)).toEqual(expectedTagRows());
  }, 30_000);

  it("round-trips the new models and enum values through Prisma", async () => {
    const county = await db.prisma.jurisdiction.create({
      data: { code: "CO-DENVER-MIG", name: "Denver County", level: "COUNTY" },
    });
    const inst = await db.prisma.instrument.create({
      data: {
        jurisdictionId: county.id,
        type: "LITIGATION",
        identifier: "dcd-1:25-cv-00123",
        title: "Docket",
        status: "PROPOSED",
        settings: ["k12", "employment"],
        stance: "PROCEDURAL",
        pillars: {
          create: [
            { pillarId: "title_ix", triageStatus: "RELEVANT", matchedTerms: ["title ix"] },
            { pillarId: "title_vii", matchScore: 75 },
          ],
        },
      },
      include: { pillars: { orderBy: { pillarId: "asc" } } },
    });
    expect(inst.settings).toEqual(["k12", "employment"]);
    expect(inst.pillars.map((p) => [p.pillarId, p.triageStatus, p.stance])).toEqual([
      ["title_ix", "RELEVANT", "UNCODED"],
      ["title_vii", "UNREVIEWED", "UNCODED"],
    ]);
    const tvii = await db.prisma.instrumentPillar.findMany({
      where: { pillarId: "title_vii", matchedTerms: { isEmpty: true } },
    });
    expect(tvii).toHaveLength(1);

    const state = await db.prisma.geoUnit.create({
      data: { id: "STATE:08", scale: "STATE", code: "08", name: "Colorado", bbox: [-109.06, 36.99, -102.04, 41.0] },
    });
    await db.prisma.geoUnit.create({
      data: { id: "COUNTY:08031", scale: "COUNTY", code: "08031", name: "Denver", stateCode: "08", parentId: state.id },
    });
    const dataset = await db.prisma.geoDataset.create({
      data: {
        id: "test-ds",
        slug: "test-ds",
        name: "Test dataset",
        sourceAgency: "Test",
        sourceUrl: "https://example.invalid/",
        defaultScale: "COUNTY",
        pillars: { create: [{ pillarId: "title_ix" }] },
        releases: { create: [{ id: "test-ds:2022", releaseLabel: "2022", vintage: "2022" }] },
        metrics: { create: [{ id: "test-ds:rate", code: "rate", label: "Rate", measureType: "SURVEY_PREVALENCE", higherIsWorse: true }] },
      },
    });
    await db.prisma.geoObservation.createMany({
      data: [
        { releaseId: "test-ds:2022", metricId: "test-ds:rate", geoUnitId: "COUNTY:08031", value: 12.5, ciLow: 10, ciHigh: 15 },
        { releaseId: "test-ds:2022", metricId: "test-ds:rate", geoUnitId: "STATE:08", suppression: "SMALL_CELL" },
      ],
      skipDuplicates: true,
    });
    await db.prisma.geoCrosswalk.create({
      data: { fromGeoUnitId: "COUNTY:08031", toGeoUnitId: "STATE:08", relationship: "contains" },
    });
    await db.prisma.policyCoding.create({
      data: { jurisdictionId: county.id, pillarId: "title_ix", domain: "harassment", score: 2, label: "Protective" },
    });
    await db.prisma.savedView.create({
      data: { name: "Campus SV/DV", query: "t=harassment", isPreset: true },
    });

    const obs = await db.prisma.geoObservation.findMany({
      where: { release: { datasetId: dataset.id } },
      orderBy: { geoUnitId: "asc" },
      select: { geoUnitId: true, value: true, suppression: true },
    });
    expect(obs).toEqual([
      { geoUnitId: "COUNTY:08031", value: 12.5, suppression: "NONE" },
      { geoUnitId: "STATE:08", value: null, suppression: "SMALL_CELL" },
    ]);
    expect((await db.prisma.geoUnit.findUniqueOrThrow({ where: { id: "STATE:08" } })).bbox).toEqual([
      -109.06, 36.99, -102.04, 41.0,
    ]);
  }, 30_000);

  it("round-trips custom datasets, imports and rows with cascade rules", async () => {
    const owner = await db.prisma.user.create({
      data: { email: "custom-owner@example.invalid" },
    });
    const approver = await db.prisma.user.create({
      data: { email: "custom-approver@example.invalid" },
    });

    const dataset = await db.prisma.customDataset.create({
      data: {
        slug: "campus-disability-rates",
        name: "Campus disability rates",
        sourceKind: "FILE",
        ownerId: owner.id,
        approvedById: approver.id,
        approvedAt: new Date("2026-12-03T00:00:00Z"),
        fields: {
          create: [
            { name: "unitid", label: "Campus UNITID", dataType: "string", isGeoKey: true },
            {
              name: "share",
              label: "Share with a disability",
              dataType: "number",
              isMetric: true,
              unit: "%",
              sortOrder: 1,
            },
          ],
        },
        imports: {
          create: [
            {
              status: "COMMITTED",
              rowCount: 1,
              insertedCount: 1,
              columnMapping: { unitid: "UNITID" },
              createdById: owner.id,
            },
          ],
        },
      },
      include: { fields: { orderBy: { sortOrder: "asc" } }, imports: true },
    });

    expect(dataset.visibility).toBe("PRIVATE");
    expect(dataset.geoKind).toBe("NONE");
    expect(dataset.fields.map((f) => [f.name, f.isGeoKey, f.isMetric])).toEqual([
      ["unitid", true, false],
      ["share", false, true],
    ]);
    expect(dataset.imports[0]).toMatchObject({
      status: "COMMITTED",
      rejectedCount: 0,
      sourceUrl: null,
      errorsBlobSha256: null,
    });

    const importId = dataset.imports[0].id;
    await db.prisma.customDataset.update({
      where: { id: dataset.id },
      data: { activeImportId: importId, geoKind: "CAMPUS" },
    });
    await db.prisma.customDatasetRow.create({
      data: {
        datasetId: dataset.id,
        importId,
        rowIndex: 0,
        geoKind: "CAMPUS",
        geoKey: "110635",
        values: { unitid: "110635", share: 12.5 },
      },
    });

    const active = await db.prisma.customDataset.findUniqueOrThrow({
      where: { id: dataset.id },
      include: { rows: true },
    });
    expect(active.activeImportId).toBe(importId);
    expect(active.geoKind).toBe("CAMPUS");
    expect(active.rows).toHaveLength(1);
    expect(active.rows[0]).toMatchObject({
      geoKey: "110635",
      jurisdictionId: null,
      instrumentId: null,
    });
    expect(active.rows[0].values).toEqual({ unitid: "110635", share: 12.5 });

    const indexes = await db.pg.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'custom_dataset_rows' ORDER BY indexname`
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual([
      "custom_dataset_rows_dataset_id_import_id_idx",
      "custom_dataset_rows_geo_kind_geo_key_idx",
      "custom_dataset_rows_pkey",
    ]);

    // Slug and per-dataset field names are unique.
    await expect(
      db.prisma.customDataset.create({
        data: { slug: "campus-disability-rates", name: "Duplicate", sourceKind: "URL", ownerId: owner.id },
      })
    ).rejects.toThrow();
    await expect(
      db.prisma.customDatasetField.create({
        data: { datasetId: dataset.id, name: "unitid", label: "Duplicate", dataType: "string" },
      })
    ).rejects.toThrow();

    // Deleting the approver clears the approval but keeps the dataset.
    await db.prisma.user.delete({ where: { id: approver.id } });
    expect(
      (await db.prisma.customDataset.findUniqueOrThrow({ where: { id: dataset.id } })).approvedById
    ).toBeNull();

    // Deleting the owner cascades to fields, imports and rows.
    await db.prisma.user.delete({ where: { id: owner.id } });
    const counts = await db.pg.query<{ t: string; n: number }>(
      `SELECT 'datasets' AS t, count(*)::int AS n FROM custom_datasets WHERE id = $1
       UNION ALL SELECT 'fields', count(*)::int FROM custom_dataset_fields WHERE dataset_id = $1
       UNION ALL SELECT 'imports', count(*)::int FROM custom_dataset_imports WHERE dataset_id = $1
       UNION ALL SELECT 'rows', count(*)::int FROM custom_dataset_rows WHERE dataset_id = $1`,
      [dataset.id]
    );
    expect(Object.fromEntries(counts.rows.map((r) => [r.t, Number(r.n)]))).toEqual({
      datasets: 0,
      fields: 0,
      imports: 0,
      rows: 0,
    });
  }, 30_000);
});

describe("document vault on a fresh PGlite database", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  it("inserts the default FetchHostPolicy allowlist", async () => {
    const rows = await db.prisma.fetchHostPolicy.findMany({ orderBy: { host: "asc" } });
    expect(rows.map((r) => r.host)).toEqual(DEFAULT_FETCH_HOSTS);
    expect(rows.every((r) => r.allowed && r.updatedById === null)).toBe(true);
  });

  it("re-applying the seed is a no-op that keeps editor changes", async () => {
    await db.prisma.fetchHostPolicy.update({ where: { host: "ed.gov" }, data: { allowed: false } });
    const seed = readMigration(VAULT_MIGRATION).slice(
      readMigration(VAULT_MIGRATION).indexOf('INSERT INTO "fetch_host_policies"')
    );
    await db.pg.exec(seed);
    expect(await db.prisma.fetchHostPolicy.count()).toBe(DEFAULT_FETCH_HOSTS.length);
    expect((await db.prisma.fetchHostPolicy.findUniqueOrThrow({ where: { host: "ed.gov" } })).allowed).toBe(false);
    await db.prisma.fetchHostPolicy.update({ where: { host: "ed.gov" }, data: { allowed: true } });
  });

  it("creates a GIN index on a generated, stored tsvector column", async () => {
    const col = await db.pg.query<{ attgenerated: string; typname: string }>(
      `SELECT a.attgenerated, t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
        WHERE a.attrelid = 'document_text_chunks'::regclass AND a.attname = 'search_vector'`
    );
    expect(col.rows).toEqual([{ attgenerated: "s", typname: "tsvector" }]);
    const idx = await db.pg.query<{ amname: string }>(
      `SELECT am.amname FROM pg_class c JOIN pg_am am ON am.oid = c.relam
        WHERE c.relname = 'document_text_chunks_search_vector_idx'`
    );
    expect(idx.rows).toEqual([{ amname: "gin" }]);
  });

  it("round-trips a versioned document and ranks chunks with websearch_to_tsquery", async () => {
    const user = await db.prisma.user.create({ data: { email: "vault-owner@example.invalid" } });
    const jur = await db.prisma.jurisdiction.create({
      data: { code: "VAULT-TEST", name: "Vault Test", level: "STATE" },
    });
    const inst = await db.prisma.instrument.create({
      data: { jurisdictionId: jur.id, type: "BILL", identifier: "HB 1", title: "Vault bill", status: "PROPOSED" },
    });
    const tag = await db.prisma.issueTag.findFirstOrThrow({ where: { slug: "harassment" } });
    const geo = await db.prisma.geoUnit.create({
      data: { id: "STATE:99", scale: "STATE", code: "99", name: "Vault State" },
    });

    const sha = "a".repeat(64);
    await db.prisma.storedBlob.create({
      data: { sha256: sha, sizeBytes: 1234, mimeType: "application/pdf", storageKey: `aa/${sha}` },
    });
    const doc = await db.prisma.archivedDocument.create({
      data: {
        title: "HB 1 as introduced",
        kind: "BILL_TEXT",
        source: "legiscan",
        sourceId: "doc-1",
        ownerId: user.id,
        instruments: { create: [{ instrumentId: inst.id }] },
        jurisdictions: { create: [{ jurisdictionId: jur.id }] },
        issueTags: { create: [{ issueTagId: tag.id }] },
        geoRefs: { create: [{ geoUnitId: geo.id }] },
      },
    });
    const version = await db.prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNumber: 1,
        blobSha256: sha,
        sniffedMime: "application/pdf",
        requestUrl: "https://api.legiscan.com/?op=getBillText&id=1",
        httpStatus: 200,
        extractionStatus: "EXTRACTED",
        pageCount: 3,
        chunks: {
          create: [
            { chunkIndex: 0, pageNumber: 1, content: "An act concerning school athletics and facilities." },
            { chunkIndex: 1, pageNumber: 2, content: "Sexual harassment grievance procedures must be prompt and equitable. Harassment complaints are investigated." },
            { chunkIndex: 2, pageNumber: 3, content: "Retaliation against a complainant is prohibited; harassment training is required." },
          ],
        },
      },
    });
    await db.prisma.archivedDocument.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    expect(doc.visibility).toBe("INTERNAL");
    expect(version.retrievedAt).toBeInstanceOf(Date);

    const hits = await db.pg.query<{ chunk_index: number; page_number: number; rank: number }>(
      `SELECT c.chunk_index, c.page_number,
              ts_rank(c.search_vector, websearch_to_tsquery('english', $1)) AS rank
         FROM document_text_chunks c
        WHERE c.version_id = $2 AND c.search_vector @@ websearch_to_tsquery('english', $1)
        ORDER BY rank DESC, c.chunk_index`,
      ['harassment -athletics "grievance procedures"', version.id]
    );
    expect(hits.rows.map((r) => r.chunk_index)).toEqual([1]);
    expect(hits.rows[0].rank).toBeGreaterThan(0);

    // English stemming: "investigating" matches "investigated".
    const stemmed = await db.pg.query<{ chunk_index: number }>(
      `SELECT chunk_index FROM document_text_chunks
        WHERE search_vector @@ websearch_to_tsquery('english', 'investigating')`
    );
    expect(stemmed.rows.map((r) => r.chunk_index)).toEqual([1]);

    // The planner can use the GIN index for the match.
    await db.pg.exec("SET enable_seqscan = off");
    const plan = await db.pg.query<{ "QUERY PLAN": string }>(
      `EXPLAIN SELECT id FROM document_text_chunks WHERE search_vector @@ websearch_to_tsquery('english', 'retaliation')`
    );
    await db.pg.exec("RESET enable_seqscan");
    expect(plan.rows.map((r) => r["QUERY PLAN"]).join("\n")).toContain("document_text_chunks_search_vector_idx");

    // Collections pin an exact version.
    const collection = await db.prisma.documentCollection.create({
      data: {
        name: "Packet",
        ownerId: user.id,
        items: { create: [{ documentId: doc.id, versionId: version.id, note: "as introduced" }] },
      },
      include: { items: true },
    });
    expect(collection.visibility).toBe("PRIVATE");
    expect(collection.items[0]).toMatchObject({ versionId: version.id, sortOrder: 0 });

    await db.prisma.apiQuotaLedger.create({ data: { source: "legiscan", periodKey: "2026-12", limitCount: 30000 } });
    await db.prisma.apiQuotaLedger.update({
      where: { source_periodKey: { source: "legiscan", periodKey: "2026-12" } },
      data: { usedCount: { increment: 1 } },
    });
    expect(
      (await db.prisma.apiQuotaLedger.findUniqueOrThrow({
        where: { source_periodKey: { source: "legiscan", periodKey: "2026-12" } },
      })).usedCount
    ).toBe(1);

    // A blob still referenced by a version cannot be dropped.
    await expect(db.prisma.storedBlob.delete({ where: { sha256: sha } })).rejects.toThrow();

    // Deleting the document cascades to versions, chunks, junctions and pins;
    // the owner is unaffected.
    await db.prisma.archivedDocument.delete({ where: { id: doc.id } });
    const counts = await db.pg.query<{ t: string; n: number }>(
      `SELECT 'chunks' AS t, count(*)::int AS n FROM document_text_chunks
       UNION ALL SELECT 'versions', count(*)::int FROM document_versions
       UNION ALL SELECT 'items', count(*)::int FROM document_collection_items
       UNION ALL SELECT 'links', (SELECT count(*) FROM document_instruments) + (SELECT count(*) FROM document_jurisdictions)
                                 + (SELECT count(*) FROM document_issue_tags) + (SELECT count(*) FROM document_geo_refs)`
    );
    expect(Object.fromEntries(counts.rows.map((r) => [r.t, Number(r.n)]))).toEqual({
      chunks: 0,
      versions: 0,
      items: 0,
      links: 0,
    });
    await db.prisma.storedBlob.delete({ where: { sha256: sha } });
  });
});

describe("upgrading a pre-pillar database", () => {
  let tmp: string;
  let pg: PGlite;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "titleix-migrations-"));
    const legacyDir = path.join(tmp, "migrations");
    for (const name of migrationDirs()) {
      if (name > LAST_PRE_PILLAR_MIGRATION) continue;
      fs.mkdirSync(path.join(legacyDir, name), { recursive: true });
      fs.copyFileSync(
        path.join(MIGRATIONS_DIR, name, "migration.sql"),
        path.join(legacyDir, name, "migration.sql")
      );
    }
    pg = new PGlite();
    await applyCheckedInMigrations(pg, legacyDir);

    // A pre-Phase-1 database as the old seed and editors left it: cuid ids,
    // an editor-changed label, and instruments in every triage state.
    await pg.exec(`
      INSERT INTO jurisdictions (id, code, name, level, updated_at)
        VALUES ('jur_ca', 'CA', 'California', 'STATE', NOW());
      INSERT INTO issue_tags (id, slug, label, sort_order, description, updated_at) VALUES
        ('ckcoverage0001', 'coverage', 'Editor-renamed coverage', 1, NULL, NOW()),
        ('ckharass00001', 'harassment', 'Harassment standard — what conduct is covered', 4, 'Definitions and thresholds for sexual harassment and misconduct.', NOW()),
        ('ckgrievance001', 'grievance', 'Grievance', 5, NULL, NOW()),
        ('ckreporting001', 'reporting', 'Reporting', 8, NULL, NOW());
      INSERT INTO instruments (id, jurisdiction_id, type, identifier, title, status, triage_status, relevance_confidence, updated_at) VALUES
        ('inst_rel', 'jur_ca', 'BILL', 'AB 1', 'Relevant', 'PROPOSED', 'RELEVANT', 90, NOW()),
        ('inst_not', 'jur_ca', 'BILL', 'AB 2', 'Not relevant', 'FAILED', 'NOT_RELEVANT', 10, NOW()),
        ('inst_unr', 'jur_ca', 'STATUTE', 'EDC 1', 'Unreviewed', 'EFFECTIVE', 'UNREVIEWED', NULL, NOW());
      INSERT INTO instrument_issue_tags (instrument_id, issue_tag_id) VALUES ('inst_rel', 'ckharass00001');
    `);

    const applied = await applyCheckedInMigrations(pg, MIGRATIONS_DIR);
    expect(applied).toEqual([
      ...PHASE1_MIGRATIONS,
      VAULT_MIGRATION,
      CUSTOM_DATA_MIGRATION,
      TITLE_VI_VII_MIGRATION,
    ]);
  }, 120_000);

  afterAll(async () => {
    await pg?.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("backfills title_ix InstrumentPillar rows with zero data loss", async () => {
    const res = await pg.query<{
      instrument_id: string;
      pillar_id: string;
      triage_status: string;
      relevance_confidence: number | null;
      stance: string;
    }>(
      `SELECT instrument_id, pillar_id, triage_status::text, relevance_confidence, stance::text
         FROM instrument_pillars ORDER BY instrument_id`
    );
    expect(res.rows).toEqual([
      { instrument_id: "inst_not", pillar_id: "title_ix", triage_status: "NOT_RELEVANT", relevance_confidence: 10, stance: "UNCODED" },
      { instrument_id: "inst_rel", pillar_id: "title_ix", triage_status: "RELEVANT", relevance_confidence: 90, stance: "UNCODED" },
      { instrument_id: "inst_unr", pillar_id: "title_ix", triage_status: "UNREVIEWED", relevance_confidence: null, stance: "UNCODED" },
    ]);

    const legacy = await pg.query<{ id: string; triage_status: string; relevance_confidence: number | null; stance: string; settings: string[] }>(
      `SELECT id, triage_status::text, relevance_confidence, stance::text, settings
         FROM instruments ORDER BY id`
    );
    expect(legacy.rows).toEqual([
      { id: "inst_not", triage_status: "NOT_RELEVANT", relevance_confidence: 10, stance: "UNCODED", settings: [] },
      { id: "inst_rel", triage_status: "RELEVANT", relevance_confidence: 90, stance: "UNCODED", settings: [] },
      { id: "inst_unr", triage_status: "UNREVIEWED", relevance_confidence: null, stance: "UNCODED", settings: [] },
    ]);
    const tags = await pg.query("SELECT * FROM instrument_issue_tags");
    expect(tags.rows).toHaveLength(1);
  });

  it("keeps existing tag ids and editor text, fills themes, and links sub-tags to cuid parents", async () => {
    const rows = await pg.query<{ id: string; slug: string; label: string; pillar_id: string; theme: string | null; parent_id: string | null }>(
      `SELECT id, slug, label, pillar_id, theme, parent_id FROM issue_tags ORDER BY slug`
    );
    const bySlug = new Map(rows.rows.map((r) => [r.slug, r]));

    expect(bySlug.get("coverage")).toMatchObject({
      id: "ckcoverage0001",
      label: "Editor-renamed coverage",
      pillar_id: "title_ix",
      theme: "coverage",
      parent_id: null,
    });
    expect(bySlug.get("grievance")).toMatchObject({ id: "ckgrievance001", label: "Grievance", theme: "enforcement" });
    expect(bySlug.get("reporting")).toMatchObject({ theme: "retaliation" });

    for (const sub of ISSUE_SUBTAGS_CATALOG) {
      const parent = bySlug.get(sub.parentSlug);
      expect(bySlug.get(sub.slug)?.parent_id, sub.slug).toBe(parent?.id);
    }
    // Tags missing on the old database are filled from the canonical catalog.
    expect(rows.rows.map((r) => r.slug).sort()).toEqual(
      [...ISSUE_TAGS_CATALOG, ...ISSUE_SUBTAGS_CATALOG].map((t) => t.slug).sort()
    );
  });

  it("inserts pillars and the feature-config singleton exactly once", async () => {
    const pillars = await pg.query<{ id: string; enabled: boolean }>(
      "SELECT id, enabled FROM policy_pillars ORDER BY sort_order"
    );
    expect(pillars.rows).toEqual([
      { id: "title_ix", enabled: true },
      { id: "title_vi", enabled: true },
      { id: "title_vii", enabled: true },
      { id: "ada_504", enabled: true },
    ]);
    const cfg = await pg.query<{ id: string; enabled_pillars: string[] }>(
      "SELECT id, enabled_pillars FROM app_feature_config"
    );
    expect(cfg.rows).toEqual([
      { id: "default", enabled_pillars: ["title_ix", "ada_504", "title_vi", "title_vii"] },
    ]);
  });

  it("adds the ADA / §504 matrix rows without touching Title IX rows", async () => {
    const tags = await pg.query<{ slug: string; pillar_id: string; theme: string; sort_order: number }>(
      `SELECT slug, pillar_id, theme, sort_order FROM issue_tags
        WHERE pillar_id = 'ada_504' ORDER BY sort_order`
    );
    expect(tags.rows).toEqual(
      ISSUE_TAGS_CATALOG.filter((t) => t.pillarId === "ada_504").map((t) => ({
        slug: t.slug,
        pillar_id: t.pillarId,
        theme: t.theme,
        sort_order: t.sortOrder,
      }))
    );

    // The Title IX rows keep their editor-changed text on upgrade.
    const titleIx = await pg.query<{ slug: string; label: string }>(
      "SELECT slug, label FROM issue_tags WHERE pillar_id = 'title_ix' ORDER BY slug"
    );
    expect(titleIx.rows.find((r) => r.slug === "coverage")?.label).toBe(
      "Editor-renamed coverage"
    );

    // Re-applying the catalog SQL is idempotent and keeps edits.
    const sql = readMigration(CUSTOM_DATA_MIGRATION);
    await pg.exec(sql.slice(sql.indexOf('INSERT INTO "issue_tags"')));
    expect(
      (await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM issue_tags")).rows[0].n
    ).toBe(ISSUE_TAGS_CATALOG.length + ISSUE_SUBTAGS_CATALOG.length);
    expect(
      (await pg.query<{ label: string }>(
        "SELECT label FROM issue_tags WHERE slug = 'coverage'"
      )).rows[0].label
    ).toBe("Editor-renamed coverage");
  });

  it("adds the Title VI and Title VII matrix rows idempotently, keeping editor edits", async () => {
    for (const pillarId of ["title_vi", "title_vii"] as const) {
      const tags = await pg.query<{ slug: string; pillar_id: string; theme: string; sort_order: number }>(
        `SELECT slug, pillar_id, theme, sort_order FROM issue_tags
          WHERE pillar_id = $1 ORDER BY sort_order`,
        [pillarId]
      );
      const expected = ISSUE_TAGS_CATALOG.filter((t) => t.pillarId === pillarId).map((t) => ({
        slug: t.slug,
        pillar_id: t.pillarId,
        theme: t.theme,
        sort_order: t.sortOrder,
      }));
      expect(expected).toHaveLength(8);
      expect(tags.rows).toEqual(expected);
    }

    // Re-applying the whole migration is idempotent and keeps editor edits.
    await pg.exec("UPDATE issue_tags SET label = 'Editor-renamed T7 pay' WHERE slug = 't7-pay'");
    await pg.exec(readMigration(TITLE_VI_VII_MIGRATION));
    expect(
      (await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM issue_tags")).rows[0].n
    ).toBe(ISSUE_TAGS_CATALOG.length + ISSUE_SUBTAGS_CATALOG.length);
    expect(
      (await pg.query<{ label: string }>("SELECT label FROM issue_tags WHERE slug = 't7-pay'")).rows[0].label
    ).toBe("Editor-renamed T7 pay");
    expect(
      (await pg.query<{ enabled_pillars: string[] }>(
        "SELECT enabled_pillars FROM app_feature_config WHERE id = 'default'"
      )).rows[0].enabled_pillars
    ).toEqual(["title_ix", "ada_504", "title_vi", "title_vii"]);
  });
});
