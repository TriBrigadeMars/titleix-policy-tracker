// All fixture values below are SYNTHETIC test data, not real statistics.
import { afterEach, describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { sha256Hex } from "../bulk";
import { loadGeoManifest } from "../manifest";
import type { GeoAdapterPayload, GeoObservationInput } from "../types";
import {
  ACS_MANIFEST,
  CENSUS_API_KEY_ENV,
  acsRequestUrl,
  censusCell,
  createAcsDisabilityAdapter,
  matrixFromText,
  parseAcsMatrix,
  type AcsMatrix,
  type AcsRequest,
} from "./acs-disability";
import {
  CDC_DHDS_DEFAULT_MAX_PAGES,
  CDC_DHDS_MANIFEST,
  CDC_DHDS_RESOURCE_ID_ENV,
  cdcDhdsPageUrl,
  createCdcDhdsAdapter,
  parseDhdsRows,
  parseDhdsText,
  type DhdsRow,
} from "./cdc-dhds";
import { createCrdcLeaAdapter, parseCrdcToLea } from "./crdc-lea";

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const o = p.observations.find((x) => x.metricCode === metricCode && x.geoUnitId === geoUnitId);
  if (!o) throw new Error(`no observation ${metricCode}@${geoUnitId}`);
  return o;
}

const ctx = (m: { manifest: never }) => ({ manifest: m.manifest });

// ---------------------------------------------------------------------------
// CDC DHDS
// ---------------------------------------------------------------------------

const dhdsRow = (over: Record<string, unknown> = {}): DhdsRow => ({
  year: "2023",
  locationabbr: "CA",
  locationdesc: "California",
  indicator: "Any disability",
  data_value: "24.1",
  low_confidence_limit: "23.0",
  high_confidence_limit: "25.2",
  data_value_footnote: "",
  stratificationcategory1: "Overall",
  stratification1: "Overall",
  ...over,
});

describe("CDC DHDS adapter", () => {
  const rows = [
    dhdsRow({}),
    dhdsRow({ indicator: "Cognitive disability", data_value: "", low_confidence_limit: "", high_confidence_limit: "" }),
    dhdsRow({ locationabbr: "TX", year: "2021", data_value: "30" }),
    dhdsRow({ locationabbr: "NY", stratification1: "Sex", data_value: "50" }),
    dhdsRow({ locationabbr: "US", locationdesc: "United States", data_value: "22.0" }),
    dhdsRow({ locationabbr: "QQ", locationdesc: "Unmapped" }),
    dhdsRow({ data_value: "99" }),
    dhdsRow({ indicator: "Independent living disability", data_value: "8.5" }),
  ];

  it("keeps the latest year's total rows and never turns a blank into 0", () => {
    const p = parseDhdsRows(rows);
    expect(p.release).toEqual({ label: "2023", vintage: "2023" });
    expect(obs(p, "disability_any", "STATE:06")).toMatchObject({
      value: 24.1,
      ciLow: 23,
      ciHigh: 25.2,
      suppression: "NONE",
      periodStart: 2023,
      periodEnd: 2023,
    });
    expect(obs(p, "disability_cognitive", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_independent_living", "STATE:06").value).toBe(8.5);
    expect(obs(p, "disability_any", "US")).toMatchObject({ value: 22, periodStart: 2023 });
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "US"]);
    expect(p.dropped).toBe(2); // unmapped location + duplicate metric/geo row
    expect(p.warnings?.[0]).toMatch(/QQ/);
    expect(p.observations.some((o) => o.value === 30 || o.value === 50 || o.value === 99)).toBe(false);
  });

  it("refuses rows without a survey year instead of treating blank as 0", () => {
    expect(() => parseDhdsRows([dhdsRow({ year: "" })])).toThrow(/survey year/);
  });

  it("never stores a negative or >100 percent prevalence from malformed cells", () => {
    const p = parseDhdsRows([
      dhdsRow({ data_value: "-3.2" }),
      dhdsRow({ indicator: "Cognitive disability", data_value: "140" }),
      dhdsRow({ indicator: "Hearing disability", data_value: "0" }),
      dhdsRow({ indicator: "Vision disability", data_value: "100" }),
    ]);
    expect(obs(p, "disability_any", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_cognitive", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    // 0 and 100 are genuine reported values, not suppression.
    expect(obs(p, "disability_hearing", "STATE:06")).toMatchObject({ value: 0, suppression: "NONE" });
    expect(obs(p, "disability_vision", "STATE:06")).toMatchObject({ value: 100, suppression: "NONE" });
  });

  it("rejects a Socrata envelope that is not a JSON array", async () => {
    const base = "https://data.cdc.gov/resource/test-envelope.json";
    const transport = routeTransport({
      [cdcDhdsPageUrl(base, 0, 2)]: { body: JSON.stringify({ error: "not found" }) },
    });
    const a = createCdcDhdsAdapter({
      source: { kind: "socrata", url: base, pageSize: 2, fetchOptions: { lookup: publicLookup, transport } },
    });
    await expect(a.load(ctx(a as never))).rejects.toThrow(/JSON array/);
  });

  it("pages the Socrata API through safeFetch with the DHDS host allowlist", async () => {
    const base = "https://data.cdc.gov/resource/test-1234.json";
    const transport = routeTransport({
      [cdcDhdsPageUrl(base, 0, 2)]: {
        body: JSON.stringify([dhdsRow({}), dhdsRow({ locationabbr: "TX" })]),
      },
      [cdcDhdsPageUrl(base, 1, 2)]: {
        body: JSON.stringify([dhdsRow({ locationabbr: "NY" })]),
      },
    });
    const a = createCdcDhdsAdapter({
      source: { kind: "socrata", url: base, pageSize: 2, fetchOptions: { lookup: publicLookup, transport } },
    });
    const p = await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(2);
    expect(transport.requests[0].headers.accept).toBe("application/json");
    expect(p.observations.map((o) => o.geoUnitId).sort()).toEqual(["STATE:06", "STATE:36", "STATE:48"]);
    expect(p.release?.sourceUrl).toBe(base);
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stops Socrata paging at maxPages even when the last page is full", async () => {
    const base = "https://data.cdc.gov/resource/test-cap.json";
    const transport = routeTransport({
      [cdcDhdsPageUrl(base, 0, 1)]: { body: JSON.stringify([dhdsRow({})]) },
      [cdcDhdsPageUrl(base, 1, 1)]: { body: JSON.stringify([dhdsRow({ locationabbr: "NY" })]) },
    });
    const a = createCdcDhdsAdapter({
      source: {
        kind: "socrata",
        url: base,
        pageSize: 1,
        maxPages: 1,
        fetchOptions: { lookup: publicLookup, transport },
      },
    });
    const p = await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(1);
    expect(p.observations.map((o) => o.geoUnitId)).toEqual(["STATE:06"]);
  });

  it("clamps requested Socrata pages to the hard safety cap", async () => {
    const base = "https://data.cdc.gov/resource/test-hard-cap.json";
    const routes: Record<string, { body: string }> = {};
    for (let page = 0; page < CDC_DHDS_DEFAULT_MAX_PAGES + 2; page++) {
      routes[cdcDhdsPageUrl(base, page, 1)] = {
        body: JSON.stringify([dhdsRow({ locationabbr: "CA", data_value: String(page) })]),
      };
    }
    const transport = routeTransport(routes);
    const a = createCdcDhdsAdapter({
      source: {
        kind: "socrata",
        url: base,
        pageSize: 1,
        maxPages: 9_999,
        fetchOptions: { lookup: publicLookup, transport },
      },
    });
    await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(CDC_DHDS_DEFAULT_MAX_PAGES);
  });

  it("requires a resource ID for live runs and refuses hosts off the allowlist", async () => {
    const prev = process.env[CDC_DHDS_RESOURCE_ID_ENV];
    delete process.env[CDC_DHDS_RESOURCE_ID_ENV];
    try {
      const a = createCdcDhdsAdapter({ source: { kind: "socrata" } });
      await expect(a.load(ctx(a as never))).rejects.toThrow(CDC_DHDS_RESOURCE_ID_ENV);
    } finally {
      if (prev !== undefined) process.env[CDC_DHDS_RESOURCE_ID_ENV] = prev;
    }

    const transport = routeTransport({});
    const evil = createCdcDhdsAdapter({
      source: {
        kind: "socrata",
        url: "https://evil.example/resource.json",
        fetchOptions: { lookup: publicLookup, transport },
      },
    });
    await expect(evil.load(ctx(evil as never))).rejects.toThrow(/allowlist/);
    expect(transport.requests).toHaveLength(0);
  });

  it("hashes row and delimited-text sources", async () => {
    const fromRows = await createCdcDhdsAdapter({ source: { kind: "rows", rows } }).load(
      { manifest: CDC_DHDS_MANIFEST }
    );
    expect(fromRows.release?.contentSha256).toBe(sha256Hex(JSON.stringify(rows)));

    const csv = [
      "year,locationabbr,locationdesc,indicator,data_value,low_confidence_limit,high_confidence_limit,data_value_footnote,stratificationcategory1,stratification1",
      "2023,CO,Colorado,Any disability,19.8,18.4,21.2,,Overall,Overall",
    ].join("\n");
    const fromText = await createCdcDhdsAdapter({ source: { kind: "text", text: csv } }).load(
      { manifest: CDC_DHDS_MANIFEST }
    );
    expect(obs(fromText, "disability_any", "STATE:08")).toMatchObject({ value: 19.8, ciLow: 18.4, ciHigh: 21.2 });
    expect(fromText.release?.contentSha256).toBe(sha256Hex(csv));
    expect(parseDhdsText(csv)).toHaveLength(1);
  });

  it("validates the checked-in manifest as an ADA/§504 state dataset", () => {
    expect(loadGeoManifest("cdc-dhds")).toMatchObject({
      defaultScale: "STATE",
      redistributable: true,
      pillars: ["ada_504"],
    });
    expect(CDC_DHDS_MANIFEST.slug).toBe("cdc-dhds");
  });
});

// ---------------------------------------------------------------------------
// Census ACS disability tables
// ---------------------------------------------------------------------------

const stateRequest: AcsRequest = { table: "S1810", scale: "STATE", vintage: 2023 };
const countyEmploymentRequest: AcsRequest = { table: "B18120", scale: "COUNTY", vintage: 2023 };

const stateMatrix: AcsMatrix = [
  ["NAME", "S1810_C02_001E", "S1810_C03_001E", "state"],
  ["California", "39000000", "7000000", "06"],
  ["Nevada", "3100000", "-666666666", "32"],
  ["Texas", "29000000", "", "48"],
];

describe("Census ACS disability adapter", () => {
  it("maps Census sentinels, blanks and nulls to NOT_REPORTED, never 0", () => {
    expect(censusCell("-666666666")).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell("-888888888")).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell("-999999999")).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell(null)).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell(undefined)).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell("")).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell("0")).toEqual({ value: 0, suppression: "NONE" });
    expect(censusCell("12,345")).toEqual({ value: 12345, suppression: "NONE" });
    expect(censusCell(-666666666)).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell(-888888888)).toEqual({ value: null, suppression: "NOT_REPORTED" });
    expect(censusCell(-999999999)).toEqual({ value: null, suppression: "NOT_REPORTED" });
  });

  it("parses S1810 at STATE scale and computes the disability share", () => {
    const p = parseAcsMatrix(stateMatrix, stateRequest);
    expect(obs(p, "disability_population", "STATE:06")).toMatchObject({
      value: 7000000,
      suppression: "NONE",
      periodStart: 2019,
      periodEnd: 2023,
    });
    expect(obs(p, "population_civilian_noninstitutional", "STATE:06").value).toBe(39000000);
    const share = obs(p, "disability_share", "STATE:06");
    expect(share.value).toBeCloseTo((7000000 / 39000000) * 100, 10);
    expect(share).toMatchObject({ numerator: 7000000, denominator: 39000000, suppression: "NONE" });
    expect(obs(p, "disability_population", "STATE:32")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_share", "STATE:32")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_population", "STATE:48")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "STATE:32", "STATE:48"]);
    expect(p.warnings).toEqual([]);
  });

  it("does not emit Infinity/NaN when a derived-share denominator is 0", () => {
    const matrix: AcsMatrix = [
      ["NAME", "S1810_C02_001E", "S1810_C03_001E", "state"],
      ["Wyoming", "0", "12", "56"],
      ["Vermont", "0", "0", "50"],
    ];
    const p = parseAcsMatrix(matrix, stateRequest);
    for (const geo of ["STATE:56", "STATE:50"]) {
      const share = obs(p, "disability_share", geo);
      expect(share).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
      expect(Number.isFinite(share.value as number) || share.value === null).toBe(true);
    }
  });

  it("never stores a negative or >100 percent derived share from malformed cells", () => {
    const matrix: AcsMatrix = [
      ["NAME", "S1810_C02_001E", "S1810_C03_001E", "state"],
      ["Ohio", "1000", "-12", "39"], // negative (non-sentinel) numerator
      ["Oregon", "100", "400", "41"], // numerator exceeds the denominator
      ["Iowa", "1000", "250", "19"], // valid 25 % share
    ];
    const p = parseAcsMatrix(matrix, stateRequest);
    expect(obs(p, "disability_share", "STATE:19")).toMatchObject({
      value: 25,
      numerator: 250,
      denominator: 1000,
      suppression: "NONE",
    });
    expect(obs(p, "disability_share", "STATE:39")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_share", "STATE:41")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
  });

  it("rejects a headerless matrix and drops ragged rows without inventing values", () => {
    // No header row: the first data row is read as a header and the missing
    // "state" column must fail loudly.
    expect(() =>
      parseAcsMatrix([["California", "39000000", "7000000", "06"]], stateRequest)
    ).toThrow(/state/);

    const ragged: AcsMatrix = [
      ["state", "NAME", "S1810_C02_001E", "S1810_C03_001E"],
      ["06", "California"], // variable cells missing → NOT_REPORTED, never 0
      ["32", "Nevada", "3100000"], // one variable cell missing
      ["Nevada"], // state cell missing → dropped
      [], // blank row → skipped
    ];
    const p = parseAcsMatrix(ragged, stateRequest);
    expect(p.dropped).toBe(1);
    expect(obs(p, "disability_population", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "population_civilian_noninstitutional", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "population_civilian_noninstitutional", "STATE:32")).toMatchObject({
      value: 3100000,
      suppression: "NONE",
    });
    expect(obs(p, "disability_share", "STATE:32")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "STATE:32"]);
  });

  it("rejects a response header that has none of the requested variables", () => {
    expect(() =>
      parseAcsMatrix([["NAME", "state"], ["California", "06"]], stateRequest)
    ).toThrow(/missing every requested variable/);
  });

  it("parses B18120 at COUNTY scale, adds parent states, and suppresses partial shares", () => {
    const matrix: AcsMatrix = [
      ["NAME", "B18120_001E", "B18120_006E", "B18120_008E", "state", "county"],
      ["Denver County, Colorado", "700000", "80000", "40000", "08", "031"],
      ["Alpine County, California", "-999999999", "-888888888", "-888888888", "06", "003"],
    ];
    const p = parseAcsMatrix(matrix, countyEmploymentRequest);
    expect(p.units.find((u) => u.id === "COUNTY:08031")).toMatchObject({
      scale: "COUNTY",
      parentId: "STATE:08",
      stateCode: "08",
    });
    expect(obs(p, "population_total_employment_status", "COUNTY:08031").value).toBe(700000);
    expect(obs(p, "employed_with_disability", "COUNTY:08031").value).toBe(40000);
    expect(obs(p, "disability_employment_share", "COUNTY:08031")).toMatchObject({
      value: 50,
      numerator: 40000,
      denominator: 80000,
    });
    expect(obs(p, "employed_with_disability", "COUNTY:06003")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "disability_employment_share", "COUNTY:06003")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
  });

  it("parses B18101 at COUNTY scale", () => {
    const request: AcsRequest = { table: "B18101", scale: "COUNTY", vintage: 2022 };
    const matrix: AcsMatrix = [
      ["NAME", "B18101_001E", "state", "county"],
      ["Denver County, Colorado", "720000", "08", "031"],
    ];
    const p = parseAcsMatrix(matrix, request);
    expect(obs(p, "population_total_age_sex_disability", "COUNTY:08031")).toMatchObject({
      value: 720000,
      periodStart: 2018,
      periodEnd: 2022,
    });
  });

  it("builds the Census request URL with the right subject/detail path", () => {
    const subject = new URL(acsRequestUrl(stateRequest));
    expect(subject.origin).toBe("https://api.census.gov");
    expect(subject.pathname).toBe("/data/2023/acs/acs5/subject");
    expect(subject.searchParams.get("get")).toBe(
      "NAME,S1810_C03_001E,S1810_C02_001E"
    );
    expect(subject.searchParams.get("for")).toBe("state:*");

    const detail = new URL(acsRequestUrl({ ...countyEmploymentRequest, withinState: "8" }));
    expect(detail.pathname).toBe("/data/2023/acs/acs5");
    expect(detail.searchParams.get("for")).toBe("county:*");
    expect(detail.searchParams.get("in")).toBe("state:08");
  });

  it("loads inline JSON and CSV fixtures at both scales", async () => {
    const adapter = createAcsDisabilityAdapter({
      source: {
        kind: "fixtures",
        fixtures: [
          { request: stateRequest, data: JSON.stringify(stateMatrix) },
          {
            request: countyEmploymentRequest,
            data: [
              "NAME,B18120_001E,B18120_006E,B18120_008E,state,county",
              '"Denver County, Colorado",700000,80000,40000,08,031',
            ].join("\n"),
          },
        ],
      },
    });
    const p = await adapter.load({ manifest: ACS_MANIFEST });
    expect(obs(p, "disability_share", "STATE:06").value).toBeCloseTo((7 / 39) * 100, 9);
    expect(obs(p, "disability_employment_share", "COUNTY:08031").value).toBe(50);
    expect(p.release).toMatchObject({ label: "2023", vintage: "2023", sourceUrl: null });
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(matrixFromText(JSON.stringify(stateMatrix))).toHaveLength(4);
    // State and county requests both land in one payload.
    expect(p.units.some((u) => u.id === "COUNTY:08031")).toBe(true);
  });

  describe("live API", () => {
    const prevKey = process.env[CENSUS_API_KEY_ENV];
    afterEach(() => {
      if (prevKey === undefined) delete process.env[CENSUS_API_KEY_ENV];
      else process.env[CENSUS_API_KEY_ENV] = prevKey;
    });

    it("sends the env key but never stores or hashes it", async () => {
      process.env[CENSUS_API_KEY_ENV] = "sekret-key";
      const clean = acsRequestUrl(stateRequest);
      const withKey = new URL(clean);
      withKey.searchParams.set("key", "sekret-key");
      const transport = routeTransport({ [withKey.href]: { body: JSON.stringify(stateMatrix) } });
      const adapter = createAcsDisabilityAdapter({
        source: {
          kind: "api",
          requests: [stateRequest],
          fetchOptions: { lookup: publicLookup, transport },
        },
      });
      const p = await adapter.load({ manifest: ACS_MANIFEST });
      expect(transport.requests[0].url.searchParams.get("key")).toBe("sekret-key");
      expect(p.release?.sourceUrl).toBe(clean);
      expect(p.release?.sourceUrl).not.toMatch(/key=/);
      expect(JSON.stringify(p)).not.toContain("sekret-key");
      expect(JSON.stringify(p)).not.toContain(encodeURIComponent("sekret-key"));
      expect(obs(p, "disability_population", "STATE:06").value).toBe(7000000);
    });

    it("redacts the key from fetch errors", async () => {
      const transport = routeTransport({});
      const adapter = createAcsDisabilityAdapter({
        source: {
          kind: "api",
          requests: [stateRequest],
          apiKey: "tok-XYZ",
          fetchOptions: { lookup: publicLookup, transport },
        },
      });
      const err = (await adapter.load({ manifest: ACS_MANIFEST }).catch((e: Error) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toContain("tok-XYZ");
      expect(err.message).toContain("[REDACTED]");
      expect("url" in err ? String((err as { url?: string }).url) : "").not.toContain("tok-XYZ");
    });

    it("redacts URL-encoded API key values from fetch errors", async () => {
      const apiKey = "tok/XYZ+space";
      const transport = routeTransport({});
      const adapter = createAcsDisabilityAdapter({
        source: {
          kind: "api",
          requests: [stateRequest],
          apiKey,
          fetchOptions: { lookup: publicLookup, transport },
        },
      });
      const err = (await adapter.load({ manifest: ACS_MANIFEST }).catch((e: Error) => e)) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).not.toContain(apiKey);
      expect(err.message).not.toContain(encodeURIComponent(apiKey));
      expect(err.message).toContain("[REDACTED]");
    });

    it("rejects an API body that is not a Census JSON matrix", async () => {
      const clean = acsRequestUrl(stateRequest);
      const transport = routeTransport({ [clean]: { body: "<html>oops</html>" } });
      const adapter = createAcsDisabilityAdapter({
        source: {
          kind: "api",
          requests: [stateRequest],
          apiKey: " ",
          fetchOptions: { lookup: publicLookup, transport },
        },
      });
      await expect(adapter.load({ manifest: ACS_MANIFEST })).rejects.toThrow(/JSON array/);
    });
  });

  it("validates the checked-in manifest as an ADA/§504 dataset", () => {
    expect(loadGeoManifest("acs-disability")).toMatchObject({
      defaultScale: "STATE",
      redistributable: true,
      pillars: ["ada_504"],
    });
    expect(ACS_MANIFEST.slug).toBe("acs-disability");
  });
});

// ---------------------------------------------------------------------------
// CRDC §504 LEA aggregates
// ---------------------------------------------------------------------------

describe("CRDC §504 LEA aggregation", () => {
  const csv = [
    "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_HBALLEGATIONS_SEX,SCH_504_ENROLLED,SCH_504_HBALLEGATIONS,SCH_504_SUSPENSIONS",
    "CO,0803360,Synthetic District,00001,3,100,2,5",
    "CO,0803360,Synthetic District,00002,2,50,-11,1",
    "CO,0803361,Other District,00003,-9,25,-9,-9",
  ].join("\n");

  it("sums §504 metrics while keeping Title IX metrics and reserve-code suppression", () => {
    const p = parseCrdcToLea(csv);
    expect(obs(p, "harassment_allegations_sex", "LEA:0803360")).toMatchObject({
      value: 5,
      suppression: "NONE",
    });
    expect(obs(p, "crdc_504_students_enrolled", "LEA:0803360")).toMatchObject({
      value: 150,
      suppression: "NONE",
    });
    expect(obs(p, "crdc_504_discipline_suspensions", "LEA:0803360")).toMatchObject({
      value: 6,
      suppression: "NONE",
    });
    expect(obs(p, "crdc_504_harassment_allegations", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
      footnote: "1 of 2 schools reported a reserve code",
    });
    // Not-applicable reserve codes (-9) are skipped, not summed as negatives.
    expect(obs(p, "crdc_504_students_enrolled", "LEA:0803361")).toMatchObject({
      value: 25,
      suppression: "NONE",
    });
    expect(p.units.find((u) => u.id === "LEA:0803360")).toMatchObject({ parentId: "STATE:08" });
  });

  it("keeps every CRDC metric direction-free and declares the ADA/§504 pillar", () => {
    const adapter = createCrdcLeaAdapter({ source: { kind: "text", text: csv } });
    expect(adapter.manifest.pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(adapter.manifest.metrics.every((m) => m.higherIsWorse === null)).toBe(true);
    expect(
      adapter.manifest.metrics.filter((m) => m.code.startsWith("crdc_504_")).map((m) => m.code)
    ).toEqual([
      "crdc_504_students_enrolled",
      "crdc_504_harassment_allegations",
      "crdc_504_discipline_suspensions",
    ]);
  });
});
