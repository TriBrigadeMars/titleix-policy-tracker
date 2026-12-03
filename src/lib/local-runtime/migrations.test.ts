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
  });

  it("inserts issue tags + SV/DV/SA sub-tags that match the seed catalog (drift)", async () => {
    expect(await issueTagRows(db.pg)).toEqual(expectedTagRows());
  });

  it("inserts the default AppFeatureConfig row", async () => {
    const cfg = await db.prisma.appFeatureConfig.findUniqueOrThrow({
      where: { id: "default" },
    });
    expect(cfg).toMatchObject({
      enabledPillars: ["title_ix"],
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
  });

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
    expect(applied).toEqual(PHASE1_MIGRATIONS);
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
      { id: "title_vi", enabled: false },
      { id: "title_vii", enabled: false },
      { id: "ada_504", enabled: false },
    ]);
    const cfg = await pg.query("SELECT id FROM app_feature_config");
    expect(cfg.rows).toEqual([{ id: "default" }]);
  });
});
