// All fixture values below are SYNTHETIC test data, not real statistics.
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";

import type { SafeTransport } from "@/lib/net/safe-fetch";

import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { loadGeoManifest } from "../manifest";
import type { GeoAdapterPayload, GeoObservationInput } from "../types";
import { CRDC_MANIFEST, crdcCellValue, createCrdcLeaAdapter, parseCrdcToLea } from "./crdc-lea";
import {
  CRT_FORWARD_MANIFEST,
  CRT_FORWARD_METRICS,
  createCrtForwardAdapter,
  normalizeCrtKey,
  parseCrtForward,
  parseCrtForwardRows,
  sanitizeCrtRow,
} from "./crt-forward";

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const found = p.observations.find((o) => o.metricCode === metricCode && o.geoUnitId === geoUnitId);
  if (!found) throw new Error(`no observation ${metricCode} @ ${geoUnitId}`);
  return found;
}

// ---------------------------------------------------------------------------
// CRDC Title VI LEA aggregates
// ---------------------------------------------------------------------------

describe("CRDC Title VI LEA aggregates", () => {
  it("declares discipline and AP/STEM access metrics for every CRDC race/ethnicity group", () => {
    const codes = CRDC_MANIFEST.metrics.map((m) => m.code);
    for (const measure of ["enrollment", "oss", "expulsions", "law_enforcement_referrals", "ap_enrollment", "calculus_enrollment"]) {
      for (const race of ["hi", "am", "as", "hp", "bl", "wh", "tr"]) {
        expect(codes).toContain(`crdc_title_vi_${measure}_${race}`);
      }
    }
    expect(CRDC_MANIFEST.pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
  });

  it("keeps every CRDC metric direction-free ADMIN_COUNT and preserves the Title IX / §504 metrics", () => {
    expect(CRDC_MANIFEST.metrics.every((m) => m.higherIsWorse === null)).toBe(true);
    const titleVi = CRDC_MANIFEST.metrics.filter((m) => m.code.startsWith("crdc_title_vi_"));
    expect(titleVi).toHaveLength(42);
    expect(titleVi.every((m) => m.measureType === "ADMIN_COUNT" && !m.isDefault)).toBe(true);
    expect(CRDC_MANIFEST.metrics.filter((m) => m.code.startsWith("crdc_504_"))).toHaveLength(3);
    expect(CRDC_MANIFEST.metrics.find((m) => m.isDefault)?.code).toBe("harassment_allegations_sex");
    expect(loadGeoManifest("crdc-lea")).toEqual(CRDC_MANIFEST);
  });

  it("sums sex-split columns and exact columns to the district", () => {
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_BL_M,SCH_ENR_BL_F,SCH_DISC_OSS_BL_M,SCH_DISC_OSS_BL_F,SCH_DISC_REF_WH,SCH_APENR_HI_M,SCH_APENR_HI_F",
      "CO,0803360,Synthetic District,00001,40,38,3,1,2,5,6",
      "CO,0803360,Synthetic District,00002,10,12,0,2,1,-9,-9",
    ].join("\n");
    const p = parseCrdcToLea(csv);
    expect(obs(p, "crdc_title_vi_enrollment_bl", "LEA:0803360")).toMatchObject({ value: 100, suppression: "NONE" });
    expect(obs(p, "crdc_title_vi_oss_bl", "LEA:0803360")).toMatchObject({ value: 6, suppression: "NONE" });
    expect(obs(p, "crdc_title_vi_law_enforcement_referrals_wh", "LEA:0803360")).toMatchObject({ value: 3 });
    // Second school has no AP (-9 not-applicable in both halves): skipped, not suppressed.
    expect(obs(p, "crdc_title_vi_ap_enrollment_hi", "LEA:0803360")).toMatchObject({ value: 11, suppression: "NONE" });
    // Columns absent from the file are NOT_REPORTED, never 0.
    expect(obs(p, "crdc_title_vi_expulsions_bl", "LEA:0803360")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
  });

  it("suppresses a district total when either sex half carries a reserve code", () => {
    for (const code of ["-3", "-5", "-6", "-8", "-11"]) {
      const csv = [
        "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_DISC_EXP_AM_M,SCH_DISC_EXP_AM_F,SCH_MATHENR_CALC_AS",
        "CO,0803360,Synthetic District,00001,1,1,4",
        `CO,0803360,Synthetic District,00002,2,${code},${code}`,
      ].join("\n");
      const p = parseCrdcToLea(csv);
      expect(obs(p, "crdc_title_vi_expulsions_am", "LEA:0803360"), code).toMatchObject({
        value: null,
        suppression: "SUPPRESSED",
        footnote: "1 of 2 schools reported a reserve code",
      });
      expect(obs(p, "crdc_title_vi_calculus_enrollment_as", "LEA:0803360"), code).toMatchObject({
        value: null,
        suppression: "SUPPRESSED",
      });
    }
  });

  it("suppresses any other negative code, including -1, -2 and -99", () => {
    for (const code of ["-1", "-2", "-99"]) {
      const csv = [
        "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_WH",
        "CO,0803360,Synthetic District,00001,10",
        `CO,0803360,Synthetic District,00002,${code}`,
      ].join("\n");
      expect(obs(parseCrdcToLea(csv), "crdc_title_vi_enrollment_wh", "LEA:0803360"), code).toMatchObject({
        value: null,
        suppression: "SUPPRESSED",
      });
    }
  });

  it("suppresses fractional counts and sums past Number.MAX_SAFE_INTEGER instead of shipping them", () => {
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_TR,SCH_ENR_HP_M,SCH_ENR_HP_F",
      "CO,0803360,Synthetic District,00001,2.5,3,4",
      "CO,0803360,Synthetic District,00002,3,1.5,2",
      "CO,0803495,Other District,00001,9007199254740991,1,1",
      "CO,0803495,Other District,00002,9007199254740991,1,1",
    ].join("\n");
    const p = parseCrdcToLea(csv);
    // A fractional exact column (2.5) or sex half (1.5) suppresses the metric.
    expect(obs(p, "crdc_title_vi_enrollment_tr", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
      footnote: "1 of 2 schools reported a non-integer count",
    });
    expect(obs(p, "crdc_title_vi_enrollment_hp", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
    });
    // Each cell is a safe integer, but the district sum overflows precision.
    expect(obs(p, "crdc_title_vi_enrollment_tr", "LEA:0803495")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
      footnote: "1 of 2 schools reported a non-integer count",
    });
    expect(obs(p, "crdc_title_vi_enrollment_hp", "LEA:0803495")).toMatchObject({
      value: 4,
      suppression: "NONE",
    });
  });

  it("suppresses a sex-split school sum that exceeds integer precision", () => {
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_AS_M,SCH_ENR_AS_F",
      "CO,0803360,Synthetic District,00001,9007199254740991,1",
    ].join("\n");
    expect(obs(parseCrdcToLea(csv), "crdc_title_vi_enrollment_as", "LEA:0803360")).toMatchObject({
      value: null,
      suppression: "SUPPRESSED",
      footnote: "1 of 1 schools reported a non-integer count",
    });
  });

  it("skips duplicate school rows (same LEAID + SCHID) instead of double-counting", () => {
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_BL",
      "CO,0803360,Synthetic District,00001,10",
      "CO,0803360,Synthetic District,00002,5",
      "CO,0803360,Synthetic District,00001,10",
    ].join("\n");
    const p = parseCrdcToLea(csv);
    expect(obs(p, "crdc_title_vi_enrollment_bl", "LEA:0803360")).toMatchObject({
      value: 15,
      suppression: "NONE",
    });
    expect(p.dropped).toBe(1);
    expect(p.warnings).toEqual(["1 duplicate school rows (same LEAID + SCHID) skipped"]);
  });

  it("sums a valid sex-half with a not-applicable half and ignores blanks/non-finite cells", () => {
    const na = new Set([-9]);
    expect(crdcCellValue({ SCH_ENR_BL_M: "12", SCH_ENR_BL_F: "-9" }, "SCH_ENR_BL", na)).toBe(12);
    expect(crdcCellValue({ SCH_ENR_BL_M: "-9", SCH_ENR_BL_F: "8" }, "SCH_ENR_BL", na)).toBe(8);
    expect(crdcCellValue({ SCH_ENR_BL_M: "4", SCH_ENR_BL_F: "-5" }, "SCH_ENR_BL", na)).toBe(-5);
    expect(crdcCellValue({ SCH_ENR_BL_M: "NaN", SCH_ENR_BL_F: "3" }, "SCH_ENR_BL", na)).toBe(3);
    expect(crdcCellValue({ SCH_ENR_BL_M: "Infinity", SCH_ENR_BL_F: "1" }, "SCH_ENR_BL", na)).toBe(1);
    expect(crdcCellValue({ SCH_ENR_BL_M: "-Infinity", SCH_ENR_BL_F: "2" }, "SCH_ENR_BL", na)).toBe(2);
    expect(crdcCellValue({ SCH_ENR_BL_M: "", SCH_ENR_BL_F: "2" }, "SCH_ENR_BL", na)).toBe(2);
    expect(crdcCellValue({ SCH_ENR_BL: "not-a-number" }, "SCH_ENR_BL", na)).toBeNull();
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_AS_M,SCH_ENR_AS_F",
      "CO,0803360,D,1,10,5",
      "CO,0803360,D,2,3,-9",
    ].join("\n");
    expect(obs(parseCrdcToLea(csv), "crdc_title_vi_enrollment_as", "LEA:0803360")).toMatchObject({
      value: 18,
      suppression: "NONE",
    });
  });

  it("prefers an exact column over its sex-split halves and honours custom not-applicable codes", () => {
    const na = new Set([-9]);
    expect(crdcCellValue({ SCH_ENR_WH: "7", SCH_ENR_WH_M: "100" }, "SCH_ENR_WH", na)).toBe(7);
    expect(crdcCellValue({ SCH_ENR_WH_M: "-9", SCH_ENR_WH_F: "-9" }, "SCH_ENR_WH", na)).toBe(-9);
    expect(crdcCellValue({ SCH_ENR_WH_M: "", SCH_ENR_WH_F: "" }, "SCH_ENR_WH", na)).toBeNull();
    expect(crdcCellValue({}, "SCH_ENR_WH", na)).toBeNull();
    const csv = ["LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_TR", "CO,0803360,D,1,4", "CO,0803360,D,2,-3"].join("\n");
    expect(obs(parseCrdcToLea(csv, { notApplicableCodes: [-3, -9] }), "crdc_title_vi_enrollment_tr", "LEA:0803360")).toMatchObject({
      value: 4,
      suppression: "NONE",
    });
  });

  it("still aggregates the existing Title IX harassment and §504 metrics alongside Title VI", () => {
    const csv = [
      "LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_HBALLEGATIONS_SEX,SCH_HBALLEGATIONS_RAC,SCH_504_ENROLLED,SCH_ENR_BL",
      "CO,0803360,Synthetic District,00001,3,1,90,20",
      "CO,0803360,Synthetic District,00002,2,-9,10,-5",
    ].join("\n");
    const p = parseCrdcToLea(csv);
    expect(obs(p, "harassment_allegations_sex", "LEA:0803360")).toMatchObject({ value: 5 });
    expect(obs(p, "harassment_allegations_race", "LEA:0803360")).toMatchObject({ value: 1 });
    expect(obs(p, "crdc_504_students_enrolled", "LEA:0803360")).toMatchObject({ value: 100 });
    expect(obs(p, "crdc_title_vi_enrollment_bl", "LEA:0803360")).toMatchObject({ value: null, suppression: "SUPPRESSED" });
  });

  it("loads through the adapter", async () => {
    const csv = ["LEA_STATE,LEAID,LEA_NAME,SCHID,SCH_ENR_HI", "CO,0803360,D,1,12"].join("\n");
    const payload = await createCrdcLeaAdapter({ source: { kind: "text", text: csv } }).load({ manifest: CRDC_MANIFEST });
    expect(obs(payload, "crdc_title_vi_enrollment_hi", "LEA:0803360")).toMatchObject({ value: 12 });
    expect(payload.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// UCLA CRT Forward archive importer
// ---------------------------------------------------------------------------

describe("CRT Forward manifest", () => {
  it("is not redistributable and says why", () => {
    expect(CRT_FORWARD_MANIFEST.redistributable).toBe(false);
    expect(CRT_FORWARD_MANIFEST.license).toMatch(/redistribution terms/i);
    expect(CRT_FORWARD_MANIFEST.license).toMatch(/desktop bundling/i);
    expect(CRT_FORWARD_MANIFEST.pillars).toEqual(["title_vi"]);
    expect(CRT_FORWARD_MANIFEST.defaultScale).toBe("STATE");
    expect(loadGeoManifest("crt-forward")).toEqual(CRT_FORWARD_MANIFEST);
  });

  it("declares direction-free ADMIN_COUNT metrics", () => {
    expect(CRT_FORWARD_MANIFEST.metrics.map((m) => m.code)).toEqual(Object.values(CRT_FORWARD_METRICS));
    expect(CRT_FORWARD_MANIFEST.metrics.every((m) => m.measureType === "ADMIN_COUNT" && m.higherIsWorse === null)).toBe(true);
  });
});

describe("CRT Forward archive parsing", () => {
  const csv = [
    "Measure ID,State,Level of Government,Status,Date Introduced",
    "m1,Texas,State,Adopted,2021-06-15",
    "m2,TX,School Board,Introduced,2023-01-10",
    "m3,Texas,State Legislature,Not adopted,2022-03-01",
    "m1,Texas,State,Adopted,2021-06-15",
    "m4,06,Local,Enacted,2024-02-02",
    "m5,Federal,Federal,Introduced,2022-01-01",
    "m6,Atlantis,State,Adopted,2022-01-01",
  ].join("\n");

  it("counts measures per state by status and level, deduping by id", () => {
    const p = parseCrtForward(csv);
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:48")).toMatchObject({ value: 3, suppression: "NONE" });
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:48")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.pending, "STATE:48")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.stateLevel, "STATE:48")).toMatchObject({ value: 2 });
    expect(obs(p, CRT_FORWARD_METRICS.localLevel, "STATE:48")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:06")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:48")).toMatchObject({ periodStart: 2021, periodEnd: 2024 });
    expect(p.dropped).toBe(2);
    expect(p.warnings).toEqual(
      expect.arrayContaining([
        "1 federal-level rows dropped (no state unit)",
        "1 duplicate measure ids skipped",
        "1 rows had an unrecognised status and count only toward the total",
      ])
    );
    expect(p.units.map((u) => u.id)).toEqual(["STATE:06", "STATE:48"]);
  });

  it("never treats 'Not adopted' as adopted (exact-token matching)", () => {
    const p = parseCrtForward(["state,status", "OK,not adopted", "OK,adopted"].join("\n"));
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:40")).toMatchObject({ value: 1 });
  });

  it("normalises states: case, underscores, repeated spaces, DC spellings, territories", () => {
    const csv = [
      "measure_id,state,status",
      "n1,NEW_HAMPSHIRE,adopted",
      'n2,"new  hampshire",adopted',
      "n3,D.C.,adopted",
      "n4,Washington DC,adopted",
      "n5,PR,adopted",
      "n6,U.S.,adopted",
    ].join("\n");
    const p = parseCrtForward(csv);
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:33")).toMatchObject({ value: 2 });
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:11")).toMatchObject({ value: 2 });
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:72")).toMatchObject({ value: 1 });
    expect(p.dropped).toBe(1);
    expect(p.warnings).toEqual(expect.arrayContaining(["1 federal-level rows dropped (no state unit)"]));
  });

  it("dedupes ids case-insensitively but keeps the same id in different states distinct", () => {
    const p = parseCrtForward(
      ["measure_id,state,status", "m1,Texas,adopted", " M1 ,TX,pending", "m1,California,adopted"].join("\n")
    );
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:48")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:48")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.pending, "STATE:48")).toMatchObject({ value: 0 });
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:06")).toMatchObject({ value: 1 });
    expect(p.warnings).toContain("1 duplicate measure ids skipped");
  });

  it("handles a BOM, quoted cells with embedded newlines, commas and escaped quotes", () => {
    const text = [
      "\uFEFFmeasure_id,state,status,notes",
      'm1,"Iowa","Signed\ninto law","a ""quoted"", note"',
      'm2,"New York",introduced,"another, note"',
    ].join("\r\n");
    const p = parseCrtForward(text);
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:19")).toMatchObject({ value: 1 });
    expect(obs(p, CRT_FORWARD_METRICS.pending, "STATE:36")).toMatchObject({ value: 1 });
  });

  it("reports breakdowns the archive cannot support as NOT_REPORTED, not 0", () => {
    const p = parseCrtForward(["state", "Florida", "Florida"].join("\n"));
    expect(obs(p, CRT_FORWARD_METRICS.total, "STATE:12")).toMatchObject({ value: 2 });
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:12")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, CRT_FORWARD_METRICS.localLevel, "STATE:12")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
  });

  it("zero-fills absent states only when asked", () => {
    const text = ["state,status", "Iowa,adopted"].join("\n");
    expect(parseCrtForward(text).units).toHaveLength(1);
    const filled = parseCrtForward(text, { zeroFillStates: true, periodStart: 2020, periodEnd: 2025 });
    expect(filled.units.length).toBeGreaterThan(50);
    expect(obs(filled, CRT_FORWARD_METRICS.total, "STATE:56")).toMatchObject({ value: 0, periodStart: 2020, periodEnd: 2025 });
  });

  it("accepts JSON arrays and { rows } objects", () => {
    const rows = [
      { state: "VA", status: "Signed", level: "Governor" },
      { state: "VA", status: "pending", level: "school district" },
    ];
    for (const text of [JSON.stringify(rows), JSON.stringify({ rows })]) {
      const p = parseCrtForward(text);
      expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:51")).toMatchObject({ value: 1 });
      expect(obs(p, CRT_FORWARD_METRICS.pending, "STATE:51")).toMatchObject({ value: 1 });
      expect(obs(p, CRT_FORWARD_METRICS.localLevel, "STATE:51")).toMatchObject({ value: 1 });
    }
  });

  it("rejects malformed archives with clear errors", () => {
    expect(() => parseCrtForward("[not json")).toThrow(/not valid JSON/);
    expect(() => parseCrtForward('{"data": []}')).toThrow(/rows/);
    expect(() => parseCrtForward("foo,bar\n1,2")).toThrow(/state column/);
    expect(() => parseCrtForwardRows("State,state\nTX,TX")).toThrow(/Duplicate/);
  });

  it("supports column overrides", () => {
    const p = parseCrtForward(["Where,Outcome", "Ohio,adopted"].join("\n"), {
      columns: { state: ["Where"], status: ["Outcome"] },
    });
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:39")).toMatchObject({ value: 1 });
  });
});

describe("CRT Forward prototype-pollution safety", () => {
  it("drops __proto__ / constructor / prototype keys from JSON rows", () => {
    const text = '[{"__proto__": {"polluted": "yes"}, "constructor": "x", "prototype": "y", "state": "NV", "status": "adopted"}]';
    const p = parseCrtForward(text);
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:32")).toMatchObject({ value: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const [row] = parseCrtForwardRows(text);
    expect(Object.getPrototypeOf(row)).toBeNull();
    expect(Object.keys(row).sort()).toEqual(["state", "status"]);
  });

  it("drops dangerous CSV headers and non-scalar JSON cells", () => {
    const [row] = parseCrtForwardRows(["__proto__,state,constructor", "x,NV,y"].join("\n"));
    expect(Object.keys(row)).toEqual(["state"]);
    expect(Object.getPrototypeOf(row)).toBeNull();
    expect(sanitizeCrtRow({ state: { toString: () => "NV" }, status: ["adopted"], n: 3 })).toEqual(
      Object.assign(Object.create(null), { n: "3" })
    );
    expect(sanitizeCrtRow(null)).toBeNull();
    expect(sanitizeCrtRow([1, 2])).toBeNull();
    expect(sanitizeCrtRow({ Constructor: "x", state: "NV" })).toEqual(Object.assign(Object.create(null), { state: "NV" }));
    expect(normalizeCrtKey("﻿ Level of Government ")).toBe("level_of_government");
  });

  it("reads JSON rows only from an own property, not a look-alike wrapper", () => {
    expect(() => parseCrtForward("{}")).toThrow(/rows/);
    expect(() => parseCrtForward('{"data":[{"state":"CO","status":"adopted"}]}')).toThrow(/rows/);
    const p = parseCrtForward(JSON.stringify({ rows: [{ state: "WY", status: "adopted" }] }));
    expect(obs(p, CRT_FORWARD_METRICS.adopted, "STATE:56")).toMatchObject({ value: 1 });
  });
});

describe("createCrtForwardAdapter", () => {
  const body = ["state,status", "Utah,adopted"].join("\n");

  it("loads a local text source", async () => {
    const payload = await createCrtForwardAdapter({ source: { kind: "text", text: body } }).load({
      manifest: CRT_FORWARD_MANIFEST,
    });
    expect(obs(payload, CRT_FORWARD_METRICS.adopted, "STATE:49")).toMatchObject({ value: 1 });
    expect(payload.release?.sourceUrl).toBeNull();
  });

  it("fetches a remote archive through safeFetch from the CRT Forward host only", async () => {
    const url = "https://crtforward.law.ucla.edu/archive.csv";
    const transport = routeTransport({ [url]: { body } });
    const adapter = createCrtForwardAdapter({
      source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } },
    });
    const payload = await adapter.load({ manifest: CRT_FORWARD_MANIFEST });
    expect(obs(payload, CRT_FORWARD_METRICS.total, "STATE:49")).toMatchObject({ value: 1 });
    expect(transport.requests).toHaveLength(1);

    const evil = createCrtForwardAdapter({
      source: { kind: "url", url: "https://www.courtlistener.com/archive.csv", fetchOptions: { lookup: publicLookup, transport } },
    });
    await expect(evil.load({ manifest: CRT_FORWARD_MANIFEST })).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    const insecure = createCrtForwardAdapter({
      source: { kind: "url", url: "http://crtforward.law.ucla.edu/archive.csv", fetchOptions: { lookup: publicLookup, transport } },
    });
    await expect(insecure.load({ manifest: CRT_FORWARD_MANIFEST })).rejects.toMatchObject({ code: "INVALID_URL" });
    expect(transport.requests).toHaveLength(1);
  });

  it("rejects HTTP errors and does not follow redirects", async () => {
    const url = "https://crtforward.law.ucla.edu/archive.csv";
    const respond = (status: number, headers: Record<string, string> = {}): SafeTransport =>
      async () => ({ status, headers, body: Readable.from([Buffer.from(body)]) });
    const failing = createCrtForwardAdapter({
      source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport: respond(404) } },
    });
    await expect(failing.load({ manifest: CRT_FORWARD_MANIFEST })).rejects.toThrow(/404|status/i);

    const requested: string[] = [];
    const redirect: SafeTransport = async (req) => {
      requested.push(req.url.href);
      return {
        status: 302,
        headers: { location: "https://evil.example/archive.csv" },
        body: Readable.from([Buffer.from("")]),
      };
    };
    const redirected = createCrtForwardAdapter({
      source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport: redirect } },
    });
    await expect(redirected.load({ manifest: CRT_FORWARD_MANIFEST })).rejects.toThrow(/redirect/i);
    expect(requested).toEqual([url]);
  });
});
