import { describe, expect, it } from "vitest";
import type { RawInstrument } from "@/lib/ingest";
import {
  filterCandidates,
  matchesTitleIxTerms,
  normalizeCandidateText,
  parsePillarCaps,
  selectCandidates,
  selectPillarCandidates,
  TITLE_IX_TERMS,
} from "./candidate-filter";

function row(title: string, rawSummary: string | null = null): RawInstrument {
  return {
    jurisdictionCode: "US",
    type: "BILL",
    identifier: "HR-1-119",
    title,
    status: "PROPOSED",
    introducedAt: null,
    passedAt: null,
    effectiveAt: null,
    sourceUrl: null,
    rawSummary,
  };
}

describe("matchesTitleIxTerms", () => {
  it.each([
    ["Protects students under Title IX", null],
    ["Title 9 athletics rule", null],
    ["A highway bill", "Amends Title IX grievance procedures"],
    ["Sex discrimination in education programs", null],
    ["Sexual harassment standard", null],
    ["Gender identity on sports teams", null],
    ["Women and Girls in Sports Act", null],
    ["Athletics eligibility for school teams", null],
    ["School locker rooms and restrooms", null],
    ["Office for Civil Rights guidance", null],
    ["Dear Colleague letter on athletics", null],
    ["Pregnancy discrimination against a pregnant student", null],
  ] satisfies [string, string | null][])(
    "keeps %s",
    (title, summary) => {
      expect(matchesTitleIxTerms(title, summary)).toBe(true);
    }
  );

  it.each([
    ["Highway funding authorization", "Resurfaces I-5"],
    ["Budget act of 2025", null],
    ["Naming a post office", null],
    ["Water rights compact", "Irrigation districts"],
    ["", null],
    ["Education funding formula", "K-12 average daily attendance"],
  ] satisfies [string, string | null][])(
    "drops %s",
    (title, summary) => {
      expect(matchesTitleIxTerms(title, summary)).toBe(false);
    }
  );

  it("treats punctuation as spaces so Title-IX still matches", () => {
    expect(matchesTitleIxTerms("Title-IX coordinator duties")).toBe(true);
  });

  it("exposes a maintained term list", () => {
    expect(TITLE_IX_TERMS).toContain("title ix");
    expect(TITLE_IX_TERMS.length).toBeGreaterThan(10);
  });
});

describe("selectCandidates", () => {
  it("records the drop count and keeps matching rows", () => {
    const { kept, dropped } = selectCandidates([
      row("Title IX athletics bill"),
      row("Highway funding"),
      row("Tax credit", "No education content"),
    ]);
    expect(dropped).toBe(2);
    expect(kept).toHaveLength(1);
    expect(kept[0].title).toMatch(/Title IX/);
  });
});

describe("word-bounded Title IX matching", () => {
  it.each([
    ["Title 90 highway appropriations", null],
    ["Amends title 90 of the revised statutes", null],
    ["Title IXa reserved", null],
  ] satisfies [string, string | null][])("does not match %s", (title, summary) => {
    expect(matchesTitleIxTerms(title, summary)).toBe(false);
  });

  it.each([
    ["Enforces 20 U.S.C. § 1681 in athletics", null],
    ["Amends 20 USC 1681(a)", null],
    ["A bill", "Conforms state rules to 34 C.F.R. Part 106"],
    ["Grievance procedures under 34 CFR 106.45", null],
  ] satisfies [string, string | null][])("matches citation %s", (title, summary) => {
    expect(matchesTitleIxTerms(title, summary)).toBe(true);
  });

  it.each([
    "Protects transgender athletes",
    "Pregnant students and parenting",
    "Title IX coordinators training",
    "Rescinds prior Dear Colleague letters",
  ])("keeps plural forms the substring matcher used to catch: %s", (title) => {
    expect(matchesTitleIxTerms(title)).toBe(true);
  });

  it("still matches every maintained term on its own", () => {
    for (const term of TITLE_IX_TERMS) {
      expect(matchesTitleIxTerms(`A bill about ${term} rules`), term).toBe(true);
    }
  });

  it("re-exports normalizeCandidateText", () => {
    expect(normalizeCandidateText("42 U.S.C. § 2000e-2")).toBe("42 u s c 2000e 2");
  });
});

describe("filterCandidates", () => {
  it("returns kept rows and the scanned count", () => {
    const scan = filterCandidates([row("Title IX bill"), row("Title 90 bill")]);
    expect(scan.scanned).toBe(2);
    expect(scan.kept.map((r) => r.title)).toEqual(["Title IX bill"]);
  });
});

describe("parsePillarCaps", () => {
  it("parses pillar:cap pairs", () => {
    expect(parsePillarCaps("title_ix:100, ada_504:50")).toEqual({
      title_ix: 100,
      ada_504: 50,
    });
  });

  it("ignores unknown pillars, bad numbers and empty input", () => {
    expect(parsePillarCaps(undefined)).toEqual({});
    expect(parsePillarCaps("  ")).toEqual({});
    expect(parsePillarCaps("")).toEqual({});
    expect(
      parsePillarCaps("bogus:5,title_vi:abc,title_vii:0,title_ix:-3,ada_504:1.5,title_ix,title_vi:NaN")
    ).toEqual({});
  });

  it("trims whitespace around ids and caps", () => {
    expect(parsePillarCaps(" title_ix : 8 , ada_504 : 2 ")).toEqual({
      title_ix: 8,
      ada_504: 2,
    });
  });

  it("lets a later entry win", () => {
    expect(parsePillarCaps("title_ix:5,TITLE_IX:7")).toEqual({ title_ix: 7 });
  });
});

describe("selectPillarCandidates", () => {
  const ix = (n: number) => row(`Title IX athletics bill ${n}`);
  const ada = (n: number) => row(`Americans with Disabilities Act update ${n}`);
  const both = (n: number) =>
    row(`Title IX and Americans with Disabilities Act school bill ${n}`);

  it("keeps rows for each pillar up to its own cap", () => {
    const result = selectPillarCandidates(
      [ix(1), ada(1), ix(2), ada(2), ix(3), ada(3), row("Highway bill")],
      { title_ix: 2, ada_504: 1 },
      ["title_ix", "ada_504"]
    );
    expect(result.kept.map((r) => r.title)).toEqual([
      "Title IX athletics bill 1",
      "Americans with Disabilities Act update 1",
      "Title IX athletics bill 2",
    ]);
    expect(result.pillarCounts).toMatchObject({ title_ix: 2, ada_504: 1 });
    expect(result.dropped).toBe(4);
    expect(result.overCap).toBe(3);
  });

  it("never lets a full new pillar crowd out Title IX", () => {
    const rows = [...Array.from({ length: 5 }, (_, i) => ada(i)), ix(1)];
    const result = selectPillarCandidates(rows, { title_ix: 1, ada_504: 2 }, [
      "title_ix",
      "ada_504",
    ]);
    expect(result.kept.map((r) => r.title)).toContain("Title IX athletics bill 1");
    expect(result.pillarCounts).toMatchObject({ title_ix: 1, ada_504: 2 });
  });

  it("keeps a multi-pillar row if any matched pillar has room", () => {
    const result = selectPillarCandidates([ix(1), both(1)], { title_ix: 1 }, [
      "title_ix",
      "ada_504",
    ]);
    expect(result.kept).toHaveLength(2);
    expect(result.matches[1].map((m) => m.pillarId)).toEqual(["title_ix", "ada_504"]);
    expect(result.pillarCounts).toMatchObject({ title_ix: 1, ada_504: 1 });
  });

  it("treats a pillar without a cap as unlimited and ignores disabled pillars", () => {
    const result = selectPillarCandidates([ix(1), ix(2), ada(1)], {}, ["title_ix"]);
    expect(result.kept).toHaveLength(2);
    expect(result.dropped).toBe(1);
    expect(result.overCap).toBe(0);
  });

  it("ignores zero and negative caps like missing ones, matching parsePillarCaps", () => {
    const zero = selectPillarCandidates([ix(1), ix(2), ix(3)], { title_ix: 0 }, [
      "title_ix",
    ]);
    expect(zero.kept).toHaveLength(3);
    expect(zero.dropped).toBe(0);
    expect(zero.overCap).toBe(0);
    expect(zero.pillarCounts).toMatchObject({ title_ix: 3 });

    const negative = selectPillarCandidates([ix(1), ix(2)], { title_ix: -5 }, [
      "title_ix",
    ]);
    expect(negative.kept).toHaveLength(2);
    expect(negative.overCap).toBe(0);
  });

  it("keeps a multi-pillar row on the uncapped pillar after another matched pillar fills", () => {
    const result = selectPillarCandidates([ix(1), both(1), ix(2)], { title_ix: 1 }, [
      "title_ix",
      "ada_504",
    ]);
    expect(result.kept.map((r) => r.title)).toEqual([
      "Title IX athletics bill 1",
      "Title IX and Americans with Disabilities Act school bill 1",
    ]);
    expect(result.pillarCounts).toMatchObject({ title_ix: 1, ada_504: 1 });
    expect(result.dropped).toBe(1);
    expect(result.overCap).toBe(1);
    expect(result.matches[1].map((m) => m.pillarId)).toEqual(["title_ix", "ada_504"]);
  });
});
