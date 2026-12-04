// All fixture values below are SYNTHETIC test data, not real statistics.
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { publicLookup, routeTransport } from "../__fixtures__/test-transport";
import { applyObservationGuardrails, assertObservationInvariant, enforceMetricGuardrails } from "../ethics";
import { loadGeoManifest } from "../manifest";
import type { GeoAdapterPayload, GeoObservationInput } from "../types";
import {
  EEOC_ALLOWED_HOSTS,
  EEOC_CHARGES_MANIFEST,
  assertAllowedHttpsUrl,
  createEeocChargesAdapter,
  parseEeocRows,
  parseStrictCount,
  parseStrictNumber,
  safeRowsFromObjects,
  safeRowsFromText,
  strictYear,
} from "./eeoc-charges";
import {
  DOL_OFCCP_ALLOWED_HOSTS,
  DOL_OFCCP_MANIFEST,
  createDolOfccpAdapter,
  federalFiscalYear,
  parseOfccpRows,
} from "./dol-ofccp";

function obs(p: GeoAdapterPayload, metricCode: string, geoUnitId: string): GeoObservationInput {
  const o = p.observations.find((x) => x.metricCode === metricCode && x.geoUnitId === geoUnitId);
  if (!o) throw new Error(`no observation ${metricCode}@${geoUnitId}`);
  return o;
}

function expectGuardrailsHold(p: GeoAdapterPayload): void {
  for (const o of p.observations) {
    const { observation } = applyObservationGuardrails(o);
    expect(() => assertObservationInvariant(observation)).not.toThrow();
    // Adapters already emit invariant-safe rows: the guardrails change nothing.
    expect(observation.value).toBe(o.value);
    if (o.suppression && o.suppression !== "NONE") {
      expect(o.value).toBeNull();
      expect(o.numerator ?? null).toBeNull();
      expect(o.denominator ?? null).toBeNull();
    }
    if (o.value !== null) {
      expect(Number.isFinite(o.value)).toBe(true);
      expect(o.value).toBeGreaterThanOrEqual(0);
    }
  }
}

const ctx = (m: { manifest: never }) => ({ manifest: m.manifest });

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

describe("Phase 4 Title VII manifests", () => {
  it("load from datasets/ with matching slugs and the Title VII pillar", () => {
    for (const slug of ["eeoc-charges", "dol-ofccp"]) {
      const m = loadGeoManifest(slug);
      expect(m.slug).toBe(slug);
      expect(m.pillars).toEqual(["title_vii"]);
      expect(m.defaultScale).toBe("STATE");
      expect(m.redistributable).toBe(true);
      expect(m.sourceUrl.startsWith("https://")).toBe(true);
      expect(m.metrics.filter((x) => x.isDefault)).toHaveLength(1);
    }
  });

  it("never claims a direction for any EEOC or OFCCP metric", () => {
    for (const m of [EEOC_CHARGES_MANIFEST, DOL_OFCCP_MANIFEST]) {
      for (const metric of m.metrics) expect(metric.higherIsWorse, `${m.slug}:${metric.code}`).toBeNull();
    }
  });

  it("types EEOC bases as reported incidents blocked from rankings", () => {
    const bases = EEOC_CHARGES_MANIFEST.metrics.filter((m) => m.code !== "charges_total");
    expect(bases.map((m) => m.code).sort()).toEqual([
      "charges_pregnancy",
      "charges_pwfa",
      "charges_race",
      "charges_religion",
      "charges_retaliation",
      "charges_sex",
      "charges_sexual_harassment",
      "charges_title_vii",
    ]);
    for (const m of bases) {
      expect(m.measureType).toBe("REPORTED_INCIDENT");
      const guarded = enforceMetricGuardrails(m, "eeoc-charges").metric;
      expect(guarded.blockedFromCompositeRanking).toBe(true);
      expect(guarded.blockedFromBivariateRisk).toBe(true);
    }
    expect(EEOC_CHARGES_MANIFEST.metrics.find((m) => m.code === "charges_total")?.measureType).toBe("ADMIN_COUNT");
  });

  it("types OFCCP metrics as enforcement process / administrative counts", () => {
    const types = Object.fromEntries(DOL_OFCCP_MANIFEST.metrics.map((m) => [m.code, m.measureType]));
    expect(types).toEqual({
      ofccp_evaluations_closed: "ENFORCEMENT_PROCESS",
      ofccp_evaluations_with_violations: "ENFORCEMENT_PROCESS",
      ofccp_compensation_violations: "ENFORCEMENT_PROCESS",
      ofccp_financial_remedies: "ADMIN_COUNT",
      ofccp_class_members: "ADMIN_COUNT",
    });
  });
});

// ---------------------------------------------------------------------------
// Shared parsing helpers
// ---------------------------------------------------------------------------

describe("strict count parsing", () => {
  it("keeps literal zero and grouped integers", () => {
    expect(parseStrictCount("0")).toEqual({ value: 0, suppression: "NONE", malformed: false });
    expect(parseStrictCount(" 1,234 ")).toEqual({ value: 1234, suppression: "NONE", malformed: false });
  });

  it("maps blanks and markers to suppression, never 0", () => {
    expect(parseStrictCount("")).toMatchObject({ value: null, suppression: "NOT_REPORTED", malformed: false });
    expect(parseStrictCount("*")).toMatchObject({ value: null, suppression: "SUPPRESSED", malformed: false });
    expect(parseStrictCount("n/a")).toMatchObject({ value: null, suppression: "NOT_REPORTED", malformed: false });
  });

  it("rejects negative, fractional, exponent, non-finite and huge values as malformed", () => {
    for (const raw of ["-3", "-999", "2.5", "1e3", "Infinity", "NaN", "12abc", "9007199254740993", "1,23"]) {
      expect(parseStrictCount(raw), raw).toEqual({ value: null, suppression: "NOT_REPORTED", malformed: true });
    }
    expect(parseStrictNumber("2.5", { integer: false })).toMatchObject({ value: 2.5, suppression: "NONE" });
    expect(parseStrictNumber("-2.5", { integer: false })).toMatchObject({ value: null, malformed: true });
  });

  it("never resolves prototype names as sentinels", () => {
    for (const raw of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const r = parseStrictCount(raw);
      expect(r).toEqual({ value: null, suppression: "NOT_REPORTED", malformed: true });
      expect(typeof r.suppression).toBe("string");
    }
  });

  it("parses only real four-digit years", () => {
    expect(strictYear("2024")).toBe(2024);
    expect(strictYear("FY 2023")).toBe(2023);
    for (const raw of ["", "24", "2024.0", "1800", "abcd"]) expect(strictYear(raw)).toBeNaN();
  });
});

describe("prototype-pollution-safe rows", () => {
  it("refuses __proto__ / constructor / prototype headers in CSV and JSON", () => {
    expect(() => safeRowsFromText("State,__proto__\nCA,1", "T")).toThrow(/forbidden/);
    expect(() => safeRowsFromText("State,Constructor\nCA,1", "T")).toThrow(/forbidden/);
    expect(() => safeRowsFromText('[{"State":"CA","__proto__":{"polluted":true}}]', "T")).toThrow(/forbidden/);
    expect(() => safeRowsFromObjects([{ State: "CA", prototype: "x" }], "T")).toThrow(/forbidden/);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses duplicate headers after normalisation and non-object rows", () => {
    expect(() => safeRowsFromText("State,Race,race \nCA,1,2", "T")).toThrow(/duplicate/);
    expect(() => safeRowsFromObjects([["CA", 1]], "T")).toThrow(/not an object/);
    expect(() => safeRowsFromText('{"rows":[]}', "T")).toThrow(/array/);
    expect(() => safeRowsFromText("[{bad json", "T")).toThrow(/could not be parsed/);
  });

  it("handles a UTF-8 BOM, CRLF and quoted delimiters", () => {
    const [row] = safeRowsFromText(
      '\uFEFF"State","Fiscal Year","Note"\r\n"District of Columbia",2024,"quoted, value"\r\n',
      "T"
    );
    expect(row.get("state")).toBe("District of Columbia");
    expect(row.get("fiscal year")).toBe("2024");
    expect(row.get("note")).toBe("quoted, value");
  });

  it("returns Map rows keyed by normalised header and ignores nested values", () => {
    const [row] = safeRowsFromObjects([{ " Fiscal  Year ": 2024, State: "CA", nested: { a: 1 } }], "T");
    expect(row).toBeInstanceOf(Map);
    expect(row.get("fiscal year")).toBe("2024");
    expect(row.has("nested")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// EEOC charges
// ---------------------------------------------------------------------------

const EEOC_CSV = [
  "Fiscal Year,State,Total Charges,Title VII,Sex,Sexual Harassment,Race,Religion,Retaliation,Pregnancy,PWFA",
  "2024,CA,1000,600,300,120,250,40,500,30,12",
  "2024,Texas,800,*,200,,180,-4,400,2.5,0",
  "2024,48,999,999,999,999,999,999,999,999,999", // duplicate TX (FIPS) row
  "2024,Narnia,1,1,1,1,1,1,1,1,1",
  "2024,Total,9999,9999,9999,9999,9999,9999,9999,9999,9999",
  "2023,CA,5,5,5,5,5,5,5,5,5",
  "2024,NY,0,0,0,0,0,0,0,0,constructor",
].join("\n");

describe("EEOC charges adapter", () => {
  it("keeps the latest fiscal year and stores counts with total-charge denominators", () => {
    const p = parseEeocRows(safeRowsFromText(EEOC_CSV, "EEOC"));
    expect(p.release).toEqual({ label: "FY2024", vintage: "2024" });
    expect(obs(p, "charges_title_vii", "STATE:06")).toMatchObject({
      value: 600,
      numerator: 600,
      denominator: 1000,
      suppression: "NONE",
      periodStart: 2024,
      periodEnd: 2024,
    });
    expect(obs(p, "charges_total", "STATE:06")).toMatchObject({ value: 1000, numerator: null, denominator: null });
    expect(obs(p, "charges_pwfa", "STATE:06").value).toBe(12);
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "STATE:36", "STATE:48"]);
    expect(p.dropped).toBe(2); // Narnia + duplicate Texas row
    expect(p.warnings?.join(" ")).toMatch(/Narnia/);
    expect(p.observations.some((o) => o.value === 9999 || o.value === 999 || o.value === 5)).toBe(false);
  });

  it("stores suppressed, blank and malformed cells as NULL, never 0", () => {
    const p = parseEeocRows(safeRowsFromText(EEOC_CSV, "EEOC"));
    expect(obs(p, "charges_title_vii", "STATE:48")).toMatchObject({
      value: null,
      numerator: null,
      denominator: null,
      suppression: "SUPPRESSED",
    });
    expect(obs(p, "charges_sexual_harassment", "STATE:48")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "charges_religion", "STATE:48")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "charges_religion", "STATE:48").footnote).toMatch(/Malformed/);
    expect(obs(p, "charges_pregnancy", "STATE:48")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "charges_pwfa", "STATE:48")).toMatchObject({ value: 0, suppression: "NONE" });
    expect(obs(p, "charges_pwfa", "STATE:36")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    // A zero total gives no denominator (no divide-by-zero rates downstream).
    expect(obs(p, "charges_race", "STATE:36")).toMatchObject({ value: 0, denominator: null });
    expect(p.warnings?.join(" ")).toMatch(/3 malformed/);
    expectGuardrailsHold(p);
  });

  it("normalises DC and territories and drops duplicate state/FY rows in BOM/CRLF CSV", () => {
    const text = [
      '\uFEFF"Fiscal Year","State","Total Charges","Title VII"',
      '2024,"District of Columbia",100,60',
      '2024,"Puerto Rico",80,40',
      "2024,11,999,999", // duplicate DC by FIPS
    ].join("\r\n");
    const p = parseEeocRows(safeRowsFromText(text, "EEOC"));
    expect(obs(p, "charges_title_vii", "STATE:11").value).toBe(60);
    expect(obs(p, "charges_title_vii", "STATE:72").value).toBe(40);
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:11", "STATE:72"]);
    expect(p.dropped).toBe(1);
    expect(p.observations.some((o) => o.value === 999)).toBe(false);
  });

  it("honours an explicit fiscal year and column overrides", () => {
    const text = "FY,Jurisdiction,Harassment (Sex)\n2022,WA,17\n2023,WA,19";
    const p = parseEeocRows(safeRowsFromText(text, "EEOC"), {
      fiscalYear: 2022,
      columns: { fiscalYear: "FY", state: "Jurisdiction", metrics: { charges_sexual_harassment: "Harassment (Sex)" } },
    });
    expect(obs(p, "charges_sexual_harassment", "STATE:53")).toMatchObject({ value: 17, periodStart: 2022 });
    expect(p.warnings?.join(" ")).toMatch(/columns not found/);
    expect(() =>
      parseEeocRows(safeRowsFromText(text, "EEOC"), { columns: { metrics: { not_a_metric: "x" } } })
    ).toThrow(/Unknown EEOC metric/);
  });

  it("refuses a table without any fiscal year instead of guessing", () => {
    expect(() => parseEeocRows(safeRowsFromText("Fiscal Year,State,Race\n,CA,1", "EEOC"))).toThrow(/fiscal year/);
    expect(() => parseEeocRows([], { fiscalYear: 2024.5 })).toThrow(/integer/);
  });

  it("loads inline JSON rows and hashes them", async () => {
    const a = createEeocChargesAdapter({
      source: { kind: "rows", rows: [{ "Fiscal Year": 2024, State: "Oregon", Race: 7, "Total Charges": 70 }] },
    });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "charges_race", "STATE:41")).toMatchObject({ value: 7, numerator: 7, denominator: 70 });
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("downloads through safeFetch from www.eeoc.gov only", async () => {
    const url = "https://www.eeoc.gov/data/test-state-charges.csv";
    const transport = routeTransport({ [url]: { body: EEOC_CSV } });
    const a = createEeocChargesAdapter({
      source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } },
    });
    const p = await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(1);
    expect(p.release?.sourceUrl).toBe(url);
    expect(p.release?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(obs(p, "charges_retaliation", "STATE:06").value).toBe(500);
    expect(EEOC_ALLOWED_HOSTS).toEqual(["www.eeoc.gov"]);
  });

  it("refuses non-allowlisted, http and credentialed URLs before any request", async () => {
    const transport = routeTransport({});
    for (const url of [
      "https://evil.example/eeoc.csv",
      "http://www.eeoc.gov/data/x.csv",
      "https://user:pw@www.eeoc.gov/data/x.csv",
      "https://eeoc.gov.evil.example/x.csv",
      "https://www.eeoc.gov:8443/data/x.csv",
      "https://www.eeoc.gov.evil.example/x.csv",
    ]) {
      const a = createEeocChargesAdapter({
        source: {
          kind: "url",
          url,
          fetchOptions: { lookup: publicLookup, transport, additionalAllowedHosts: ["evil.example"] },
        },
      });
      await expect(a.load(ctx(a as never)), url).rejects.toThrow(/allowlist/);
    }
    expect(transport.requests).toHaveLength(0);
  });

  it("rejects redirects to a disallowed host or non-443 port", async () => {
    const url = "https://www.eeoc.gov/data/redirect.csv";
    for (const location of ["https://evil.example/stolen.csv", "https://www.eeoc.gov:8443/data.csv"]) {
      const transport = async () => ({ status: 302, headers: { location }, body: Readable.from([]) });
      const a = createEeocChargesAdapter({
        source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } },
      });
      await expect(a.load(ctx(a as never)), location).rejects.toThrow();
    }
  });

  it("fails on a non-2xx download", async () => {
    const url = "https://www.eeoc.gov/data/missing.csv";
    const transport = routeTransport({ [url]: { status: 404, body: "nope" } });
    const a = createEeocChargesAdapter({ source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } } });
    await expect(a.load(ctx(a as never))).rejects.toThrow(/status 404/);
  });
});

// ---------------------------------------------------------------------------
// DOL / OFCCP
// ---------------------------------------------------------------------------

const OFCCP_CSV = [
  "state,close_date,violation_found,violation_type,financial_remedy,class_members",
  "CA,2024-03-01,Y,Compensation discrimination,\"$1,000.50\",10",
  "CA,2023-10-15,N,,0,0", // FY2024 (October rolls forward)
  "CA,09/30/2024,yes,Hiring,250,3",
  "TX,2024-05-05,N,,0,0",
  "TX,2024-06-06,maybe,Pay disparity,-5,2", // unknown flag + malformed remedy
  "NY,2024-01-01,Y,Recordkeeping,,4", // blank remedy
  "ZZ,2024-01-01,Y,,1,1",
  "CA,2023-09-30,Y,,999,999", // FY2023
  "CA,2024-02-30,Y,,999,999", // rolled-over date
].join("\n");

describe("DOL OFCCP adapter", () => {
  it("derives the federal fiscal year strictly", () => {
    expect(federalFiscalYear("2023-10-01")).toBe(2024);
    expect(federalFiscalYear("2024-09-30")).toBe(2024);
    expect(federalFiscalYear("10/1/2024")).toBe(2025);
    expect(federalFiscalYear("2024-03-01T00:00:00Z")).toBe(2024);
    expect(federalFiscalYear("2024-02-29")).toBe(2024);
    for (const raw of ["", "2024-02-30", "2023-02-29", "13/01/2024", "2024", "yesterday", "2024-10-01T00:00:00-05:00"]) {
      expect(federalFiscalYear(raw)).toBeNaN();
    }
  });

  it("refuses non-443 ports and credentialed hosts before fetch", () => {
    expect(() => assertAllowedHttpsUrl("https://www.eeoc.gov/data/x.csv", EEOC_ALLOWED_HOSTS, "EEOC")).not.toThrow();
    expect(() => assertAllowedHttpsUrl("https://www.eeoc.gov:8443/data/x.csv", EEOC_ALLOWED_HOSTS, "EEOC")).toThrow(/allowlist/);
    expect(() => assertAllowedHttpsUrl("https://user:pw@www.eeoc.gov/x.csv", EEOC_ALLOWED_HOSTS, "EEOC")).toThrow(/allowlist/);
  });

  it("aggregates closed evaluations per state for the latest fiscal year", () => {
    const p = parseOfccpRows(safeRowsFromText(OFCCP_CSV, "OFCCP"));
    expect(p.release).toEqual({ label: "FY2024", vintage: "2024" });
    expect(obs(p, "ofccp_evaluations_closed", "STATE:06")).toMatchObject({ value: 3, suppression: "NONE", periodStart: 2024 });
    expect(obs(p, "ofccp_evaluations_with_violations", "STATE:06").value).toBe(2);
    expect(obs(p, "ofccp_compensation_violations", "STATE:06").value).toBe(1);
    expect(obs(p, "ofccp_financial_remedies", "STATE:06").value).toBeCloseTo(1250.5);
    expect(obs(p, "ofccp_class_members", "STATE:06").value).toBe(13);
    expect(p.units.map((u) => u.id).sort()).toEqual(["STATE:06", "STATE:36", "STATE:48"]);
    expect(p.dropped).toBe(2); // ZZ + rolled-over date
    expect(p.warnings?.join(" ")).toMatch(/ZZ/);
    expect(p.warnings?.join(" ")).toMatch(/1 OFCCP row\(s\) without a valid fiscal year/);
  });

  it("never stores a partial sum or 0 for blank / malformed amounts", () => {
    const p = parseOfccpRows(safeRowsFromText(OFCCP_CSV, "OFCCP"));
    expect(obs(p, "ofccp_financial_remedies", "STATE:48")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "ofccp_financial_remedies", "STATE:48").footnote).toMatch(/Malformed/);
    expect(obs(p, "ofccp_class_members", "STATE:48").value).toBe(2);
    expect(obs(p, "ofccp_financial_remedies", "STATE:36")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    // An unrecognised violation flag nulls the violations count for that state.
    expect(obs(p, "ofccp_evaluations_with_violations", "STATE:48")).toMatchObject({ value: null, suppression: "NOT_REPORTED" });
    expect(obs(p, "ofccp_compensation_violations", "STATE:48").value).toBe(1);
    expectGuardrailsHold(p);
  });

  it("nulls a state total when summed amounts overflow MAX_SAFE_INTEGER", () => {
    const huge = String(Number.MAX_SAFE_INTEGER);
    const text = [
      "state,close_date,financial_remedy,class_members",
      `CA,2024-01-01,${huge},1`,
      `CA,2024-01-02,${huge},1`,
    ].join("\n");
    const p = parseOfccpRows(safeRowsFromText(text, "OFCCP"));
    expect(obs(p, "ofccp_financial_remedies", "STATE:06")).toMatchObject({
      value: null,
      suppression: "NOT_REPORTED",
    });
    expect(obs(p, "ofccp_class_members", "STATE:06").value).toBe(2);
    expectGuardrailsHold(p);
  });

  it("does not count compensation categories on explicit no-violation rows", () => {
    const text = [
      "state,close_date,violation_found,violation_type",
      "CA,2024-01-01,Y,Compensation discrimination",
      "CA,2024-01-02,N,Compensation discrimination",
      "CA,2024-01-03,maybe,Pay disparity",
      "TX,2024-01-01,N,Wage violation",
    ].join("\n");
    const p = parseOfccpRows(safeRowsFromText(text, "OFCCP"));
    expect(obs(p, "ofccp_compensation_violations", "STATE:06").value).toBe(2);
    expect(obs(p, "ofccp_compensation_violations", "STATE:48").value).toBe(0);
  });

  it("treats blank amounts as zero only when explicitly told to", () => {
    const p = parseOfccpRows(safeRowsFromText(OFCCP_CSV, "OFCCP"), { blankAmountIsZero: true });
    expect(obs(p, "ofccp_financial_remedies", "STATE:36")).toMatchObject({ value: 0, suppression: "NONE" });
    // Malformed is still malformed.
    expect(obs(p, "ofccp_financial_remedies", "STATE:48").value).toBeNull();
  });

  it("prefers an explicit fiscal-year column and skips metrics whose columns are absent", () => {
    const text = "Fiscal Year,State,Close_Date\n2022,WA,2024-01-01\n2022,WA,\n2021,WA,2021-01-01";
    const p = parseOfccpRows(safeRowsFromText(text, "OFCCP"));
    expect(p.release?.vintage).toBe("2022");
    expect(obs(p, "ofccp_evaluations_closed", "STATE:53").value).toBe(2);
    expect(p.observations.map((o) => o.metricCode)).toEqual(["ofccp_evaluations_closed"]);
    expect(p.warnings?.filter((w) => /not found; metric skipped/.test(w))).toHaveLength(4);
  });

  it("refuses data without any fiscal year", () => {
    expect(() => parseOfccpRows(safeRowsFromText("state,close_date\nCA,", "OFCCP"))).toThrow(/fiscal year/);
  });

  it("downloads through safeFetch from the DOL allowlist only", async () => {
    const url = "https://enforcedata.dol.gov/test/ofccp.csv";
    const transport = routeTransport({ [url]: { body: OFCCP_CSV } });
    const a = createDolOfccpAdapter({ source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } } });
    const p = await a.load(ctx(a as never));
    expect(transport.requests).toHaveLength(1);
    expect(p.release?.sourceUrl).toBe(url);
    expect(obs(p, "ofccp_evaluations_closed", "STATE:06").value).toBe(3);
    expect(DOL_OFCCP_ALLOWED_HOSTS).toEqual(["enforcedata.dol.gov", "www.dol.gov"]);

    const bad = createDolOfccpAdapter({
      source: { kind: "url", url: "https://data.example.gov/ofccp.csv", fetchOptions: { lookup: publicLookup, transport } },
    });
    await expect(bad.load(ctx(bad as never))).rejects.toThrow(/allowlist/);
    expect(transport.requests).toHaveLength(1);
  });

  it("rejects a redirect outside the DOL allowlist", async () => {
    const url = "https://enforcedata.dol.gov/test/redirect.csv";
    const transport = async () => ({
      status: 302,
      headers: { location: "https://evil.example/ofccp.csv" },
      body: Readable.from([]),
    });
    const a = createDolOfccpAdapter({
      source: { kind: "url", url, fetchOptions: { lookup: publicLookup, transport } },
    });
    await expect(a.load(ctx(a as never))).rejects.toThrow();
  });

  it("loads JSON rows safely", async () => {
    const a = createDolOfccpAdapter({
      source: {
        kind: "text",
        text: JSON.stringify([{ state: "06", close_date: "2024-01-01", violation_found: "N" }]),
        sourceUrl: "https://www.dol.gov/x",
      },
    });
    const p = await a.load(ctx(a as never));
    expect(obs(p, "ofccp_evaluations_with_violations", "STATE:06").value).toBe(0);
    expect(p.release?.sourceUrl).toBe("https://www.dol.gov/x");
    const evil = createDolOfccpAdapter({
      source: { kind: "text", text: '[{"state":"CA","close_date":"2024-01-01","__proto__":{"x":1}}]' },
    });
    await expect(evil.load(ctx(evil as never))).rejects.toThrow(/forbidden/);
  });
});
