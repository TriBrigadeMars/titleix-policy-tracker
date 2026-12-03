import { describe, expect, it } from "vitest";
import {
  padCode,
  parseDelimitedRecords,
  parseDelimitedRows,
  resolveTextSource,
  safeFetchDataset,
  sha256Hex,
} from "./bulk";
import { publicLookup, routeTransport } from "./__fixtures__/test-transport";

describe("parseDelimitedRows / parseDelimitedRecords", () => {
  it("keeps leading zeros on FIPS, LEAID and UNITID codes", () => {
    const recs = parseDelimitedRecords("FIPS,LEAID,UNITID,ZIP\n01001,0100005,001234,02134\n");
    expect(recs).toEqual([{ FIPS: "01001", LEAID: "0100005", UNITID: "001234", ZIP: "02134" }]);
  });

  it("handles quotes, escaped quotes, embedded delimiters and newlines, CRLF and BOM", () => {
    const text = '﻿name,note\r\n"Doe, Jane","said ""hi""\nthen left"\r\nplain,\r\n';
    expect(parseDelimitedRows(text)).toEqual([
      ["name", "note"],
      ["Doe, Jane", 'said "hi"\nthen left'],
      ["plain", ""],
    ]);
  });

  it("auto-detects tab-delimited input", () => {
    expect(parseDelimitedRecords("a\tb\tc,d\n001\tx\ty,z")).toEqual([
      { a: "001", b: "x", "c,d": "y,z" },
    ]);
  });

  it("keeps quoted tabs, pipes, and escaped quotes in TSV/PSV", () => {
    expect(parseDelimitedRows('id\tnote\n"001"\t"a\tb ""c"""\n', { delimiter: "\t" })).toEqual([
      ["id", "note"],
      ["001", 'a\tb "c"'],
    ]);
    expect(parseDelimitedRecords("lea|name\n0100005|\"Alpha, Inc.\"\n", { delimiter: "|" })).toEqual([
      { lea: "0100005", name: "Alpha, Inc." },
    ]);
  });

  it("skips label rows before the header and blank lines", () => {
    const recs = parseDelimitedRecords("Label A,Label B\ncode_a,code_b\n\n1,2\n", { skipRows: 1 });
    expect(recs).toEqual([{ code_a: "1", code_b: "2" }]);
  });

  it("does not let a leading blank line consume the skipRows budget", () => {
    // A stray blank first line must not shift the label row into the header slot.
    const recs = parseDelimitedRecords("\nLabel A,Label B\ncode_a,code_b\n1,2\n", { skipRows: 1 });
    expect(recs).toEqual([{ code_a: "1", code_b: "2" }]);
    expect(() => parseDelimitedRecords("a\n1", { skipRows: -1 })).toThrow(/skipRows/);
  });

  it("drops a trailing delimiter column (trailing empty header and cells)", () => {
    expect(parseDelimitedRecords("a,b,\r\n1,2,\r\n")).toEqual([{ a: "1", b: "2" }]);
  });

  it("fills missing trailing cells with empty strings", () => {
    expect(parseDelimitedRecords("a,b,c\n1")).toEqual([{ a: "1", b: "", c: "" }]);
  });

  it("rejects duplicate headers and unterminated quotes", () => {
    expect(() => parseDelimitedRecords("a,a\n1,2")).toThrow(/Duplicate column/);
    expect(() => parseDelimitedRows('a\n"open')).toThrow(/Unterminated/);
  });

  it("returns [] for empty input", () => {
    expect(parseDelimitedRecords("")).toEqual([]);
  });
});

describe("padCode", () => {
  it("restores zeros stripped by spreadsheets", () => {
    expect(padCode("6037", 5)).toBe("06037");
    expect(padCode(6, 2)).toBe("06");
    expect(padCode("100005", 7)).toBe("0100005");
    expect(padCode(" 01001 ", 5)).toBe("01001");
  });
  it("leaves non-digit codes alone and rejects over-long codes", () => {
    expect(padCode("CA", 2)).toBe("CA");
    expect(() => padCode("123456", 5)).toThrow(/longer/);
  });
});

describe("safeFetchDataset", () => {
  it("downloads through safeFetch and hashes the exact bytes", async () => {
    const body = "FIPS,X\n01001,1\n";
    const url = "https://data.cdc.gov/resource/test.csv";
    const transport = routeTransport({ [url]: { body } });
    const dl = await safeFetchDataset(url, { lookup: publicLookup, transport });
    expect(dl.text).toBe(body);
    expect(dl.contentSha256).toBe(sha256Hex(body));
    expect(dl.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(dl.finalUrl).toBe(url);
    expect(transport.requests).toHaveLength(1);
  });

  it("throws on non-2xx responses", async () => {
    const url = "https://data.cdc.gov/resource/missing.csv";
    const transport = routeTransport({ [url]: { status: 404, body: "nope" } });
    await expect(safeFetchDataset(url, { lookup: publicLookup, transport })).rejects.toThrow(/status 404/);
  });

  it("refuses hosts outside the allowlist before any request", async () => {
    const transport = routeTransport({});
    await expect(
      safeFetchDataset("https://evil.example.com/x.csv", { lookup: publicLookup, transport })
    ).rejects.toMatchObject({ name: "SafeFetchError" });
    expect(transport.requests).toHaveLength(0);
  });
});

describe("resolveTextSource", () => {
  it("hashes inline fixture text", async () => {
    const r = await resolveTextSource({ kind: "text", text: "abc", sourceUrl: "https://x.gov/a" });
    expect(r).toEqual({ text: "abc", contentSha256: sha256Hex("abc"), sourceUrl: "https://x.gov/a" });
  });
});
