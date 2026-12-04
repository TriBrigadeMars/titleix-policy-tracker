import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, NextRequest } from "next/server";

const { requireUser, getFeatureConfig, getStateSummary, getBivariate, getDrilldown } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getFeatureConfig: vi.fn(),
  getStateSummary: vi.fn(),
  getBivariate: vi.fn(),
  getDrilldown: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));
vi.mock("@/lib/geo/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/geo/queries")>();
  return { ...actual, getStateSummary };
});
vi.mock("@/lib/geo/bivariate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/geo/bivariate")>();
  return { ...actual, getBivariate, getDrilldown };
});

import { buildStateSummary } from "@/lib/geo/queries";
import {
  BivariateEligibilityError,
  BIVARIATE_REPORTED_INCIDENT_REFUSAL,
  buildBivariate,
  buildDrilldown,
  type BivariateResponse,
  type GeoProvenance,
} from "@/lib/geo/bivariate";
import { GET } from "./route";

function req(query: string) {
  return new NextRequest(`http://localhost/api/geo/export${query}`);
}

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

const RELEASE = {
  id: "r1",
  releaseLabel: "2025-01",
  vintage: "2025",
  releasedAt: null,
  frozenAt: new Date("2025-01-14T00:00:00Z"),
  sourceUrl: null,
};

/** Reported-incident summary: CA has a value, NY is suppressed, WY has none. */
const SUMMARY = buildStateSummary({
  dataset: {
    id: "ocr",
    name: "Pending Cases",
    sourceAgency: "ED OCR",
    sourceUrl: "https://example.test/ocr",
    isCommunityMirror: true,
    provenanceNote: null,
  },
  metric: {
    id: "m1",
    code: "open_cases",
    label: "Open cases",
    unit: null,
    measureType: "REPORTED_INCIDENT",
    higherIsWorse: null,
    interpretation: null,
  },
  release: RELEASE,
  observations: [
    { value: 4, ciLow: 2, ciHigh: 6, coverage: null, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:06", code: "06" } },
    { value: 0, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:48", code: "48" } },
    { value: 2, ciLow: 1, ciHigh: 3, coverage: null, suppression: "SMALL_CELL", footnote: "n<10", geoUnit: { id: "STATE:36", code: "36" } },
  ],
});

const PROVENANCE: GeoProvenance = {
  dataset: {
    id: "svi",
    slug: "cdc-svi",
    name: "CDC SVI",
    sourceAgency: "CDC/ATSDR",
    sourceUrl: "https://example.test/svi",
    license: "Public domain",
    isCommunityMirror: false,
    provenanceNote: null,
  },
  metric: {
    id: "svi:rpl",
    code: "rpl_themes",
    label: "SVI percentile",
    unit: null,
    measureType: "COMPOSITE_INDEX",
    higherIsWorse: true,
    interpretation: null,
  },
  release: { id: "svi:2022", releaseLabel: "2022", vintage: "2022", releasedAt: null, frozenAt: null, sourceUrl: null },
  frozenBadge: null,
};

const DRILLDOWN = buildDrilldown({
  state: { usps: "CA", fips: "06", name: "California", bbox: [-124.4, 32.5, -114.1, 42] },
  scale: "COUNTY",
  baseline: "nation",
  provenance: PROVENANCE,
  units: [
    { id: "COUNTY:06001", code: "06001", name: "Alameda", scale: "COUNTY", lat: 37.6, lon: -121.9, bbox: [-122.3, 37.4, -121.4, 37.9] },
    { id: "COUNTY:06003", code: "06003", name: "Alpine", scale: "COUNTY", lat: 38.6, lon: -119.8, bbox: [] },
  ],
  observations: [
    { geoUnitId: "COUNTY:06001", value: 0.8, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null },
    { geoUnitId: "COUNTY:06003", value: 0.42, ciLow: null, ciHigh: null, coverage: null, suppression: "SMALL_CELL", footnote: "n<10" },
  ],
  population: [
    { geoUnitId: "COUNTY:06001", value: 0.8, coverage: null, suppression: "NONE" },
    { geoUnitId: "COUNTY:06003", value: 0.42, coverage: null, suppression: "SMALL_CELL" },
  ],
  policyCodings: [],
});

const BIVARIATE: BivariateResponse = {
  ...buildBivariate({
    metric: { measureType: "COMPOSITE_INDEX", datasetSlug: "cdc-svi", datasetName: "CDC SVI" },
    scale: "STATE",
    baseline: "nation",
    units: [
      {
        geoId: "STATE:06",
        code: "CA",
        name: "California",
        stateFips: "06",
        lat: null,
        lon: null,
        value: 0.2,
        suppression: "NONE",
        footnote: null,
        policyScore: 2,
        policyLabel: "Protective",
      },
      {
        geoId: "STATE:48",
        code: "TX",
        name: "Texas",
        stateFips: "48",
        lat: null,
        lon: null,
        value: 0.9,
        suppression: "NONE",
        footnote: null,
        policyScore: 0,
        policyLabel: "None",
      },
      {
        geoId: "STATE:36",
        code: "NY",
        name: "New York",
        stateFips: "36",
        lat: null,
        lon: null,
        value: 0.5,
        suppression: "SMALL_CELL",
        footnote: "n<10",
        policyScore: 1,
        policyLabel: "Partial",
      },
    ],
  }),
  pillarId: "title_ix",
  domain: "harassment",
  provenance: PROVENANCE,
  state: null,
};

function csvLineFor(csv: string, needle: string): string {
  return csv.trim().split("\r\n").find((line) => line.startsWith(needle)) ?? "";
}

describe("GET /api/geo/export", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUser.mockResolvedValue({ ok: true, user: { id: "u", role: "VIEWER" } });
    getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
    getStateSummary.mockResolvedValue(SUMMARY);
    getDrilldown.mockResolvedValue(DRILLDOWN);
    getBivariate.mockResolvedValue(BIVARIATE);
  });

  it("requires a session", async () => {
    requireUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const res = await GET(req("?format=csv&metric=m1"));
    expect(res.status).toBe(401);
    expect(getStateSummary).not.toHaveBeenCalled();
  });

  it("returns 404 when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    const res = await GET(req("?format=csv&metric=m1"));
    expect(res.status).toBe(404);
    expect(getStateSummary).not.toHaveBeenCalled();
  });

  it("downloads CSV with provenance columns and no suppressed numbers", async () => {
    const res = await GET(req("?format=csv&view=summary&metric=m1&release=r1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="geo-.+\.csv"$/);
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const csv = await res.text();
    const [header] = csv.trim().split("\r\n");
    expect(header.split(",")).toEqual(
      expect.arrayContaining(["geoid", "value", "suppressed", "suppression", "source_agency", "license", "lon", "lat"])
    );
    expect(csv).toContain("ED OCR");
    // NY is suppressed: empty value cell, explicit reason, no 2 anywhere on the row.
    const ny = csvLineFor(csv, "STATE:36");
    expect(ny).toContain("SMALL_CELL");
    expect(ny).toContain("true");
    expect(ny.split(",")[4]).toBe("");
    expect(ny).not.toMatch(/(^|,)2(,|$)/);
    // CA's real value survives.
    expect(csvLineFor(csv, "STATE:06").split(",")[4]).toBe("4");
  });

  it("downloads GeoJSON with provenance metadata and null suppressed values", async () => {
    const res = await GET(req("?format=geojson&view=summary&metric=m1"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/geo+json; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="geo-.+\.geojson"$/);

    const body = JSON.parse(await res.text());
    expect(body.type).toBe("FeatureCollection");
    expect(body.metadata.dataset.sourceAgency).toBe("ED OCR");
    expect(body.metadata.reportedIncidentNotice).toMatch(/reporting infrastructure/);
    expect(body.metadata.suppressionPolicy).toMatch(/never exported/);
    const ny = body.features.find((f: { properties: { code: string } }) => f.properties.code === "NY");
    expect(ny.properties).toMatchObject({ value: null, suppressed: true, suppression: "SMALL_CELL" });
  });

  it("exports drill-down units with point geometry and bbox", async () => {
    const res = await GET(req("?format=geojson&view=drilldown&state=CA&scale=COUNTY&metric=m1"));
    expect(res.status).toBe(200);
    expect(getDrilldown.mock.calls[0][0]).toMatchObject({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "nation",
      nibrsCoverageFloor: 0.8,
    });
    const body = JSON.parse(await res.text());
    const alameda = body.features.find((f: { properties: { code: string } }) => f.properties.code === "06001");
    expect(alameda.geometry).toEqual({ type: "Point", coordinates: [-121.9, 37.6] });
    expect(alameda.bbox).toEqual([-122.3, 37.4, -121.4, 37.9]);
    expect(alameda.properties).toMatchObject({ scale: "COUNTY", state: "CA", baseline: "nation" });
    expect(alameda.properties.source_agency).toBe("CDC/ATSDR");
  });

  it("keeps suppressed drill-down values out of the CSV", async () => {
    const res = await GET(req("?format=csv&view=drilldown&state=CA&scale=COUNTY&metric=m1"));
    const csv = await res.text();
    const alpine = csvLineFor(csv, "COUNTY:06003");
    expect(alpine).toContain("SMALL_CELL");
    expect(alpine).not.toContain("0.42");
    expect(csvLineFor(csv, "COUNTY:06001")).toContain("0.8");
  });

  it("exports the bivariate grid with codes, tertiles and suppression", async () => {
    const res = await GET(req("?format=csv&view=bivariate&metric=m1&domain=harassment"));
    expect(res.status).toBe(200);
    expect(getBivariate.mock.calls[0][0]).toMatchObject({
      pillarId: "title_ix",
      domain: "harassment",
      metricId: "m1",
      baseline: "nation",
      scale: "STATE",
    });
    const csv = await res.text();
    const [header] = csv.trim().split("\r\n");
    expect(header.split(",")).toEqual(
      expect.arrayContaining(["bivariate_code", "policy_class", "percent_rank", "tertile", "suppression"])
    );
    expect(csvLineFor(csv, "STATE:06")).toContain("C1");
    expect(csvLineFor(csv, "STATE:48")).toContain("A3");
    expect(csvLineFor(csv, "STATE:36")).toContain("SMALL_CELL");
    expect(csvLineFor(csv, "STATE:36")).not.toContain("0.5");
  });

  it("refuses a reported-incident bivariate export with 400", async () => {
    getBivariate.mockRejectedValue(
      new BivariateEligibilityError("REPORTED_INCIDENT", BIVARIATE_REPORTED_INCIDENT_REFUSAL)
    );
    const res = await GET(req("?format=csv&view=bivariate&metric=m1&domain=harassment"));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("REPORTED_INCIDENT");
  });

  it("404s an unknown metric", async () => {
    getStateSummary.mockResolvedValue(null);
    getDrilldown.mockResolvedValue(null);
    getBivariate.mockResolvedValue(null);
    expect((await GET(req("?format=csv&metric=nope"))).status).toBe(404);
    expect((await GET(req("?format=csv&view=drilldown&state=CA&metric=nope"))).status).toBe(404);
    expect((await GET(req("?format=csv&view=bivariate&metric=nope&domain=harassment"))).status).toBe(404);
  });

  it.each([
    "?metric=m1",
    "?format=xlsx&metric=m1",
    "?view=bivariate&metric=m1",
    "?format=csv&view=bivariate&metric=m1",
    "?format=csv&view=drilldown&metric=m1",
    "?format=csv&view=drilldown&state=ZZ&scale=COUNTY&metric=m1",
    "?format=csv&view=drilldown&state=CA&scale=BLOCK&metric=m1",
    "?format=csv&metric=bad%20id",
    "?format=csv&view=bivariate&metric=m1&domain=Harassment",
  ])("400s invalid query %s", async (q) => {
    const res = await GET(req(q));
    expect(res.status).toBe(400);
    expect(getStateSummary).not.toHaveBeenCalled();
    expect(getDrilldown).not.toHaveBeenCalled();
    expect(getBivariate).not.toHaveBeenCalled();
  });

  it("sanitises the download filename against header injection", async () => {
    // A hostile metric code straight from the DB must not smuggle CR/LF or
    // quotes into the Content-Disposition header.
    getStateSummary.mockResolvedValue(
      buildStateSummary({
        dataset: {
          id: "ocr",
          name: "Pending Cases",
          sourceAgency: "ED OCR",
          sourceUrl: "https://example.test",
          isCommunityMirror: false,
          provenanceNote: null,
        },
        metric: {
          id: "m1",
          code: 'bad"\r\nSet-Cookie: pwned; x=\0',
          label: "Open cases",
          unit: null,
          measureType: "REPORTED_INCIDENT",
          higherIsWorse: null,
          interpretation: null,
        },
        release: RELEASE,
        observations: [
          { value: 4, ciLow: null, ciHigh: null, coverage: null, suppression: "NONE", footnote: null, geoUnit: { id: "STATE:06", code: "06" } },
        ],
      })
    );
    const res = await GET(req("?format=csv&view=summary&metric=m1"));
    expect(res.status).toBe(200);
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toMatch(/^attachment; filename="[\w.-]+\.csv"$/);
    expect(cd).not.toMatch(/[\r\n]/);
    // Nothing hostile may survive inside the quoted filename itself.
    const filename = cd.match(/filename="(.*)"/)![1];
    expect(filename).toMatch(/^[\w.-]+$/);
  });

  it("exports RFC 7946-valid GeoJSON: [lon, lat] finite points and 4-number bboxes", async () => {
    const res = await GET(req("?format=geojson&view=drilldown&state=CA&scale=COUNTY&metric=m1"));
    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text());
    expect(body.type).toBe("FeatureCollection");
    for (const f of body.features) {
      if (f.geometry === null) continue;
      expect(f.geometry.type).toBe("Point");
      const [lon, lat] = f.geometry.coordinates;
      expect(Number.isFinite(lon)).toBe(true);
      expect(Number.isFinite(lat)).toBe(true);
      // Alameda sits at lon -121.9, lat 37.6: longitude first, latitude second.
      if (f.properties.code === "06001") expect(f.geometry.coordinates).toEqual([-121.9, 37.6]);
      expect(Math.abs(lon)).toBeLessThanOrEqual(180);
      expect(Math.abs(lat)).toBeLessThanOrEqual(90);
      if (f.bbox !== undefined) {
        expect(f.bbox).toHaveLength(4);
        for (const n of f.bbox) expect(Number.isFinite(n)).toBe(true);
        expect(f.bbox[1]).toBeLessThanOrEqual(f.bbox[3]);
      }
    }
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    getStateSummary.mockRejectedValue(new Error("prisma timeout at 192.0.2.1"));
    const res = await GET(req("?format=csv&metric=m1"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Unable to export geographic data" });
    expect(JSON.stringify(body)).not.toMatch(/prisma|192\.0\.2\.1/i);
    spy.mockRestore();
  });
});
