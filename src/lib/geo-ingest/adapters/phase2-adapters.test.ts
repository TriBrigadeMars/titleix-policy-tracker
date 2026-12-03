// All fixture values below are SYNTHETIC test data, not real statistics.
import { afterEach, describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { loadGeoManifest } from "../manifest";
import type { GeoAdapterPayload, GeoObservationInput } from "../types";
import {
  CEJST_CROSSWALK_RELATIONSHIP,
  CEJST_MANIFEST,
  createCejstPedpAdapter,
  parseCejstTracts,
} from "./cejst-pedp";
import {
  CITY_HEALTH_MANIFEST,
  CITY_HEALTH_TOKEN_ENV,
  createCityHealthAdapter,
  parseCityHealthRecords,
} from "./city-health";
import { createEjiAdapter, EJI_MANIFEST, normalizeTractGeoid, parseEjiTracts, tractUnit } from "./eji";
import { createHrsaHpsaAdapter, HRSA_HPSA_MANIFEST, parseHpsaRecords } from "./hrsa-hpsa";

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const o = p.observations.find((x) => x.metricCode === metricCode && x.geoUnitId === geoUnitId);
  if (!o) throw new Error(`no observation ${metricCode}@${geoUnitId}`);
  return o;
}

const ctx = (m: { manifest: never }) => ({ manifest: m.manifest });

describe("phase 2 manifests", () => {
  it("validate from datasets/ with the expected flags", () => {
    const eji = loadGeoManifest("eji-2024");
    expect(eji).toMatchObject({ defaultScale: "TRACT", redistributable: true, isCommunityMirror: false });
    expect(eji.metrics.find((m) => m.isDefault)).toMatchObject({ measureType: "COMPOSITE_INDEX", sourceColumn: "RPL_EJI" });

    const hpsa = loadGeoManifest("hrsa-hpsa");
    expect(hpsa).toMatchObject({ defaultScale: "COUNTY", redistributable: true });
    expect(hpsa.metrics.every((m) => m.measureType === "ACCESS_PROXY")).toBe(true);
    expect(hpsa.provenanceNote).toMatch(/never geocoded/);

    const chd = loadGeoManifest("city-health-dashboard");
    expect(chd).toMatchObject({ defaultScale: "PLACE", redistributable: false });
    expect(new Set(chd.metrics.map((m) => m.measureType))).toEqual(new Set(["SURVEY_PREVALENCE", "COMPOSITE_INDEX"]));

    const cejst = loadGeoManifest("cejst-pedp");
    expect(cejst).toMatchObject({ defaultScale: "TRACT", redistributable: true, isCommunityMirror: true });
    expect(cejst.frozenAt).toBe("2025-01-22T00:00:00.000Z");
    expect(cejst.provenanceNote).toMatch(/community mirror/i);
    expect(cejst.provenanceNote).toMatch(/January 22, 2025/);
  });

  it("module-level manifests match the files", () => {
    expect(EJI_MANIFEST.slug).toBe("eji-2024");
    expect(HRSA_HPSA_MANIFEST.slug).toBe("hrsa-hpsa");
    expect(CITY_HEALTH_MANIFEST.slug).toBe("city-health-dashboard");
    expect(CEJST_MANIFEST.slug).toBe("cejst-pedp");
  });
});

describe("tract helpers", () => {
  it("normalizes GEOIDs and builds vintage-aware ids", () => {
    expect(normalizeTractGeoid("8031001000")).toBe("08031001000");
    expect(normalizeTractGeoid("1400000US08031001000")).toBe("08031001000");
    expect(normalizeTractGeoid("99031001000")).toBeNull();
    expect(normalizeTractGeoid("0803")).toBeNull();
    expect(tractUnit("08031001000")).toMatchObject({ id: "TRACT:08031001000", parentId: "COUNTY:08031", vintage: "2020" });
    expect(tractUnit("08031001000", "2010").id).toBe("TRACT:08031001000@2010");
  });
});

describe("EJI 2024 adapter", () => {
  const records = [
    { GEOID: "08031001000", LOCATION: "Census Tract 10, Denver County, Colorado", RPL_EJI: 0.81, RPL_EBM: 0.5, RPL_SVM: -999, RPL_HVM: "0.42" },
    { GEOID: "8031001000", RPL_EJI: 0.1 }, // duplicate after padding
    { GEOID: "bad", RPL_EJI: 0.3 },
  ];

  it("maps -999 to NOT_REPORTED and keys tracts canonically", () => {
    const p = parseEjiTracts(records);
    expect(p.units).toHaveLength(1);
    expect(p.units[0]).toMatchObject({ id: "TRACT:08031001000", scale: "TRACT", name: "Census Tract 10, Denver County, Colorado" });
    expect(obs(p, "eji_overall", "TRACT:08031001000")).toMatchObject({ value: 0.81, suppression: "NONE" });
    expect(obs(p, "eji_social_vulnerability", "TRACT:08031001000")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "eji_health_vulnerability", "TRACT:08031001000").value).toBe(0.42);
    expect(p.dropped).toBe(2);
  });

  it("loads through the ArcGIS pager (attributes only)", async () => {
    const layer = "https://onemap.cdc.gov/OneMapServices/rest/services/EJI/MapServer/0";
    const q = new URL(`${layer}/query`);
    for (const [k, v] of Object.entries({
      where: "1=1", outFields: "*", returnGeometry: "false", orderByFields: "OBJECTID",
      resultOffset: "0", resultRecordCount: "1000", f: "json",
    })) q.searchParams.set(k, v);
    const t = routeTransport({
      [`${layer}?f=json`]: { body: JSON.stringify({ maxRecordCount: 1000, objectIdField: "OBJECTID", advancedQueryCapabilities: { supportsPagination: true } }) },
      [q.href]: { body: JSON.stringify({ features: [{ attributes: { OBJECTID: 1, GEOID: "08031001000", RPL_EJI: 0.5 } }] }) },
    });
    const a = createEjiAdapter({ source: { kind: "arcgis", layerUrl: layer, fetchOptions: { lookup: publicLookup, transport: t } } });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "eji_overall", "TRACT:08031001000").value).toBe(0.5);
    expect(p.release?.sourceUrl).toBe(layer);
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("loads from CSV text", async () => {
    const a = createEjiAdapter({ source: { kind: "text", text: "GEOID,RPL_EJI\n08031001000,0.7\n" } });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "eji_overall", "TRACT:08031001000").value).toBe(0.7);
  });
});

describe("HRSA HPSA adapter", () => {
  const rows = [
    { "HPSA ID": "1081234567", "HPSA Name": "Low Income - Denver", "HPSA Discipline Class": "Primary Care", "HPSA Status": "Designated", "HPSA Score": "17", "Common State County FIPS Code": "08031", Latitude: "39.7", Longitude: "-104.9" },
    { "HPSA ID": "1081234567", "HPSA Name": "Low Income - Denver", "HPSA Discipline Class": "Primary Care", "HPSA Status": "Designated", "HPSA Score": "17", "Common State County FIPS Code": "08005" },
    { "HPSA ID": "7089999999", "HPSA Name": "Denver MH", "HPSA Discipline Class": "Mental Health", "HPSA Status": "Proposed For Withdrawal", "HPSA Score": "14", "Common State County FIPS Code": "8031" },
    { "HPSA ID": "6080000001", "HPSA Name": "Dental", "HPSA Discipline Class": "Dental Health", "HPSA Status": "Designated", "HPSA Score": "20", "Common State County FIPS Code": "08031" },
    { "HPSA ID": "1080000002", "HPSA Name": "Withdrawn", "HPSA Discipline Class": "Primary Care", "HPSA Status": "Withdrawn", "HPSA Score": "25", "Common State County FIPS Code": "08031" },
  ];

  it("keeps designated PC/MH HPSAs, rolls up to counties, and stores no coordinates", () => {
    const p = parseHpsaRecords(rows);
    expect(p.units.map((u) => u.id).sort()).toEqual(["HPSA:1081234567", "HPSA:7089999999"]);
    const multi = p.units.find((u) => u.id === "HPSA:1081234567")!;
    expect(multi.parentId).toBeNull();
    expect(p.units.find((u) => u.id === "HPSA:7089999999")!.parentId).toBe("COUNTY:08031");
    for (const u of p.units) {
      expect(u.lat ?? null).toBeNull();
      expect(u.lon ?? null).toBeNull();
      expect(JSON.stringify(u.metadata ?? {})).not.toMatch(/39\.7|-104\.9/);
    }
    expect(p.crosswalks?.filter((c) => c.fromGeoUnitId === "HPSA:1081234567").map((c) => c.toGeoUnitId).sort()).toEqual([
      "COUNTY:08005",
      "COUNTY:08031",
    ]);
    expect(obs(p, "hpsa_score", "HPSA:1081234567").value).toBe(17);
    expect(obs(p, "pc_hpsa_max_score", "COUNTY:08031").value).toBe(17);
    expect(obs(p, "mh_hpsa_max_score", "COUNTY:08031").value).toBe(14);
    expect(obs(p, "hpsa_designation_count", "COUNTY:08031").value).toBe(2);
    expect(obs(p, "hpsa_designation_count", "COUNTY:08005").value).toBe(1);
    expect(p.observations.some((o) => o.metricCode === "mh_hpsa_max_score" && o.geoUnitId === "COUNTY:08005")).toBe(false);
    expect(JSON.stringify(p)).not.toMatch(/39\.7|-104\.9/);
    expect(p.dropped).toBe(2);
  });

  it("loads a CSV download through safeFetch", async () => {
    const url = "https://data.hrsa.gov/DataDownload/DD_Files/BCD_HPSA_FCT_DET_PC.csv";
    const csv = 'HPSA ID,HPSA Name,HPSA Discipline Class,HPSA Status,HPSA Score,Common State County FIPS Code\n1081234567,"Denver, CO",Primary Care,Designated,12,08031\n';
    const t = routeTransport({ [url]: { body: csv } });
    const a = createHrsaHpsaAdapter({ source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport: t } } });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "pc_hpsa_max_score", "COUNTY:08031").value).toBe(12);
    expect(p.units[0].name).toBe("Denver, CO");
    expect(p.release?.sourceUrl).toBe(url);
  });
});

describe("City Health Dashboard adapter", () => {
  const prevToken = process.env[CITY_HEALTH_TOKEN_ENV];
  afterEach(() => {
    if (prevToken === undefined) delete process.env[CITY_HEALTH_TOKEN_ENV];
    else process.env[CITY_HEALTH_TOKEN_ENV] = prevToken;
  });

  const rows = [
    { metric_name: "Frequent mental distress", est: "15.2", lci: "14.1", uci: "16.3", geo_level: "city", stpl_fips: "0820000", city_name: "Denver", group_name: "", data_yr_type: "2021" },
    { metric_name: "Uninsured", est: "9.1", geo_level: "tract", stcotr_fips: "08031001000", group_name: "total population", data_yr_type: "2018-2022" },
    { metric_name: "Uninsured", est: "", geo_level: "tract", stcotr_fips: "08031001100", group_name: "" },
    { metric_name: "Uninsured", est: "20", geo_level: "city", stpl_fips: "0820000", group_name: "Hispanic" },
    { metric_name: "Unknown metric", est: "1", geo_level: "city", stpl_fips: "0820000" },
  ];

  it("maps city and tract rows, keeps CIs and periods, drops subgroups", () => {
    const p = parseCityHealthRecords(rows);
    expect(p.units.find((u) => u.id === "PLACE:0820000")).toMatchObject({ scale: "PLACE", name: "Denver, CO", parentId: "STATE:08" });
    expect(p.units.some((u) => u.id === "STATE:08")).toBe(true);
    expect(obs(p, "frequent_mental_distress", "PLACE:0820000")).toMatchObject({
      value: 15.2, ciLow: 14.1, ciHigh: 16.3, periodStart: 2021, periodEnd: 2021, suppression: "NONE",
    });
    expect(obs(p, "uninsured", "TRACT:08031001000")).toMatchObject({ value: 9.1, periodStart: 2018, periodEnd: 2022 });
    expect(obs(p, "uninsured", "TRACT:08031001100")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.dropped).toBe(2);
  });

  it("zero-pads spreadsheet-mangled place FIPS and keeps a true 0 estimate", () => {
    const p = parseCityHealthRecords([
      { metric_name: "Uninsured", est: "0", geo_level: "city", stpl_fips: "820000", city_name: "Denver", group_name: "" },
    ]);
    const o = obs(p, "uninsured", "PLACE:0820000");
    expect(o).toMatchObject({ value: 0, suppression: "NONE" });
  });

  it("requires a per-user token for API access", async () => {
    delete process.env[CITY_HEALTH_TOKEN_ENV];
    const a = createCityHealthAdapter({ source: { kind: "api", url: "https://www.cityhealthdashboard.com/api/data" } });
    await expect(a.load(ctx(a as never))).rejects.toThrow(CITY_HEALTH_TOKEN_ENV);
  });

  it("sends the env token but never records it", async () => {
    process.env[CITY_HEALTH_TOKEN_ENV] = "s3cr3t-tok";
    const base = "https://www.cityhealthdashboard.com/api/data?metric=uninsured";
    const withToken = new URL(base);
    withToken.searchParams.set("token", "s3cr3t-tok");
    const t = routeTransport({ [withToken.href]: { body: JSON.stringify({ rows: [rows[0]] }) } });
    const a = createCityHealthAdapter({
      source: { kind: "api", url: base, fetchOptions: { lookup: publicLookup, transport: t } },
    });
    const p = await a.load(ctx(a as never));
    expect(t.requests[0].url.searchParams.get("token")).toBe("s3cr3t-tok");
    expect(p.release?.sourceUrl).toBe(base);
    expect(JSON.stringify(p)).not.toContain("s3cr3t-tok");
  });

  it("rejects an API envelope whose rows/data value is not a row array", async () => {
    process.env[CITY_HEALTH_TOKEN_ENV] = "s3cr3t-tok";
    const base = "https://www.cityhealthdashboard.com/api/data";
    const withToken = new URL(base);
    withToken.searchParams.set("token", "s3cr3t-tok");
    const t = routeTransport({ [withToken.href]: { body: JSON.stringify({ data: { meta: 1 } }) } });
    const a = createCityHealthAdapter({ source: { kind: "api", url: base, fetchOptions: { lookup: publicLookup, transport: t } } });
    const err = await a.load(ctx(a as never)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("Error");
    expect((err as Error).message).not.toMatch(/not iterable/i);
  });

  it("redacts the token from fetch errors", async () => {
    const t = routeTransport({});
    const a = createCityHealthAdapter({
      source: { kind: "api", url: "https://www.cityhealthdashboard.com/api/data", token: "tok-XYZ", fetchOptions: { lookup: publicLookup, transport: t } },
    });
    const err = await a.load(ctx(a as never)).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("tok-XYZ");
    expect((err as Error).message).toContain("[REDACTED]");
  });
});

describe("CEJST PEDP mirror adapter", () => {
  const records = [
    { "Census tract 2010 ID": "08031001000", "Identified as disadvantaged": "True", "Total threshold criteria exceeded": "3" },
    { "Census tract 2010 ID": "08031001100", "Identified as disadvantaged": "False", "Total threshold criteria exceeded": "0" },
    { "Census tract 2010 ID": "08031001200", "Identified as disadvantaged": "", "Total threshold criteria exceeded": "" },
    { "Census tract 2010 ID": "nope", "Identified as disadvantaged": "True" },
  ];
  const rel = [
    // 2020 tract A = all of 2010 tract 1000 (disadvantaged) + half of 1100 (not).
    { GEOID_TRACT_20: "08031001001", GEOID_TRACT_10: "08031001000", AREALAND_PART: "100", AREALAND_TRACT_10: "100", AREALAND_TRACT_20: "150" },
    { GEOID_TRACT_20: "08031001001", GEOID_TRACT_10: "08031001100", AREALAND_PART: "50", AREALAND_TRACT_10: "100", AREALAND_TRACT_20: "150" },
    // 2020 tract B = other half of 1100 + all of 1200 (unknown flag).
    { GEOID_TRACT_20: "08031001002", GEOID_TRACT_10: "08031001100", AREALAND_PART: "50", AREALAND_TRACT_10: "100", AREALAND_TRACT_20: "80" },
    { GEOID_TRACT_20: "08031001002", GEOID_TRACT_10: "08031001200", AREALAND_PART: "30", AREALAND_TRACT_10: "30", AREALAND_TRACT_20: "80" },
  ];

  it("keys source rows to 2010 tracts", () => {
    const p = parseCejstTracts(records);
    expect(p.units.every((u) => u.id.endsWith("@2010") && u.vintage === "2010")).toBe(true);
    expect(obs(p, "cejst_disadvantaged", "TRACT:08031001000@2010")).toMatchObject({ value: 1, suppression: "NONE" });
    expect(obs(p, "cejst_disadvantaged", "TRACT:08031001100@2010").value).toBe(0);
    expect(obs(p, "cejst_disadvantaged", "TRACT:08031001200@2010")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "cejst_thresholds_exceeded", "TRACT:08031001000@2010").value).toBe(3);
    expect(p.crosswalks).toEqual([]);
    expect(p.dropped).toBe(1);
  });

  it("emits weighted 2010→2020 crosswalks and a land-area share on 2020 tracts", () => {
    const p = parseCejstTracts(records, rel);
    const xw = p.crosswalks!.filter((c) => c.fromGeoUnitId === "TRACT:08031001100@2010");
    expect(xw.map((c) => [c.toGeoUnitId, c.weight])).toEqual([
      ["TRACT:08031001001", 0.5],
      ["TRACT:08031001002", 0.5],
    ]);
    expect(xw.every((c) => c.relationship === CEJST_CROSSWALK_RELATIONSHIP && c.vintage === "2020")).toBe(true);
    expect(obs(p, "cejst_disadvantaged_area_share", "TRACT:08031001001").value).toBeCloseTo(100 / 150);
    // Tract B includes land from a 2010 tract with no flag → not reported, never 0.
    expect(obs(p, "cejst_disadvantaged_area_share", "TRACT:08031001002")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.units.find((u) => u.id === "TRACT:08031001001")?.vintage).toBe("2020");
  });

  it("skips zero-area 2010/2020 parts without dividing by zero", () => {
    const rel2 = [
      // area10 = 0 → no crosswalk weight can be computed for this pair.
      { GEOID_TRACT_20: "08031001002", GEOID_TRACT_10: "08031001100", AREALAND_PART: "50", AREALAND_TRACT_10: "0", AREALAND_TRACT_20: "50" },
      // area20 = 0 (water-only 2020 tract) → crosswalk kept, share omitted.
      { GEOID_TRACT_20: "08031001003", GEOID_TRACT_10: "08031001000", AREALAND_PART: "30", AREALAND_TRACT_10: "30", AREALAND_TRACT_20: "0" },
    ];
    const p = parseCejstTracts(records, rel2);
    expect(p.crosswalks!.filter((c) => c.fromGeoUnitId === "TRACT:08031001100@2010")).toEqual([]);
    expect(p.crosswalks!.filter((c) => c.toGeoUnitId === "TRACT:08031001003")).toMatchObject([
      { fromGeoUnitId: "TRACT:08031001000@2010", weight: 1 },
    ]);
    // Tract 002: the only part has area10 = 0, but the 2020 area is known and
    // the 2010 flag is not disadvantaged → share 0, not 0/0.
    expect(obs(p, "cejst_disadvantaged_area_share", "TRACT:08031001002")).toMatchObject({ value: 0, suppression: "NONE" });
    expect(p.observations.filter((o) => o.geoUnitId === "TRACT:08031001003")).toEqual([]);
  });

  it("loads the mirror and a pipe-delimited relationship file over safeFetch", async () => {
    const mirror = "https://screening-tools.com/downloads/cejst-v2.csv";
    const relUrl = "https://www2.census.gov/geo/docs/maps-data/data/rel2020/tract/tab20_tract20_tract10_natl.txt";
    const csv = 'Census tract 2010 ID,Identified as disadvantaged,Total threshold criteria exceeded\n08031001000,True,2\n';
    const relText = "GEOID_TRACT_20|GEOID_TRACT_10|AREALAND_PART|AREALAND_TRACT_10|AREALAND_TRACT_20\n08031001001|08031001000|10|10|10\n";
    const t = routeTransport({ [mirror]: { body: csv }, [relUrl]: { body: relText } });
    const fetchOptions = { lookup: publicLookup, transport: t };
    const a = createCejstPedpAdapter({
      source: { kind: "url", url: mirror, fetchOptions },
      tractCrosswalk: { kind: "url", url: relUrl, fetchOptions },
    });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "cejst_disadvantaged_area_share", "TRACT:08031001001").value).toBe(1);
    expect(p.release?.sourceUrl).toBe(mirror);
  });

  it("refuses mirror hosts outside the allowlist", async () => {
    const t = routeTransport({});
    const a = createCejstPedpAdapter({
      source: { kind: "url", url: "https://evil.example/cejst.csv", fetchOptions: { lookup: publicLookup, transport: t } },
    });
    await expect(a.load(ctx(a as never))).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    expect(t.requests).toHaveLength(0);
  });
});
