// All fixture values are SYNTHETIC test data; the codes are real FIPS shapes.
import { describe, expect, it } from "vitest";
import {
  DETECTED_GEO_KINDS,
  detectGeoColumn,
  normalizeGeoCode,
  normalizeGeoKey,
} from "./geo-detect";

function rowsFor(header: string, values: readonly string[]): Record<string, string>[] {
  return values.map((value, index) => ({ [header]: value, seq: String(index + 1) }));
}

function detect(header: string, values: readonly string[]) {
  return detectGeoColumn([header, "seq"], rowsFor(header, values));
}

describe("detectGeoColumn — state", () => {
  it("detects USPS codes, including DC and PR", () => {
    const result = detect("state", ["CA", "TX", "DC", "PR", "ny"]);
    expect(result).toMatchObject({
      column: "state",
      detectedKind: "STATE",
      needsDisambiguation: false,
      candidates: [],
      matchRate: 1,
      zeroPadRecoveredCount: 0,
    });
  });

  it("detects 2-digit state FIPS", () => {
    expect(detect("state_fips", ["06", "48", "11"])).toMatchObject({
      column: "state_fips",
      detectedKind: "STATE",
    });
  });

  it("ignores a column of non-state two-letter codes", () => {
    expect(detect("status", ["OK", "NO", "GO"]).detectedKind).toBe("NONE");
  });
});

describe("detectGeoColumn — county", () => {
  it("detects 5-digit county FIPS", () => {
    const result = detect("county_fips", ["06037", "48201", "11001"]);
    expect(result).toMatchObject({
      column: "county_fips",
      detectedKind: "COUNTY",
      needsDisambiguation: false,
      matchRate: 1,
      zeroPadRecoveredCount: 0,
    });
  });

  it("recovers a 4-digit Excel zero-pad loss when the header names county / FIPS", () => {
    const result = detect("county_fips", ["6037", "6039", "6075"]);
    expect(result.detectedKind).toBe("COUNTY");
    expect(result.zeroPadRecoveredCount).toBe(3);
    expect(normalizeGeoKey("6037", result.detectedKind)).toBe("COUNTY:06037");
  });

  it("recovers a 4-digit loss from the state prefix alone, and mixes with 5-digit rows", () => {
    const result = detect("geography", ["6037", "06059"]);
    expect(result.detectedKind).toBe("COUNTY");
    expect(result.zeroPadRecoveredCount).toBe(1);
    expect(result.needsDisambiguation).toBe(false);
  });

  it("does not read a calendar-year column as truncated county FIPS", () => {
    const result = detect("year", ["2025", "2024", "2023"]);
    expect(result.detectedKind).not.toBe("COUNTY");
    expect(result.column).toBeNull();
  });

  it("does not recover 1999/2024 as county FIPS, even on a county header", () => {
    expect(detect("county_fips", ["2024", "1999", "2020"]).detectedKind).toBe("NONE");
    expect(detect("geoid", ["2024", "1999"]).detectedKind).toBe("NONE");
    expect(normalizeGeoKey("2024", "COUNTY")).toBe("COUNTY:02024");
  });

  it("rejects a 5-digit value whose prefix is not a state FIPS", () => {
    expect(normalizeGeoCode("99999", "COUNTY")).toBeNull();
    expect(normalizeGeoCode("06037", "COUNTY")).toBe("06037");
  });
});

describe("detectGeoColumn — tract and block group", () => {
  it("detects an 11-digit tract GEOID", () => {
    const result = detect("tract", ["06037000100", "06037000101"]);
    expect(result).toMatchObject({ column: "tract", detectedKind: "TRACT", matchRate: 1 });
  });

  it("detects a 12-digit block group GEOID", () => {
    const result = detect("blkgrp", ["060370001001", "060370001002"]);
    expect(result).toMatchObject({ column: "blkgrp", detectedKind: "BLOCK_GROUP" });
  });

  it("prefers tract over block group for an 11-digit column without a header hint", () => {
    expect(detect("geoid", ["06037000100"]).detectedKind).toBe("TRACT");
  });

  it("recovers a 10-digit tract that lost its leading zero", () => {
    expect(normalizeGeoKey("6037000100", "TRACT")).toBe("TRACT:06037000100");
  });
});

describe("detectGeoColumn — ZCTA vs county FIPS", () => {
  it("detects a 5-digit ZCTA when the header names it, with no disambiguation", () => {
    const result = detect("zip", ["02134", "90210", "10001"]);
    expect(result).toMatchObject({
      column: "zip",
      detectedKind: "ZCTA",
      needsDisambiguation: false,
      candidates: [],
    });
  });

  it("forces disambiguation when a bare 5-digit column could be either", () => {
    const result = detect("geoid", ["06037", "48201", "11001"]);
    expect(result.detectedKind).toBe("COUNTY");
    expect(result.needsDisambiguation).toBe(true);
    expect(result.candidates).toEqual(["COUNTY", "ZCTA"]);
  });

  it("does not disambiguate when the header names county", () => {
    expect(detect("county", ["06037", "48201"])).toMatchObject({
      detectedKind: "COUNTY",
      needsDisambiguation: false,
    });
  });

  it("leaves a ZCTA-only column alone when the county reading is impossible", () => {
    // 99501+ has a state prefix that is not a FIPS state code.
    const result = detect("geoid", ["99501", "99502"]);
    expect(result.detectedKind).toBe("ZCTA");
    expect(result.needsDisambiguation).toBe(false);
  });

  it("keeps a mixed 5-digit column with non-county ZIPs (00501, 99950) ZCTA-only", () => {
    // 00501 (state prefix 00) and 99950 (state prefix 99) can never be county
    // FIPS, so the county reading dies below MIN_MATCH_RATE and no
    // disambiguation is needed even though 06037 overlaps both kinds.
    const result = detect("geoid", ["06037", "00501", "99950"]);
    expect(result).toMatchObject({
      column: "geoid",
      detectedKind: "ZCTA",
      needsDisambiguation: false,
      candidates: [],
    });
  });

  it("does not disambiguate county-shaped codes when the header names ZIP", () => {
    expect(detect("zip", ["06037", "48201", "11001"])).toMatchObject({
      detectedKind: "ZCTA",
      needsDisambiguation: false,
    });
  });

  it("does not treat a 4-digit number as a ZCTA without a ZIP header", () => {
    expect(detect("count", ["2134", "4500"]).detectedKind).toBe("NONE");
    expect(detect("zip", ["2134", "4500"]).detectedKind).toBe("ZCTA");
  });
});

describe("detectGeoColumn — campus", () => {
  it("detects a 6-digit UNITID when the header names it", () => {
    const result = detect("unitid", ["110635", "110636"]);
    expect(result).toMatchObject({ column: "unitid", detectedKind: "CAMPUS", matchRate: 1 });
  });

  it("detects an 8-digit OPEID", () => {
    expect(detect("opeid", ["00123400", "00123401"]).detectedKind).toBe("CAMPUS");
    expect(normalizeGeoKey("00123400", "CAMPUS")).toBe("CAMPUS:00123400");
  });

  it("does not mistake a 6-digit metric column for a campus", () => {
    expect(detect("enrollment", ["110635", "120636"]).detectedKind).toBe("NONE");
  });
});

describe("detectGeoColumn — bill", () => {
  it("detects bill identifiers via probable-duplicates normalisation", () => {
    const result = detect("bill_number", ["HB 1234", "S.B. 12", "HR-9"]);
    expect(result).toMatchObject({ column: "bill_number", detectedKind: "BILL", matchRate: 1 });
    expect(normalizeGeoKey("HB 1234", "BILL")).toBe("BILL:HB1234");
    expect(normalizeGeoKey("S.B. 12", "BILL")).toBe("BILL:SB12");
  });

  it("normalises lowercase and terse bill identifiers", () => {
    expect(normalizeGeoKey("hb 1234", "BILL")).toBe("BILL:HB1234");
    expect(normalizeGeoKey("b-1", "BILL")).toBe("BILL:B1");
    expect(detect("bill_number", ["hb 1234", "s.b. 12"]).detectedKind).toBe("BILL");
  });

  it("does not call a pure number a bill", () => {
    expect(normalizeGeoCode("1234", "BILL")).toBeNull();
  });
});

describe("detectGeoColumn — no signal", () => {
  it("returns NONE for a table without an identifier column", () => {
    const rows = [
      { name: "Denver", note: "city" },
      { name: "Aurora", note: "city" },
    ];
    expect(detectGeoColumn(["name", "note"], rows)).toEqual({
      column: null,
      detectedKind: "NONE",
      needsDisambiguation: false,
      candidates: [],
      zeroPadRecoveredCount: 0,
      matchRate: 0,
    });
  });

  it("returns NONE for an empty table", () => {
    expect(detectGeoColumn([], []).detectedKind).toBe("NONE");
    expect(detectGeoColumn(["geoid"], []).column).toBeNull();
  });

  it("returns NONE when every column is blank", () => {
    const rows = [
      { geoid: "", note: "   " },
      { geoid: "  ", note: "" },
    ];
    expect(detectGeoColumn(["geoid", "note"], rows).detectedKind).toBe("NONE");
  });

  it("asks for a column instead of guessing below the match threshold", () => {
    // 2 of 3 values are valid county FIPS: below MIN_MATCH_RATE, so the wizard
    // asks the user rather than joining a column with unknown junk in it.
    expect(detect("county_fips", ["06037", "48201", "unknown"]).detectedKind).toBe("NONE");
  });

  it("still returns a key at exactly the threshold, reporting the rate", () => {
    const values = ["06037", "48201", "11001", "06059", "06075", "06001", "06013", "06029", "06037", "unknown"];
    const result = detect("county_fips", values);
    expect(result.detectedKind).toBe("COUNTY");
    expect(result.matchRate).toBeCloseTo(0.9, 3);
  });
});

describe("normalizeGeoKey", () => {
  it("produces canonical GeoUnit-style keys", () => {
    expect(normalizeGeoKey("06037", "COUNTY")).toBe("COUNTY:06037");
    expect(normalizeGeoKey("6037", "COUNTY")).toBe("COUNTY:06037");
    expect(normalizeGeoKey("CA", "STATE")).toBe("STATE:06");
    expect(normalizeGeoKey("state:06", "STATE")).toBe("STATE:06");
    expect(normalizeGeoKey("6", "STATE")).toBe("STATE:06");
    expect(normalizeGeoKey("02134", "ZCTA")).toBe("ZCTA:02134");
    expect(normalizeGeoKey("06037000100", "TRACT")).toBe("TRACT:06037000100");
    expect(normalizeGeoKey("060370001001", "BLOCK_GROUP")).toBe("BLOCK_GROUP:060370001001");
    expect(normalizeGeoKey("110635", "CAMPUS")).toBe("CAMPUS:110635");
  });

  it("returns null for unusable input", () => {
    expect(normalizeGeoKey("", "COUNTY")).toBeNull();
    expect(normalizeGeoKey("   ", "COUNTY")).toBeNull();
    expect(normalizeGeoKey("06037\u00001", "COUNTY")).toBeNull();
    expect(normalizeGeoKey("06\u000137", "COUNTY")).toBeNull();
    expect(normalizeGeoKey("C\nA", "STATE")).toBeNull();
    expect(normalizeGeoKey("CA\u0001", "STATE")).toBeNull();
    expect(normalizeGeoKey("06\t", "STATE")).toBe("STATE:06");
    expect(normalizeGeoKey(null, "STATE")).toBeNull();
    expect(normalizeGeoKey(42, "STATE")).toBeNull();
    expect(normalizeGeoKey("06037", "NONE")).toBeNull();
    expect(normalizeGeoKey("ZZ", "STATE")).toBeNull();
    expect(normalizeGeoKey("XX", "STATE")).toBeNull();
    expect(normalizeGeoKey("abc", "COUNTY")).toBeNull();
    expect(normalizeGeoKey("00000", "ZCTA")).toBeNull();
  });

  it("covers every declared kind", () => {
    expect(DETECTED_GEO_KINDS).toEqual([
      "NONE",
      "STATE",
      "COUNTY",
      "TRACT",
      "BLOCK_GROUP",
      "ZCTA",
      "CAMPUS",
      "BILL",
    ]);
  });
});
