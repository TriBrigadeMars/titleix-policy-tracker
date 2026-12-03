import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, NextRequest } from "next/server";

const { requireUser, getFeatureConfig, getDrilldown } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getFeatureConfig: vi.fn(),
  getDrilldown: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));
vi.mock("@/lib/geo/bivariate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/geo/bivariate")>();
  return { ...actual, getDrilldown };
});

import { GET } from "./route";

function req(query: string) {
  return new NextRequest(`http://localhost/api/geo/drilldown${query}`);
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

describe("GET /api/geo/drilldown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUser.mockResolvedValue({ ok: true, user: { id: "u", role: "VIEWER" } });
    getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
    getDrilldown.mockResolvedValue({ units: [], policyCodings: [] });
  });

  it("requires a session", async () => {
    requireUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const res = await GET(req("?state=CA&scale=COUNTY"));
    expect(res.status).toBe(401);
    expect(getDrilldown).not.toHaveBeenCalled();
  });

  it("returns 404 when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    const res = await GET(req("?state=CA&scale=COUNTY"));
    expect(res.status).toBe(404);
    expect(getDrilldown).not.toHaveBeenCalled();
  });

  it("resolves the state, defaults the scale and applies the NIBRS coverage floor", async () => {
    const res = await GET(req("?state=06&metric=m1&baseline=nation"));
    expect(res.status).toBe(200);
    expect(getDrilldown).toHaveBeenCalledWith({
      state: { usps: "CA", fips: "06", name: "California" },
      scale: "COUNTY",
      baseline: "nation",
      metricId: "m1",
      releaseId: undefined,
      pillarId: "title_ix",
      domain: undefined,
      nibrsCoverageFloor: 0.8,
    });
  });

  it("returns geometry-only units when no metric is given", async () => {
    const res = await GET(req("?state=CA&scale=TRACT"));
    expect(res.status).toBe(200);
    expect(getDrilldown.mock.calls[0][0]).toMatchObject({ metricId: undefined, scale: "TRACT" });
  });

  it("passes a narrow scale and a within-state baseline through", async () => {
    await GET(req("?state=TX&scale=ZCTA&baseline=state&metric=m1"));
    expect(getDrilldown.mock.calls[0][0]).toMatchObject({ scale: "ZCTA", baseline: "state" });
  });

  it("404s an unknown metric or release", async () => {
    getDrilldown.mockResolvedValue(null);
    expect((await GET(req("?state=CA&metric=nope"))).status).toBe(404);
  });

  it.each([
    "",
    "?scale=COUNTY",
    "?state=CA&scale=BLOCK",
    "?state=ZZ",
    "?state=%3Cscript%3E",
    "?state=CA&scale=COUNTY&release=r1",
    "?state=CA&scale=COUNTY&baseline=bogus",
    "?state=CA&scale=COUNTY&metric=bad%20id",
    "?state=CA&scale=COUNTY&pillar=vii",
    "?state=" + "x".repeat(9),
  ])("400s invalid query %s", async (q) => {
    const res = await GET(req(q));
    expect(res.status).toBe(400);
    expect(getDrilldown).not.toHaveBeenCalled();
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    getDrilldown.mockRejectedValue(new Error("prisma timeout at 192.0.2.1"));
    const res = await GET(req("?state=CA&scale=COUNTY&metric=m1"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Unable to load drill-down" });
    expect(JSON.stringify(body)).not.toMatch(/prisma|192\.0\.2\.1/i);
    spy.mockRestore();
  });
});
