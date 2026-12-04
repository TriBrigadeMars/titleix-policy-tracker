// Route tests for the OGC API – Features endpoints against real PGlite.
// Auth and feature config are mocked; all data values are SYNTHETIC.
import type { PrismaClient } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";

const { requireUser, getFeatureConfig, dbRef } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getFeatureConfig: vi.fn(),
  dbRef: { prisma: null as PrismaClient | null },
}));

vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    resolveDatabaseMode: actual.resolveDatabaseMode,
    get prisma() {
      if (!dbRef.prisma) throw new Error("test prisma not ready");
      return dbRef.prisma;
    },
  };
});

import { GET as getCollections } from "./collections/route";
import { GET as getItems } from "./collections/[id]/items/route";

const FEATURE_CONFIG = {
  enabledPillars: ["title_ix"],
  enabledPillarTokens: ["ix"],
  stanceEnabled: false,
  geoEnabled: true,
  libraryEnabled: false,
  customImportsEnabled: false,
  networkLayersEnabled: true,
  nibrsCoverageFloor: 0.8,
};

const ORIGIN = "http://localhost";

function collectionsReq() {
  return new NextRequest(`${ORIGIN}/api/geo/ogc/collections`);
}

function items(id: string, query = "") {
  return getItems(new NextRequest(`${ORIGIN}/api/geo/ogc/collections/${encodeURIComponent(id)}/items${query}`), {
    params: Promise.resolve({ id }),
  });
}

async function seed(prisma: PrismaClient) {
  await prisma.geoDataset.create({
    data: { id: "rt-ds", slug: "rt", name: "Route dataset", sourceAgency: "Synthetic", sourceUrl: "https://example.gov", defaultScale: "COUNTY" },
  });
  await prisma.geoDatasetRelease.create({
    data: { id: "rt:r", datasetId: "rt-ds", releaseLabel: "2024", vintage: "2024", isCurrent: true, frozenAt: new Date("2024-07-01T00:00:00Z") },
  });
  await prisma.geoMetric.create({
    data: { id: "rt:m", datasetId: "rt-ds", code: "m", label: "M", unit: "%", measureType: "SURVEY_PREVALENCE", isDefault: true },
  });
  await prisma.geoMetric.create({
    data: { id: "rt:inc", datasetId: "rt-ds", code: "inc", label: "Incidents", measureType: "REPORTED_INCIDENT" },
  });
  const units = Array.from({ length: 5 }, (_, i) => ({
    id: `COUNTY:0800${i}`,
    scale: "COUNTY" as const,
    code: `0800${i}`,
    name: `County ${i}`,
    stateCode: "CO",
    lat: 38 + i * 0.5,
    lon: -106 + i * 0.5,
  }));
  await prisma.geoUnit.createMany({ data: units });
  await prisma.geoObservation.createMany({
    data: units.map((u, i) => ({
      releaseId: "rt:r",
      metricId: "rt:m",
      geoUnitId: u.id,
      value: 10 + i,
      ciLow: 9 + i,
      ciHigh: 11 + i,
      numerator: 100 + i,
      denominator: 1000,
      suppression: i === 2 ? ("SMALL_CELL" as const) : ("NONE" as const),
    })),
  });
  await prisma.geoObservation.create({
    data: {
      releaseId: "rt:r",
      metricId: "rt:inc",
      geoUnitId: "COUNTY:08004",
      value: 42,
      ciLow: 40,
      ciHigh: 44,
      numerator: 42,
      denominator: 100,
      coverage: 0.5,
      suppression: "NONE",
    },
  });
}

describe("OGC API – Features routes", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    dbRef.prisma = db.prisma;
    await seed(db.prisma);
  }, 120_000);

  afterAll(async () => {
    dbRef.prisma = null;
    await db?.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    requireUser.mockResolvedValue({ ok: true, user: { id: "u", role: "VIEWER" } });
    getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
  });

  it("both routes require a session", async () => {
    requireUser.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) });
    expect((await getCollections(collectionsReq())).status).toBe(401);
    expect((await items("rt")).status).toBe(401);
  });

  it("both routes refuse cleanly when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    expect((await getCollections(collectionsReq())).status).toBe(404);
    expect((await items("rt")).status).toBe(404);
  });

  it("GET /collections returns OGC collections JSON with absolute links", async () => {
    const res = await getCollections(collectionsReq());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    const body = await res.json();
    expect(body.links[0]).toMatchObject({ rel: "self", href: `${ORIGIN}/api/geo/ogc/collections` });
    expect(body.collections).toHaveLength(1);
    expect(body.collections[0]).toMatchObject({
      id: "rt",
      title: "Route dataset",
      itemType: "feature",
      crs: ["http://www.opengis.net/def/crs/OGC/1.3/CRS84"],
      extent: { spatial: { bbox: [[-106, 38, -104, 40]] } },
    });
    expect(body.collections[0].links).toContainEqual(
      expect.objectContaining({ rel: "items", href: `${ORIGIN}/api/geo/ogc/collections/rt/items` })
    );
  });

  it("GET /items returns an RFC 7946 FeatureCollection as application/geo+json", async () => {
    const res = await items("rt", "?limit=2&offset=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/geo+json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const fc = await res.json();
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.numberMatched).toBe(6);
    expect(fc.numberReturned).toBe(2);
    expect(Number.isNaN(Date.parse(fc.timeStamp))).toBe(false);
    expect(fc.links.map((l: { rel: string }) => l.rel)).toEqual(["self", "next", "prev", "collection"]);
    expect(fc.links[1].href).toBe(`${ORIGIN}/api/geo/ogc/collections/rt/items?limit=2&offset=4`);
    expect(fc.links[2].href).toBe(`${ORIGIN}/api/geo/ogc/collections/rt/items?limit=2&offset=0`);
    for (const f of fc.features) {
      expect(f.type).toBe("Feature");
      expect(f.geometry.type).toBe("Point");
      expect(f.geometry.coordinates).toHaveLength(2);
    }
  });

  it("ETHICS: suppressed rows are served with null estimates, suppression and frozenAt", async () => {
    const res = await items("rt", "?limit=1000");
    const fc = await res.json();
    const suppressed = fc.features.filter((f: { properties: { suppression: string } }) => f.properties.suppression !== "NONE");
    expect(suppressed).toHaveLength(2);
    expect(suppressed.find((f: { properties: { geoUnitId: string } }) => f.properties.geoUnitId === "COUNTY:08002")!.properties).toMatchObject({
      geoUnitId: "COUNTY:08002",
      suppression: "SMALL_CELL",
      value: null,
      ciLow: null,
      ciHigh: null,
      numerator: null,
      denominator: null,
      frozenAt: "2024-07-01T00:00:00.000Z",
    });
    const visible = fc.features.find((f: { properties: { geoUnitId: string } }) => f.properties.geoUnitId === "COUNTY:08001");
    expect(visible.properties).toMatchObject({ value: 11, ciLow: 10, ciHigh: 12, numerator: 101, denominator: 1000 });

    const nibrs = fc.features.find((f: { properties: { metricCode: string } }) => f.properties.metricCode === "inc");
    expect(nibrs.properties).toMatchObject({
      geoUnitId: "COUNTY:08004",
      suppression: "LOW_COVERAGE",
      value: null,
      ciLow: null,
      ciHigh: null,
      numerator: null,
      denominator: null,
      coverage: 0.5,
    });
    expect(JSON.stringify(nibrs)).not.toMatch(/42/);
  });

  it("does not copy Host or X-Forwarded-Host into OGC links", async () => {
    const spoofed = {
      headers: {
        host: "evil.example",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
      },
    };
    const collections = await getCollections(
      new NextRequest("https://evil.example/api/geo/ogc/collections", spoofed)
    );
    expect(JSON.stringify(await collections.json())).not.toMatch(/evil\.example/);
    const itemsRes = await getItems(
      new NextRequest("https://evil.example/api/geo/ogc/collections/rt/items?limit=1", spoofed),
      { params: Promise.resolve({ id: "rt" }) }
    );
    expect(JSON.stringify(await itemsRes.json())).not.toMatch(/evil\.example/);
  });

  it("applies bbox and clamps limit above the maximum", async () => {
    const res = await items("rt", "?bbox=-106,38,-105,39&limit=5000");
    expect(res.status).toBe(200);
    const fc = await res.json();
    expect(fc.features.map((f: { properties: { geoUnitId: string } }) => f.properties.geoUnitId)).toEqual([
      "COUNTY:08000",
      "COUNTY:08001",
      "COUNTY:08002",
    ]);
    expect(fc.links[0].href).toContain("limit=1000");
  });

  it.each([
    "?limit=0",
    "?limit=abc",
    "?offset=-1",
    "?offset=1.5",
    "?bbox=1,2,3",
    "?bbox=10,0,5,1",
    "?bbox=0,0,1,1;DROP",
    "?scale=county",
    "?metric=%27%20OR%201%3D1",
    "?limit=1&limit=2",
  ])("400s invalid query %s", async (query) => {
    const res = await items("rt", query);
    expect(res.status).toBe(400);
  });

  it("404s unknown or malformed collections and unknown metrics", async () => {
    expect((await items("missing")).status).toBe(404);
    expect((await items("../../etc")).status).toBe(404);
    expect((await items("rt", "?metric=other")).status).toBe(404);
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = dbRef.prisma;
    dbRef.prisma = null;
    try {
      const a = await getCollections(collectionsReq());
      const b = await items("rt");
      expect(a.status).toBe(500);
      expect(b.status).toBe(500);
      expect(JSON.stringify(await a.json())).not.toMatch(/prisma/i);
      expect(JSON.stringify(await b.json())).not.toMatch(/prisma/i);
    } finally {
      dbRef.prisma = saved;
      spy.mockRestore();
    }
  });
});
