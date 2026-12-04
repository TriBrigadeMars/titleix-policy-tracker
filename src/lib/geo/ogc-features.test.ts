// Pure parser/redaction tests plus a real PGlite integration run of the OGC
// collection and items queries. All data values are SYNTHETIC.
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  bootstrapLocalPGlite,
  type LocalDatabaseHandle,
} from "@/lib/local-runtime/pglite-bootstrap";

const dbRef = vi.hoisted(() => ({ prisma: null as PrismaClient | null }));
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

import {
  OGC_CRS84,
  OGC_DEFAULT_LIMIT,
  OGC_MAX_LIMIT,
  OGC_MAX_OFFSET,
  buildPageLinks,
  effectiveSuppression,
  getOgcCollectionItems,
  listOgcCollections,
  parseBbox,
  parseItemsQuery,
  redactSuppressed,
  resolveOgcOrigin,
  type ItemsQuery,
} from "./ogc-features";

const BASE = "http://localhost:3000";

function q(s: string) {
  return parseItemsQuery(new URLSearchParams(s));
}

function itemsQuery(p: Partial<ItemsQuery> = {}): ItemsQuery {
  return { limit: 100, offset: 0, bbox: null, metric: null, scale: null, ...p };
}

describe("parseBbox", () => {
  it("accepts a valid 2D CRS84 box", () => {
    expect(parseBbox("-109.06,36.99,-102.04,41.0")).toEqual([-109.06, 36.99, -102.04, 41]);
    expect(parseBbox(" -180 , -90 , 180 , 90 ")).toEqual([-180, -90, 180, 90]);
    expect(parseBbox("-1.8e2,-9e1,1.8e2,9e1")).toEqual([-180, -90, 180, 90]);
    expect(parseBbox("-0,-0,0,0")).toEqual([-0, -0, 0, 0]);
  });

  it.each([
    "",
    "1,2,3",
    "1,2,3,4,5,6",
    "a,2,3,4",
    "1,2,3,4;",
    "0x1,2,3,4",
    "Infinity,0,1,1",
    "NaN,0,1,1",
    "-181,0,0,1",
    "0,-91,1,1",
    "0,0,181,1",
    "0,0,1,91",
    "10,0,5,1",
    "0,10,1,5",
    "1,,3,4",
  ])("rejects %j", (raw) => {
    expect(parseBbox(raw)).toBeNull();
  });
});

describe("parseItemsQuery", () => {
  it("applies defaults", () => {
    expect(q("")).toEqual({
      ok: true,
      value: { limit: OGC_DEFAULT_LIMIT, offset: 0, bbox: null, metric: null, scale: null },
    });
  });

  it("parses all supported parameters and clamps an oversized limit", () => {
    expect(q("limit=5000&offset=20&bbox=-110,30,-100,45&metric=ds:m&scale=COUNTY")).toEqual({
      ok: true,
      value: { limit: OGC_MAX_LIMIT, offset: 20, bbox: [-110, 30, -100, 45], metric: "ds:m", scale: "COUNTY" },
    });
  });

  it.each([
    "limit=0",
    "limit=-1",
    "limit=1.5",
    "limit=abc",
    "limit=",
    "offset=-1",
    "offset=1.5",
    "offset=1e3",
    "offset=99999999999",
    "bbox=1,2,3",
    "metric=bad%20id",
    "metric=%3Cscript%3E",
    "scale=county",
    "scale=NOPE",
    "limit=1&limit=2",
    "bbox=0,0,1,1&bbox=0,0,2,2",
  ])("rejects %s", (s) => {
    expect(q(s).ok).toBe(false);
  });
});

describe("effectiveSuppression / nibrsCoverageFloor", () => {
  it("applies LOW_COVERAGE only to REPORTED_INCIDENT below the floor", () => {
    expect(
      effectiveSuppression(
        { suppression: "NONE", coverage: 0.5, measureType: "REPORTED_INCIDENT" },
        0.8
      )
    ).toBe("LOW_COVERAGE");
    expect(
      effectiveSuppression(
        { suppression: "NONE", coverage: 0.5, measureType: "SURVEY_PREVALENCE" },
        0.8
      )
    ).toBe("NONE");
    expect(
      effectiveSuppression(
        { suppression: "SMALL_CELL", coverage: 0.1, measureType: "REPORTED_INCIDENT" },
        0.8
      )
    ).toBe("SMALL_CELL");
    expect(
      effectiveSuppression(
        { suppression: "NONE", coverage: null, measureType: "REPORTED_INCIDENT" },
        0.8
      )
    ).toBe("NONE");
  });
});

describe("resolveOgcOrigin", () => {
  it("uses loopback nextUrl.origin outside production and ignores AUTH_URL there", () => {
    expect(
      resolveOgcOrigin(
        { nextUrl: new URL("http://localhost:3000/api/geo/ogc/collections") },
        { NODE_ENV: "test", AUTH_URL: "https://canonical.example" }
      )
    ).toBe("http://localhost:3000");
  });

  it("does not echo a spoofed Host origin; prefers AUTH_URL, else relative", () => {
    const req = { nextUrl: new URL("https://evil.example/api/geo/ogc/collections") };
    expect(resolveOgcOrigin(req, { NODE_ENV: "production" })).toBe("");
    expect(resolveOgcOrigin(req, { NODE_ENV: "production", AUTH_URL: "https://app.example" })).toBe(
      "https://app.example"
    );
  });

  it("normalizes configured origins and falls back to a usable NEXTAUTH_URL", () => {
    const req = { nextUrl: new URL("https://evil.example/api/geo/ogc/collections") };
    expect(
      resolveOgcOrigin(req, { NODE_ENV: "production", AUTH_URL: " https://app.example/ " })
    ).toBe("https://app.example");
    expect(
      resolveOgcOrigin(req, {
        NODE_ENV: "production",
        AUTH_URL: "not a valid URL",
        NEXTAUTH_URL: "https://fallback.example/",
      })
    ).toBe("https://fallback.example");
    expect(
      resolveOgcOrigin(req, {
        NODE_ENV: "production",
        AUTH_URL: "",
        NEXTAUTH_URL: "https://fallback.example/",
      })
    ).toBe("https://fallback.example");
  });

  it("rejects malformed and non-http configured origins", () => {
    const req = { nextUrl: new URL("https://evil.example/api/geo/ogc/collections") };
    expect(
      resolveOgcOrigin(req, { NODE_ENV: "production", AUTH_URL: "ftp://app.example" })
    ).toBe("");
    expect(
      resolveOgcOrigin(req, {
        NODE_ENV: "production",
        AUTH_URL: "https://user:password@app.example",
      })
    ).toBe("");
    expect(
      resolveOgcOrigin(req, { NODE_ENV: "production", AUTH_URL: "not a valid URL" })
    ).toBe("");
  });
});

describe("redactSuppressed", () => {
  const full = { value: 4.2, ciLow: 3.1, ciHigh: 5.5, numerator: 3, denominator: 71 };

  it("passes NONE observations through, including true zeros", () => {
    expect(redactSuppressed({ ...full, suppression: "NONE" })).toEqual(full);
    expect(redactSuppressed({ value: 0, ciLow: 0, ciHigh: 0, numerator: 0, denominator: 10, suppression: "NONE" })).toEqual({
      value: 0,
      ciLow: 0,
      ciHigh: 0,
      numerator: 0,
      denominator: 10,
    });
  });

  it.each(["SMALL_CELL", "UNSTABLE", "LOW_COVERAGE", "NOT_REPORTED", "PH", "GQ", "SUPPRESSED"] as const)(
    "nulls every estimate field for %s",
    (suppression) => {
      expect(redactSuppressed({ ...full, suppression })).toEqual({
        value: null,
        ciLow: null,
        ciHigh: null,
        numerator: null,
        denominator: null,
      });
    }
  );
});

describe("buildPageLinks", () => {
  it("emits self/next/collection on the first page and self/prev/collection on the last", () => {
    const first = buildPageLinks(BASE, "ds", itemsQuery({ limit: 2, offset: 0, scale: "COUNTY" }), 5, 2);
    expect(first.map((l) => l.rel)).toEqual(["self", "next", "collection"]);
    expect(first[1]!.href).toBe(`${BASE}/api/geo/ogc/collections/ds/items?limit=2&offset=2&scale=COUNTY`);

    const last = buildPageLinks(BASE, "ds", itemsQuery({ limit: 2, offset: 4, bbox: [-1, -1, 1, 1] }), 5, 1);
    expect(last.map((l) => l.rel)).toEqual(["self", "prev", "collection"]);
    expect(decodeURIComponent(last[1]!.href)).toBe(`${BASE}/api/geo/ogc/collections/ds/items?limit=2&offset=2&bbox=-1,-1,1,1`);
  });

  it("never emits a negative prev offset", () => {
    const links = buildPageLinks(BASE, "ds", itemsQuery({ limit: 10, offset: 3 }), 5, 2);
    expect(links.find((l) => l.rel === "prev")!.href).toMatch(/offset=0/);
    expect(links.some((l) => l.rel === "next")).toBe(false);
  });

  it("does not emit a next link beyond the maximum accepted offset", () => {
    const links = buildPageLinks(
      BASE,
      "ds",
      itemsQuery({ limit: OGC_MAX_LIMIT, offset: OGC_MAX_OFFSET }),
      OGC_MAX_OFFSET + OGC_MAX_LIMIT + 1,
      OGC_MAX_LIMIT
    );
    expect(links.some((l) => l.rel === "next")).toBe(false);
  });

  it("URL-encodes the collection id in every page link", () => {
    const links = buildPageLinks(BASE, "ds:one", itemsQuery({ limit: 2 }), 3, 2);
    expect(links.every((l) => !l.href.includes("/collections/ds:one/"))).toBe(true);
    expect(links.filter((l) => l.rel === "self" || l.rel === "next")).toEqual([
      expect.objectContaining({ href: expect.stringContaining("/collections/ds%3Aone/items") }),
      expect.objectContaining({ href: expect.stringContaining("/collections/ds%3Aone/items") }),
    ]);
  });
});

async function seedOgcFixture(prisma: PrismaClient): Promise<void> {
  await prisma.geoDataset.create({
    data: {
      id: "ogc-ds",
      slug: "ogc-test",
      name: "OGC test dataset",
      sourceAgency: "Synthetic Agency",
      sourceUrl: "https://example.gov/source",
      license: "Public domain",
      description: "Synthetic fixture",
      defaultScale: "COUNTY",
    },
  });
  await prisma.geoDataset.create({
    data: { id: "no-current", slug: "no-current", name: "No current", sourceAgency: "X", sourceUrl: "https://example.gov", defaultScale: "STATE" },
  });
  await prisma.geoDatasetRelease.create({
    data: { id: "no-current:r", datasetId: "no-current", releaseLabel: "old", vintage: "2019", isCurrent: false },
  });
  await prisma.geoDatasetRelease.createMany({
    data: [
      { id: "ogc:r1", datasetId: "ogc-ds", releaseLabel: "2022", vintage: "2022", isCurrent: false, releasedAt: new Date("2022-06-01T00:00:00Z") },
      {
        id: "ogc:r2",
        datasetId: "ogc-ds",
        releaseLabel: "2024",
        vintage: "2024",
        isCurrent: true,
        releasedAt: new Date("2024-06-01T00:00:00Z"),
        frozenAt: new Date("2024-07-01T00:00:00Z"),
      },
    ],
  });
  await prisma.geoMetric.createMany({
    data: [
      { id: "ogc:rate", datasetId: "ogc-ds", code: "rate", label: "Rate", unit: "%", measureType: "SURVEY_PREVALENCE", isDefault: true },
      { id: "ogc:count", datasetId: "ogc-ds", code: "count", label: "Count", measureType: "REPORTED_INCIDENT" },
    ],
  });
  await prisma.geoUnit.create({ data: { id: "STATE:08", scale: "STATE", code: "08", name: "Colorado", stateCode: "CO", lat: 39.0, lon: -105.5 } });
  await prisma.geoUnit.createMany({
    data: [
      { id: "COUNTY:08031", scale: "COUNTY", code: "08031", name: "Denver", stateCode: "CO", parentId: "STATE:08", lat: 39.76, lon: -104.88 },
      { id: "COUNTY:06037", scale: "COUNTY", code: "06037", name: "Los Angeles", stateCode: "CA", lat: 34.32, lon: -118.22 },
      { id: "CAMPUS:999999", scale: "CAMPUS", code: "999999", name: "No-coords campus", stateCode: "CO" },
    ],
  });
  await prisma.geoObservation.createMany({
    data: [
      // Old release: must never surface.
      { releaseId: "ogc:r1", metricId: "ogc:rate", geoUnitId: "COUNTY:08031", value: 99, suppression: "NONE" },
      { releaseId: "ogc:r2", metricId: "ogc:rate", geoUnitId: "STATE:08", value: 12.5, ciLow: 11, ciHigh: 14, numerator: 125, denominator: 1000, coverage: 0.95, suppression: "NONE", periodStart: 2021, periodEnd: 2023 },
      // Suppressed with an underlying estimate stored: must be redacted.
      { releaseId: "ogc:r2", metricId: "ogc:rate", geoUnitId: "COUNTY:08031", value: 4.2, ciLow: 3.1, ciHigh: 5.5, numerator: 3, denominator: 71, coverage: 0.9, suppression: "SMALL_CELL", footnote: "n<10", periodStart: 2022, periodEnd: 2023 },
      { releaseId: "ogc:r2", metricId: "ogc:rate", geoUnitId: "COUNTY:06037", value: 0, ciLow: 0, ciHigh: 0.4, numerator: 0, denominator: 500, suppression: "NONE", periodStart: 2022, periodEnd: 2023 },
      { releaseId: "ogc:r2", metricId: "ogc:count", geoUnitId: "COUNTY:06037", value: 7, numerator: 7, suppression: "NONE", periodStart: 2022, periodEnd: 2022 },
      // NIBRS-style incident with coverage below the default floor; stored as NONE.
      { releaseId: "ogc:r2", metricId: "ogc:count", geoUnitId: "COUNTY:08031", value: 77, numerator: 77, coverage: 0.4, suppression: "NONE", periodStart: 2022, periodEnd: 2022 },
      { releaseId: "ogc:r2", metricId: "ogc:rate", geoUnitId: "CAMPUS:999999", value: 1.1, suppression: "UNSTABLE" },
    ],
  });
}

describe("OGC queries on real PGlite", () => {
  let db: LocalDatabaseHandle;

  beforeAll(async () => {
    db = await bootstrapLocalPGlite({ inMemory: true, seedOnFirstRun: false });
    dbRef.prisma = db.prisma;
    await seedOgcFixture(db.prisma);
  }, 120_000);

  afterAll(async () => {
    dbRef.prisma = null;
    await db?.close();
  });

  it("lists only datasets with a current release, with OGC members and extent", async () => {
    const body = await listOgcCollections(BASE);
    expect(body.links).toEqual([expect.objectContaining({ rel: "self", href: `${BASE}/api/geo/ogc/collections` })]);
    expect(body.collections.map((c) => c.id)).toEqual(["ogc-test"]);
    const c = body.collections[0]!;
    expect(c).toMatchObject({
      id: "ogc-test",
      title: "OGC test dataset",
      description: "Synthetic fixture",
      itemType: "feature",
      crs: [OGC_CRS84],
      license: "Public domain",
      release: { id: "ogc:r2", label: "2024", frozenAt: "2024-07-01T00:00:00.000Z" },
    });
    expect(c.extent.spatial.bbox).toEqual([[-118.22, 34.32, -104.88, 39.76]]);
    expect(c.extent.temporal.interval).toEqual([["2021-01-01T00:00:00Z", "2023-12-31T23:59:59Z"]]);
    expect(c.links).toContainEqual(
      expect.objectContaining({ rel: "items", href: `${BASE}/api/geo/ogc/collections/ogc-test/items`, type: "application/geo+json" })
    );
    expect(c.metrics.map((m) => m.code)).toEqual(["rate", "count"]);
  });

  it("returns the current release's observations as GeoJSON features", async () => {
    const now = new Date("2026-12-03T00:00:00Z");
    const r = await getOgcCollectionItems("ogc-test", itemsQuery(), BASE, { now });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    const fc = r.body;
    expect(fc.type).toBe("FeatureCollection");
    expect(fc.numberMatched).toBe(6);
    expect(fc.numberReturned).toBe(6);
    expect(fc.timeStamp).toBe("2026-12-03T00:00:00.000Z");
    expect(fc.features.every((f) => f.properties.releaseId === "ogc:r2")).toBe(true);
    expect(fc.features.some((f) => f.properties.value === 99)).toBe(false);

    const state = fc.features.find((f) => f.properties.geoUnitId === "STATE:08")!;
    expect(state.geometry).toEqual({ type: "Point", coordinates: [-105.5, 39] });
    expect(state.properties).toMatchObject({ value: 12.5, ciLow: 11, ciHigh: 14, numerator: 125, denominator: 1000, suppression: "NONE" });

    const zero = fc.features.find((f) => f.id === "COUNTY:06037|ogc:rate")!;
    expect(zero.properties.value).toBe(0);

    const campus = fc.features.find((f) => f.properties.geoUnitId === "CAMPUS:999999")!;
    expect(campus.geometry).toBeNull();
  });

  it("ETHICS: suppressed observations never leak estimates", async () => {
    const r = await getOgcCollectionItems("ogc-test", itemsQuery(), BASE);
    if (r.status !== "ok") throw new Error("expected ok");
    const suppressed = r.body.features.filter((f) => f.properties.suppression !== "NONE");
    expect(suppressed.map((f) => f.properties.geoUnitId).sort()).toEqual(["CAMPUS:999999", "COUNTY:08031"]);
    for (const f of suppressed) {
      expect(f.properties.value).toBeNull();
      expect(f.properties.ciLow).toBeNull();
      expect(f.properties.ciHigh).toBeNull();
      expect(f.properties.numerator).toBeNull();
      expect(f.properties.denominator).toBeNull();
      expect(f.properties.frozenAt).toBe("2024-07-01T00:00:00.000Z");
      expect("suppression" in f.properties).toBe(true);
    }
    const denver = suppressed.find((f) => f.properties.geoUnitId === "COUNTY:08031")!;
    expect(denver.properties.suppression).toBe("SMALL_CELL");
    const serialized = JSON.stringify(denver);
    expect(serialized).not.toMatch(/4\.2|3\.1|5\.5|"numerator":3|71/);
  });

  it("ETHICS: nibrsCoverageFloor redacts REPORTED_INCIDENT estimates as LOW_COVERAGE", async () => {
    const open = await getOgcCollectionItems("ogc-test", itemsQuery({ metric: "count" }), BASE);
    if (open.status !== "ok") throw new Error("expected ok");
    const denverOpen = open.body.features.find((f) => f.properties.geoUnitId === "COUNTY:08031")!;
    expect(denverOpen.properties).toMatchObject({ value: 77, suppression: "NONE", coverage: 0.4 });

    const closed = await getOgcCollectionItems("ogc-test", itemsQuery({ metric: "count" }), BASE, {
      nibrsCoverageFloor: 0.8,
    });
    if (closed.status !== "ok") throw new Error("expected ok");
    const denverClosed = closed.body.features.find((f) => f.properties.geoUnitId === "COUNTY:08031")!;
    expect(denverClosed.properties).toMatchObject({
      value: null,
      ciLow: null,
      ciHigh: null,
      numerator: null,
      denominator: null,
      coverage: 0.4,
      suppression: "LOW_COVERAGE",
    });
    expect(JSON.stringify(denverClosed)).not.toMatch(/77/);

    const survey = await getOgcCollectionItems("ogc-test", itemsQuery({ metric: "rate", scale: "STATE" }), BASE, {
      nibrsCoverageFloor: 0.8,
    });
    if (survey.status !== "ok") throw new Error("expected ok");
    expect(survey.body.features[0]!.properties).toMatchObject({ value: 12.5, suppression: "NONE" });
  });

  it("filters by bbox, scale and metric (id or code), and pages stably", async () => {
    const co = await getOgcCollectionItems("ogc-test", itemsQuery({ bbox: [-109.06, 36.99, -102.04, 41.0] }), BASE);
    if (co.status !== "ok") throw new Error("expected ok");
    expect(co.body.features.map((f) => f.id).sort()).toEqual([
      "COUNTY:08031|ogc:count",
      "COUNTY:08031|ogc:rate",
      "STATE:08|ogc:rate",
    ]);

    const counties = await getOgcCollectionItems("ogc-test", itemsQuery({ scale: "COUNTY", metric: "rate" }), BASE);
    if (counties.status !== "ok") throw new Error("expected ok");
    expect(counties.body.numberMatched).toBe(2);

    const byId = await getOgcCollectionItems("ogc-test", itemsQuery({ metric: "ogc:count" }), BASE);
    if (byId.status !== "ok") throw new Error("expected ok");
    expect(byId.body.features.map((f) => f.id)).toEqual(["COUNTY:06037|ogc:count", "COUNTY:08031|ogc:count"]);

    const ids: string[] = [];
    for (let offset = 0; offset < 6; offset += 2) {
      const page = await getOgcCollectionItems("ogc-test", itemsQuery({ limit: 2, offset }), BASE);
      if (page.status !== "ok") throw new Error("expected ok");
      expect(page.body.numberMatched).toBe(6);
      ids.push(...page.body.features.map((f) => f.id));
      const rels = page.body.links.map((l) => l.rel);
      expect(rels.includes("next")).toBe(offset + 2 < 6);
      expect(rels.includes("prev")).toBe(offset > 0);
    }
    expect(new Set(ids).size).toBe(6);
  });

  it("404s unknown collections, collections without a current release, and foreign metrics", async () => {
    expect((await getOgcCollectionItems("nope", itemsQuery(), BASE)).status).toBe("not_found");
    expect((await getOgcCollectionItems("no-current", itemsQuery(), BASE)).status).toBe("not_found");
    expect((await getOgcCollectionItems("ogc-test", itemsQuery({ metric: "other:metric" }), BASE)).status).toBe("not_found");
  });

  it("resolves a collection by dataset id as well as slug, linking with the slug", async () => {
    const r = await getOgcCollectionItems("ogc-ds", itemsQuery({ limit: 1 }), BASE);
    if (r.status !== "ok") throw new Error("expected ok");
    expect(r.body.links[0]!.href).toContain("/collections/ogc-test/items");
  });

  it("excludes out-of-range coordinates from geometries and the collection extent", async () => {
    await db.prisma.geoUnit.create({
      data: {
        id: "COUNTY:INVALID",
        scale: "COUNTY",
        code: "INVALID",
        name: "Invalid coordinates",
        lat: 91,
        lon: -181,
      },
    });
    await db.prisma.geoObservation.create({
      data: {
        releaseId: "ogc:r2",
        metricId: "ogc:rate",
        geoUnitId: "COUNTY:INVALID",
        value: 1,
      },
    });
    try {
      const r = await getOgcCollectionItems("ogc-test", itemsQuery(), BASE);
      if (r.status !== "ok") throw new Error("expected ok");
      expect(r.body.features.find((f) => f.properties.geoUnitId === "COUNTY:INVALID")?.geometry).toBeNull();

      const collections = await listOgcCollections(BASE);
      expect(collections.collections[0]!.extent.spatial.bbox).toEqual([[-118.22, 34.32, -104.88, 39.76]]);
    } finally {
      await db.prisma.geoObservation.deleteMany({ where: { geoUnitId: "COUNTY:INVALID" } });
      await db.prisma.geoUnit.delete({ where: { id: "COUNTY:INVALID" } });
    }
  });
});
