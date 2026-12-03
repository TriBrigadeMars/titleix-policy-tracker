import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { resolveDataDir, resolveVaultDir } from "./paths";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "./pglite-bootstrap";

/**
 * Phase 0 compatibility suite: proves the PGlite build (with the contrib
 * extensions registered in `bootstrapLocalPGlite`) and `pglite-prisma-adapter`
 * support every SQL/Prisma capability Phases 1–3 depend on.
 */
describe("PGlite + pglite-prisma-adapter compatibility", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    await db.pg.exec(`
      CREATE TABLE compat_metric (
        geo_id TEXT PRIMARY KEY,
        value DOUBLE PRECISION NOT NULL
      );
    `);
  }, 120_000);

  afterAll(async () => {
    await db?.close();
  });

  it("loads pg_trgm and unaccent via CREATE EXTENSION", async () => {
    await db.pg.exec(`
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE EXTENSION IF NOT EXISTS unaccent;
    `);
    const sim = await db.pg.query<{ s: number }>(
      "SELECT similarity('H.B. 1234', 'HB1234') AS s;"
    );
    expect(Number(sim.rows[0].s)).toBeGreaterThan(0);

    const ua = await db.pg.query<{ u: string }>(
      "SELECT unaccent('café') AS u;"
    );
    expect(ua.rows[0].u).toBe("cafe");
  });

  it("supports a stored generated tsvector + GIN + websearch_to_tsquery/ts_rank/ts_headline", async () => {
    await db.pg.exec(`
      CREATE TABLE compat_doc (
        id SERIAL PRIMARY KEY,
        body TEXT NOT NULL,
        search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', body)) STORED
      );
      CREATE INDEX compat_doc_search_idx ON compat_doc USING GIN (search_vector);
      INSERT INTO compat_doc (body) VALUES
        ('Title IX prohibits sex discrimination in athletics programs.'),
        ('The state budget covers highway maintenance.');
    `);
    const res = await db.pg.query<{
      id: number;
      rank: number;
      headline: string;
    }>(
      `SELECT id,
              ts_rank(search_vector, q) AS rank,
              ts_headline('english', body, q) AS headline
         FROM compat_doc, websearch_to_tsquery('english', $1) q
        WHERE search_vector @@ q
        ORDER BY rank DESC;`,
      ["athletics discrimination"]
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].id).toBe(1);
    expect(Number(res.rows[0].rank)).toBeGreaterThan(0);
    expect(res.rows[0].headline).toContain("<b>");
  });

  it("supports percent_rank() OVER (PARTITION BY ...) window functions", async () => {
    await db.pg.exec(`
      CREATE TABLE compat_coi (state_fips TEXT, tract TEXT, value DOUBLE PRECISION);
      INSERT INTO compat_coi VALUES
        ('08', 'a', 1), ('08', 'b', 2), ('08', 'c', 3),
        ('49', 'd', 10), ('49', 'e', 20);
    `);
    const res = await db.pg.query<{ tract: string; pr: number }>(
      `SELECT tract,
              percent_rank() OVER (PARTITION BY state_fips ORDER BY value) AS pr
         FROM compat_coi ORDER BY tract;`
    );
    expect(res.rows.map((r) => [r.tract, Number(r.pr)])).toEqual([
      ["a", 0],
      ["b", 0.5],
      ["c", 1],
      ["d", 0],
      ["e", 1],
    ]);
  });

  const UNNEST_UPSERT = `
    INSERT INTO compat_metric (geo_id, value)
    SELECT * FROM unnest($1::text[], $2::double precision[])
    ON CONFLICT (geo_id) DO UPDATE SET value = EXCLUDED.value`;

  it("supports unnest($1::text[], $2::double precision[]) bulk upsert via direct pg.query", async () => {
    await db.pg.query(UNNEST_UPSERT, [
      ["g1", "g2"],
      [1.5, 2.5],
    ]);
    await db.pg.query(UNNEST_UPSERT, [
      ["g2", "g3"],
      [9, 3],
    ]);
    const res = await db.pg.query<{ geo_id: string; value: number }>(
      "SELECT geo_id, value FROM compat_metric WHERE geo_id IN ('g1','g2','g3') ORDER BY geo_id;"
    );
    expect(res.rows.map((r) => [r.geo_id, Number(r.value)])).toEqual([
      ["g1", 1.5],
      ["g2", 9],
      ["g3", 3],
    ]);
  });

  // FINDING: pglite-prisma-adapter forwards JS arrays as Postgres array
  // parameters, so `$executeRaw` / `tx.$executeRaw` with `unnest($1::text[],
  // $2::double precision[])` works directly — no multi-row VALUES or
  // jsonb_to_recordset fallback is required.
  it("supports the same unnest bulk upsert via prisma.$executeRaw and tx.$executeRaw (JS array params)", async () => {
    const ids = ["p1", "p2"];
    const values = [0.25, 0.75];
    const affected = await db.prisma.$executeRaw`
      INSERT INTO compat_metric (geo_id, value)
      SELECT * FROM unnest(${ids}::text[], ${values}::double precision[])
      ON CONFLICT (geo_id) DO UPDATE SET value = EXCLUDED.value`;
    expect(affected).toBe(2);

    await db.prisma.$transaction(async (tx) => {
      const txIds = ["p2", "p3"];
      const txValues = [7.5, 8];
      const n = await tx.$executeRaw`
        INSERT INTO compat_metric (geo_id, value)
        SELECT * FROM unnest(${txIds}::text[], ${txValues}::double precision[])
        ON CONFLICT (geo_id) DO UPDATE SET value = EXCLUDED.value`;
      expect(n).toBe(2);
    });

    const res = await db.pg.query<{ geo_id: string; value: number }>(
      "SELECT geo_id, value FROM compat_metric WHERE geo_id LIKE 'p%' ORDER BY geo_id;"
    );
    expect(res.rows.map((r) => [r.geo_id, Number(r.value)])).toEqual([
      ["p1", 0.25],
      ["p2", 7.5],
      ["p3", 8],
    ]);
  });

  it("supports issueTag.createMany({ skipDuplicates: true })", async () => {
    const data = [
      { slug: "compat-a", label: "A", sortOrder: 1 },
      { slug: "compat-b", label: "B", sortOrder: 2 },
    ];
    const first = await db.prisma.issueTag.createMany({
      data,
      skipDuplicates: true,
    });
    expect(first.count).toBe(2);

    const second = await db.prisma.issueTag.createMany({
      data: [...data, { slug: "compat-c", label: "C", sortOrder: 3 }],
      skipDuplicates: true,
    });
    expect(second.count).toBe(1);

    const count = await db.prisma.issueTag.count({
      where: { slug: { startsWith: "compat-" } },
    });
    expect(count).toBe(3);
  });

  it("supports Prisma.sql + Prisma.join with ::text casts on enum columns", async () => {
    const jurisdiction = await db.prisma.jurisdiction.create({
      data: { code: "CO-COMPAT", name: "Colorado Compat", level: "STATE" },
    });
    const kept = await db.prisma.instrument.create({
      data: {
        jurisdictionId: jurisdiction.id,
        type: "BILL",
        identifier: "HB-COMPAT-1",
        title: "Kept bill",
        status: "PROPOSED",
        triageStatus: "RELEVANT",
      },
    });
    await db.prisma.instrument.create({
      data: {
        jurisdictionId: jurisdiction.id,
        type: "STATUTE",
        identifier: "CRS-COMPAT-1",
        title: "Dropped statute",
        status: "PASSED",
        triageStatus: "RELEVANT",
      },
    });

    const statuses = ["PROPOSED", "ENJOINED"];
    const types = ["BILL"];
    const where = Prisma.sql`i.status::text IN (${Prisma.join(statuses)}) AND i.type::text IN (${Prisma.join(types)})`;
    const rows = await db.prisma.$queryRaw<{ id: string }[]>`
      SELECT i.id
      FROM instruments i
      WHERE ${where}
        AND i.triage_status::text IN ('RELEVANT', 'UNREVIEWED')
    `;
    expect(rows.map((r) => r.id)).toEqual([kept.id]);
  });

  it("supports text[] columns with = ANY($1::text[]) and && overlap via tx.$queryRaw", async () => {
    await db.pg.exec(`
      CREATE TABLE compat_tagged (
        id SERIAL PRIMARY KEY,
        tags text[] NOT NULL
      );
      INSERT INTO compat_tagged (tags) VALUES
        (ARRAY['title-ix', 'athletics']),
        (ARRAY['ada', 'employment']);
    `);

    await db.prisma.$transaction(async (tx) => {
      const anyNeedles = ["athletics", "zzz"];
      const anyRows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM compat_tagged
        WHERE 'athletics' = ANY(tags)
          AND 'athletics' = ANY(${anyNeedles}::text[])
        ORDER BY id`;
      expect(anyRows.map((r) => Number(r.id))).toEqual([1]);

      const overlapNeedles = ["ada", "missing"];
      const overlap = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM compat_tagged
        WHERE tags && ${overlapNeedles}::text[]
        ORDER BY id`;
      expect(overlap.map((r) => Number(r.id))).toEqual([2]);

      const columnAny = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM compat_tagged
        WHERE 'title-ix' = ANY(tags)`;
      expect(columnAny.map((r) => Number(r.id))).toEqual([1]);
    });
  });
});

describe("resolveVaultDir", () => {
  const posixHome = "/home/alice";
  const winHome = "C:\\Users\\alice";

  it("honours a non-empty TITLEIX_VAULT_DIR override on every platform", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) {
      expect(
        resolveVaultDir(
          { TITLEIX_VAULT_DIR: "  some/vault  " },
          platform,
          posixHome
        )
      ).toBe(path.resolve("some/vault"));
    }
  });

  it("ignores a blank TITLEIX_VAULT_DIR", () => {
    expect(
      resolveVaultDir({ TITLEIX_VAULT_DIR: "   " }, "darwin", posixHome)
    ).toBe(
      "/home/alice/Library/Application Support/titleix-policy-tracker/vault"
    );
  });

  it("uses non-roaming LOCALAPPDATA on win32 (never APPDATA)", () => {
    const local = "C:\\Users\\alice\\AppData\\Local";
    const roaming = "C:\\Users\\alice\\AppData\\Roaming";
    expect(
      resolveVaultDir(
        { LOCALAPPDATA: local, APPDATA: roaming },
        "win32",
        winHome
      )
    ).toBe(path.win32.join(local, "titleix-policy-tracker", "vault"));
  });

  it("falls back to ~/AppData/Local on win32 when LOCALAPPDATA is unset, blank, or relative", () => {
    const expected = path.win32.join(
      winHome,
      "AppData",
      "Local",
      "titleix-policy-tracker",
      "vault"
    );
    expect(
      resolveVaultDir({ APPDATA: "C:\\Users\\alice\\AppData\\Roaming" }, "win32", winHome)
    ).toBe(expected);
    expect(
      resolveVaultDir({ LOCALAPPDATA: "   " }, "win32", winHome)
    ).toBe(expected);
    expect(
      resolveVaultDir({ LOCALAPPDATA: "relative\\local" }, "win32", winHome)
    ).toBe(expected);
  });

  it("uses ~/Library/Application Support on darwin", () => {
    expect(resolveVaultDir({}, "darwin", posixHome)).toBe(
      "/home/alice/Library/Application Support/titleix-policy-tracker/vault"
    );
  });

  it("nests under the XDG data dir on linux and ignores relative XDG_DATA_HOME", () => {
    const xdg = "/home/alice/xdg-data";
    expect(resolveVaultDir({ XDG_DATA_HOME: xdg }, "linux", posixHome)).toBe(
      "/home/alice/xdg-data/titleix-policy-tracker/vault"
    );
    expect(resolveVaultDir({}, "linux", posixHome)).toBe(
      `${resolveDataDir({}, "linux", posixHome)}/vault`
    );
    expect(
      resolveVaultDir({ XDG_DATA_HOME: "relative/share" }, "linux", posixHome)
    ).toBe("/home/alice/.local/share/titleix-policy-tracker/vault");
  });

  it("defaults homedir to os.homedir()", () => {
    expect(resolveVaultDir({}, "darwin")).toBe(
      path.posix.join(
        os.homedir(),
        "Library",
        "Application Support",
        "titleix-policy-tracker",
        "vault"
      )
    );
  });
});
