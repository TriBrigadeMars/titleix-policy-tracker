import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, NextRequest } from "next/server";

const { requireUser, getLongitudinalSeries, getFeatureConfig } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getLongitudinalSeries: vi.fn(),
  getFeatureConfig: vi.fn(),
}));

vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/geo/longitudinal", () => ({ getLongitudinalSeries }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));

import { GET } from "./route";

function req(query: string) {
  return new NextRequest(`http://localhost/api/geo/longitudinal${query}`);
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

const OK = "?dataset=yrbs&metric=rate&geoid=STATE:08";

describe("GET /api/geo/longitudinal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUser.mockResolvedValue({ ok: true, user: { id: "u", role: "VIEWER" } });
    getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
  });

  it("requires a session", async () => {
    requireUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await GET(req(OK))).status).toBe(401);
    expect(getLongitudinalSeries).not.toHaveBeenCalled();
  });

  it("refuses cleanly when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    const res = await GET(req(OK));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Geo overlays are disabled" });
    expect(getLongitudinalSeries).not.toHaveBeenCalled();
  });

  it("returns the series and passes the NIBRS floor", async () => {
    const series = { points: [{ value: null, suppression: "SMALL_CELL" }], segments: [] };
    getLongitudinalSeries.mockResolvedValue({ ok: true, series });
    const res = await GET(req(OK));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual(series);
    expect(getLongitudinalSeries).toHaveBeenCalledWith({
      datasetKey: "yrbs",
      metricCode: "rate",
      geoid: "STATE:08",
      nibrsCoverageFloor: 0.8,
    });
  });

  it("trims decoded query values before calling the series loader", async () => {
    getLongitudinalSeries.mockResolvedValue({ ok: true, series: { points: [], segments: [] } });
    const res = await GET(req("?dataset=%20yrbs%20&metric=%20rate%20&geoid=%20STATE%3A08%20"));
    expect(res.status).toBe(200);
    expect(getLongitudinalSeries).toHaveBeenCalledWith({
      datasetKey: "yrbs",
      metricCode: "rate",
      geoid: "STATE:08",
      nibrsCoverageFloor: 0.8,
    });
  });

  it.each([
    ["dataset", "Dataset not found"],
    ["metric", "Metric not found"],
    ["geo", "Geography not found"],
  ] as const)("404s an unknown %s", async (reason, error) => {
    getLongitudinalSeries.mockResolvedValue({ ok: false, reason });
    const res = await GET(req(OK));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error });
  });

  it.each([
    "",
    "?dataset=yrbs&metric=rate",
    "?dataset=yrbs&geoid=STATE:08",
    "?metric=rate&geoid=STATE:08",
    "?dataset=&metric=rate&geoid=STATE:08",
    "?dataset=%20&metric=rate&geoid=STATE:08",
    "?dataset=" + "a".repeat(65) + "&metric=rate&geoid=STATE:08",
    "?dataset=bad%20id&metric=rate&geoid=STATE:08",
    "?dataset=yrbs&metric=%3Cscript%3E&geoid=STATE:08",
    "?dataset=yrbs&metric=rate&geoid=STATE:08%27OR%271%27%3D%271",
    "?dataset=yrbs&metric=rate&geoid=..%2F..%2Fetc",
  ])("400s invalid query %s", async (q) => {
    expect((await GET(req(q))).status).toBe(400);
    expect(getLongitudinalSeries).not.toHaveBeenCalled();
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    getLongitudinalSeries.mockRejectedValue(new Error("prisma timeout at 192.0.2.1"));
    const res = await GET(req(OK));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Unable to load longitudinal series" });
    expect(JSON.stringify(body)).not.toMatch(/prisma|192\.0\.2\.1/i);
    spy.mockRestore();
  });
});
