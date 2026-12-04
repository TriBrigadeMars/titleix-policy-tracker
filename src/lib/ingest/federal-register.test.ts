import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { SafeLookup, SafeTransport } from "@/lib/net/safe-fetch";
import {
  buildFederalRegisterQueries,
  buildFederalRegisterUrl,
  cfrPartsForPillars,
  parseCfrMapKey,
  createFederalRegisterAdapter,
  createSafeFederalRegisterFetch,
  FEDERAL_REGISTER_AGENCIES,
  FEDERAL_REGISTER_CFR_MAP,
  federalRegisterScanOptions,
  httpsSourceUrl,
  isNoiseNotice,
  mapFederalRegisterDocument,
  mapFederalRegisterResults,
  parseFederalRegisterDate,
  scanFederalRegister,
  type FederalRegisterDocument,
} from "./federal-register";

const NOW = new Date("2026-12-03T15:00:00Z");

// Shapes follow live `/api/v1/documents/2024-07915.json` (2026-12-03): CFR
// `title` is a number, `part` a string; agencies carry `slug`.
const ED = { raw_name: "DEPARTMENT OF EDUCATION", name: "Education Department", id: 126, slug: "education-department" };
const HHS = { name: "Health and Human Services Department", slug: "health-and-human-services-department" };

const TITLE_IX_2024_RULE = {
  document_number: "2024-07915",
  title: "Nondiscrimination on the Basis of Sex in Education Programs or Activities Receiving Federal Financial Assistance",
  type: "Rule",
  subtype: null,
  abstract: "The Secretary amends the regulations implementing Title IX of the Education Amendments of 1972.",
  action: "Final rule.",
  html_url:
    "https://www.federalregister.gov/documents/2024/04/29/2024-07915/nondiscrimination-on-the-basis-of-sex-in-education-programs-or-activities-receiving-federal",
  citation: "89 FR 33474",
  publication_date: "2024-04-29",
  effective_on: "2024-08-01",
  comments_close_on: null,
  signing_date: null,
  agencies: [ED],
  cfr_references: [{ chapter: null, citation_url: null, part: "106", title: 34 }],
};

const SECTION_1557_RULE = {
  document_number: "2024-08711",
  title: "Nondiscrimination in Health Programs and Activities",
  type: "Rule",
  abstract: "This final rule implements Section 1557 of the Affordable Care Act.",
  action: "Final rule.",
  html_url: "https://www.federalregister.gov/documents/2024/05/06/2024-08711/nondiscrimination-in-health-programs-and-activities",
  citation: "89 FR 37522",
  publication_date: "2024-05-06",
  effective_on: "2027-01-01",
  comments_close_on: null,
  agencies: [HHS],
  cfr_references: [
    { title: 42, part: "438" },
    { title: 45, part: "92" },
  ],
};

const PROPOSED_RULE = {
  document_number: "2026-21001",
  title: "Nondiscrimination on the Basis of Sex in Education Programs: Athletic Eligibility",
  type: "Proposed Rule",
  abstract: "The Department proposes to amend its Title IX regulations.",
  action: "Notice of proposed rulemaking.",
  html_url: "https://www.federalregister.gov/documents/2026/11/02/2026-21001/athletics",
  citation: "91 FR 70001",
  publication_date: "2026-11-02",
  effective_on: null,
  comments_close_on: "2027-01-02",
  agencies: [ED],
  cfr_references: [{ title: 34, part: "106" }],
};

const GUIDANCE_NOTICE = {
  document_number: "2026-19876",
  title: "Notice of Interpretation: Title IX Protections for Pregnant Students",
  type: "Notice",
  abstract: "The Office for Civil Rights issues this interpretation of Title IX.",
  action: "Notice of interpretation.",
  html_url: "https://www.federalregister.gov/documents/2026/10/01/2026-19876/notice",
  citation: "91 FR 66000",
  publication_date: "2026-10-01",
  agencies: [ED],
  cfr_references: [],
};

const PRA_NOTICE = {
  document_number: "2026-20001",
  title: "Agency Information Collection Activities; Comment Request; Title IX Coordinator Survey",
  type: "Notice",
  abstract: "In accordance with the Paperwork Reduction Act of 1995, ED is proposing an extension.",
  action: "Notice.",
  html_url: "https://www.federalregister.gov/documents/2026/10/15/2026-20001/pra",
  citation: "91 FR 67000",
  publication_date: "2026-10-15",
  agencies: [ED],
  cfr_references: [{ title: 34, part: "106" }],
};

const SUNSHINE_NOTICE = {
  document_number: "2026-20002",
  title: "Sunshine Act Meetings",
  type: "Notice",
  abstract: "Commission meeting to discuss Title IX enforcement.",
  action: "Notice.",
  html_url: "https://www.federalregister.gov/documents/2026/10/16/2026-20002/sunshine",
  publication_date: "2026-10-16",
  agencies: [ED],
};

const GRANT_NOTICE = {
  document_number: "2026-20003",
  title: "Applications for New Awards; Women's Educational Equity Act Program (Title IX)",
  type: "Notice",
  action: "Notice.",
  html_url: "https://www.federalregister.gov/documents/2026/10/17/2026-20003/grants",
  publication_date: "2026-10-17",
  agencies: [ED],
};

const EXECUTIVE_ORDER = {
  document_number: "2025-03023",
  title: "Keeping Men Out of Women's Sports",
  type: "Presidential Document",
  subtype: "Executive Order",
  abstract: "Directs agencies to enforce Title IX in athletics.",
  html_url: "https://www.federalregister.gov/documents/2025/02/11/2025-03023/keeping-men-out-of-womens-sports",
  citation: "90 FR 9279",
  publication_date: "2025-02-11",
  signing_date: "2025-02-05",
  executive_order_number: "14201",
  agencies: [{ name: "Executive Office of the President", slug: "executive-office-of-the-president" }],
};

function doc(raw: unknown): FederalRegisterDocument {
  return raw as FederalRegisterDocument;
}

function page(results: unknown[], totalPages = 1, count = results.length) {
  return { count, total_pages: totalPages, next_page_url: null, results };
}

describe("FEDERAL_REGISTER_CFR_MAP", () => {
  it("maps CFR parts to pillars as specified", () => {
    expect(FEDERAL_REGISTER_CFR_MAP["34 CFR 106"]).toEqual(["title_ix"]);
    expect(FEDERAL_REGISTER_CFR_MAP["45 CFR 86"]).toEqual(["title_ix"]);
    expect(FEDERAL_REGISTER_CFR_MAP["45 CFR 92"]).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(FEDERAL_REGISTER_CFR_MAP["34 CFR 100"]).toEqual(["title_vi"]);
    expect(FEDERAL_REGISTER_CFR_MAP["45 CFR 80"]).toEqual(["title_vi"]);
    for (const part of ["1604", "1605", "1606", "1607", "1608", "1620", "1636"]) {
      expect(FEDERAL_REGISTER_CFR_MAP[`29 CFR ${part}`]).toEqual(["title_vii"]);
    }
    for (const key of ["28 CFR 35", "28 CFR 36", "34 CFR 104", "34 CFR 300", "45 CFR 84", "29 CFR 1630"]) {
      expect(FEDERAL_REGISTER_CFR_MAP[key]).toEqual(["ada_504"]);
    }
    for (const part of ["60-1", "60-2", "60-3", "60-20", "60-30", "60-50"]) {
      expect(FEDERAL_REGISTER_CFR_MAP[`41 CFR ${part}`]).toEqual(["title_vii"]);
    }
    expect(FEDERAL_REGISTER_CFR_MAP["41 CFR 60-741"]).toEqual(["title_vii", "ada_504"]);
    expect(Object.keys(FEDERAL_REGISTER_CFR_MAP)).toHaveLength(25);
  });

  it("selects only CFR parts for enabled pillars", () => {
    expect(cfrPartsForPillars(["title_ix"])).toEqual(["34 CFR 106", "45 CFR 86", "45 CFR 92"]);
    expect(cfrPartsForPillars(["title_vii"])).toEqual([
      "29 CFR 1604",
      "29 CFR 1605",
      "29 CFR 1606",
      "29 CFR 1607",
      "29 CFR 1608",
      "29 CFR 1620",
      "29 CFR 1636",
      "41 CFR 60-1",
      "41 CFR 60-2",
      "41 CFR 60-3",
      "41 CFR 60-20",
      "41 CFR 60-30",
      "41 CFR 60-50",
      "41 CFR 60-741",
    ]);
    expect(cfrPartsForPillars(["title_vi"])).toEqual(["45 CFR 92", "34 CFR 100", "45 CFR 80"]);
    expect(cfrPartsForPillars(["ada_504"])).toContain("41 CFR 60-741");
    expect(cfrPartsForPillars([])).toEqual([]);
  });

  it("only uses well-formed numeric CFR keys", () => {
    for (const key of Object.keys(FEDERAL_REGISTER_CFR_MAP)) {
      expect(key).toMatch(/^\d+ CFR \d+(-\d+)?$/);
      expect(parseCfrMapKey(key)).not.toBeNull();
    }
  });

  it("refuses malformed CFR keys instead of emitting query params", () => {
    expect(parseCfrMapKey("41 CFR 60-1")).toEqual({ title: "41", part: "60-1" });
    expect(parseCfrMapKey("41 CFR 60-741")).toEqual({ title: "41", part: "60-741" });
    expect(parseCfrMapKey("34 CFR 106")).toEqual({ title: "34", part: "106" });
    for (const key of ["", "__proto__", "41-60-1", "41 CFR", "CFR 60-1", "41 CFR 60-1-2", "41 CFR 60.1", "41  CFR  60-1"]) {
      expect(parseCfrMapKey(key), key).toBeNull();
    }
  });
});

describe("parseFederalRegisterDate", () => {
  it("parses to UTC midnight and rejects bad input", () => {
    expect(parseFederalRegisterDate("2027-01-02")?.toISOString()).toBe("2027-01-02T00:00:00.000Z");
    expect(parseFederalRegisterDate("2024-02-30")).toBeNull();
    expect(parseFederalRegisterDate("2026-02-31")).toBeNull();
    expect(parseFederalRegisterDate("01/02/2027")).toBeNull();
    expect(parseFederalRegisterDate(null)).toBeNull();
  });
});

describe("httpsSourceUrl", () => {
  it("keeps https URLs and drops anything else", () => {
    expect(httpsSourceUrl("https://www.federalregister.gov/documents/2024-07915")).toBe(
      "https://www.federalregister.gov/documents/2024-07915"
    );
    expect(httpsSourceUrl(" http://www.federalregister.gov/documents/2024-07915 ")).toBeNull();
    expect(httpsSourceUrl("javascript:alert(1)")).toBeNull();
    expect(httpsSourceUrl("https://user:pass@www.federalregister.gov/x")).toBeNull();
    expect(httpsSourceUrl("not a url")).toBeNull();
    expect(httpsSourceUrl(null)).toBeNull();
  });
});

describe("mapFederalRegisterDocument", () => {
  it("maps the 2024 Title IX final rule to an effective US regulation", () => {
    expect(mapFederalRegisterDocument(doc(TITLE_IX_2024_RULE), { now: NOW })).toEqual({
      jurisdictionCode: "US",
      type: "REGULATION",
      status: "EFFECTIVE",
      identifier: "89 FR 33474",
      title: TITLE_IX_2024_RULE.title,
      source: "federalregister",
      sourceId: "2024-07915",
      introducedAt: null,
      passedAt: "2024-04-29",
      effectiveAt: "2024-08-01",
      sourceUrl: TITLE_IX_2024_RULE.html_url,
      rawSummary: TITLE_IX_2024_RULE.abstract,
      commentsCloseAt: null,
      pillars: ["title_ix"],
      cfrParts: ["34 CFR 106"],
    });
  });

  it("maps a rule not yet in force to PASSED", () => {
    const row = mapFederalRegisterDocument(doc(SECTION_1557_RULE), { now: NOW });
    expect(row?.status).toBe("PASSED");
    expect(row?.effectiveAt).toBe("2027-01-01");
    // Effective the same UTC day counts as in force.
    expect(mapFederalRegisterDocument(doc(SECTION_1557_RULE), { now: new Date("2027-01-01T00:00:00Z") })?.status).toBe(
      "EFFECTIVE"
    );
    expect(mapFederalRegisterDocument(doc({ ...SECTION_1557_RULE, effective_on: null }), { now: NOW })?.status).toBe("PASSED");
    const invalidEffective = mapFederalRegisterDocument(doc({ ...SECTION_1557_RULE, effective_on: "2026-02-31" }), { now: NOW });
    expect(invalidEffective?.status).toBe("PASSED");
    expect(invalidEffective?.effectiveAt).toBeNull();
  });

  it("tags 45 CFR 92 across Title IX, Title VI and ADA/504, limited to enabled pillars", () => {
    const all = mapFederalRegisterDocument(doc(SECTION_1557_RULE), {
      now: NOW,
      enabledPillars: ["title_ix", "title_vi", "title_vii", "ada_504"],
    });
    expect(all?.pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(all?.cfrParts).toEqual(["45 CFR 92"]);
    expect(mapFederalRegisterDocument(doc(SECTION_1557_RULE), { now: NOW })?.pillars).toEqual(["title_ix"]);
    expect(
      mapFederalRegisterDocument(doc(SECTION_1557_RULE), { now: NOW, enabledPillars: ["title_vi"] })?.pillars
    ).toEqual(["title_vi"]);
  });

  it("drops documents relevant to no enabled pillar", () => {
    const eeocRule = { ...SECTION_1557_RULE, title: "Recordkeeping", abstract: null, cfr_references: [{ title: 29, part: "1602" }] };
    expect(mapFederalRegisterDocument(doc(eeocRule), { now: NOW })).toBeNull();
    const t7 = { ...eeocRule, cfr_references: [{ title: 29, part: "1604" }] };
    expect(mapFederalRegisterDocument(doc(t7), { now: NOW })).toBeNull();
    expect(mapFederalRegisterDocument(doc(t7), { now: NOW, enabledPillars: ["title_vii"] })?.pillars).toEqual(["title_vii"]);
  });

  it("tags OFCCP 41 CFR chapter 60 documents as Title VII (and 60-741 as ADA/504 too)", () => {
    const ofccpRule = {
      ...SECTION_1557_RULE,
      title: "Contractor obligations",
      abstract: null,
      cfr_references: [{ title: 41, part: "60-1" }],
    };
    expect(mapFederalRegisterDocument(doc(ofccpRule), { now: NOW })).toBeNull();
    const t7 = mapFederalRegisterDocument(doc(ofccpRule), { now: NOW, enabledPillars: ["title_vii"] });
    expect(t7?.pillars).toEqual(["title_vii"]);
    expect(t7?.cfrParts).toEqual(["41 CFR 60-1"]);

    const sec503 = { ...ofccpRule, cfr_references: [{ title: "41", part: "60-741" }, { title: 41, part: "60-300" }] };
    const row = mapFederalRegisterDocument(doc(sec503), { now: NOW, enabledPillars: ["title_vii", "ada_504"] });
    expect(row?.pillars).toEqual(["title_vii", "ada_504"]);
    // 60-300 (VEVRAA) is not a tracked pillar, so it is not recorded.
    expect(row?.cfrParts).toEqual(["41 CFR 60-741"]);
  });

  it("tags EEOC Equal Pay Act and PWFA parts as Title VII", () => {
    for (const part of ["1620", "1636"]) {
      const rule = { ...SECTION_1557_RULE, title: "Rule", abstract: null, cfr_references: [{ title: 29, part }] };
      const row = mapFederalRegisterDocument(doc(rule), { now: NOW, enabledPillars: ["title_vii"] });
      expect(row?.pillars).toEqual(["title_vii"]);
      expect(row?.cfrParts).toEqual([`29 CFR ${part}`]);
    }
  });

  it("maps a proposed rule with a UTC comment deadline", () => {
    const row = mapFederalRegisterDocument(doc(PROPOSED_RULE), { now: NOW });
    expect(row).toMatchObject({
      type: "REGULATION",
      status: "PROPOSED",
      introducedAt: "2026-11-02",
      passedAt: null,
      effectiveAt: null,
      identifier: "91 FR 70001",
    });
    expect(row?.commentsCloseAt).toEqual(new Date(Date.UTC(2027, 0, 2)));
    expect(
      mapFederalRegisterDocument(doc({ ...PROPOSED_RULE, comments_close_on: "2026-02-31" }), { now: NOW })?.commentsCloseAt
    ).toBeNull();
  });

  it("falls back to `FR <document_number>` when the citation is missing", () => {
    expect(mapFederalRegisterDocument(doc({ ...PROPOSED_RULE, citation: null }), { now: NOW })?.identifier).toBe(
      "FR 2026-21001"
    );
    expect(mapFederalRegisterDocument(doc({ ...PROPOSED_RULE, citation: "  " }), { now: NOW })?.identifier).toBe(
      "FR 2026-21001"
    );
  });

  it("maps substantive notices to GUIDANCE", () => {
    expect(mapFederalRegisterDocument(doc(GUIDANCE_NOTICE), { now: NOW })).toMatchObject({
      type: "GUIDANCE",
      status: "EFFECTIVE",
      passedAt: "2026-10-01",
      pillars: ["title_ix"],
    });
  });

  it("keeps civil-rights guidance that merely mentions grants, advisory bodies, or panels", () => {
    const recipients = {
      ...GUIDANCE_NOTICE,
      document_number: "2026-keep-1",
      title: "Title IX Obligations of Federal Grant Recipients",
      abstract: "Guidance for Title IX grant recipients and a compliance panel process.",
    };
    const advisory = {
      ...GUIDANCE_NOTICE,
      document_number: "2026-keep-2",
      title: "Advisory Guidance on Title IX Athletic Eligibility",
    };
    const panel = {
      ...GUIDANCE_NOTICE,
      document_number: "2026-keep-3",
      title: "OCR Compliance Panel Procedures under Title IX",
    };
    expect(mapFederalRegisterDocument(doc(recipients), { now: NOW })?.type).toBe("GUIDANCE");
    expect(mapFederalRegisterDocument(doc(advisory), { now: NOW })?.type).toBe("GUIDANCE");
    expect(mapFederalRegisterDocument(doc(panel), { now: NOW })?.type).toBe("GUIDANCE");
    expect(isNoiseNotice({ title: recipients.title, action: "Notice.", abstract: recipients.abstract })).toBe(false);
  });

  it("drops javascript or http html_url instead of persisting it", () => {
    expect(mapFederalRegisterDocument(doc({ ...GUIDANCE_NOTICE, html_url: "javascript:alert(1)" }), { now: NOW })?.sourceUrl).toBeNull();
    expect(
      mapFederalRegisterDocument(doc({ ...GUIDANCE_NOTICE, html_url: "http://www.federalregister.gov/documents/x" }), { now: NOW })
        ?.sourceUrl
    ).toBeNull();
  });

  it("filters PRA, Sunshine Act and routine grant/meeting/panel notices", () => {
    expect(mapFederalRegisterDocument(doc(PRA_NOTICE), { now: NOW })).toBeNull();
    expect(mapFederalRegisterDocument(doc(SUNSHINE_NOTICE), { now: NOW })).toBeNull();
    expect(mapFederalRegisterDocument(doc(GRANT_NOTICE), { now: NOW })).toBeNull();
    expect(isNoiseNotice({ title: "Information Collection Request: Title IX", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "Title IX Data (PRA)", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "National Advisory Committee on Title IX", action: "Notice of meeting.", abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "Advisory Committee Meeting — Title IX", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "Title IX Review Panel", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "ED Grant Competition; Title IX", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "Notice Inviting Applications; Title IX", action: null, abstract: null })).toBe(true);
    expect(isNoiseNotice({ title: "Title IX guidance", action: "Notice.", abstract: "Under the Paperwork Reduction Act..." })).toBe(true);
    // Word-bounded: "program" or "prague" must not trip the PRA marker.
    expect(isNoiseNotice({ title: "Title IX Program Guidance", action: "Notice.", abstract: null })).toBe(false);
  });

  it("never treats rules with noise words as notices", () => {
    const rule = { ...TITLE_IX_2024_RULE, title: `${TITLE_IX_2024_RULE.title}; Grant Programs` };
    expect(mapFederalRegisterDocument(doc(rule), { now: NOW })?.type).toBe("REGULATION");
  });

  it("maps presidential documents to EXECUTIVE_ORDER", () => {
    expect(mapFederalRegisterDocument(doc(EXECUTIVE_ORDER), { now: NOW })).toMatchObject({
      type: "EXECUTIVE_ORDER",
      status: "EFFECTIVE",
      identifier: "90 FR 9279",
      sourceId: "2025-03023",
      passedAt: "2025-02-05",
      effectiveAt: "2025-02-05",
      pillars: ["title_ix"],
    });
    const future = { ...EXECUTIVE_ORDER, effective_on: "2027-03-01" };
    expect(mapFederalRegisterDocument(doc(future), { now: NOW })?.status).toBe("PASSED");
  });

  it("skips unsupported document types", () => {
    expect(mapFederalRegisterDocument(doc({ ...TITLE_IX_2024_RULE, type: "Uncategorized Document" }), { now: NOW })).toBeNull();
  });
});

describe("mapFederalRegisterResults", () => {
  it("skips malformed documents without throwing", () => {
    const { rows, invalid } = mapFederalRegisterResults(
      [
        TITLE_IX_2024_RULE,
        null,
        "oops",
        { ...TITLE_IX_2024_RULE, document_number: "" },
        { ...TITLE_IX_2024_RULE, document_number: 12345 },
        { ...TITLE_IX_2024_RULE, type: undefined },
        { ...TITLE_IX_2024_RULE, document_number: "2024-1", effective_on: "August 1, 2024" },
        { ...TITLE_IX_2024_RULE, document_number: "2024-2", cfr_references: "34 CFR 106" },
      ],
      { now: NOW }
    );
    expect(rows.map((r) => r.sourceId)).toEqual(["2024-07915"]);
    expect(invalid).toBe(7);
  });
});

describe("queries and URLs", () => {
  it("builds CFR, agency and presidential queries for enabled pillars", () => {
    const queries = buildFederalRegisterQueries(["title_ix"]);
    expect(queries.map((q) => q.key)).toEqual([
      "federalregister:cfr:34-106",
      "federalregister:cfr:45-86",
      "federalregister:cfr:45-92",
      ...FEDERAL_REGISTER_AGENCIES.map((a) => `federalregister:agency:${a}`),
      "federalregister:presidential:executive_order",
    ]);
    expect(queries[2].trustQuery).toEqual(["title_ix"]);
    expect(buildFederalRegisterQueries(["title_ix", "ada_504"])[2].trustQuery).toEqual(["title_ix", "ada_504"]);
    expect(buildFederalRegisterQueries(["title_ix"], { agencies: [], includePresidential: false })).toHaveLength(3);
  });

  it("builds Title VII sweeps for every EEOC and OFCCP part with clean cursor keys", () => {
    const queries = buildFederalRegisterQueries(["title_vii"], { agencies: [], includePresidential: false });
    expect(queries.map((q) => q.key)).toEqual([
      "federalregister:cfr:29-1604",
      "federalregister:cfr:29-1605",
      "federalregister:cfr:29-1606",
      "federalregister:cfr:29-1607",
      "federalregister:cfr:29-1608",
      "federalregister:cfr:29-1620",
      "federalregister:cfr:29-1636",
      "federalregister:cfr:41-60-1",
      "federalregister:cfr:41-60-2",
      "federalregister:cfr:41-60-3",
      "federalregister:cfr:41-60-20",
      "federalregister:cfr:41-60-30",
      "federalregister:cfr:41-60-50",
      "federalregister:cfr:41-60-741",
    ]);
    expect(new Set(queries.map((q) => q.key)).size).toBe(queries.length);
    for (const q of queries) expect(q.trustQuery).toEqual(["title_vii"]);
    // 60-741 trusts ADA/504 only when that pillar is enabled.
    const both = buildFederalRegisterQueries(["title_vii", "ada_504"], { agencies: [], includePresidential: false });
    expect(both.find((q) => q.key === "federalregister:cfr:41-60-741")?.trustQuery).toEqual(["title_vii", "ada_504"]);

    const ofccp = queries.find((q) => q.key === "federalregister:cfr:41-60-1")!;
    const url = new URL(buildFederalRegisterUrl(ofccp, 1, 100));
    expect(url.searchParams.get("conditions[cfr][title]")).toBe("41");
    expect(url.searchParams.get("conditions[cfr][part]")).toBe("60-1");
    const raw = buildFederalRegisterUrl(ofccp, 1, 100);
    expect(raw).toContain("conditions%5Bcfr%5D%5Btitle%5D=41");
    expect(raw).toContain("conditions%5Bcfr%5D%5Bpart%5D=60-1");
    const sec503 = queries.find((q) => q.key === "federalregister:cfr:41-60-741")!;
    expect(buildFederalRegisterUrl(sec503, 1, 100)).toContain("conditions%5Bcfr%5D%5Bpart%5D=60-741");
  });

  it("builds Title VI sweeps for 34 CFR 100, 45 CFR 80 and 45 CFR 92", () => {
    const keys = buildFederalRegisterQueries(["title_vi"], { agencies: [], includePresidential: false }).map((q) => q.key);
    expect(keys).toEqual(["federalregister:cfr:45-92", "federalregister:cfr:34-100", "federalregister:cfr:45-80"]);
  });

  it("keeps the EEOC and OFCCP agencies in the agency sweep", () => {
    expect(FEDERAL_REGISTER_AGENCIES).toContain("equal-employment-opportunity-commission");
    expect(FEDERAL_REGISTER_AGENCIES).toContain("federal-contract-compliance-programs-office");
  });

  it("encodes conditions, fields, order and paging", () => {
    const [cfr] = buildFederalRegisterQueries(["title_ix"]);
    const url = new URL(buildFederalRegisterUrl(cfr, 2, 50, "2026-11-01"));
    expect(url.origin + url.pathname).toBe("https://www.federalregister.gov/api/v1/documents.json");
    expect(url.searchParams.get("conditions[cfr][title]")).toBe("34");
    expect(url.searchParams.get("conditions[cfr][part]")).toBe("106");
    expect(url.searchParams.get("conditions[publication_date][gte]")).toBe("2026-11-01");
    expect(url.searchParams.getAll("fields[]")).toContain("comments_close_on");
    expect(url.searchParams.get("order")).toBe("newest");
    expect(url.searchParams.get("per_page")).toBe("50");
    expect(url.searchParams.get("page")).toBe("2");
  });
});

/** Route a fake fetch by query key + page. */
function routedFetch(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const fetchJson = vi.fn(async (url: string) => {
    const u = new URL(url);
    const p = u.searchParams;
    const key = p.get("conditions[cfr][part]")
      ? `cfr:${p.get("conditions[cfr][title]")}-${p.get("conditions[cfr][part]")}`
      : p.get("conditions[agencies][]")
        ? `agency:${p.get("conditions[agencies][]")}`
        : "presidential";
    const id = `${key}#${p.get("page")}`;
    calls.push(id);
    return routes[id] ?? page([]);
  });
  return { fetchJson, calls };
}

describe("scanFederalRegister", () => {
  const onlyCfr = { agencies: [] as string[], includePresidential: false, now: NOW };

  it("sweeps OFCCP chapter 60 parts and trusts the query for sparse documents", async () => {
    const sparse = {
      ...SECTION_1557_RULE,
      document_number: "2026-41601",
      title: "Technical amendments",
      abstract: null,
      cfr_references: [],
    };
    const { fetchJson, calls } = routedFetch({ "cfr:41-60-1#1": page([sparse]) });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, enabledPillars: ["title_vii"] });
    expect(calls).toContain("cfr:41-60-1#1");
    expect(calls).toContain("cfr:41-60-741#1");
    expect(calls.filter((c) => c.startsWith("cfr:29-"))).toHaveLength(7);
    expect(result.rows.map((r) => [r.sourceId, r.pillars])).toEqual([["2026-41601", ["title_vii"]]]);
    expect(result.queries.find((q) => q.key === "federalregister:cfr:41-60-1")).toMatchObject({
      pages: 1,
      stopReason: "exhausted",
    });
    expect(result.stopReason).toBe("exhausted");
  });

  it("pages each query to total_pages and reports exhausted", async () => {
    const { fetchJson, calls } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE, PRA_NOTICE], 2, 3),
      "cfr:34-106#2": page([PROPOSED_RULE], 2, 3),
      "cfr:45-92#1": page([SECTION_1557_RULE], 1),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2 });
    expect(calls).toEqual(["cfr:34-106#1", "cfr:34-106#2", "cfr:45-86#1", "cfr:45-92#1"]);
    expect(result.rows.map((r) => r.sourceId)).toEqual(["2024-07915", "2026-21001", "2024-08711"]);
    expect(result.scanned).toBe(4);
    expect(result.pages).toBe(4);
    expect(result.stopReason).toBe("exhausted");
    expect(result.queries[0]).toEqual({ key: "federalregister:cfr:34-106", pages: 2, totalPages: 2, stopReason: "exhausted" });
  });

  it("stops at maxPages and signals page_budget", async () => {
    const { fetchJson, calls } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE], 5, 5),
      "cfr:34-106#2": page([PROPOSED_RULE], 5, 5),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 1, maxPages: 2 });
    expect(calls.filter((c) => c.startsWith("cfr:34-106"))).toEqual(["cfr:34-106#1", "cfr:34-106#2"]);
    expect(result.queries[0].stopReason).toBe("page_budget");
    expect(result.stopReason).toBe("page_budget");
  });

  it("stops once the kept-row cap fills and signals cap_reached", async () => {
    const { fetchJson, calls } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE, PROPOSED_RULE], 3, 6),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2, cap: 1 });
    expect(result.rows).toHaveLength(1);
    expect(calls).toEqual(["cfr:34-106#1"]);
    expect(result.stopReason).toBe("cap_reached");
    expect(result.queries.map((q) => q.stopReason)).toEqual(["cap_reached", "cap_reached", "cap_reached"]);
  });

  it("reports cap_reached when the cap fills on the last page of a query", async () => {
    const { fetchJson } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE, PROPOSED_RULE], 1, 2),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2, cap: 1 });
    expect(result.rows).toHaveLength(1);
    expect(result.queries[0].stopReason).toBe("cap_reached");
    expect(result.stopReason).toBe("cap_reached");
  });

  it("treats cap 0 as fail-closed, matching Phase 0's scanForCandidates", async () => {
    const { fetchJson, calls } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE, PROPOSED_RULE], 1, 2),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2, cap: 0 });
    expect(calls).toEqual([]);
    expect(result.rows).toEqual([]);
    expect(result.stopReason).toBe("cap_reached");
    expect(result.queries.map((q) => q.stopReason)).toEqual(["cap_reached", "cap_reached", "cap_reached"]);
  });

  it("treats an omitted cap as unlimited", async () => {
    const { fetchJson } = routedFetch({
      "cfr:34-106#1": page([TITLE_IX_2024_RULE, PROPOSED_RULE], 1, 2),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2 });
    expect(result.rows.map((r) => r.sourceId)).toEqual(["2024-07915", "2026-21001"]);
    expect(result.stopReason).toBe("exhausted");
  });

  it("dedupes documents across queries and unions their pillars", async () => {
    const both = { ...SECTION_1557_RULE, cfr_references: [{ title: 45, part: "86" }, { title: 45, part: "92" }] };
    const { fetchJson } = routedFetch({
      "cfr:45-86#1": page([both]),
      "cfr:45-92#1": page([both]),
      "cfr:45-80#1": page([both]),
      "cfr:34-104#1": page([both]),
    });
    const result = await scanFederalRegister(fetchJson, {
      ...onlyCfr,
      enabledPillars: ["title_ix", "title_vi", "ada_504"],
    });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].pillars).toEqual(["title_ix", "title_vi", "ada_504"]);
    expect(result.rows[0].cfrParts).toEqual(["45 CFR 86", "45 CFR 92"]);
  });

  it("dedupes a multi-CFR Title VII / ADA document across part sweeps", async () => {
    const both = {
      ...SECTION_1557_RULE,
      document_number: "2026-41741",
      title: "Section 503 contractor obligations",
      abstract: null,
      cfr_references: [
        { title: 41, part: "60-741" },
        { title: 29, part: "1630" },
      ],
    };
    const { fetchJson } = routedFetch({
      "cfr:41-60-741#1": page([both]),
      "cfr:29-1630#1": page([both]),
    });
    const result = await scanFederalRegister(fetchJson, {
      ...onlyCfr,
      enabledPillars: ["title_vii", "ada_504"],
    });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].pillars).toEqual(["title_vii", "ada_504"]);
    expect(result.rows[0].cfrParts).toEqual(["41 CFR 60-741", "29 CFR 1630"]);
  });

  it("backfills sparse fields from a richer copy found by a later sweep", async () => {
    const sparse = {
      ...PROPOSED_RULE,
      abstract: null,
      action: null,
      html_url: null,
      citation: null,
      publication_date: null,
      comments_close_on: null,
      cfr_references: [{ title: 34, part: "106" }],
    };
    const { fetchJson } = routedFetch({
      "cfr:34-106#1": page([sparse]),
      "cfr:45-86#1": page([PROPOSED_RULE]),
    });
    const result = await scanFederalRegister(fetchJson, { ...onlyCfr, perPage: 2 });
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row.identifier).toBe("91 FR 70001");
    expect(row.sourceUrl).toBe(PROPOSED_RULE.html_url);
    expect(row.rawSummary).toBe(PROPOSED_RULE.abstract);
    expect(row.introducedAt).toBe("2026-11-02");
    expect(row.commentsCloseAt).toEqual(new Date(Date.UTC(2027, 0, 2)));
    expect(row.pillars).toEqual(["title_ix"]);
    expect(row.cfrParts).toEqual(["34 CFR 106"]);
  });

  it("keeps agency-sweep documents only when a CFR part or pillar text matches", async () => {
    const unrelated = { ...GUIDANCE_NOTICE, document_number: "2026-1", title: "Student Loan Servicing Guidance", abstract: "Loans." };
    const { fetchJson } = routedFetch({
      "agency:education-department#1": page([GUIDANCE_NOTICE, unrelated, SUNSHINE_NOTICE]),
      "presidential#1": page([EXECUTIVE_ORDER]),
    });
    const result = await scanFederalRegister(fetchJson, { now: NOW, agencies: ["education-department"] });
    expect(result.rows.map((r) => [r.sourceId, r.type])).toEqual([
      ["2026-19876", "GUIDANCE"],
      ["2025-03023", "EXECUTIVE_ORDER"],
    ]);
  });

  it("treats an empty page as the end even without total_pages", async () => {
    const { fetchJson } = routedFetch({ "cfr:34-106#1": { results: [] } });
    const result = await scanFederalRegister(fetchJson, onlyCfr);
    expect(result.stopReason).toBe("exhausted");
  });

  it("counts malformed documents and fails loudly on a malformed page envelope", async () => {
    const { fetchJson } = routedFetch({ "cfr:34-106#1": page([TITLE_IX_2024_RULE, { title: 1 }]) });
    const result = await scanFederalRegister(fetchJson, onlyCfr);
    expect(result.invalid).toBe(1);
    expect(result.rows).toHaveLength(1);

    const bad = vi.fn(async () => ({ results: "nope", total_pages: "x" }));
    await expect(scanFederalRegister(bad, onlyCfr)).rejects.toThrow(/malformed page for federalregister:cfr:34-106/);
    await expect(scanFederalRegister(vi.fn(async () => null), onlyCfr)).rejects.toThrow(/malformed page/);
  });

  it("validates scan options", async () => {
    const f = vi.fn(async () => page([]));
    await expect(scanFederalRegister(f, { perPage: 0 })).rejects.toThrow(/perPage/);
    await expect(scanFederalRegister(f, { perPage: 1001 })).rejects.toThrow(/perPage/);
    await expect(scanFederalRegister(f, { maxPages: -1 })).rejects.toThrow(/maxPages/);
    await expect(scanFederalRegister(f, { cap: -1 })).rejects.toThrow(/cap/);
    await expect(scanFederalRegister(f, { cap: 1.5 })).rejects.toThrow(/cap/);
    await expect(scanFederalRegister(f, { since: "2026-13-01" })).rejects.toThrow(/since/);
    expect(f).not.toHaveBeenCalled();
  });

  it("reports page_budget without fetching when maxPages is 0", async () => {
    const f = vi.fn(async () => page([]));
    const result = await scanFederalRegister(f, { ...onlyCfr, maxPages: 0 });
    expect(f).not.toHaveBeenCalled();
    expect(result.stopReason).toBe("page_budget");
  });
});

describe("federalRegisterScanOptions", () => {
  it("defaults to Title IX and a 30-day window", () => {
    expect(federalRegisterScanOptions({}, NOW)).toMatchObject({ enabledPillars: ["title_ix"], since: "2026-11-03" });
    expect(federalRegisterScanOptions({}, NOW).cap).toBeUndefined();
  });

  it("parses pillars, paging and cap options", () => {
    expect(
      federalRegisterScanOptions({ pillars: "title_vi, ADA_504,bogus", since: "all", perPage: "25", maxPages: 3, limit: 10, includePresidential: "0" }, NOW)
    ).toMatchObject({ enabledPillars: ["title_vi", "ada_504"], since: undefined, perPage: 25, maxPages: 3, cap: 10, includePresidential: false });
    expect(federalRegisterScanOptions({ pillars: "bogus" }, NOW).enabledPillars).toEqual(["title_ix"]);
    expect(federalRegisterScanOptions({ limit: 0 }, NOW).cap).toBe(0);
    expect(() => federalRegisterScanOptions({ maxPages: "two" }, NOW)).toThrow(/maxPages/);
  });
});

describe("federalRegisterAdapter", () => {
  it("returns mapped rows and surfaces the scan result", async () => {
    const { fetchJson } = routedFetch({ "cfr:34-106#1": page([TITLE_IX_2024_RULE]) });
    const onScan = vi.fn();
    const adapter = createFederalRegisterAdapter({ fetchJson, now: () => NOW, onScan });
    expect(adapter.name).toBe("federalregister");
    const rows = await adapter.fetch({ includePresidential: 0 });
    expect(rows.map((r) => r.sourceId)).toEqual(["2024-07915"]);
    expect(onScan.mock.calls[0][0].stopReason).toBe("exhausted");
  });

  it("warns when the scan is incomplete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { fetchJson } = routedFetch({ "cfr:34-106#1": page([TITLE_IX_2024_RULE], 9, 9) });
    await createFederalRegisterAdapter({ fetchJson, now: () => NOW }).fetch({ perPage: 1, maxPages: 1 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("page_budget"), expect.any(Object));
    warn.mockRestore();
  });

  it("keeps nothing and warns when limit is 0", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { fetchJson, calls } = routedFetch({});
    const rows = await createFederalRegisterAdapter({ fetchJson, now: () => NOW }).fetch({ limit: 0 });
    expect(rows).toEqual([]);
    expect(calls).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("cap_reached"), expect.any(Object));
    warn.mockRestore();
  });

  it("does not require an API key", async () => {
    const { fetchJson } = routedFetch({});
    const saved = { ...process.env };
    for (const k of Object.keys(process.env)) if (k.endsWith("API_KEY")) delete process.env[k];
    try {
      await expect(createFederalRegisterAdapter({ fetchJson, now: () => NOW }).fetch()).resolves.toEqual([]);
    } finally {
      process.env = saved;
    }
  });
});

describe("createSafeFederalRegisterFetch", () => {
  const PUBLIC_V4 = "93.184.216.34";
  const lookup: SafeLookup = async () => [{ address: PUBLIC_V4, family: 4 }];

  it("fetches JSON from www.federalregister.gov through safeFetch", async () => {
    const seen: string[] = [];
    const transport: SafeTransport = async (req) => {
      seen.push(req.url.href);
      return { status: 200, headers: {}, body: Readable.from([Buffer.from(JSON.stringify(page([TITLE_IX_2024_RULE])))]) };
    };
    const fetchJson = createSafeFederalRegisterFetch({ lookup, transport });
    const [q] = buildFederalRegisterQueries(["title_ix"]);
    const json = await fetchJson(buildFederalRegisterUrl(q, 1, 10));
    expect(json).toMatchObject({ results: [{ document_number: "2024-07915" }] });
    expect(new URL(seen[0]).hostname).toBe("www.federalregister.gov");
  });

  it("refuses any other host, even other allowlisted government hosts", async () => {
    const transport = vi.fn<SafeTransport>();
    const fetchJson = createSafeFederalRegisterFetch({ lookup, transport });
    await expect(fetchJson("https://api.congress.gov/v3/bill")).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    await expect(fetchJson("https://federalregister.gov.evil.example/api")).rejects.toMatchObject({ code: "HOST_NOT_ALLOWED" });
    await expect(fetchJson("http://www.federalregister.gov/api/v1/documents.json")).rejects.toMatchObject({
      code: "INVALID_URL",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("fails on non-2xx and non-JSON responses", async () => {
    const respond = (status: number, body: string): SafeTransport => async () => ({
      status,
      headers: {},
      body: Readable.from([Buffer.from(body)]),
    });
    const url = "https://www.federalregister.gov/api/v1/documents.json";
    await expect(createSafeFederalRegisterFetch({ lookup, transport: respond(503, "{}") })(url)).rejects.toThrow(/status 503/);
    await expect(createSafeFederalRegisterFetch({ lookup, transport: respond(200, "<html>") })(url)).rejects.toThrow(/non-JSON/);
  });
});
