import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse, NextRequest } from "next/server";

const { requireUser, getFeatureConfig, getBivariate, getBivariateOptions } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getFeatureConfig: vi.fn(),
  getBivariate: vi.fn(),
  getBivariateOptions: vi.fn(),
}));

// The route only reads the DB through the two loaders; the pure classification
// helpers stay real so query parsing and refusals are exercised end to end.
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/auth-guards", () => ({ requireUser }));
vi.mock("@/lib/feature-config", () => ({ getFeatureConfig }));
vi.mock("@/lib/geo/bivariate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/geo/bivariate")>();
  return { ...actual, getBivariate, getBivariateOptions };
});

import { BivariateEligibilityError, BIVARIATE_REPORTED_INCIDENT_REFUSAL } from "@/lib/geo/bivariate";
import { GET } from "./route";

function req(query: string) {
  return new NextRequest(`http://localhost/api/geo/bivariate${query}`);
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

describe("GET /api/geo/bivariate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireUser.mockResolvedValue({ ok: true, user: { id: "u", role: "VIEWER" } });
    getFeatureConfig.mockResolvedValue(FEATURE_CONFIG);
  });

  it("requires a session before touching the database", async () => {
    requireUser.mockResolvedValue({
      ok: false,
      response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    });
    const res = await GET(req("?metric=m1&domain=harassment"));
    expect(res.status).toBe(401);
    expect(getBivariate).not.toHaveBeenCalled();
    expect(getBivariateOptions).not.toHaveBeenCalled();
  });

  it("returns 404 when the geo module is disabled", async () => {
    getFeatureConfig.mockResolvedValue({ ...FEATURE_CONFIG, geoEnabled: false });
    const res = await GET(req(""));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Geo overlays are disabled" });
    expect(getBivariateOptions).not.toHaveBeenCalled();
  });

  it("lists eligible metrics and coded domains without a metric", async () => {
    getBivariateOptions.mockResolvedValue({ metrics: [{ metricId: "m1" }], domains: ["harassment"] });
    const res = await GET(req("?pillar=ix"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ metrics: [{ metricId: "m1" }], domains: ["harassment"] });
    expect(getBivariateOptions).toHaveBeenCalledWith("title_ix");
  });

  it("passes a resolved state and the baseline through to the loader", async () => {
    getBivariate.mockResolvedValue({ grid: [], cells: [], points: [] });
    const res = await GET(req("?metric=m1&domain=harassment&state=CA&baseline=state&scale=COUNTY"));
    expect(res.status).toBe(200);
    expect(getBivariate).toHaveBeenCalledWith({
      pillarId: "title_ix",
      domain: "harassment",
      metricId: "m1",
      releaseId: undefined,
      baseline: "state",
      scale: "COUNTY",
      state: { usps: "CA", fips: "06", name: "California" },
    });
  });

  it("defaults to the nationwide baseline and the STATE scale", async () => {
    getBivariate.mockResolvedValue({ grid: [], cells: [], points: [] });
    await GET(req("?metric=m1&domain=harassment"));
    const args = getBivariate.mock.calls[0][0];
    expect(args.baseline).toBe("nation");
    expect(args.scale).toBeUndefined();
    expect(args.state).toBeNull();
  });

  it("refuses reported-incident metrics with 400 and the refusal code", async () => {
    getBivariate.mockRejectedValue(
      new BivariateEligibilityError("REPORTED_INCIDENT", BIVARIATE_REPORTED_INCIDENT_REFUSAL)
    );
    const res = await GET(req("?metric=m1&domain=harassment"));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("REPORTED_INCIDENT");
    expect(body.error).toMatch(/reporting infrastructure/);
  });

  it("404s an unknown metric or release", async () => {
    getBivariate.mockResolvedValue(null);
    expect((await GET(req("?metric=nope&domain=harassment"))).status).toBe(404);
  });

  it.each([
    "?metric=m1",
    "?domain=harassment",
    "?pillar=vii&metric=m1&domain=harassment",
    "?metric=m1&domain=harassment&baseline=weird",
    "?metric=m1&domain=harassment&state=ZZ",
    "?metric=m1&domain=harassment&scale=BLOCK",
    "?metric=bad%20id&domain=harassment",
    "?metric=m1&domain=Harassment",
    "?metric=" + "a".repeat(65) + "&domain=harassment&",
    "?release=r1",
  ])("400s invalid query %s", async (q) => {
    const res = await GET(req(q));
    expect(res.status).toBe(400);
    expect(getBivariate).not.toHaveBeenCalled();
    expect(getBivariateOptions).not.toHaveBeenCalled();
  });

  it("does not leak internal errors", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    getBivariate.mockRejectedValue(new Error("prisma timeout at 192.0.2.1"));
    const res = await GET(req("?metric=m1&domain=harassment"));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "Unable to load bivariate view" });
    expect(JSON.stringify(body)).not.toMatch(/prisma|192\.0\.2\.1/i);
    spy.mockRestore();
  });
});
