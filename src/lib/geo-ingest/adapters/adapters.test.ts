// All fixture values below are SYNTHETIC test data, not real statistics.
import { describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { sha256Hex } from "../bulk";
import type { GeoAdapterPayload, GeoObservationInput } from "../types";
import { createChrAdapter, parseChrAnalytic } from "./chr";
import { createCleryIpedsAdapter, parseCleryWithIpeds } from "./clery-ipeds";
import { lookupState } from "./common";
import { createCrdcLeaAdapter, parseCrdcToLea } from "./crdc-lea";
import { createFbiCdeAdapter, parseCdeRecords } from "./fbi-cde";
import { createNisvsAdapter, NISVS_MANIFEST, parseNisvsFixture } from "./nisvs";
import {
  aggregateOcrPending,
  createOcrPendingAdapter,
  MAX_OCR_HTML_CHARS,
  parseOcrPendingHtml,
} from "./ocr-pending";
import { createSviAdapter, parseSviCounties, parseSviRecords } from "./svi";
import { createYrbssAdapter, parseYrbssRows, YRBSS_SOCRATA_URL } from "./yrbss";

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const o = p.observations.find((x) => x.metricCode === metricCode && x.geoUnitId === geoUnitId);
  if (!o) throw new Error(`no observation ${metricCode}@${geoUnitId}`);
  return o;
}

const ctx = (m: { manifest: never }) => ({ manifest: m.manifest });

describe("common.lookupState", () => {
  it("resolves FIPS, USPS and names", () => {
    expect(lookupState("6")?.abbr).toBe("CA");
    expect(lookupState("06")?.name).toBe("California");
    expect(lookupState("co")?.fips).toBe("08");
    expect(lookupState("District of Columbia")?.fips).toBe("11");
    expect(lookupState("ZZ")).toBeNull();
  });
});

describe("NISVS adapter", () => {
  const rows = [
    { state: "CA", metric: "ipv_sv_pv_stalking_lifetime_women", estimate: 30.1, ciLow: 27.0, ciHigh: 33.4 },
    { state: "08", metric: "contact_sv_lifetime_men", estimate: "--", ciLow: "--", ciHigh: "--" },
    { state: "Narnia", metric: "contact_sv_lifetime_men", estimate: 1 },
    { state: "CA", metric: "not_a_metric", estimate: 1 },
  ];

  it("maps -- to UNSTABLE with a null value and keeps CIs", () => {
    const p = parseNisvsFixture(rows);
    expect(obs(p, "ipv_sv_pv_stalking_lifetime_women", "STATE:06")).toMatchObject({
      value: 30.1, suppression: "NONE", ciLow: 27, ciHigh: 33.4, periodStart: 2016, periodEnd: 2017,
    });
    expect(obs(p, "contact_sv_lifetime_men", "STATE:08")).toMatchObject({
      value: null, suppression: "UNSTABLE", ciLow: null, ciHigh: null,
    });
    expect(p.dropped).toBe(2);
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "STATE:08"]);
  });

  it("loads from rows with a content hash and refuses an empty fixture", async () => {
    const a = createNisvsAdapter({ rows });
    const payload = await a.load({ manifest: NISVS_MANIFEST });
    expect(payload.release?.contentSha256).toBe(sha256Hex(JSON.stringify(rows)));
    await expect(createNisvsAdapter({ rows: [] }).load({ manifest: NISVS_MANIFEST })).rejects.toThrow(/No curated/);
  });
});

describe("YRBSS adapter", () => {
  const row = (over: Record<string, unknown>) => ({
    year: "2023",
    locationabbr: "CA",
    locationdesc: "California",
    shortquestiontext: "Sexual dating violence",
    greater_risk_data_value: "9.1",
    greater_risk_low_confidence_limit: "7.5",
    greater_risk_high_confidence_limit: "11.0",
    stratificationtype: "Total",
    ...over,
  });
  const rows = [
    row({}),
    row({ year: "2021", greater_risk_data_value: "99" }),
    row({ stratificationtype: "Sex", greater_risk_data_value: "50" }),
    row({ shortquestiontext: "Physical dating violence", greater_risk_data_value: "" }),
    row({ locationabbr: "BO", locationdesc: "Boston, MA", greater_risk_data_value: "8.0" }),
    row({ locationabbr: "QQ", locationdesc: "Unmapped district" }),
    row({ locationabbr: "XX", locationdesc: "United States", greater_risk_data_value: "8.5" }),
    row({ shortquestiontext: "Ate breakfast" }),
  ];
  const districtLeaids = { BO: { leaid: "2502790", name: "Synthetic Boston district" } };

  it("keeps the latest year's total rows and maps districts to LEAIDs", () => {
    const p = parseYrbssRows(rows, { districtLeaids });
    expect(p.release).toEqual({ label: "2023", vintage: "2023" });
    expect(obs(p, "sexual_dating_violence", "STATE:06")).toMatchObject({ value: 9.1, ciLow: 7.5, ciHigh: 11 });
    expect(obs(p, "physical_dating_violence", "STATE:06")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "sexual_dating_violence", "LEA:2502790")).toMatchObject({ value: 8 });
    expect(obs(p, "sexual_dating_violence", "US")).toMatchObject({ value: 8.5 });
    const lea = p.units.find((u) => u.id === "LEA:2502790")!;
    expect(lea).toMatchObject({ scale: "LEA", stateCode: "25", parentId: "STATE:25" });
    expect(p.crosswalks).toEqual([
      { fromGeoUnitId: "LEA:2502790", toGeoUnitId: "STATE:25", relationship: "within" },
    ]);
    expect(p.dropped).toBe(1);
    expect(p.warnings?.[0]).toMatch(/QQ/);
    expect(p.observations.some((o) => o.value === 50 || o.value === 99)).toBe(false);
  });

  it("never treats a blank year as 0 and skips rows without a survey year", () => {
    const blank = row({ year: "", locationabbr: "CA", greater_risk_data_value: "5" });
    // Number("") is 0; without the strict parse every blank row would ingest
    // as survey year 0 instead of failing.
    expect(() => parseYrbssRows([blank])).toThrow(/survey year/);
    const p = parseYrbssRows([blank, row({})], { districtLeaids });
    expect(p.release).toEqual({ label: "2023", vintage: "2023" });
    expect(p.observations).toHaveLength(1);
    expect(p.observations[0]).toMatchObject({ geoUnitId: "STATE:06", periodStart: 2023, periodEnd: 2023 });
  });

  it("pages the Socrata API through safeFetch (no live network)", async () => {
    const page = (offset: number) =>
      `${YRBSS_SOCRATA_URL}?%24limit=2&%24offset=${offset}&%24order=%3Aid`;
    const transport = routeTransport({
      [page(0)]: { body: JSON.stringify([row({}), row({ locationabbr: "TX" })]) },
      [page(2)]: { body: JSON.stringify([row({ locationabbr: "NY" })]) },
    });
    const a = createYrbssAdapter({
      source: { kind: "socrata", pageSize: 2, appToken: "tok", fetchOptions: { lookup: publicLookup, transport } },
    });
    const p = await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0].headers["x-app-token"]).toBe("tok");
    expect(p.observations.map((o) => o.geoUnitId).sort()).toEqual(["STATE:06", "STATE:36", "STATE:48"]);
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("pins Socrata requests to data.cdc.gov and clamps non-finite maxPages", async () => {
    const transport = routeTransport({});
    const offHost = createYrbssAdapter({
      source: {
        kind: "socrata",
        url: "https://evil.example/resource/q6p7-56au.json",
        fetchOptions: { allowedHosts: ["evil.example"], lookup: publicLookup, transport },
      },
    });
    await expect(offHost.load(ctx(offHost as never))).rejects.toThrow();
    expect(transport.requests).toHaveLength(0);

    const page0 = `${YRBSS_SOCRATA_URL}?%24limit=2&%24offset=0&%24order=%3Aid`;
    const clampedTransport = routeTransport({
      [page0]: { body: JSON.stringify([row({})]) },
    });
    const clamped = createYrbssAdapter({
      source: {
        kind: "socrata",
        pageSize: 2,
        maxPages: Number.NaN,
        fetchOptions: { lookup: publicLookup, transport: clampedTransport },
      },
    });
    const payload = await clamped.load(ctx(clamped as never));
    expect(clampedTransport.requests).toHaveLength(1);
    expect(payload.observations).toHaveLength(1);
  });
});

describe("SVI adapter", () => {
  const csv = [
    "ST,STATE,ST_ABBR,COUNTY,FIPS,LOCATION,RPL_THEMES,RPL_THEME1,RPL_THEME2,RPL_THEME3,RPL_THEME4",
    '01,Alabama,AL,Autauga County,01001,"Autauga County, Alabama",0.4354,0.3,0.5,0.6,0.7',
    '06,California,CA,Alpine County,6003,"Alpine County, California",-999,-999,0.1,0.2,0.3',
    "xx,bad,,,,,1,1,1,1,1",
  ].join("\n");

  it("parses counties, preserves FIPS zeros and maps -999 to NOT_REPORTED", () => {
    const p = parseSviCounties(parseSviRecords(csv));
    expect(obs(p, "svi_overall", "COUNTY:01001")).toMatchObject({ value: 0.4354, suppression: "NONE" });
    expect(obs(p, "svi_overall", "COUNTY:06003")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "svi_household", "COUNTY:06003")).toMatchObject({ value: 0.1 });
    expect(p.units.find((u) => u.id === "COUNTY:06003")).toMatchObject({
      name: "Alpine County, California", stateCode: "06", parentId: "STATE:06",
    });
    expect(p.units.some((u) => u.id === "STATE:01")).toBe(true);
    expect(p.dropped).toBe(1);
    expect(p.observations.filter((o) => o.geoUnitId === "COUNTY:01001")).toHaveLength(5);
  });

  it("accepts ArcGIS features[].attributes JSON", () => {
    const json = JSON.stringify({ features: [{ attributes: { FIPS: "08031", COUNTY: "Denver", RPL_THEMES: 0.9 } }] });
    const p = parseSviCounties(parseSviRecords(json));
    expect(obs(p, "svi_overall", "COUNTY:08031").value).toBe(0.9);
    expect(obs(p, "svi_socioeconomic", "COUNTY:08031").suppression).toBe("NOT_REPORTED");
  });

  it("hashes the source text", async () => {
    const a = createSviAdapter({ source: { kind: "text", text: csv } });
    expect((await a.load(ctx(a as never))).release?.contentSha256).toBe(sha256Hex(csv));
  });
});

describe("CHR adapter", () => {
  const csv = [
    "State FIPS Code,County FIPS Code,5-digit FIPS Code,State Abbreviation,Name,Premature Death raw value,Premature Death numerator,Premature Death denominator,Premature Death CI low,Premature Death CI high,Violent Crime raw value",
    "statecode,countycode,fipscode,state,county,v001_rawvalue,v001_numerator,v001_denominator,v001_cilow,v001_cihigh,v043_rawvalue",
    "00,000,00000,US,United States,8000.5,100,200,7990,8010,380",
    "01,000,01000,AL,Alabama,10000,1000,10000,9900,10100,450",
    "01,001,01001,AL,Autauga County,9000,90,1000,8000,10000,",
  ].join("\n");

  it("reads the variable-name header row and maps national/state/county rows", () => {
    const p = parseChrAnalytic(csv);
    expect(obs(p, "premature_death", "US")).toMatchObject({ value: 8000.5, numerator: 100, denominator: 200, ciLow: 7990, ciHigh: 8010 });
    expect(obs(p, "premature_death", "STATE:01").value).toBe(10000);
    expect(obs(p, "violent_crime", "COUNTY:01001")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.units.find((u) => u.id === "COUNTY:01001")).toMatchObject({ name: "Autauga County", parentId: "STATE:01" });
  });

  it("is marked not redistributable", async () => {
    const a = createChrAdapter({ source: { kind: "text", text: csv } });
    expect(a.manifest.redistributable).toBe(false);
    expect((await a.load(ctx(a as never))).observations.length).toBe(6);
  });
});

describe("Clery + IPEDS adapter", () => {
  const hd = [
    "UNITID,INSTNM,STABBR,FIPS,COUNTYCD,COUNTYNM,LATITUDE,LONGITUD",
    "012345,Synthetic State University,CO,8,8031,Denver County,39.74,-104.99",
    "099999,Lonely College,AL,1,,,-200,10",
  ].join("\n");
  const clery = [
    "UNITID_P,INSTNM,RAPE21,RAPE22,FONDL22,DOMEST22,DATING22,STALK22",
    "012345001,Synthetic State University - Main,9,4,2,1,0,",
    "012345002,Synthetic State University - Branch,9,1,0,,,",
    "099999001,Lonely College,0,0,0,0,0,0",
    "555555001,Not in IPEDS,1,1,1,1,1,1",
  ].join("\n");

  it("sums campuses per UNITID, reads the year's columns, and locates via IPEDS", () => {
    const p = parseCleryWithIpeds(clery, hd, { year: 2022 });
    expect(obs(p, "rape", "CAMPUS:012345")).toMatchObject({
      value: 5, suppression: "NONE", periodStart: 2022, footnote: "Summed across 2 reported campuses",
    });
    expect(obs(p, "domestic_violence", "CAMPUS:012345").value).toBe(1);
    expect(obs(p, "stalking", "CAMPUS:012345")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "dating_violence", "CAMPUS:099999")).toMatchObject({ value: 0, suppression: "NONE" });
    const campus = p.units.find((u) => u.id === "CAMPUS:012345")!;
    expect(campus).toMatchObject({ scale: "CAMPUS", lat: 39.74, lon: -104.99, parentId: "COUNTY:08031", stateCode: "08" });
    expect(p.units.find((u) => u.id === "CAMPUS:099999")).toMatchObject({ lat: null, parentId: "STATE:01" });
    expect(p.dropped).toBe(1);
    expect(p.warnings?.[0]).toMatch(/1 Clery UNITIDs/);
  });

  it("declares every metric as a direction-free reported incident", () => {
    const a = createCleryIpedsAdapter({
      year: 2022, clery: { kind: "text", text: clery }, ipedsHd: { kind: "text", text: hd },
    });
    expect(a.manifest.metrics.every((m) => m.measureType === "REPORTED_INCIDENT" && m.higherIsWorse === null)).toBe(true);
    expect(() => parseCleryWithIpeds(clery, hd, { year: 22 })).toThrow(RangeError);
  });
});

describe("CRDC LEA adapter", () => {
  const csv = [
    "LEA_STATE,LEA_STATE_NAME,LEAID,LEA_NAME,SCHID,SCH_NAME,SCH_HBALLEGATIONS_SEX,SCH_HBALLEGATIONS_RAC,SCH_HBALLEGATIONS_DIS",
    "CO,COLORADO,0803360,Synthetic District,00001,School A,3,1,0",
    "CO,COLORADO,0803360,Synthetic District,00002,School B,2,-9,-11",
    "CO,COLORADO,803361,Other District,00003,School C,-9,-9,-9",
    "CO,COLORADO,,Bad,00004,School D,1,1,1",
  ].join("\n");

  it("sums schools to LEAID, skips not-applicable codes and suppresses other reserve codes", () => {
    const p = parseCrdcToLea(csv);
    expect(obs(p, "harassment_allegations_sex", "LEA:0803360")).toMatchObject({ value: 5, suppression: "NONE" });
    expect(obs(p, "harassment_allegations_race", "LEA:0803360")).toMatchObject({ value: 1, suppression: "NONE" });
    expect(obs(p, "harassment_allegations_disability", "LEA:0803360")).toMatchObject({
      value: null, suppression: "SUPPRESSED", footnote: "1 of 2 schools reported a reserve code",
    });
    expect(obs(p, "harassment_allegations_sex", "LEA:0803361")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.units.find((u) => u.id === "LEA:0803360")).toMatchObject({ parentId: "STATE:08", stateCode: "08" });
    expect(p.dropped).toBe(1);
  });

  it("spans Title IX, Title VI and ADA/504", () => {
    const a = createCrdcLeaAdapter({ source: { kind: "text", text: csv } });
    expect(a.manifest.pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
  });

  it("aggregates the §504 metrics with the same reserve-code rules", () => {
    const csv504 = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_504_ENROLLED,SCH_504_HBALLEGATIONS,SCH_504_SUSPENSIONS",
      "CO,0803360,Synthetic District,00001,90,4,2",
      "CO,0803360,Synthetic District,00002,10,,3",
    ].join("\n");
    const p = parseCrdcToLea(csv504);
    expect(obs(p, "crdc_504_students_enrolled", "LEA:0803360")).toMatchObject({
      value: 100,
      suppression: "NONE",
    });
    expect(obs(p, "crdc_504_discipline_suspensions", "LEA:0803360")).toMatchObject({ value: 5 });
    expect(obs(p, "crdc_504_harassment_allegations", "LEA:0803360")).toMatchObject({
      value: 4,
      suppression: "NONE",
    });
  });

  it("suppresses each §504 metric when any school reports a negative reserve code", () => {
    const csv504 = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_504_ENROLLED,SCH_504_HBALLEGATIONS,SCH_504_SUSPENSIONS",
      "CO,0803360,Synthetic District,00001,90,-11,2",
      "CO,0803360,Synthetic District,00002,-5,4,-8",
    ].join("\n");
    const p = parseCrdcToLea(csv504);
    expect(obs(p, "crdc_504_students_enrolled", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
    });
    expect(obs(p, "crdc_504_harassment_allegations", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
    });
    expect(obs(p, "crdc_504_discipline_suspensions", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
    });
  });
});

describe("OCR pending adapter", () => {
  const html = `
    <table><thead><tr><th>Institution</th><th>State</th><th>Type of Discrimination</th><th>Investigation Start Date</th></tr></thead>
    <tbody>
      <tr><td>Synthetic U &amp; Co</td><td>CO</td><td>Sex - Title IX</td><td>01/02/2024</td></tr>
      <tr><td>School B</td><td>Colorado</td><td>Race; Disability</td><td>02/03/2024</td></tr>
      <tr><td>School C</td><td>TX</td><td>Age</td><td>03/04/2024</td></tr>
      <tr><td>School D</td><td>??</td><td>Sex</td><td></td></tr>
    </tbody></table>`;

  it("parses the HTML table and counts by state and basis", () => {
    const rows = parseOcrPendingHtml(html);
    expect(rows[0]).toEqual({
      state: "CO", institution: "Synthetic U & Co", discriminationType: "Sex - Title IX", openedAt: "01/02/2024",
    });
    const p = aggregateOcrPending(rows);
    expect(obs(p, "open_investigations_total", "STATE:08").value).toBe(2);
    expect(obs(p, "open_investigations_sex", "STATE:08").value).toBe(1);
    expect(obs(p, "open_investigations_race_national_origin", "STATE:08").value).toBe(1);
    expect(obs(p, "open_investigations_disability", "STATE:08").value).toBe(1);
    expect(obs(p, "open_investigations_total", "STATE:48").value).toBe(1);
    expect(obs(p, "open_investigations_sex", "STATE:48")).toMatchObject({ value: 0, suppression: "NONE" });
    expect(p.dropped).toBe(1);
    expect(p.units).toHaveLength(2);
  });

  it("zero-fills absent states only when asked", () => {
    const p = aggregateOcrPending(parseOcrPendingHtml(html), { zeroFillStates: true });
    expect(obs(p, "open_investigations_total", "STATE:06").value).toBe(0);
  });

  it("is frozen at 2025-01-14", async () => {
    const a = createOcrPendingAdapter({ source: { kind: "html", source: { kind: "text", text: html } } });
    expect(a.manifest.frozenAt).toBe("2025-01-14T00:00:00.000Z");
    expect((await a.load(ctx(a as never))).release?.contentSha256).toBe(sha256Hex(html));
    expect(() => parseOcrPendingHtml("<table><tr><td>x</td></tr></table>")).toThrow(/header/);
  });

  it("stops on malformed HTML instead of backtracking and caps input size", () => {
    const unclosed = `${"<tr".repeat(20_000)}<table>`;
    expect(() => parseOcrPendingHtml(unclosed)).toThrow(/header/);
    expect(() => parseOcrPendingHtml("x".repeat(MAX_OCR_HTML_CHARS + 1))).toThrow(/exceeds/);
    const entities = parseOcrPendingHtml(
      "<table><tr><th>Institution</th><th>State</th><th>Type</th></tr><tr><td>U&#x26;Co</td><td>CO</td><td>Sex</td></tr></table>"
    );
    expect(entities[0]).toMatchObject({ institution: "U&Co", state: "CO" });
  });
});

describe("FBI CDE adapter", () => {
  const records = [
    { state: "CO", offense: "rape", year: 2023, count: 100, populationCovered: 950, totalPopulation: 1000 },
    { state: "PA", offense: "rape", year: 2023, count: 80, coverage: 0.42 },
    { countyFips: "8031", countyName: "Denver County", offense: "fondling", year: 2023, count: "7", coverage: 1.3 },
    { state: "CO", offense: "ipv_aggravated_assault", year: 2023, count: null },
    { state: "CO", offense: "burglary", year: 2023, count: 1 },
  ];

  it("computes coverage and leaves suppression of low coverage to the pipeline guardrails", () => {
    const p = parseCdeRecords(records);
    expect(obs(p, "rape_offenses", "STATE:08")).toMatchObject({ value: 100, coverage: 0.95, suppression: "NONE" });
    expect(obs(p, "rape_offenses", "STATE:42")).toMatchObject({ value: 80, coverage: 0.42 });
    expect(obs(p, "fondling_offenses", "COUNTY:08031")).toMatchObject({ value: 7, coverage: 1 });
    expect(obs(p, "ipv_aggravated_assault", "STATE:08")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(p.dropped).toBe(1);
    expect(p.warnings?.[0]).toMatch(/clamped/);
  });

  it("fetches caller-supplied URLs with the API key header (no live network)", async () => {
    const url = "https://api.usa.gov/crime/fbi/cde/test-endpoint";
    const transport = routeTransport({ [url]: { body: JSON.stringify({ rows: [{ st: "CO", n: 3 }] }) } });
    const a = createFbiCdeAdapter({
      source: {
        kind: "api",
        urls: [url],
        apiKey: "test-key",
        fetchOptions: { lookup: publicLookup, transport },
        mapResponse: (json) =>
          (json as { rows: Array<{ st: string; n: number }> }).rows.map((r) => ({
            state: r.st, offense: "rape", year: 2022, count: r.n, coverage: 0.9,
          })),
      },
    });
    const p = await a.load(ctx(a as never));
    expect(transport.requests[0].headers["x-api-key"]).toBe("test-key");
    expect(p.release?.label).toBe("2022");
    expect(obs(p, "rape_offenses", "STATE:08").value).toBe(3);
  });

  it("requires an API key for live runs", async () => {
    const prev = process.env.DATA_GOV_API_KEY;
    delete process.env.DATA_GOV_API_KEY;
    try {
      const a = createFbiCdeAdapter({ source: { kind: "api", urls: [], mapResponse: () => [] } });
      await expect(a.load(ctx(a as never))).rejects.toThrow(/DATA_GOV_API_KEY/);
    } finally {
      if (prev !== undefined) process.env.DATA_GOV_API_KEY = prev;
    }
  });
});
