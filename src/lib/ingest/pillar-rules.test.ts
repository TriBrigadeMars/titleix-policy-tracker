import { describe, expect, it } from "vitest";
import { ISSUE_TAGS_CATALOG } from "../seed-catalog";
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
  suggestTitleViiTagSlugs,
  suggestTitleViTagSlugs,
  TITLE_VI_TAG_RULES,
  TITLE_VI_TAG_SLUGS,
  TITLE_VII_TAG_RULES,
  TITLE_VII_TAG_SLUGS,
  type AdaTagSlug,
  type PillarId,
  type TitleViiTagSlug,
  type TitleViTagSlug,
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
    expect(hasWordBoundedTerm("de identified records", "dei")).toBe(false);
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
      ["Sec. 1557 nondiscrimination", null],
      ["§ 1557 nondiscrimination", null],
      ["§1557 health programs", null],
      ["§§ 1557 ACA rule", null],
      ["Discrimination based on race, color, or national origin", null],
      ["Language access for limited English proficiency families", null],
      ["Bans critical race theory", null],
      ["Title VI of the Civil Rights Act of 1964", null],
      ["Ends DEI offices at public universities", null],
      ["Disparate impact in school discipline", null],
      ["Implements 42 U.S.C. 18116", null],
      ["Students for Fair Admissions compliance", null],
      ["Services for English language learners", null],
      ["Interpreters for limited English proficient patients", null],
      ["Antisemitism on college campuses", null],
      ["National origin discrimination by recipients of federal financial assistance", null],
      ["Racial harassment in public schools", null],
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
      ["De-identified student data", null],
      ["Title VII employment discrimination", null],
      ["National origin discrimination by employers", null],
      ["Antisemitism resolution", null],
      ["Canada and Nevada trade", null],
      ["42 U.S.C. 2000e-2", null],
      ["42 U.S.C. 2000dd housing", null],
      ["45 CFR 920 unrelated part", null],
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
      ["29 C.F.R. Part 1605 religion guidelines", null],
      ["29 CFR 1606 national origin", null],
      ["29 C.F.R. 1607 selection procedures", null],
      ["29 CFR 1608 affirmative action", null],
      ["29 C.F.R. Part 1620 equal pay rule", null],
      ["42 U.S.C. § 2000gg-1 accommodations", null],
      ["Break time under 29 U.S.C. 218d", null],
      ["PUMP Act lactation breaks", null],
      ["Pregnancy Discrimination Act amendments", null],
      ["Equal Pay Act enforcement", null],
      ["Hostile work environment standard", null],
      ["Religious accommodation for employees", null],
      ["Lactation space for employees", null],
      ["Gender pay gap among employers", null],
    ] satisfies [string, string | null][])("matches %s", (title, summary) => {
      expect(ids(title, summary, ["title_vii"])).toEqual(["title_vii"]);
    });

    it.each([
      ["Title VII health professions under the Public Health Service Act", null],
      ["Title VII grants", null],
      ["Harassment of election officials", null],
      ["Title VIII nurse workforce", null],
      ["eeocs", null],
      ["Deidentified employment records", null],
      ["De-identified data from employers", null],
      ["Pregnancy resource centers", null],
      ["Religious accommodation in prisons", null],
      ["42 U.S.C. 2000d", null],
      ["29 U.S.C. 206 minimum wage", null],
      ["29 CFR 1610 FOIA", null],
      ["42 U.S.C. 2000ee commission", null],
      ["29 CFR 16040 leftover part", null],
      ["Title VIII of the Civil Rights Act fair housing", null],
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
      ["Sec. 504 plans for disability", null],
      ["Sec. 508 compliance for federal websites", null],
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

  it("never reads Title VII or Title VIII as Title VI", () => {
    const vii = matchPillars("Title VII of the Civil Rights Act", null, ALL);
    expect(vii.map((m) => m.pillarId)).toEqual(["title_vii"]);
    expect(vii[0]?.terms).toEqual(["title vii"]);
    expect(ids("Title VIII of the Civil Rights Act fair housing")).toEqual([]);
  });

  it("never reads deidentified as DEI or Canada / Nevada as ADA across pillars", () => {
    expect(
      ids(
        "Deidentified and de-identified records from Canada and Nevada",
        "Shared by schools, students, employers and employees"
      )
    ).toEqual([]);
  });

  it("matches 45 C.F.R. Part 92 (ACA §1557) to Title IX, Title VI and ADA / §504", () => {
    expect(ids("Revises 45 C.F.R. Part 92 nondiscrimination in health programs")).toEqual([
      "title_ix",
      "title_vi",
      "ada_504",
    ]);
    expect(ids("Amends 42 U.S.C. § 18116")).toEqual(["title_ix", "title_vi", "ada_504"]);
    for (const pillar of ["title_ix", "title_vi", "ada_504"] as const) {
      expect(only(pillar, "45 CFR 92.101")?.score).toBe(CITATION_SCORE);
    }
    expect(ids("45 CFR 920 unrelated part")).toEqual([]);
  });

  it("scores a bare §1557 phrase for every pillar that claims §1557", () => {
    // §1557 bars discrimination by race, sex and disability, so a bill that
    // names the section without citing 42 U.S.C. 18116 must reach all three
    // pillars that list the ACA rule, not Title VI alone.
    expect(ids("Repeals § 1557 of the Affordable Care Act")).toEqual([
      "title_ix",
      "title_vi",
      "ada_504",
    ]);
    expect(ids("Repeals §1557", null, ["title_ix"])).toEqual(["title_ix"]);
    expect(ids("Repeals §1557", null, ["ada_504"])).toEqual(["ada_504"]);
  });

  it("keeps HEA Title VI and PHSA Title VII out of each other's pillars", () => {
    expect(
      ids("Title VI of the Higher Education Act international education programs")
    ).toEqual([]);
    expect(
      ids("Title VII health professions training under the Public Health Service Act")
    ).toEqual([]);
  });

  it("still suppresses HEA Title VI and PHSA Title VII when other unrelated terms are present", () => {
    expect(
      ids(
        "Title VI of the Higher Education Act international education",
        "Updates employee handbooks and hospital funding formulas"
      )
    ).toEqual([]);
    expect(
      ids(
        "Title VII health professions under the Public Health Service Act",
        "Mentions students, campuses and hospital funding"
      )
    ).toEqual([]);
    expect(
      ids(
        "Title VI of the Higher Education Act and Title VI of the Civil Rights Act",
        "Language access for limited English proficiency families"
      )
    ).toEqual(["title_vi"]);
    expect(
      ids(
        "Title VII health professions under the Public Health Service Act",
        "Title VII of the Civil Rights Act and EEOC charges"
      )
    ).toEqual(["title_vii"]);
  });

  it("does not let neighboring citations leak across Title VI / Title VII", () => {
    expect(ids("Amends 42 U.S.C. 2000ee", null, ["title_vii"])).toEqual([]);
    expect(ids("Amends 42 U.S.C. 2000dd", null, ["title_vi"])).toEqual([]);
    expect(ids("29 C.F.R. 16040", null, ["title_vii"])).toEqual([]);
    expect(ids("45 C.F.R. 920", null, ["title_vi"])).toEqual([]);
    expect(ids("42 U.S.C. 2000e-2", null, ["title_vi"])).toEqual([]);
    expect(ids("42 U.S.C. 2000d-1", null, ["title_vii"])).toEqual([]);
  });

  it("returns nothing for whitespace and stays linear on long non-candidate text", () => {
    expect(ids("   \n\t  ")).toEqual([]);
    expect(ids("x".repeat(20_000), "y".repeat(20_000))).toEqual([]);
    expect(
      ids(`${"the ".repeat(8_000)}42 U.S.C. § 2000d-1 enforcement`, null, ["title_vi"])
    ).toEqual(["title_vi"]);
  });

  it("normalizes punctuation before citation matching", () => {
    expect(normalizeCandidateText("34 C.F.R. § 106.45(b)")).toBe("34 c f r 106 45 b");
  });

  describe("compact citations and digit boundaries", () => {
    it.each([
      ["title_ix", "20USC1681"],
      ["title_ix", "20USC§1681"],
      ["title_ix", "20USC1688"],
      ["title_ix", "34CFR106"],
      ["title_vi", "42USC2000d"],
      ["title_vi", "42USC§2000d"],
      ["ada_504", "29USC794"],
      ["ada_504", "29USC§794d"],
      ["ada_504", "42USC12132"],
      ["title_vii", "42USC§2000e"],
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
    ["ada-coverage", "Amends Sec. 504 of the Rehabilitation Act"],
    ["ada-digital", "Sec. 508 compliance for federal websites"],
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

describe("Title VII tag suggestions", () => {
  it("lists the eight Title VII matrix rows in catalog order", () => {
    expect([...TITLE_VII_TAG_SLUGS]).toEqual([
      "t7-coverage",
      "t7-harassment",
      "t7-retaliation",
      "t7-pay",
      "t7-pregnancy",
      "t7-dei-hiring",
      "t7-religion",
      "t7-enforcement",
    ]);
    expect(TITLE_VII_TAG_RULES.map((rule) => rule.slug)).toEqual([...TITLE_VII_TAG_SLUGS]);
    const catalog = ISSUE_TAGS_CATALOG.filter((tag) => tag.pillarId === "title_vii")
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((tag) => tag.slug);
    expect([...TITLE_VII_TAG_SLUGS]).toEqual(catalog);
    expect(new Set(TITLE_VII_TAG_SLUGS).size).toBe(8);
  });

  it.each([
    ["t7-coverage", "Amends 42 U.S.C. 2000e-2 to cover sexual orientation and gender identity"],
    ["t7-coverage", "Title VII of the Civil Rights Act covers employers with 15 or more employees"],
    ["t7-harassment", "Hostile work environment and quid pro quo standards for employers"],
    ["t7-harassment", "29 C.F.R. 1604.11 guidance"],
    ["t7-retaliation", "Retaliation against employees who engage in protected activity"],
    ["t7-retaliation", "Amends 42 U.S.C. 2000e-3(a)"],
    ["t7-pay", "Pay transparency and salary ranges in job postings"],
    ["t7-pay", "Equal pay under 29 U.S.C. 206(d) and 29 C.F.R. Part 1620"],
    ["t7-pregnancy", "Pregnant Workers Fairness Act accommodations"],
    ["t7-pregnancy", "PUMP Act lactation breaks for nursing mothers at work"],
    ["t7-pregnancy", "Break time under 29 U.S.C. 218d"],
    ["t7-pregnancy", "Implements 42 U.S.C. 2000gg-1"],
    ["t7-dei-hiring", "DEI programs and affirmative action in hiring"],
    ["t7-dei-hiring", "29 C.F.R. Part 1607 selection procedures"],
    ["t7-religion", "Religious accommodation for employees and the ministerial exception"],
    ["t7-religion", "29 C.F.R. Part 1605 religion guidelines"],
    ["t7-enforcement", "EEOC charge of discrimination and right to sue"],
    ["t7-enforcement", "Amends 42 U.S.C. 2000e-5 remedies"],
  ] satisfies [TitleViiTagSlug, string][])("suggests %s for %s", (slug, text) => {
    const tags = suggestTitleViiTagSlugs(text);
    expect(tags).toContain(slug);
    expect(tags).toEqual(TITLE_VII_TAG_SLUGS.filter((candidate) => tags.includes(candidate)));
    expect(suggestPillarTagSlugs("title_vii", text)).toEqual(tags);
  });

  it("does not over-tag a narrow bill", () => {
    expect(suggestTitleViiTagSlugs("PUMP Act lactation breaks")).toEqual(["t7-pregnancy"]);
    expect(suggestTitleViiTagSlugs("Pay transparency in job postings")).toEqual(["t7-pay"]);
  });

  it.each([
    "",
    "Title VII health professions training under the Public Health Service Act",
    "Religion in public schools",
    "Pregnancy resource centers",
    "Attorney general election oversight",
    "Deidentified employment records",
    "Title VI of the Civil Rights Act in schools",
  ])("returns no Title VII tags for non-candidate text: %s", (text) => {
    expect(suggestTitleViiTagSlugs(text)).toEqual([]);
  });

  it("returns only t7-* slugs, without duplicates", () => {
    const tags = suggestTitleViiTagSlugs(
      "Title VII of the Civil Rights Act: harassment, retaliation, equal pay, " +
        "pregnancy, DEI hiring, religious accommodation and EEOC enforcement for employers"
    );
    expect(tags).toEqual([...TITLE_VII_TAG_SLUGS]);
    expect(new Set(tags).size).toBe(tags.length);
  });
});

describe("Title VI tag suggestions", () => {
  it("lists the eight Title VI matrix rows in catalog order", () => {
    expect([...TITLE_VI_TAG_SLUGS]).toEqual([
      "t6-coverage",
      "t6-admissions",
      "t6-curriculum-dei",
      "t6-harassment",
      "t6-discipline",
      "t6-language-access",
      "t6-health-1557",
      "t6-enforcement",
    ]);
    expect(TITLE_VI_TAG_RULES.map((rule) => rule.slug)).toEqual([...TITLE_VI_TAG_SLUGS]);
    const catalog = ISSUE_TAGS_CATALOG.filter((tag) => tag.pillarId === "title_vi")
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((tag) => tag.slug);
    expect([...TITLE_VI_TAG_SLUGS]).toEqual(catalog);
    expect(new Set(TITLE_VI_TAG_SLUGS).size).toBe(8);
  });

  it.each([
    ["t6-coverage", "Recipients of federal financial assistance under 42 U.S.C. 2000d"],
    ["t6-coverage", "Implements 34 C.F.R. Part 100"],
    ["t6-admissions", "Race-conscious admissions at public universities"],
    ["t6-admissions", "Students for Fair Admissions and race-based scholarships"],
    ["t6-curriculum-dei", "Bans DEI offices and diversity training at public universities"],
    ["t6-curriculum-dei", "Critical race theory in K-12 curriculum"],
    ["t6-harassment", "Antisemitism and shared ancestry harassment on campus"],
    ["t6-discipline", "Disparate impact in school discipline and suspensions"],
    ["t6-language-access", "Language access for limited English proficiency families"],
    ["t6-language-access", "English learners under 20 U.S.C. 1703(f) in schools"],
    ["t6-health-1557", "Section 1557 nondiscrimination in health programs"],
    ["t6-health-1557", "§ 1557 nondiscrimination in health programs"],
    ["t6-health-1557", "§1557 rulemaking"],
    ["t6-health-1557", "Sec. 1557 ACA nondiscrimination"],
    ["t6-health-1557", "Revises 45 C.F.R. Part 92"],
    ["t6-health-1557", "45 CFR 80 compliance for hospitals"],
    ["t6-enforcement", "Office for Civil Rights compliance reviews and fund termination for race discrimination in schools"],
    ["t6-enforcement", "Agency enforcement under 42 U.S.C. 2000d-1"],
  ] satisfies [TitleViTagSlug, string][])("suggests %s for %s", (slug, text) => {
    const tags = suggestTitleViTagSlugs(text);
    expect(tags).toContain(slug);
    expect(tags).toEqual(TITLE_VI_TAG_SLUGS.filter((candidate) => tags.includes(candidate)));
    expect(suggestPillarTagSlugs("title_vi", text)).toEqual(tags);
  });

  it("does not over-tag a narrow bill", () => {
    expect(suggestTitleViTagSlugs("Language access for limited English proficiency")).toEqual([
      "t6-language-access",
    ]);
  });

  it.each([
    "",
    "Title VI of the Higher Education Act international education programs",
    "Title VII of the Civil Rights Act for employees",
    "Title VIII fair housing",
    "Deidentified student records",
    "Hospital funding formula",
    "College admissions deadlines",
    "Disparate impact in lending",
    "Office for Civil Rights fund termination",
    "   \n\t  ",
  ])("returns no Title VI tags for non-candidate text: %s", (text) => {
    expect(suggestTitleViTagSlugs(text)).toEqual([]);
  });

  it("tags a §1557 rule under every pillar it touches", () => {
    const text = "Revises 45 C.F.R. Part 92 nondiscrimination in health programs";
    expect(suggestPillarTagSlugs("title_vi", text)).toContain("t6-health-1557");
    expect(suggestPillarTagSlugs("ada_504", text)).toContain("ada-health");
    expect(suggestPillarTagSlugs("title_ix", text)).toEqual([]);
  });
});
