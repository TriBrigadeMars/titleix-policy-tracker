import { describe, expect, it } from "vitest";
import {
  ADA_TAG_RULES,
  ADA_TAG_SLUGS,
  CITATION_SCORE,
  CONTEXTUAL_SCORE,
  enabledPillarsFromEnv,
  hasWordBoundedTerm,
  matchPillars,
  MAX_SCORE,
  normalizeCandidateText,
  PILLAR_IDS,
  STRONG_SCORE,
  suggestAdaTagSlugs,
  suggestPillarTagSlugs,
  type AdaTagSlug,
  type PillarId,
} from "./pillar-rules";

const ALL: PillarId[] = [...PILLAR_IDS];

function ids(title: string, summary: string | null = null, enabled = ALL) {
  return matchPillars(title, summary, enabled).map((m) => m.pillarId);
}

function only(pillar: PillarId, title: string, summary: string | null = null) {
  return matchPillars(title, summary, [pillar])[0] ?? null;
}

describe("PILLAR_IDS", () => {
  it("lists the four pillars", () => {
    expect(PILLAR_IDS).toEqual(["title_ix", "title_vi", "title_vii", "ada_504"]);
  });
});

describe("enabledPillarsFromEnv", () => {
  it("defaults to Title IX only", () => {
    expect(enabledPillarsFromEnv({})).toEqual(["title_ix"]);
    expect(enabledPillarsFromEnv({ INGEST_PILLARS: "  " })).toEqual(["title_ix"]);
  });

  it("reads, trims, lowercases and de-duplicates known ids", () => {
    expect(
      enabledPillarsFromEnv({ INGEST_PILLARS: " title_ix, ADA_504 ,bogus,title_ix" })
    ).toEqual(["title_ix", "ada_504"]);
  });

  it("falls back to Title IX when no id is known", () => {
    expect(enabledPillarsFromEnv({ INGEST_PILLARS: "bogus,other" })).toEqual(["title_ix"]);
    expect(enabledPillarsFromEnv({ INGEST_PILLARS: "" })).toEqual(["title_ix"]);
    expect(enabledPillarsFromEnv({ INGEST_PILLARS: undefined })).toEqual(["title_ix"]);
  });
});

describe("hasWordBoundedTerm", () => {
  it("matches whole words only", () => {
    expect(hasWordBoundedTerm("title ix athletics", "title ix")).toBe(true);
    expect(hasWordBoundedTerm("athletics title ix", "title ix")).toBe(true);
    expect(hasWordBoundedTerm("title 90 roads", "title 9")).toBe(false);
    expect(hasWordBoundedTerm("title vii", "title vi")).toBe(false);
    expect(hasWordBoundedTerm("title viii", "title vi")).toBe(false);
    expect(hasWordBoundedTerm("canada and nevada", "ada")).toBe(false);
    expect(hasWordBoundedTerm("granada", "ada")).toBe(false);
    expect(hasWordBoundedTerm("nevada data canada granada", "ada")).toBe(false);
    expect(hasWordBoundedTerm("data", "ada")).toBe(false);
    expect(hasWordBoundedTerm("metadata", "ada")).toBe(false);
    expect(hasWordBoundedTerm("adapted", "ada")).toBe(false);
    expect(hasWordBoundedTerm("deidentified data", "dei")).toBe(false);
    expect(hasWordBoundedTerm("anything", "")).toBe(false);
  });
});

describe("matchPillars", () => {
  it("defaults to the env-enabled pillars", () => {
    const previous = process.env.INGEST_PILLARS;
    delete process.env.INGEST_PILLARS;
    try {
      expect(
        matchPillars("Americans with Disabilities Act and Title IX").map((m) => m.pillarId)
      ).toEqual(["title_ix"]);
    } finally {
      if (previous === undefined) delete process.env.INGEST_PILLARS;
      else process.env.INGEST_PILLARS = previous;
    }
  });

  it("returns nothing for empty or unrelated text", () => {
    expect(ids("")).toEqual([]);
    expect(ids("Highway funding authorization", "Resurfaces I-5")).toEqual([]);
  });

  it("scores tiers and adds a bonus per extra distinct hit, capped at 100", () => {
    expect(only("title_ix", "Title IX rule")).toEqual({
      pillarId: "title_ix",
      score: STRONG_SCORE,
      terms: ["title ix"],
    });
    expect(only("title_ix", "Amends 20 U.S.C. 1681")?.score).toBe(CITATION_SCORE);
    expect(only("title_ix", "Title IX and 20 U.S.C. 1681")?.score).toBe(CITATION_SCORE + 5);
    expect(only("ada_504", "ADA disability rule")?.score).toBe(CONTEXTUAL_SCORE);
    expect(only("ada_504", "ADA disability access rule")?.score).toBe(CONTEXTUAL_SCORE + 5);
    const many = only(
      "title_ix",
      "Title IX sex discrimination sexual harassment gender identity locker room " +
        "biological sex athletics eligibility 20 USC 1681 34 CFR 106"
    );
    expect(many?.score).toBe(MAX_SCORE);
  });

  describe("title_ix", () => {
    it.each([
      "20 U.S.C. § 1681",
      "20 USC 1681",
      "20 USC 1681(a)",
      "20 U.S.C. Sec. 1687",
      "20USC1681",
      "34 C.F.R. Part 106",
      "34 CFR 106.45",
      "Title IX athletics",
      "Title-IX coordinator",
      "sexual harassments in schools",
      "transgender athletes",
      "Separates teams by biological sexes",
    ])("matches %s", (title) => {
      expect(ids(title, null, ["title_ix"])).toEqual(["title_ix"]);
    });

    it.each(["Title 90 roads", "20 U.S.C. 1690", "34 C.F.R. Part 1060", "title 9s", "title ixs"])(
      "does not match %s",
      (title) => {
        expect(ids(title, null, ["title_ix"])).toEqual([]);
      }
    );
  });

  describe("title_vi", () => {
    it.each([
      ["42 U.S.C. § 2000d-1 enforcement", null],
      ["42 U.S.C. 2000d", null],
      ["Implements 34 C.F.R. Part 100", null],
      ["45 CFR 80 compliance", null],
      ["45 CFR § 92.1", null],
      ["Section 1557 nondiscrimination", null],
      ["Discrimination based on race, color, or national origin", null],
      ["Language access for limited English proficiency families", null],
      ["Bans critical race theory", null],
      ["Title VI of the Civil Rights Act of 1964", null],
      ["Ends DEI offices at public universities", null],
      ["Disparate impact in school discipline", null],
    ] satisfies [string, string | null][])("matches %s", (title, summary) => {
      expect(ids(title, summary, ["title_vi"])).toEqual(["title_vi"]);
    });

    it.each([
      ["Title VII of the Civil Rights Act", null],
      ["Title VIII housing", null],
      ["Title VI grants", null],
      ["Title VI of the Higher Education Act international education", null],
      ["DEI offices at state agencies", null],
      ["Deidentified student records", null],
      ["Disparate impact in lending", null],
    ] satisfies [string, string | null][])("does not match %s", (title, summary) => {
      expect(ids(title, summary, ["title_vi"])).toEqual([]);
    });
  });

  describe("title_vii", () => {
    it.each([
      ["Amends 42 U.S.C. § 2000e-2", null],
      ["29 C.F.R. Part 1604 guidelines", null],
      ["29 CFR 1636 PWFA rule", null],
      ["Equal pay under 29 U.S.C. § 206(d)", null],
      ["EEOC charge processing", null],
      ["Pregnant Workers Fairness Act", null],
      ["Pay transparency and salary ranges in job postings", null],
      ["CROWN Act hair discrimination", null],
      ["Title VII of the Civil Rights Act of 1964", null],
      ["Workplace harassment training", null],
      ["Retaliation against employees", null],
      ["DEI in hiring", null],
    ] satisfies [string, string | null][])("matches %s", (title, summary) => {
      expect(ids(title, summary, ["title_vii"])).toEqual(["title_vii"]);
    });

    it.each([
      ["Title VII health professions under the Public Health Service Act", null],
      ["Title VII grants", null],
      ["Harassment of election officials", null],
      ["Title VIII nurse workforce", null],
      ["eeocs", null],
    ] satisfies [string, string | null][])("does not match %s", (title, summary) => {
      expect(ids(title, summary, ["title_vii"])).toEqual([]);
    });
  });

  describe("ada_504", () => {
    it.each([
      ["42 U.S.C. § 12132 public entities", null],
      ["42 U.S.C. § 12101", null],
      ["42 U.S.C. § 12199", null],
      ["42 U.S.C. § 12201 miscellaneous", null],
      ["42 U.S.C. § 12213", null],
      ["Section 504 under 29 U.S.C. 794", null],
      ["29 U.S.C. § 794", null],
      ["Amends 29 U.S.C. 794d (Section 508)", null],
      ["28 CFR Part 35 web rule", null],
      ["34 C.F.R. 104 compliance", null],
      ["34 C.F.R. Part 300 FAPE regulation", null],
      ["45 CFR 84 update", null],
      ["29 CFR 1630 definitions", null],
      ["Americans with Disabilities Act amendments", null],
      ["Individuals with Disabilities Education Act funding", null],
      ["WCAG 2.1 digital accessibility standard", null],
      ["Section 508 compliance for federal websites", null],
      ["Assistive technology in the classroom", null],
      ["Phases out subminimum wage", null],
      ["ADA compliance for people with disabilities", null],
      ["Public accommodations under the ADA", null],
      ["Section 504 plans for disability", null],
      ["Disability accommodations in schools", null],
      ["IEP meetings for students", null],
      ["HCBS waiver under Medicaid", null],
      ["Health care access for people with disabilities", null],
      ["Installs curb ramps for wheelchair users", null],
      ["Department of Justice enforcement against disability discrimination", null],
      ["Community integration for people with disabilities", null],
      ["Independent living services for people with disabilities", null],
      ["Olmstead decision implementation", null],
      ["Subminimum wage phase-out under 29 U.S.C. 794", null],
    ] satisfies [string, string | null][])("matches %s", (title, summary) => {
      expect(ids(title, summary, ["ada_504"])).toEqual(["ada_504"]);
    });

    it.each([
      ["Trade with Canada and Nevada", null],
      ["Granada data modernization", null],
      ["Exchange data with Canada, Nevada and Granada", null],
      ["adas", null],
      ["deis", null],
      ["ADA County road bond", null],
      ["Veterans disability compensation rates", null],
      ["Short-term disability insurance", null],
      ["A big idea for innovation grants", null],
      ["IDEA lab funding", null],
      ["Section 5040 of the Internal Revenue Code", null],
      ["Section 5040", null],
      ["29 U.S.C. § 794a", null],
      ["Section 504 of the Housing Act", null],
      ["IEP", null],
      ["Hospital funding formula", null],
      ["Attorney general election oversight", null],
      ["42 U.S.C. § 12100", null],
      ["42 U.S.C. § 12214", null],
      ["42 U.S.C. § 12299", null],
      ["canada", null],
      ["nevada", null],
      ["granada", null],
      ["data", null],
      ["metadata", null],
      ["adapted", null],
    ] satisfies [string, string | null][])("does not match %s", (title, summary) => {
      expect(ids(title, summary, ["ada_504"])).toEqual([]);
    });
  });

  it("does not let HEA or PHSA heading collisions suppress a genuine citation or CRA phrase", () => {
    expect(
      ids("Title VI of the Higher Education Act", "42 U.S.C. 2000d", ["title_vi"])
    ).toEqual(["title_vi"]);
    expect(
      ids(
        "Title VI of the Higher Education Act",
        "Title VI of the Civil Rights Act",
        ["title_vi"]
      )
    ).toEqual(["title_vi"]);
    expect(
      ids(
        "Title VII health professions under the Public Health Service Act",
        "42 U.S.C. 2000e-2",
        ["title_vii"]
      )
    ).toEqual(["title_vii"]);
    expect(
      ids(
        "Title VII health professions under the Public Health Service Act",
        "Title VII of the Civil Rights Act",
        ["title_vii"]
      )
    ).toEqual(["title_vii"]);
  });

  it("reports several pillars for a bill that touches more than one", () => {
    expect(
      ids(
        "Title IX and Section 504 compliance for students with disabilities",
        "Also amends Title VII of the Civil Rights Act for employees"
      )
    ).toEqual(["title_ix", "title_vii", "ada_504"]);
  });

  it("normalizes punctuation before citation matching", () => {
    expect(normalizeCandidateText("34 C.F.R. § 106.45(b)")).toBe("34 c f r 106 45 b");
  });

  describe("compact citations and digit boundaries", () => {
    it.each([
      ["title_ix", "20USC1681"],
      ["title_ix", "20USC1688"],
      ["title_ix", "34CFR106"],
      ["title_vi", "42USC2000d"],
      ["ada_504", "29USC794"],
      ["ada_504", "42USC12132"],
    ] satisfies [PillarId, string][])("matches compact %s for %s", (pillar, title) => {
      expect(ids(title, null, [pillar])).toEqual([pillar]);
    });

    it.each([
      ["title_ix", "120USC1681"],
      ["title_ix", "20USC16810"],
      ["title_ix", "20USC1690"],
      ["title_ix", "34CFR1060"],
      ["ada_504", "120USC12132"],
    ] satisfies [PillarId, string][])("does not match %s for %s", (pillar, title) => {
      expect(ids(title, null, [pillar])).toEqual([]);
    });

    it("stops the ADA miscellaneous range at 42 U.S.C. 12213", () => {
      for (const inside of ["12101", "12132", "12188", "12201", "12213"]) {
        expect(ids(`42 U.S.C. § ${inside}`, null, ["ada_504"])).toEqual(["ada_504"]);
      }
      for (const outside of ["12100", "12214", "12250", "12299", "12301"]) {
        expect(ids(`42 U.S.C. § ${outside}`, null, ["ada_504"])).toEqual([]);
      }
    });
  });
});

describe("ADA tag suggestions", () => {
  it("lists the eight ADA / §504 matrix rows in catalog order", () => {
    expect([...ADA_TAG_SLUGS]).toEqual([
      "ada-coverage",
      "ada-employment",
      "ada-education",
      "ada-digital",
      "ada-health",
      "ada-built-env",
      "ada-community-living",
      "ada-enforcement",
    ]);
    expect(ADA_TAG_RULES.map((rule) => rule.slug)).toEqual([...ADA_TAG_SLUGS]);
  });

  it.each([
    ["ada-coverage", "42 U.S.C. § 12132 applies to public entities"],
    ["ada-coverage", "Covers programs or activities under the Rehabilitation Act"],
    ["ada-employment", "Reasonable accommodations and undue hardship under 29 C.F.R. Part 1630"],
    ["ada-education", "34 C.F.R. Part 104 free appropriate public education"],
    ["ada-digital", "WCAG 2.1 website accessibility for state agencies"],
    ["ada-health", "45 C.F.R. Part 84 health care settings"],
    ["ada-built-env", "28 C.F.R. Part 35 curb ramps"],
    ["ada-community-living", "Olmstead decision and home and community based services"],
    ["ada-enforcement", "Department of Justice civil penalties for disability discrimination"],
  ] satisfies [AdaTagSlug, string][])("suggests %s for %s", (slug, text) => {
    const tags = suggestAdaTagSlugs(text);
    expect(tags).toContain(slug);
    // Stable catalog order, no duplicates.
    expect(tags).toEqual(ADA_TAG_SLUGS.filter((candidate) => tags.includes(candidate)));
  });

  it.each([
    "",
    "Trade with Canada, Nevada and Granada over data",
    "Hospital funding formula",
    "Attorney general election oversight",
    "Highway funding authorization",
  ])("returns no tags for unrelated text: %s", (text) => {
    expect(suggestAdaTagSlugs(text)).toEqual([]);
  });

  it("is available through the generic pillar helper", () => {
    expect(suggestPillarTagSlugs("ada_504", "Olmstead community integration")).toEqual([
      "ada-community-living",
    ]);
    expect(suggestPillarTagSlugs("title_ix", "Title IX athletics")).toEqual([]);
  });

  it("reaches ada-digital for a §508 bill that cites only 29 U.S.C. 794d", () => {
    // The pillar must score the bill first; otherwise the tag rule's own
    // 794d citation can never fire.
    expect(suggestAdaTagSlugs("Amends 29 U.S.C. 794d")).toEqual(["ada-digital"]);
    expect(suggestPillarTagSlugs("ada_504", "Amends 29 U.S.C. 794d")).toEqual(["ada-digital"]);
  });

  it("returns only the eight ada-* slugs and never tags a non-ADA bill", () => {
    const tags = suggestAdaTagSlugs(
      "Americans with Disabilities Act public entities, reasonable accommodation, " +
        "free appropriate public education, WCAG, health care, curb ramps, Olmstead, " +
        "Department of Justice civil penalties"
    );
    expect(tags.length).toBeGreaterThan(0);
    expect(new Set(tags).size).toBe(tags.length);
    expect(ADA_TAG_SLUGS).toEqual(expect.arrayContaining(tags));
    expect(tags.every((slug) => slug.startsWith("ada-"))).toBe(true);
    expect(suggestAdaTagSlugs("Title VII employment discrimination and equal pay")).toEqual([]);
    expect(suggestPillarTagSlugs("title_vii", "Reasonable accommodation under the ADA")).toEqual([]);
  });
});
