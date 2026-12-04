// All fixture values below are SYNTHETIC test data, not real statistics.
import { describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { applyObservationGuardrails, assertObservationInvariant } from "../ethics";
import { loadGeoManifest } from "../manifest";
import { GEO_SCALES, type GeoAdapterPayload, type GeoObservationInput } from "../types";
import {
  COUNTRY_COUNT,
  CountryPrevalenceCollector,
  GeoScaleIsolationError,
  UN_SDG_521_MANIFEST,
  UN_SDG_ALLOWED_HOSTS,
  US_SUBNATIONAL_SCALES,
  assertCanJoinGeoScales,
  assertCountryManifest,
  assertCountryScaleOnly,
  canJoinGeoScales,
  canJoinGeoUnitIds,
  countryByM49,
  countryByName,
  GLOBAL_HARD_MAX_PAGES,
  createUnSdg521Adapter,
  globalRowsFromText,
  lookupCountry,
  parseJsonSafely,
  parsePercent,
  parsePrevalence,
  parseUnSdgRows,
  resolveAllowlistedHttpsUrl,
  resolveMaxPages,
  safeNestedRows,
  scaleOfGeoUnitId,
  unSdgPageUrl,
} from "./un-sdg-521";
import {
  WHO_VAW_ALLOWED_HOSTS,
  WHO_VAW_MANIFEST,
  createWhoVawAdapter,
  parseWhoVawRows,
  resolveWhoGhoNextLink,
  whoGhoIndicatorUrl,
} from "./who-vaw";
import { DHS_ALLOWED_HOSTS, DHS_PROGRAM_MANIFEST, createDhsProgramAdapter, dhsPageUrl, parseDhsRows } from "./dhs-program";

const SLUGS = ["un-sdg-521", "who-vaw", "dhs-program"] as const;

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const o = p.observations.find((x) => x.metricCode === metricCode && x.geoUnitId === geoUnitId);
  if (!o) throw new Error(`no observation ${metricCode}@${geoUnitId}`);
  return o;
}

function expectGuardrailsHold(p: GeoAdapterPayload): void {
  for (const o of p.observations) {
    const { observation } = applyObservationGuardrails(o);
    expect(() => assertObservationInvariant(observation)).not.toThrow();
    expect(observation.value).toBe(o.value);
    if (o.suppression && o.suppression !== "NONE") {
      expect(o.value).toBeNull();
      expect(o.ciLow ?? null).toBeNull();
      expect(o.ciHigh ?? null).toBeNull();
    }
    if (o.value !== null) {
      expect(o.value).toBeGreaterThanOrEqual(0);
      expect(o.value).toBeLessThanOrEqual(100);
    }
    if (o.ciLow != null && o.ciHigh != null && o.value !== null) {
      expect(o.ciLow).toBeLessThanOrEqual(o.value);
      expect(o.value).toBeLessThanOrEqual(o.ciHigh);
    }
  }
  expect(() => assertCountryScaleOnly(p, "test")).not.toThrow();
  for (const u of p.units) {
    expect(u.scale).toBe("COUNTRY");
    expect(u.id).toMatch(/^ISO3:[A-Z]{3}$/);
    expect(u.stateCode ?? null).toBeNull();
    expect(u.parentId ?? null).toBeNull();
  }
}

const ctx = (manifest: never) => ({ manifest });

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

describe("Phase 5 global manifests", () => {
  it("load with matching slugs, COUNTRY scale and the Title IX pillar", () => {
    for (const slug of SLUGS) {
      const m = loadGeoManifest(slug);
      expect(m.slug).toBe(slug);
      expect(m.defaultScale).toBe("COUNTRY");
      expect(m.pillars).toEqual(["title_ix"]);
      expect(m.sourceUrl.startsWith("https://")).toBe(true);
      expect(m.metrics.filter((x) => x.isDefault)).toHaveLength(1);
      expect(() => assertCountryManifest(m)).not.toThrow();
    }
  });

  it("types every metric as directional survey prevalence in percent", () => {
    for (const m of [UN_SDG_521_MANIFEST, WHO_VAW_MANIFEST, DHS_PROGRAM_MANIFEST]) {
      for (const metric of m.metrics) {
        expect(metric.measureType).toBe("SURVEY_PREVALENCE");
        expect(metric.higherIsWorse).toBe(true);
        expect(metric.unit).toBe("percent");
      }
    }
    expect(DHS_PROGRAM_MANIFEST.metrics.map((m) => m.sourceColumn).sort()).toEqual([
      "DV_EXPV_W_12M",
      "DV_EXPV_W_EVR",
      "DV_EXSV_W_EVR",
    ]);
  });

  it("assertCountryManifest rejects a non-COUNTRY manifest", () => {
    expect(() => assertCountryManifest({ ...UN_SDG_521_MANIFEST, defaultScale: "STATE" })).toThrow(GeoScaleIsolationError);
  });
});

// ---------------------------------------------------------------------------
// Scale isolation
// ---------------------------------------------------------------------------

describe("COUNTRY scale isolation", () => {
  it("never joins COUNTRY with any US sub-national scale", () => {
    expect(US_SUBNATIONAL_SCALES).not.toContain("COUNTRY");
    expect(US_SUBNATIONAL_SCALES.length).toBe(GEO_SCALES.length - 1);
    for (const s of US_SUBNATIONAL_SCALES) {
      expect(canJoinGeoScales("COUNTRY", s)).toBe(false);
      expect(canJoinGeoScales(s, "COUNTRY")).toBe(false);
      expect(() => assertCanJoinGeoScales("COUNTRY", s)).toThrow(GeoScaleIsolationError);
    }
    expect(canJoinGeoScales("COUNTRY", "COUNTRY")).toBe(true);
    expect(canJoinGeoScales("STATE", "COUNTY")).toBe(true);
  });

  it("does not let case, whitespace or unknown tokens bypass COUNTRY isolation", () => {
    for (const countryish of ["country", "Country", "COUNTRY ", " country"]) {
      expect(canJoinGeoScales(countryish, "STATE")).toBe(false);
      expect(canJoinGeoScales("STATE", countryish)).toBe(false);
      expect(() => assertCanJoinGeoScales(countryish, "COUNTY")).toThrow(GeoScaleIsolationError);
    }
    expect(canJoinGeoScales("country", "COUNTRY")).toBe(true);
    expect(canJoinGeoScales("GALAXY", "STATE")).toBe(false);
    expect(canJoinGeoScales("STATE", "")).toBe(false);
  });

  it("guards ids too", () => {
    expect(scaleOfGeoUnitId("ISO3:USA")).toBe("COUNTRY");
    expect(scaleOfGeoUnitId("US")).toBe("COUNTRY");
    expect(scaleOfGeoUnitId("STATE:06")).toBe("STATE");
    expect(scaleOfGeoUnitId("CAMPUS:110635")).toBe("CAMPUS");
    expect(scaleOfGeoUnitId("bogus")).toBeNull();
    expect(canJoinGeoUnitIds("ISO3:USA", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("ISO3:USA", "COUNTY:06037")).toBe(false);
    expect(canJoinGeoUnitIds("ISO3:USA", "TRACT:06037101100")).toBe(false);
    expect(canJoinGeoUnitIds("ISO3:USA", "ISO3:GBR")).toBe(true);
    expect(canJoinGeoUnitIds("ISO3:USA", "bogus")).toBe(false);
    // Case tricks / invalid prefixes: not COUNTRY, and they never join a sub-national unit.
    expect(scaleOfGeoUnitId("iso3:USA")).toBeNull();
    expect(scaleOfGeoUnitId("ISO3:usa")).toBeNull();
    expect(scaleOfGeoUnitId("us")).toBeNull();
    expect(scaleOfGeoUnitId("COUNTRY:USA")).toBeNull();
    expect(scaleOfGeoUnitId("FOO:USA")).toBeNull();
    expect(canJoinGeoUnitIds("iso3:USA", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("ISO3:usa", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("us", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("COUNTRY:USA", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("FOO:USA", "ISO3:USA")).toBe(false);
    // Legacy US national unit is COUNTRY-scale but must not join a US state.
    expect(canJoinGeoUnitIds("US", "ISO3:USA")).toBe(true);
    expect(canJoinGeoUnitIds("US", "STATE:06")).toBe(false);
    expect(canJoinGeoUnitIds("ISO3:USA", "US")).toBe(true);
  });

  it("assertCountryScaleOnly refuses sub-national units, non-ISO ids, parents, stray observations and crosswalks", () => {
    const ok: GeoAdapterPayload = {
      units: [{ id: "ISO3:KEN", scale: "COUNTRY", code: "KEN", name: "Kenya" }],
      observations: [{ metricCode: "m", geoUnitId: "ISO3:KEN", value: 1 }],
    };
    expect(() => assertCountryScaleOnly(ok, "t")).not.toThrow();
    const bad: GeoAdapterPayload[] = [
      { ...ok, units: [...ok.units, { id: "STATE:06", scale: "STATE", code: "06", name: "California" }] },
      { ...ok, units: [{ id: "US", scale: "COUNTRY", code: "US", name: "United States" }] },
      { ...ok, units: [{ id: "ISO3:ZZZ", scale: "COUNTRY", code: "ZZZ", name: "Nowhere" }] },
      { ...ok, units: [{ ...ok.units[0], parentId: "STATE:06" }] },
      { ...ok, units: [{ ...ok.units[0], stateCode: "06" }] },
      { ...ok, observations: [{ metricCode: "m", geoUnitId: "STATE:06", value: 1 }] },
      { ...ok, crosswalks: [{ fromGeoUnitId: "ISO3:KEN", toGeoUnitId: "STATE:06", relationship: "x" }] },
    ];
    for (const p of bad) expect(() => assertCountryScaleOnly(p, "t")).toThrow(GeoScaleIsolationError);
  });
});

// ---------------------------------------------------------------------------
// Countries and strict values
// ---------------------------------------------------------------------------

describe("country lookup", () => {
  it("resolves ISO3, M49 and names, and skips regions", () => {
    expect(COUNTRY_COUNT).toBeGreaterThan(240);
    expect(lookupCountry("usa")?.iso3).toBe("USA");
    expect(countryByM49("4")?.iso3).toBe("AFG");
    expect(countryByM49("004")?.iso3).toBe("AFG");
    expect(countryByM49("826")?.iso3).toBe("GBR");
    expect(countryByM49("1")).toBeNull(); // World
    expect(countryByM49("419")).toBeNull(); // Latin America and the Caribbean
    expect(countryByName("Bolivia")?.iso3).toBe("BOL");
    expect(countryByName("Congo Democratic Republic")?.iso3).toBe("COD");
    expect(countryByName("Côte d'Ivoire")?.iso3).toBe("CIV");
    expect(countryByName("Cote d'Ivoire")?.iso3).toBe("CIV");
    expect(countryByName("Kyrgyz Republic")?.iso3).toBe("KGZ");
    expect(countryByName("The Gambia")?.iso3).toBe("GMB");
    expect(countryByName("Atlantis")).toBeNull();
    expect(countryByName("__proto__")).toBeNull();
  });
});

describe("strict percentages and intervals", () => {
  it("accepts 0–100 and refuses everything else without ever returning 0", () => {
    expect(parsePercent("12.5")).toMatchObject({ value: 12.5, suppression: "NONE" });
    expect(parsePercent("0")).toMatchObject({ value: 0, suppression: "NONE" });
    expect(parsePercent("100%")).toMatchObject({ value: 100, suppression: "NONE" });
    for (const raw of ["100.1", "-3", "-0.1", "1e2", "1E2", "+1e2", "abc", "<5", "NaN", "Infinity", "-Infinity"]) {
      expect(parsePercent(raw), raw).toMatchObject({ value: null, malformed: true });
    }
    expect(parsePercent("")).toMatchObject({ value: null, suppression: "NOT_REPORTED", malformed: false });
    expect(parsePercent("*")).toMatchObject({ value: null, suppression: "SUPPRESSED" });
  });

  it("enforces ciLow <= value <= ciHigh", () => {
    expect(parsePrevalence({ value: "20", ciLow: "15", ciHigh: "25" })).toMatchObject({ value: 20, ciLow: 15, ciHigh: 25 });
    expect(parsePrevalence({ value: "20", ciLow: "21", ciHigh: "25" })).toMatchObject({ value: null, malformed: true });
    expect(parsePrevalence({ value: "20", ciLow: "15", ciHigh: "19" })).toMatchObject({ value: null, malformed: true });
    expect(parsePrevalence({ value: "20", ciLow: "15", ciHigh: "101" })).toMatchObject({ value: null, malformed: true });
    expect(parsePrevalence({ value: "20", ciLow: "x", ciHigh: "25" })).toMatchObject({ value: null, malformed: true });
    expect(parsePrevalence({ value: "20", ciLow: "15" })).toMatchObject({ value: 20, ciLow: null, ciHigh: null });
    expect(parsePrevalence({ value: "", ciLow: "15", ciHigh: "25" })).toMatchObject({ value: null, ciLow: null, ciHigh: null });
  });

  it("keeps each country's latest year unless one is pinned", () => {
    const kenya = countryByName("Kenya")!;
    const c = new CountryPrevalenceCollector("t");
    c.add({ country: kenya, metricCode: "m", year: 2014, cells: { value: "40" } });
    c.add({ country: kenya, metricCode: "m", year: 2022, cells: { value: "30" } });
    c.add({ country: kenya, metricCode: "m", year: 2018, cells: { value: "35" } });
    c.add({ country: kenya, metricCode: "m", year: 2022, cells: { value: "99" } });
    const p = c.toPayload();
    expect(p.observations).toHaveLength(1);
    expect(p.observations[0]).toMatchObject({ value: 30, periodStart: 2022, periodEnd: 2022 });
    expect(p.dropped).toBe(1);

    const pinned = new CountryPrevalenceCollector("t", 2014);
    pinned.add({ country: kenya, metricCode: "m", year: 2014, cells: { value: "40" } });
    pinned.add({ country: kenya, metricCode: "m", year: 2022, cells: { value: "30" } });
    expect(pinned.toPayload().observations[0].value).toBe(40);
  });

  it("falls back to an earlier reported value when a later row is NULL", () => {
    const kenya = countryByName("Kenya")!;
    const rows = [
      { country: kenya, metricCode: "m", year: 2014, cells: { value: "40" } },
      { country: kenya, metricCode: "m", year: 2022, cells: { value: "*" } },
    ];
    for (const ordered of [rows, [...rows].reverse()]) {
      const c = new CountryPrevalenceCollector("t");
      for (const row of ordered) c.add(row);
      expect(c.toPayload().observations[0]).toMatchObject({ value: 40, periodStart: 2014 });
    }

    const noValues = new CountryPrevalenceCollector("t");
    noValues.add({ country: kenya, metricCode: "m", year: 2022, cells: { value: "" } });
    noValues.add({ country: kenya, metricCode: "m", year: 2014, cells: { value: "*" } });
    expect(noValues.toPayload().observations[0]).toMatchObject({ value: null, periodStart: 2022 });
  });
});

describe("prototype-pollution safety", () => {
  it("refuses forbidden keys at any depth and never touches Object.prototype", () => {
    expect(() => safeNestedRows([JSON.parse('{"__proto__": {"polluted": "1"}}')], "t")).toThrow(/forbidden/);
    expect(() => safeNestedRows([{ dimensions: JSON.parse('{"constructor": "x"}') }], "t")).toThrow(/forbidden/);
    expect(() => globalRowsFromText('{"data": [{"a": {"__proto__": {"x": 1}}}]}', "t", ["data"])).toThrow(/forbidden/);
    expect(() => globalRowsFromText('{"__proto__": [], "data": []}', "t", ["data"])).toThrow(/forbidden/);
    expect(() => globalRowsFromText("prototype,value\nx,1", "t", ["data"])).toThrow(/forbidden/);
    expect(() => safeNestedRows([{ Constructor: "x" }], "t")).toThrow(/forbidden/);
    expect(() => parseJsonSafely('{"data": [{"__PROTO__": 1}]}', "t")).toThrow(/forbidden/);
    let deep: unknown = JSON.parse('{"__proto__": {"polluted": 1}}');
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    expect(() => parseJsonSafely(JSON.stringify(deep), "t")).toThrow(/nesting depth|forbidden/);
    let tooDeep: unknown = { a: 1 };
    for (let i = 0; i < 12; i++) tooDeep = { nested: tooDeep };
    expect(() => parseJsonSafely(JSON.stringify(tooDeep), "t")).toThrow(/nesting depth/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("flattens nested dimensions into dotted keys", () => {
    const [row] = safeNestedRows([{ series: "S", dimensions: { Age: "15+" }, footnotes: ["a", "b"] }], "t");
    expect(row.get("dimensions.age")).toBe("15+");
    expect(row.get("footnotes")).toBe("a; b");
  });
});

// ---------------------------------------------------------------------------
// UN SDG 5.2.1
// ---------------------------------------------------------------------------

const SDG_ROWS = [
  { series: "VC_VAW_MARR", geoAreaCode: "404", geoAreaName: "Kenya", timePeriodStart: 2014, value: "25.1", lowerBound: "22", upperBound: "28", dimensions: { Age: "15+" } },
  { series: "VC_VAW_MARR", geoAreaCode: "404", geoAreaName: "Kenya", timePeriodStart: 2022, value: "20.4", dimensions: { Age: "15+" } },
  { series: "VC_VAW_MARR", geoAreaCode: "404", geoAreaName: "Kenya", timePeriodStart: 2022, value: "33", dimensions: { Age: "15-49" } },
  { series: "VC_VAW_MARR", geoAreaCode: "826", geoAreaName: "United Kingdom", timePeriodStart: 2018, value: "4", dimensions: { Age: "15+" } },
  { series: "VC_VAW_MARR", geoAreaCode: "840", geoAreaName: "United States", timePeriodStart: 2018, value: "", dimensions: { Age: "15+" } },
  { series: "VC_VAW_MARR", geoAreaCode: "50", geoAreaName: "Bangladesh", timePeriodStart: 2015, value: "140", dimensions: { Age: "15+" } },
  { series: "VC_VAW_MARR", geoAreaCode: "1", geoAreaName: "World", timePeriodStart: 2018, value: "13", dimensions: { Age: "15+" } },
  { series: "VC_VAW_OTHER", geoAreaCode: "404", geoAreaName: "Kenya", timePeriodStart: 2022, value: "50", dimensions: { Age: "15+" } },
];

describe("UN SDG 5.2.1", () => {
  it("maps M49 to ISO3 COUNTRY units, filters age, keeps latest year and nulls bad cells", () => {
    const p = parseUnSdgRows(safeNestedRows(SDG_ROWS, "t"));
    expectGuardrailsHold(p);
    expect(p.units.map((u) => u.id).sort()).toEqual(["ISO3:BGD", "ISO3:GBR", "ISO3:KEN", "ISO3:USA"]);
    expect(obs(p, "sdg521_ipv_past12m", "ISO3:KEN")).toMatchObject({ value: 20.4, periodStart: 2022 });
    expect(obs(p, "sdg521_ipv_past12m", "ISO3:GBR").value).toBe(4);
    expect(obs(p, "sdg521_ipv_past12m", "ISO3:USA")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "sdg521_ipv_past12m", "ISO3:BGD")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.observations.some((o) => o.geoUnitId.startsWith("STATE:") || o.geoUnitId === "US")).toBe(false);
    expect(p.warnings?.some((w) => /aggregate/.test(w))).toBe(true);
    expect(p.warnings?.some((w) => /malformed/.test(w))).toBe(true);
    expect(p.release).toMatchObject({ label: "2015-2022", vintage: "2022" });
  });

  it("never resolves an unknown numeric M49 aggregate through a country name", () => {
    const rows = safeNestedRows([
      { series: "VC_VAW_MARR", geoAreaCode: "999", geoAreaName: "Kenya", timePeriodStart: 2024, value: "99", dimensions: { Age: "15+" } },
    ], "t");
    const p = parseUnSdgRows(rows);
    expect(p.observations).toHaveLength(0);
    expect(p.units).toHaveLength(0);
    expect(p.warnings?.some((w) => /aggregate/.test(w))).toBe(true);
  });

  it("can disable the age filter and override the series code", () => {
    const rows = safeNestedRows([{ series: "X_SERIES", geoAreaCode: "404", timePeriodStart: 2020, value: "9" }], "t");
    const p = parseUnSdgRows(rows, { seriesMap: { sdg521_ipv_past12m: "X_SERIES" }, age: null });
    expect(p.observations[0]).toMatchObject({ geoUnitId: "ISO3:KEN", value: 9 });
    expect(() => parseUnSdgRows(rows, { seriesMap: { nope: "X" } })).toThrow(/Unknown/);
  });

  it("reads a wrapped JSON fixture", async () => {
    const text = JSON.stringify({ totalPages: 1, data: SDG_ROWS });
    const p = await createUnSdg521Adapter({ source: { kind: "text", text } }).load(ctx(UN_SDG_521_MANIFEST as never));
    expect(p.observations).toHaveLength(4);
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("pages the live API through safeFetch on the allowlist only", async () => {
    const base = "https://unstats.un.org/sdgapi/v1/sdg/Indicator/Data";
    const t = routeTransport({
      [unSdgPageUrl(base, 1, 2)]: { body: JSON.stringify({ totalPages: 2, data: SDG_ROWS.slice(0, 2) }) },
      [unSdgPageUrl(base, 2, 2)]: { body: JSON.stringify({ totalPages: 2, data: SDG_ROWS.slice(3, 4) }) },
    });
    const a = createUnSdg521Adapter({ source: { kind: "api", pageSize: 2, fetchOptions: { lookup: publicLookup, transport: t } } });
    const p = await a.load(ctx(UN_SDG_521_MANIFEST as never));
    expect(t.requests).toHaveLength(2);
    expect(t.requests[0].url.searchParams.get("indicator")).toBe("5.2.1");
    expect(p.units.map((u) => u.id).sort()).toEqual(["ISO3:GBR", "ISO3:KEN"]);
    expectGuardrailsHold(p);
  });

  it("caps paging", async () => {
    const base = "https://unstats.un.org/sdgapi/v1/sdg/Indicator/Data";
    const routes: Record<string, { body: string }> = {};
    for (let i = 1; i <= 3; i++) routes[unSdgPageUrl(base, i, 1)] = { body: JSON.stringify({ totalPages: 99, data: [SDG_ROWS[i]] }) };
    const t = routeTransport(routes);
    const p = await createUnSdg521Adapter({
      source: { kind: "api", pageSize: 1, maxPages: 3, fetchOptions: { lookup: publicLookup, transport: t } },
    }).load(ctx(UN_SDG_521_MANIFEST as never));
    expect(t.requests).toHaveLength(3);
    expect(p.warnings?.some((w) => /page cap/.test(w))).toBe(true);
  });

  it("refuses off-allowlist hosts and redirects", async () => {
    expect(UN_SDG_ALLOWED_HOSTS).toEqual(["unstats.un.org"]);
    const t = routeTransport({});
    await expect(
      createUnSdg521Adapter({ source: { kind: "api", url: "https://evil.example/sdg", fetchOptions: { lookup: publicLookup, transport: t } } }).load(ctx(UN_SDG_521_MANIFEST as never))
    ).rejects.toThrow(/allowlist/);
    expect(t.requests).toHaveLength(0);

    const base = "https://unstats.un.org/sdgapi/v1/sdg/Indicator/Data";
    const redirect = Object.assign(
      async (req: { url: URL }) => {
        redirect.requests.push(req);
        const { Readable } = await import("node:stream");
        return { status: 302, headers: { location: "https://unstats.un.org/elsewhere" }, body: Readable.from([]) };
      },
      { requests: [] as unknown[] }
    );
    await expect(
      createUnSdg521Adapter({
        source: { kind: "api", url: base, fetchOptions: { lookup: publicLookup, transport: redirect as never, maxRedirects: 5 } },
      }).load(ctx(UN_SDG_521_MANIFEST as never))
    ).rejects.toMatchObject({ code: "TOO_MANY_REDIRECTS" });
    expect(redirect.requests).toHaveLength(1);
  });

  it("refuses userinfo, non-443 ports and lookalike hosts on the allowlist helper", () => {
    const hosts = UN_SDG_ALLOWED_HOSTS;
    expect(() => resolveAllowlistedHttpsUrl("https://user:pass@unstats.un.org/sdg", hosts, "UN SDG")).toThrow(/allowlist/);
    expect(() => resolveAllowlistedHttpsUrl("https://unstats.un.org:8443/sdg", hosts, "UN SDG")).toThrow(/allowlist/);
    expect(() => resolveAllowlistedHttpsUrl("https://unstats.un.org.evil.example/sdg", hosts, "UN SDG")).toThrow(/allowlist/);
    expect(() => resolveAllowlistedHttpsUrl("http://unstats.un.org/sdg", hosts, "UN SDG")).toThrow(/allowlist/);
    expect(resolveMaxPages(999)).toBe(GLOBAL_HARD_MAX_PAGES);
    expect(resolveMaxPages(0)).toBe(20);
    expect(resolveMaxPages(-1)).toBe(20);
    expect(resolveMaxPages(Number.NaN)).toBe(20);
    expect(resolveMaxPages(Number.POSITIVE_INFINITY)).toBe(20);
    expect(resolveMaxPages(0.5)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// WHO / UN Women VAW
// ---------------------------------------------------------------------------

const WHO_ROWS = [
  { IndicatorCode: "GHO_IPV_LIFE", SpatialDimType: "COUNTRY", SpatialDim: "KEN", TimeDim: 2018, NumericValue: 38, Low: 31, High: 45 },
  { IndicatorCode: "GHO_IPV_12M", SpatialDimType: "COUNTRY", SpatialDim: "KEN", TimeDim: 2018, NumericValue: 23, Low: 25, High: 30 },
  { IndicatorCode: "GHO_IPV_LIFE", SpatialDimType: "COUNTRY", SpatialDim: "GBR", TimeDim: 2018, NumericValue: 22, Low: 17, High: 27 },
  { IndicatorCode: "GHO_NPS_LIFE", SpatialDimType: "COUNTRY", SpatialDim: "USA", TimeDim: 2018, NumericValue: 15, Low: 10, High: 20 },
  { IndicatorCode: "GHO_IPV_LIFE", SpatialDimType: "REGION", SpatialDim: "AFR", TimeDim: 2018, NumericValue: 33, Low: 30, High: 36 },
  // A regional row must be skipped even if its other fields look like a country.
  { IndicatorCode: "GHO_IPV_LIFE", SpatialDimType: "REGION", SpatialDim: "KEN", Country: "Kenya", TimeDim: 2024, NumericValue: 99 },
  { IndicatorCode: "GHO_IPV_LIFE", SpatialDimType: "COUNTRY", SpatialDim: "XXX", TimeDim: 2018, NumericValue: 10 },
];
const WHO_CODES = { vaw_ipv_lifetime: "GHO_IPV_LIFE", vaw_ipv_past12m: "GHO_IPV_12M", vaw_nps_lifetime: "GHO_NPS_LIFE" };

describe("WHO / UN Women VAW", () => {
  it("maps GHO rows to ISO3 COUNTRY units with ordered intervals", () => {
    const p = parseWhoVawRows(safeNestedRows(WHO_ROWS, "t"), { indicatorCodes: WHO_CODES });
    expectGuardrailsHold(p);
    expect(obs(p, "vaw_ipv_lifetime", "ISO3:KEN")).toMatchObject({ value: 38, ciLow: 31, ciHigh: 45, suppression: "NONE" });
    // Interval 25–30 does not contain 23: malformed, stored as NULL.
    expect(obs(p, "vaw_ipv_past12m", "ISO3:KEN")).toMatchObject({ value: null, ciLow: null, ciHigh: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "vaw_nps_lifetime", "ISO3:USA").value).toBe(15);
    expect(p.units.some((u) => u.code === "AFR")).toBe(false);
    expect(p.warnings?.some((w) => /XXX/.test(w))).toBe(true);
    expect(p.dropped).toBe(1);
  });

  it("accepts fixtures keyed by metric code and refuses unknown/invalid codes", () => {
    const rows = safeNestedRows([{ IndicatorCode: "vaw_ipv_lifetime", SpatialDim: "GBR", TimeDim: 2018, NumericValue: "22" }], "t");
    expect(parseWhoVawRows(rows).observations[0]).toMatchObject({ geoUnitId: "ISO3:GBR", value: 22 });
    expect(() => parseWhoVawRows(rows, { indicatorCodes: { nope: "X" } })).toThrow(/Unknown/);
    expect(() => parseWhoVawRows(rows, { indicatorCodes: { vaw_ipv_lifetime: "../etc" } })).toThrow();
    expect(() => whoGhoIndicatorUrl("a/b")).toThrow();
  });

  it("requires indicatorCodes for live GHO runs", async () => {
    await expect(createWhoVawAdapter({ source: { kind: "gho" } }).load(ctx(WHO_VAW_MANIFEST as never))).rejects.toThrow(/indicatorCodes/);
  });

  it("fetches GHO indicators and follows on-host nextLinks only", async () => {
    const life = whoGhoIndicatorUrl("GHO_IPV_LIFE");
    const lifeNext = "https://ghoapi.azureedge.net/api/GHO_IPV_LIFE?$skip=1";
    const t = routeTransport({
      [life]: { body: JSON.stringify({ value: [WHO_ROWS[0]], "@odata.nextLink": lifeNext }) },
      [new URL(lifeNext).href]: { body: JSON.stringify({ value: [WHO_ROWS[2]] }) },
    });
    const p = await createWhoVawAdapter({
      indicatorCodes: { vaw_ipv_lifetime: "GHO_IPV_LIFE" },
      source: { kind: "gho", fetchOptions: { lookup: publicLookup, transport: t } },
    }).load(ctx(WHO_VAW_MANIFEST as never));
    expect(t.requests).toHaveLength(2);
    expect(p.units.map((u) => u.id).sort()).toEqual(["ISO3:GBR", "ISO3:KEN"]);
    expectGuardrailsHold(p);

    const evil = routeTransport({
      [life]: { body: JSON.stringify({ value: [WHO_ROWS[0]], "@odata.nextLink": "https://evil.example/x" }) },
    });
    await expect(
      createWhoVawAdapter({
        indicatorCodes: { vaw_ipv_lifetime: "GHO_IPV_LIFE" },
        source: { kind: "gho", fetchOptions: { lookup: publicLookup, transport: evil } },
      }).load(ctx(WHO_VAW_MANIFEST as never))
    ).rejects.toThrow(/allowlist/);
    expect(evil.requests).toHaveLength(1);
  });

  it("resolves relative nextLinks and refuses userinfo, ports and off-host nextLinks", async () => {
    const life = whoGhoIndicatorUrl("GHO_IPV_LIFE");
    expect(resolveWhoGhoNextLink("/api/GHO_IPV_LIFE?$skip=1", life)).toBe("https://ghoapi.azureedge.net/api/GHO_IPV_LIFE?$skip=1");
    expect(() => resolveWhoGhoNextLink("https://user:pass@ghoapi.azureedge.net/api/x", life)).toThrow(/allowlist/);
    expect(() => resolveWhoGhoNextLink("https://ghoapi.azureedge.net:444/api/x", life)).toThrow(/allowlist/);
    expect(() => resolveWhoGhoNextLink("//evil.example/x", life)).toThrow(/allowlist/);
    expect(() => resolveWhoGhoNextLink("https://ghoapi.azureedge.net.evil.example/x", life)).toThrow(/allowlist/);

    const relative = "/api/GHO_IPV_LIFE?$skip=1";
    const t = routeTransport({
      [life]: { body: JSON.stringify({ value: [WHO_ROWS[0]], "@odata.nextLink": relative }) },
      ["https://ghoapi.azureedge.net/api/GHO_IPV_LIFE?$skip=1"]: { body: JSON.stringify({ value: [WHO_ROWS[2]] }) },
    });
    const p = await createWhoVawAdapter({
      indicatorCodes: { vaw_ipv_lifetime: "GHO_IPV_LIFE" },
      source: { kind: "gho", fetchOptions: { lookup: publicLookup, transport: t } },
    }).load(ctx(WHO_VAW_MANIFEST as never));
    expect(t.requests).toHaveLength(2);
    expect(p.units.map((u) => u.id).sort()).toEqual(["ISO3:GBR", "ISO3:KEN"]);
  });

  it("stops GHO paging on a repeated nextLink and at the page cap", async () => {
    const life = whoGhoIndicatorUrl("GHO_IPV_LIFE");
    const loop = routeTransport({
      [life]: { body: JSON.stringify({ value: [WHO_ROWS[0]], "@odata.nextLink": life }) },
    });
    const looped = await createWhoVawAdapter({
      indicatorCodes: { vaw_ipv_lifetime: "GHO_IPV_LIFE" },
      source: { kind: "gho", maxPages: 10, fetchOptions: { lookup: publicLookup, transport: loop } },
    }).load(ctx(WHO_VAW_MANIFEST as never));
    expect(loop.requests).toHaveLength(1);
    expect(looped.warnings?.some((w) => /repeated nextLink/.test(w))).toBe(true);

    const skip = "https://ghoapi.azureedge.net/api/GHO_IPV_LIFE?$skip=1";
    const capped = routeTransport({
      [life]: { body: JSON.stringify({ value: [WHO_ROWS[0]], "@odata.nextLink": skip }) },
      [skip]: { body: JSON.stringify({ value: [WHO_ROWS[2]], "@odata.nextLink": skip }) },
    });
    const p = await createWhoVawAdapter({
      indicatorCodes: { vaw_ipv_lifetime: "GHO_IPV_LIFE" },
      source: { kind: "gho", maxPages: 2, fetchOptions: { lookup: publicLookup, transport: capped } },
    }).load(ctx(WHO_VAW_MANIFEST as never));
    expect(capped.requests).toHaveLength(2);
    expect(p.warnings?.some((w) => /page cap|repeated nextLink/.test(w))).toBe(true);
  });

  it("allows only WHO hosts for downloads", async () => {
    expect([...WHO_VAW_ALLOWED_HOSTS].sort()).toEqual(["data.who.int", "ghoapi.azureedge.net", "www.who.int"]);
    const url = "https://www.who.int/vaw.json";
    const t = routeTransport({ [url]: { body: JSON.stringify(WHO_ROWS) } });
    const p = await createWhoVawAdapter({ indicatorCodes: WHO_CODES, source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport: t } } }).load(
      ctx(WHO_VAW_MANIFEST as never)
    );
    expect(p.release?.sourceUrl).toBe(url);
    await expect(
      createWhoVawAdapter({ source: { kind: "url", url: "https://who.int.evil.example/x.json", fetchOptions: { lookup: publicLookup, transport: t } } }).load(
        ctx(WHO_VAW_MANIFEST as never)
      )
    ).rejects.toThrow(/allowlist/);
  });
});

// ---------------------------------------------------------------------------
// DHS Program
// ---------------------------------------------------------------------------

const DHS_ROWS = [
  { IndicatorId: "DV_EXPV_W_EVR", CountryName: "Kenya", DHS_CountryCode: "KE", SurveyYear: 2014, SurveyId: "KE2014DHS", Value: 40, CILow: 38, CIHigh: 42, CharacteristicCategory: "Total" },
  { IndicatorId: "DV_EXPV_W_EVR", CountryName: "Kenya", DHS_CountryCode: "KE", SurveyYear: 2022, SurveyId: "KE2022DHS", Value: 34, CILow: 32, CIHigh: 36, CharacteristicCategory: "Total" },
  { IndicatorId: "DV_EXPV_W_EVR", CountryName: "Kenya", DHS_CountryCode: "KE", SurveyYear: 2022, Value: 50, CharacteristicCategory: "Residence" },
  { IndicatorId: "DV_EXPV_W_12M", CountryName: "Congo Democratic Republic", DHS_CountryCode: "CD", SurveyYear: 2014, Value: 36, CharacteristicCategory: "Total" },
  { IndicatorId: "DV_EXSV_W_EVR", CountryName: "Nepal", DHS_CountryCode: "NP", SurveyYear: 2022, Value: -1, CharacteristicCategory: "Total" },
  { IndicatorId: "DV_EXSV_W_EVR", CountryName: "Narnia", DHS_CountryCode: "ZZ", SurveyYear: 2022, Value: 5, CharacteristicCategory: "Total" },
  { IndicatorId: "OTHER", CountryName: "Kenya", SurveyYear: 2022, Value: 5 },
];

describe("DHS Program", () => {
  it("keeps national totals, latest survey per country, ISO3 units and nulls bad cells", () => {
    const p = parseDhsRows(safeNestedRows(DHS_ROWS, "t"));
    expectGuardrailsHold(p);
    expect(obs(p, "dhs_dv_physical_ever", "ISO3:KEN")).toMatchObject({
      value: 34, ciLow: 32, ciHigh: 36, periodStart: 2022, footnote: "DHS survey KE2022DHS",
    });
    expect(obs(p, "dhs_dv_physical_12m", "ISO3:COD").value).toBe(36);
    expect(obs(p, "dhs_dv_sexual_ever", "ISO3:NPL")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.warnings?.some((w) => /Narnia/.test(w))).toBe(true);
    expect(p.observations).toHaveLength(3);
  });

  it("resolves explicit DHS country codes and validates them", () => {
    const rows = safeNestedRows([{ IndicatorId: "DV_EXPV_W_EVR", DHS_CountryCode: "ZZ", SurveyYear: 2020, Value: 5 }], "t");
    expect(parseDhsRows(rows, { countryCodes: { ZZ: "NPL" } }).observations[0].geoUnitId).toBe("ISO3:NPL");
    expect(() => parseDhsRows(rows, { countryCodes: { ZZ: "QQQ" } })).toThrow(/ISO3/);
  });

  it("pages the API with a hard cap on the allowlist only", async () => {
    expect(DHS_ALLOWED_HOSTS).toEqual(["api.dhsprogram.com"]);
    const base = "https://api.dhsprogram.com/rest/dhs/data";
    const ids = ["DV_EXPV_W_EVR", "DV_EXPV_W_12M", "DV_EXSV_W_EVR"];
    const t = routeTransport({
      [dhsPageUrl(base, ids, 1, 2)]: { body: JSON.stringify({ TotalPages: 2, Data: DHS_ROWS.slice(0, 2) }) },
      [dhsPageUrl(base, ids, 2, 2)]: { body: JSON.stringify({ TotalPages: 2, Data: DHS_ROWS.slice(3, 4) }) },
    });
    const p = await createDhsProgramAdapter({ source: { kind: "api", pageSize: 2, fetchOptions: { lookup: publicLookup, transport: t } } }).load(
      ctx(DHS_PROGRAM_MANIFEST as never)
    );
    expect(t.requests).toHaveLength(2);
    expect(t.requests[0].url.searchParams.get("f")).toBe("json");
    expect(p.units.map((u) => u.id).sort()).toEqual(["ISO3:COD", "ISO3:KEN"]);
    expectGuardrailsHold(p);

    const capped = routeTransport({
      [dhsPageUrl(base, ids, 1, 1)]: { body: JSON.stringify({ TotalPages: 500, Data: [DHS_ROWS[0]] }) },
    });
    const c = await createDhsProgramAdapter({
      source: { kind: "api", pageSize: 1, maxPages: 1, fetchOptions: { lookup: publicLookup, transport: capped } },
    }).load(ctx(DHS_PROGRAM_MANIFEST as never));
    expect(capped.requests).toHaveLength(1);
    expect(c.warnings?.some((w) => /page cap/.test(w))).toBe(true);

    await expect(
      createDhsProgramAdapter({ source: { kind: "api", url: "https://api.dhsprogram.com.evil.example/rest", fetchOptions: { lookup: publicLookup, transport: t } } }).load(
        ctx(DHS_PROGRAM_MANIFEST as never)
      )
    ).rejects.toThrow(/allowlist/);
    expect(() => dhsPageUrl(base, ["DV&x=1"], 1, 1)).toThrow(/Invalid DHS id/);
  });

  it("refuses a polluted API response", async () => {
    const base = "https://api.dhsprogram.com/rest/dhs/data";
    const ids = ["DV_EXPV_W_EVR", "DV_EXPV_W_12M", "DV_EXSV_W_EVR"];
    const t = routeTransport({
      [dhsPageUrl(base, ids, 1, 1000)]: { body: '{"Data": [{"__proto__": {"polluted": true}, "IndicatorId": "DV_EXPV_W_EVR"}]}' },
    });
    await expect(
      createDhsProgramAdapter({ source: { kind: "api", fetchOptions: { lookup: publicLookup, transport: t } } }).load(ctx(DHS_PROGRAM_MANIFEST as never))
    ).rejects.toThrow(/forbidden/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
