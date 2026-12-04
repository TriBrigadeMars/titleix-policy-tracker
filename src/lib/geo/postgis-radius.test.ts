import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  POSTGIS_PROBE_SQL,
  RADIUS_MAX_LIMIT,
  RADIUS_MAX_METERS,
  buildRadiusSql,
  findGeoUnitsWithinRadius,
  modeUnavailableReason,
  parseRadiusQuery,
  probePostgis,
  type RawQueryClient,
} from "./postgis-radius";

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT, "prisma", "migrations");
const HOSTED_SQL = path.join(ROOT, "prisma", "hosted-sql", "postgis-geo-units.sql");

function listSqlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return listSqlFiles(full);
    return name.endsWith(".sql") ? [full] : [];
  });
}

function stripSqlComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

/** Fake client that records the Prisma.Sql it was handed. */
function fakeClient(responses: unknown[]): RawQueryClient & { calls: Prisma.Sql[] } {
  const calls: Prisma.Sql[] = [];
  return {
    calls,
    $queryRaw: vi.fn(async (q: Prisma.Sql) => {
      calls.push(q);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next;
    }) as RawQueryClient["$queryRaw"],
  };
}

describe("hosted-only PostGIS SQL stays out of prisma/migrations", () => {
  it("no checked-in migration (comments excluded) touches PostGIS", () => {
    const files = listSqlFiles(MIGRATIONS_DIR);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = stripSqlComments(readFileSync(file, "utf8"));
      expect(code, file).not.toMatch(/postgis/i);
      expect(code, file).not.toMatch(/\bgeography\s*\(/i);
      expect(code, file).not.toMatch(/\bgeometry\s*\(/i);
      expect(code, file).not.toMatch(/\bST_[A-Za-z]+\s*\(/);
      expect(code, file).not.toMatch(/geo_unit_postgis/i);
    }
  });

  it("the hosted SQL file is outside prisma/migrations and carries the warning header", () => {
    expect(path.relative(MIGRATIONS_DIR, HOSTED_SQL).startsWith("..")).toBe(true);
    const sql = readFileSync(HOSTED_SQL, "utf8");
    expect(sql).toMatch(/NEVER MOVE THIS FILE INTO prisma\/migrations/);
    const code = stripSqlComments(sql);
    expect(code).toMatch(/CREATE EXTENSION IF NOT EXISTS postgis/);
    expect(code).toMatch(/CREATE TABLE IF NOT EXISTS geo_unit_postgis/);
    expect(code).toMatch(/geo_unit_id TEXT PRIMARY KEY REFERENCES geo_units\(id\) ON DELETE CASCADE/);
    expect(code).toMatch(/centroid\s+geography\(Point, 4326\)/);
    expect(code).toMatch(/geom\s+geometry\(MultiPolygon, 4326\)/);
    expect(code).toMatch(/updated_at\s+TIMESTAMPTZ NOT NULL DEFAULT now\(\)/);
    expect(code.match(/CREATE INDEX IF NOT EXISTS \w+\s+ON geo_unit_postgis USING GIST/g)).toHaveLength(2);
    expect(code).toMatch(/ON CONFLICT \(geo_unit_id\) DO UPDATE/);
    expect(code).toMatch(/ST_SetSRID\(ST_MakePoint\(u\.lon, u\.lat\), 4326\)::geography/);
    expect(code).toMatch(/u\.lat IS NOT NULL\s+AND u\.lon IS NOT NULL/);
    expect(code).toMatch(/u\.lat NOT BETWEEN -90 AND 90/);
  });
});

describe("parseRadiusQuery", () => {
  it("accepts valid numbers and numeric strings, defaulting limit", () => {
    expect(parseRadiusQuery({ lat: "39.74", lon: -104.99, radiusMeters: "25000" })).toEqual({
      ok: true,
      value: { lat: 39.74, lon: -104.99, radiusMeters: 25000, limit: 50, scale: null },
    });
    expect(
      parseRadiusQuery({ lat: -90, lon: 180, radiusMeters: RADIUS_MAX_METERS, limit: RADIUS_MAX_LIMIT, scale: "COUNTY" })
    ).toMatchObject({ ok: true, value: { limit: 500, scale: "COUNTY" } });
  });

  it.each([
    [{ lat: 90.0001, lon: 0, radiusMeters: 1 }, /lat/],
    [{ lat: Number.NaN, lon: 0, radiusMeters: 1 }, /lat/],
    [{ lat: Number.POSITIVE_INFINITY, lon: 0, radiusMeters: 1 }, /lat/],
    [{ lat: "40; DROP TABLE geo_units", lon: 0, radiusMeters: 1 }, /lat/],
    [{ lat: 0, lon: -180.5, radiusMeters: 1 }, /lon/],
    [{ lat: 0, lon: "0x10", radiusMeters: 1 }, /lon/],
    [{ lat: 0, lon: 0, radiusMeters: 0 }, /radiusMeters/],
    [{ lat: 0, lon: 0, radiusMeters: -5 }, /radiusMeters/],
    [{ lat: 0, lon: 0, radiusMeters: Number.POSITIVE_INFINITY }, /radiusMeters/],
    [{ lat: 0, lon: 0, radiusMeters: RADIUS_MAX_METERS + 1 }, /radiusMeters/],
    [{ lat: 0, lon: 0, radiusMeters: 1, limit: 0 }, /limit/],
    [{ lat: 0, lon: 0, radiusMeters: 1, limit: 501 }, /limit/],
    [{ lat: 0, lon: 0, radiusMeters: 1, limit: 2.5 }, /limit/],
    [{ lat: 0, lon: 0, radiusMeters: 1, scale: "county" }, /scale/],
    [{ lat: 0, lon: 0, radiusMeters: 1, scale: "STATE' OR 1=1" }, /scale/],
  ])("rejects %j", (input, issue) => {
    const r = parseRadiusQuery(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues.join("\n")).toMatch(issue);
  });
});

describe("buildRadiusSql", () => {
  it("binds every user value as a parameter (no interpolation)", () => {
    const sql = buildRadiusSql({ lat: 39.7391, lon: -104.9847, radiusMeters: 12345.5, limit: 7, scale: "COUNTY" });
    const text = sql.strings.join("?");
    expect(text).not.toMatch(/39\.7391|104\.9847|12345\.5|COUNTY/);
    expect(sql.values).toEqual(expect.arrayContaining([39.7391, -104.9847, 12345.5, 7, "COUNTY"]));
    expect(sql.text).toMatch(/ST_DWithin\(p\.centroid/);
    expect(sql.text).toMatch(/ST_Distance\(p\.centroid/);
    expect(sql.text).toMatch(/\$\d+::geo_scale/);
  });

  it("omits the scale filter when no scale is given", () => {
    const sql = buildRadiusSql({ lat: 0, lon: 0, radiusMeters: 1, limit: 1, scale: null });
    expect(sql.text).not.toMatch(/geo_scale/);
  });
});

describe("availability gating", () => {
  it("maps database modes to reasons", () => {
    expect(modeUnavailableReason("postgres")).toBeNull();
    expect(modeUnavailableReason("embedded-disk")).toBe("local_mode");
    expect(modeUnavailableReason("embedded-memory")).toBe("local_mode");
    expect(modeUnavailableReason("unconfigured")).toBe("unconfigured");
  });

  it.each(["missing", "empty"] as const)("does not query when DATABASE_URL is %s", async (value) => {
    const previousUrl = process.env.DATABASE_URL;
    const previousLocalMode = process.env.TITLEIX_LOCAL_MODE;
    const client = fakeClient([]);
    try {
      if (value === "missing") delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = "";
      process.env.TITLEIX_LOCAL_MODE = "";
      expect(await probePostgis({ client })).toEqual({ available: false, reason: "local_mode" });
      expect(client.$queryRaw).not.toHaveBeenCalled();
    } finally {
      if (previousUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousUrl;
      if (previousLocalMode === undefined) delete process.env.TITLEIX_LOCAL_MODE;
      else process.env.TITLEIX_LOCAL_MODE = previousLocalMode;
    }
  });

  it.each(["embedded-disk", "embedded-memory"] as const)("never queries the database in %s mode", async (mode) => {
    const client = fakeClient([]);
    const r = await findGeoUnitsWithinRadius({ lat: 1, lon: 1, radiusMeters: 10 }, { mode, client });
    expect(r).toEqual({ status: "unavailable", available: false, reason: "local_mode" });
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it("reports invalid input before touching the database", async () => {
    const client = fakeClient([]);
    const r = await findGeoUnitsWithinRadius({ lat: 100, lon: 1, radiusMeters: 10 }, { mode: "postgres", client });
    expect(r).toMatchObject({ status: "invalid", available: false, reason: "invalid_input" });
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it("reports a missing extension, a missing side table, and probe errors without throwing", async () => {
    expect(
      await probePostgis({ mode: "postgres", client: fakeClient([[{ hasPostgis: false, hasSideTable: false }]]) })
    ).toEqual({ available: false, reason: "postgis_missing" });
    expect(
      await probePostgis({ mode: "postgres", client: fakeClient([[{ hasPostgis: true, hasSideTable: false }]]) })
    ).toEqual({ available: false, reason: "side_table_missing" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await probePostgis({ mode: "postgres", client: fakeClient([new Error("boom")]) })).toEqual({
      available: false,
      reason: "probe_failed",
    });
    warn.mockRestore();
  });

  it("returns ordered hits when PostGIS and the side table exist", async () => {
    const client = fakeClient([
      [{ hasPostgis: true, hasSideTable: true }],
      [
        { geoUnitId: "COUNTY:08031", scale: "COUNTY", code: "08031", name: "Denver", stateCode: "CO", lat: 39.76, lon: -104.88, distanceMeters: "1234.5" },
      ],
    ]);
    const r = await findGeoUnitsWithinRadius({ lat: 39.74, lon: -104.99, radiusMeters: 5000 }, { mode: "postgres", client });
    expect(r.status).toBe("ok");
    if (r.status === "ok") {
      expect(r.results).toEqual([
        { geoUnitId: "COUNTY:08031", scale: "COUNTY", code: "08031", name: "Denver", stateCode: "CO", lat: 39.76, lon: -104.88, distanceMeters: 1234.5 },
      ]);
    }
    expect(client.calls[0]).toBe(POSTGIS_PROBE_SQL);
  });

  it("degrades to query_failed if the radius query errors", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = fakeClient([[{ hasPostgis: true, hasSideTable: true }], new Error("function st_dwithin does not exist")]);
    const r = await findGeoUnitsWithinRadius({ lat: 1, lon: 1, radiusMeters: 10 }, { mode: "postgres", client });
    expect(r).toEqual({ status: "unavailable", available: false, reason: "query_failed" });
    warn.mockRestore();
  });
});

describe("on real PGlite (no PostGIS)", () => {
  let pg: PGlite;
  let client: RawQueryClient;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.waitReady;
    client = {
      async $queryRaw<T>(q: Prisma.Sql): Promise<T> {
        const res = await pg.query(q.text, q.values as unknown[]);
        return res.rows as T;
      },
    };
  }, 60_000);

  afterAll(async () => {
    await pg?.close();
  });

  it("the probe runs and reports postgis_missing even if forced into postgres mode", async () => {
    expect(await probePostgis({ mode: "postgres", client })).toEqual({ available: false, reason: "postgis_missing" });
  });

  it("the radius SQL fails cleanly (not unhandled) when PostGIS functions are absent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const forced: RawQueryClient = {
      async $queryRaw<T>(q: Prisma.Sql): Promise<T> {
        if (q === POSTGIS_PROBE_SQL) return [{ hasPostgis: true, hasSideTable: true }] as T;
        return client.$queryRaw<T>(q);
      },
    };
    const r = await findGeoUnitsWithinRadius({ lat: 1, lon: 1, radiusMeters: 10, scale: "STATE" }, { mode: "postgres", client: forced });
    expect(r).toEqual({ status: "unavailable", available: false, reason: "query_failed" });
    warn.mockRestore();
  });
});
