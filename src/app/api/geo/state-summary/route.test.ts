import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, NextRequest } from "next/server";

const { requireUser, getStateSummary, listGeoMetricOptions, getFeatureConfig } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getStateSummary: vi.fn(),
  listGeoMetricOptions: vi.fn(),
  getFeatureConfig: vi.fn(),
}));

vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/geo/queries", () => ({ getStateSummary, listGeoMetricOptions }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));

import { GET } from "./route";

function req(query: string) {
  return new NextRequest(`http://localhost/api/geo/state-summary${query}`);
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

describe("GET /api/geo/state-summary", () => {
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
    const res = await GET(req(""));
    expect(res.status).toBe(401);
    expect(listGeoMetricOptions).not.toHaveBeenCalled();
  });

  it("lists metric options without params", async () => {
    listGeoMetricOptions.mockResolvedValue([{ metricId: "m1" }]);
    const res = await GET(req(""));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ metrics: [{ metricId: "m1" }] });
  });

  it("refuses cleanly when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    const res = await GET(req("?metric=m1"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Geo overlays are disabled" });
    expect(getStateSummary).not.toHaveBeenCalled();
    expect(listGeoMetricOptions).not.toHaveBeenCalled();
  });

  it("returns the classified summary for a metric, applying the NIBRS coverage floor", async () => {
    getStateSummary.mockResolvedValue({ metric: { id: "m1" }, rows: [] });
    const res = await GET(req("?metric=m1&release=r1"));
    expect(res.status).toBe(200);
    expect(getStateSummary).toHaveBeenCalledWith({
      metricId: "m1",
      releaseId: "r1",
      nibrsCoverageFloor: 0.8,
    });
  });

  it("404s an unknown metric", async () => {
    getStateSummary.mockResolvedValue(null);
    expect((await GET(req("?metric=nope"))).status).toBe(404);
  });

  it.each([
    "?metric=" + "a".repeat(65),
    "?metric=bad%20id",
    "?metric=%3Cscript%3E",
    "?metric=m1%27OR%271%27%3D%271",
    "?release=r1",
  ])("400s invalid query %s", async (q) => {
    expect((await GET(req(q))).status).toBe(400);
    expect(getStateSummary).not.toHaveBeenCalled();
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    getStateSummary.mockRejectedValue(new Error("prisma timeout at 192.0.2.1"));
    const res = await GET(req("?metric=m1"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Unable to load geographic summary" });
    expect(JSON.stringify(body)).not.toMatch(/prisma|192\.0\.2\.1/i);
    spy.mockRestore();
  });
});
