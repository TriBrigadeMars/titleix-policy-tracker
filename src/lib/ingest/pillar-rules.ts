/**
 * Word-bounded, multi-pillar candidate rules.
 *
 * Every pillar is matched locally against text the adapters already fetched,
 * so enabling a pillar adds no upstream requests. Editors still decide
 * `RELEVANT`; these rules only decide what enters the unreviewed queue.
 *
 * Matching runs on {@link normalizeCandidateText} output, which lowercases and
 * turns punctuation into single spaces (`42 U.S.C. § 2000e-2` becomes
 * `42 u s c 2000e 2`). {@link matchPillars} and {@link suggestPillarTagSlugs}
 * first map `§` / `§§` to the word `section`, so `§ 1557` and `§1557` match
 * `section 1557`. Phrases match only on whole words, so `title 9` no longer
 * matches `title 90`, `title vi` no longer matches `title vii`, `ada` no
 * longer matches `canada`, and `dei` no longer matches `deidentified`.
 */

export const PILLAR_IDS = ["title_ix", "title_vi", "title_vii", "ada_504"] as const;
export type PillarId = (typeof PILLAR_IDS)[number];

/** Phase 0 ingests Title IX only unless `INGEST_PILLARS` says otherwise. */
export const DEFAULT_ENABLED_PILLARS: readonly PillarId[] = ["title_ix"];

export const CITATION_SCORE = 90;
export const STRONG_SCORE = 75;
export const CONTEXTUAL_SCORE = 50;
export const EXTRA_HIT_BONUS = 5;
export const MAX_SCORE = 100;
export const DEFAULT_MIN_SCORE = 50;

export interface PillarMatch {
  pillarId: PillarId;
  score: number;
  /** Distinct rule labels that hit, in rule order: citations, strong, contextual. */
  terms: string[];
}

export interface CitationRule {
  /** Human-readable label reported in {@link PillarMatch.terms}. */
  label: string;
  /** Run against normalized text. */
  pattern: RegExp;
}

export interface ContextualRule {
  /** Any of these, word-bounded... */
  terms: string[];
  /** ...counts only if any of these also appears, word-bounded. */
  requireAny: string[];
}

export interface SuppressRule {
  /** Contextual or strong terms whose hits are discarded... */
  terms: string[];
  /** ...when any of these appears (a heading collision with another statute). */
  whenAny: string[];
  /**
   * ...unless any of these also appear. An omnibus bill that names both the
   * colliding heading and the genuine civil-rights statute must keep the
   * genuine phrase; citations are never suppressed.
   */
  unlessAny?: string[];
}

export interface PillarRule {
  pillarId: PillarId;
  citations: CitationRule[];
  strong: string[];
  contextual: ContextualRule[];
  suppressIf?: SuppressRule[];
  minScore: number;
}

export function normalizeCandidateText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Candidate matching needs `§ 1557` to become `section 1557`. The exported
 * {@link normalizeCandidateText} still strips `§` to a space so existing
 * citation contracts (`42 u s c 2000e 2`) stay stable.
 */
function normalizeForPillarMatch(value: string): string {
  return normalizeCandidateText(value.replace(/\u00a7+/g, " section "));
}

/**
 * Whole-word phrase test. Both arguments must already be normalized (single
 * spaces, no punctuation), so padding with spaces gives word boundaries.
 */
export function hasWordBoundedTerm(normalized: string, term: string): boolean {
  if (!term) return false;
  return ` ${normalized} `.includes(` ${term} `);
}

/**
 * Phrases that mark a bill as a Title IX *candidate*. Editors still decide
 * `RELEVANT`. This list only shrinks the unreviewed queue before upsert.
 *
 * Keep terms specific. A word like "education" would still ingest a session.
 */
export const TITLE_IX_TERMS = [
  "title ix",
  "title 9",
  "titleix",
  "education amendments of 1972",
  "sex discrimination",
  "sexual harassment",
  "gender identity",
  "sexual orientation",
  "transgender athlete",
  "transgender student",
  "women and girls in sports",
  "girls in sports",
  "women's sports",
  "womens sports",
  "athletics eligibility",
  "sex-separated",
  "sex separated",
  "biological sex",
  // Irregular plural: `withPlurals` appends only a plain `s` and skips
  // short last tokens, so `biological sexes` needs to be listed explicitly.
  "biological sexes",
  "locker room",
  "locker rooms",
  "pregnant student",
  "pregnancy discrimination",
  "parental status",
  "dear colleague",
  "office for civil rights",
  "title ix coordinator",
] as const;

/**
 * The old matcher used substring search, so `transgender athlete` also caught
 * `transgender athletes`. Adding a plain `s` plural to each strong phrase keeps
 * that recall under word-bounded matching.
 */
function withPlurals(terms: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of terms) {
    const term = normalizeCandidateText(raw);
    if (!term) continue;
    out.add(term);
    const last = term.split(" ").at(-1) ?? "";
    // Skip acronyms (`eeoc`→`eeocs`), roman numerals (`title ix`→`title ixs`),
    // digits (`title 9`), and words that already end in s.
    if (last.length <= 4 || /\d/.test(last)) continue;
    if (/[a-rt-z]$/.test(last)) out.add(`${term}s`);
  }
  return [...out];
}

function normalizeAll(terms: readonly string[]): string[] {
  return [...new Set(terms.map(normalizeCandidateText).filter(Boolean))];
}

// `u ?s ?c` accepts `usc`, `u s c` (from `U.S.C.`) and partial spacing; the
// same for `c ?f ?r`. An optional `sec`/`section`/`part` may sit before the
// section number.
// Optional spaces cover `U.S.C.`, `USC`, and compact `20USC1681` after
// normalize. An optional sec/section/part may sit before the number.
const USC = "u ?s ?c ?(?:(?:sec(?:tion)?s?|parts?) )?";
const CFR = "c ?f ?r ?(?:(?:parts?|sec(?:tion)?s?) )?";

function usc(title: number, section: string): RegExp {
  // `\b` after an alphanumeric section blocks `2000e`/`2000d`/`1604`/`92`
  // from matching `2000ee`/`2000dd`/`16040`/`920`. No nested quantifiers.
  return new RegExp(`\\b${title} ?${USC}${section}\\b`);
}

function cfr(title: number, part: string): RegExp {
  return new RegExp(`\\b${title} ?${CFR}${part}\\b`);
}

/** `Section 1557`, `Sec. 1557`, `§ 1557` (after section-sign folding). */
const SECTION_1557 = /\b(?:sec(?:tion)?s?) 1557\b/;

const EDUCATION_WORDS = [
  "school",
  "schools",
  "student",
  "students",
  "university",
  "universities",
  "college",
  "colleges",
  "campus",
  "education",
  "educational",
  "k 12",
];

const PROGRAM_WORDS = [...EDUCATION_WORDS, "program", "programs"];

const WORKPLACE_WORDS = [
  "workplace",
  "workplaces",
  "employer",
  "employers",
  "employee",
  "employees",
  "employment",
  "hiring",
];

/** Where Title VI race / national-origin phrases count: schools and funded programs. */
const FEDERAL_PROGRAM_WORDS = [
  ...PROGRAM_WORDS,
  "federal financial assistance",
  "federally funded",
  "recipient",
  "recipients",
];

const DISABILITY_WORDS = ["disability", "disabilities"];

const DISABILITY_CONTEXT_WORDS = [
  ...EDUCATION_WORDS,
  "employment",
  "employer",
  "employers",
  "employee",
  "employees",
  "workplace",
  "access",
  "accessibility",
  "accessible",
  "accommodation",
  "accommodations",
];

/**
 * The eight ADA / §504 matrix rows (blueprint §5.1). Slugs are the same ones
 * the checked-in tag catalog seeds (`seed-catalog.ts`), so suggestions can be
 * joined straight onto `IssueTag.slug`.
 */
export const ADA_TAG_SLUGS = [
  "ada-coverage",
  "ada-employment",
  "ada-education",
  "ada-digital",
  "ada-health",
  "ada-built-env",
  "ada-community-living",
  "ada-enforcement",
] as const;
export type AdaTagSlug = (typeof ADA_TAG_SLUGS)[number];

export interface PillarTagRule {
  /** `IssueTag.slug` this rule suggests. */
  slug: string;
  /** Word-bounded phrases, normalized before matching. */
  terms: string[];
  /** Citation patterns already in normalized form (no `g` flag). */
  citations?: RegExp[];
}

/**
 * Keyword → tag rules for the ADA / §504 matrix. They only ever run on text
 * that already scored as an `ada_504` candidate (see
 * {@link suggestAdaTagSlugs}), which keeps broad phrases such as "health care"
 * or "attorney general" from tagging unrelated bills.
 */
export const ADA_TAG_RULES: ReadonlyArray<PillarTagRule & { slug: AdaTagSlug }> = [
  {
    slug: "ada-coverage",
    terms: [
      "public entity",
      "public entities",
      "public accommodation",
      "covered entity",
      "covered entities",
      "otherwise qualified",
      "definition of disability",
      "regarded as having",
      "section 504",
      "sec 504",
      "rehabilitation act",
    ],
    citations: [
      usc(42, "12101"),
      usc(42, "12102"),
      usc(42, "12131"),
      usc(42, "12132"),
      usc(42, "12181"),
      usc(42, "12182"),
      usc(29, "794"),
    ],
  },
  {
    slug: "ada-employment",
    terms: [
      "reasonable accommodation",
      "undue hardship",
      "qualified individual",
      "qualified individuals",
      "essential functions",
      "workplace accommodation",
      "employment discrimination",
    ],
    citations: [usc(42, "1211[1-7]"), cfr(29, "1630")],
  },
  {
    slug: "ada-education",
    terms: [
      "free appropriate public education",
      "special education",
      "section 504 plan",
      "individualized education program",
      "individualized education programs",
      "student with a disability",
      "students with a disability",
      "students with disabilities",
      "school accommodation",
    ],
    citations: [cfr(34, "104"), cfr(34, "300")],
  },
  {
    slug: "ada-digital",
    terms: [
      "wcag",
      "web accessibility",
      "website accessibility",
      "digital accessibility",
      "section 508",
      "sec 508",
      "screen reader",
      "assistive technology",
      "accessible website",
      "electronic and information technology",
    ],
    citations: [usc(29, "794d")],
  },
  {
    slug: "ada-health",
    terms: [
      "health care",
      "healthcare",
      "hospital",
      "medical care",
      "medical services",
      "long term care",
      "long term services",
      "health services",
      "patient care",
    ],
    citations: [cfr(45, "84"), cfr(45, "92"), usc(42, "18116")],
  },
  {
    slug: "ada-built-env",
    terms: [
      "accessible parking",
      "curb ramp",
      "curb ramps",
      "wheelchair ramp",
      "wheelchair ramps",
      "barrier removal",
      "architectural barriers",
      "accessible route",
      "accessible routes",
      "public right of way",
      "physical accessibility",
      "building accessibility",
    ],
    citations: [cfr(28, "35"), cfr(28, "36")],
  },
  {
    slug: "ada-community-living",
    terms: [
      "olmstead",
      "home and community based services",
      "home and community based service",
      "hcbs",
      "independent living",
      "community integration",
      "institutionalization",
      "group home",
      "group homes",
      "supported living",
      "community based services",
    ],
  },
  {
    slug: "ada-enforcement",
    terms: [
      "department of justice",
      "attorney general",
      "civil penalty",
      "civil penalties",
      "private right of action",
      "compliance review",
      "compliance reviews",
      "administrative complaint",
      "office for civil rights",
      "reasonable modification",
      "reasonable modifications",
      "pattern or practice",
    ],
  },
];

/** The eight Title VII matrix rows, in `seed-catalog.ts` sort order (301-308). */
export const TITLE_VII_TAG_SLUGS = [
  "t7-coverage",
  "t7-harassment",
  "t7-retaliation",
  "t7-pay",
  "t7-pregnancy",
  "t7-dei-hiring",
  "t7-religion",
  "t7-enforcement",
] as const;
export type TitleViiTagSlug = (typeof TITLE_VII_TAG_SLUGS)[number];

/** The eight Title VI matrix rows, in `seed-catalog.ts` sort order (201-208). */
export const TITLE_VI_TAG_SLUGS = [
  "t6-coverage",
  "t6-admissions",
  "t6-curriculum-dei",
  "t6-harassment",
  "t6-discipline",
  "t6-language-access",
  "t6-health-1557",
  "t6-enforcement",
] as const;
export type TitleViTagSlug = (typeof TITLE_VI_TAG_SLUGS)[number];

/**
 * Keyword → tag rules for the Title VII matrix. Like the ADA rules they only
 * run on text that already scored as a `title_vii` candidate, so broad words
 * such as "pregnancy", "religion" or "attorney general" are safe here.
 */
export const TITLE_VII_TAG_RULES: ReadonlyArray<PillarTagRule & { slug: TitleViiTagSlug }> = [
  {
    slug: "t7-coverage",
    terms: withPlurals([
      "title vii",
      "covered employer",
      "fifteen or more employees",
      "15 or more employees",
      "protected class",
      "protected characteristic",
      "unlawful employment practice",
      "sexual orientation",
      "gender identity",
      "bostock",
      "national origin",
    ]),
    citations: [usc(42, "2000e"), cfr(29, "1606")],
  },
  {
    slug: "t7-harassment",
    terms: withPlurals([
      "harassment",
      "sexual harassment",
      "hostile work environment",
      "quid pro quo",
      "harassment training",
      "harassment prevention",
    ]),
    // 29 C.F.R. 1604.11 is the EEOC sexual-harassment guideline.
    citations: [cfr(29, "1604 11")],
  },
  {
    slug: "t7-retaliation",
    terms: withPlurals([
      "retaliation",
      "retaliate",
      "retaliatory",
      "protected activity",
      "opposition clause",
      "participation clause",
      "whistleblower",
    ]),
    // 42 U.S.C. 2000e-3(a) is the anti-retaliation provision.
    citations: [usc(42, "2000e 3")],
  },
  {
    slug: "t7-pay",
    terms: withPlurals([
      "equal pay",
      "equal pay act",
      "pay equity",
      "pay gap",
      "wage gap",
      "pay transparency",
      "salary range",
      "salary history",
      "pay data",
      "compensation discrimination",
      "lilly ledbetter",
    ]),
    citations: [usc(29, "206 d"), cfr(29, "1620")],
  },
  {
    slug: "t7-pregnancy",
    terms: withPlurals([
      "pregnancy",
      "pregnant",
      "pregnancy discrimination act",
      "pregnant workers fairness act",
      "pwfa",
      "pump act",
      "providing urgent maternal protections for nursing mothers act",
      "nursing mothers",
      "lactation",
      "childbirth",
    ]),
    // 42 U.S.C. 2000e(k) is the Pregnancy Discrimination Act definition.
    citations: [usc(42, "2000e k"), usc(42, "2000gg"), cfr(29, "1636"), usc(29, "218d")],
  },
  {
    slug: "t7-dei-hiring",
    terms: withPlurals([
      "dei",
      "diversity equity and inclusion",
      "affirmative action",
      "diversity training",
      "diversity program",
      "diverse slate",
      "race conscious",
      "sex conscious",
      "hiring preference",
      "hiring quota",
      "employee resource group",
      "uniform guidelines on employee selection procedures",
      "executive order 11246",
    ]),
    citations: [cfr(29, "1607"), cfr(29, "1608")],
  },
  {
    slug: "t7-religion",
    terms: withPlurals([
      "religion",
      "religious accommodation",
      "religious discrimination",
      "religious exemption",
      "religious employer",
      "religious organization",
      "religious belief",
      "sincerely held",
      "ministerial exception",
    ]),
    // 2000e(j) defines religion; 2000e-1(a) is the religious-employer exemption.
    citations: [usc(42, "2000e j"), usc(42, "2000e 1"), cfr(29, "1605")],
  },
  {
    slug: "t7-enforcement",
    terms: withPlurals([
      "eeoc",
      "equal employment opportunity commission",
      "charge of discrimination",
      "right to sue",
      "back pay",
      "compensatory damages",
      "punitive damages",
      "pattern or practice",
      "civil penalty",
      "civil penalties",
      "private right of action",
      "conciliation",
      "attorney general",
    ]),
    // 42 U.S.C. 2000e-5 (charges and suits), 29 C.F.R. 1601 (EEOC procedure).
    citations: [usc(42, "2000e 5"), cfr(29, "1601")],
  },
];

/**
 * Keyword → tag rules for the Title VI matrix, gated on a `title_vi` score the
 * same way. HEA Title VI text never reaches them unless it also scored on a
 * genuine civil-rights phrase or citation.
 */
export const TITLE_VI_TAG_RULES: ReadonlyArray<PillarTagRule & { slug: TitleViTagSlug }> = [
  {
    slug: "t6-coverage",
    terms: withPlurals([
      "title vi",
      "federal financial assistance",
      "federally funded",
      "recipient",
      "race color or national origin",
      "national origin",
      "shared ancestry",
      "program or activity",
      "programs or activities",
    ]),
    citations: [usc(42, "2000d"), cfr(34, "100")],
  },
  {
    slug: "t6-admissions",
    terms: withPlurals([
      "admission",
      "admissions",
      "race conscious admissions",
      "students for fair admissions",
      "affirmative action",
      "race based scholarship",
      "race neutral",
      "racial preference",
    ]),
  },
  {
    slug: "t6-curriculum-dei",
    terms: withPlurals([
      "dei",
      "diversity equity and inclusion",
      "critical race theory",
      "divisive concepts",
      "curriculum",
      "curricula",
      "diversity training",
      "diversity office",
      "chief diversity officer",
      "diversity statement",
    ]),
  },
  {
    slug: "t6-harassment",
    terms: withPlurals([
      "harassment",
      "racial harassment",
      "hostile environment",
      "antisemitism",
      "antisemitic",
      "islamophobia",
      "shared ancestry",
    ]),
  },
  {
    slug: "t6-discipline",
    terms: withPlurals([
      "discipline",
      "school discipline",
      "exclusionary discipline",
      "disparate impact",
      "suspension",
      "expulsion",
      "school to prison pipeline",
      "school resource officer",
    ]),
  },
  {
    slug: "t6-language-access",
    terms: withPlurals([
      "language access",
      "limited english proficiency",
      "limited english proficient",
      "english learner",
      "english language learner",
      "meaningful access",
      "interpreter",
      "translation",
      "executive order 13166",
    ]),
    // Equal Educational Opportunities Act §1703(f) duty to English learners.
    citations: [usc(20, "1703 f")],
  },
  {
    slug: "t6-health-1557",
    terms: withPlurals([
      "section 1557",
      "sec 1557",
      "affordable care act",
      "health program",
      "health care",
      "healthcare",
      "hospital",
      "medicaid",
    ]),
    citations: [cfr(45, "92"), cfr(45, "80"), usc(42, "18116")],
  },
  {
    slug: "t6-enforcement",
    terms: withPlurals([
      "office for civil rights",
      "department of justice",
      "attorney general",
      "fund termination",
      "termination of funds",
      "federal funding",
      "compliance review",
      "resolution agreement",
      "private right of action",
      "administrative complaint",
    ]),
    // 42 U.S.C. 2000d-1 (agency enforcement) and 2000d-2 (judicial review).
    citations: [usc(42, "2000d [12]")],
  },
];

export const PILLAR_RULES: Record<PillarId, PillarRule> = {
  title_ix: {
    pillarId: "title_ix",
    citations: [
      // Title IX is codified at 20 U.S.C. §§ 1681–1688.
      { label: "20 U.S.C. 1681", pattern: usc(20, "168[1-8]") },
      { label: "34 C.F.R. Part 106", pattern: cfr(34, "106") },
      // ACA §1557 (42 U.S.C. 18116; HHS rule at 45 C.F.R. Part 92) bars sex
      // discrimination in health programs, so it is a Title IX candidate too.
      // The bare phrase counts as well: a bill may name §1557 without a cite.
      { label: "45 C.F.R. Part 92", pattern: cfr(45, "92") },
      { label: "42 U.S.C. 18116", pattern: usc(42, "18116") },
      { label: "section 1557", pattern: SECTION_1557 },
    ],
    strong: withPlurals(TITLE_IX_TERMS),
    contextual: [],
    minScore: DEFAULT_MIN_SCORE,
  },
  title_vi: {
    pillarId: "title_vi",
    citations: [
      { label: "42 U.S.C. 2000d", pattern: usc(42, "2000d") },
      { label: "34 C.F.R. Part 100", pattern: cfr(34, "100") },
      { label: "45 C.F.R. Part 80", pattern: cfr(45, "80") },
      { label: "45 C.F.R. Part 92", pattern: cfr(45, "92") },
      // ACA §1557 is codified at 42 U.S.C. 18116.
      { label: "42 U.S.C. 18116", pattern: usc(42, "18116") },
      { label: "section 1557", pattern: SECTION_1557 },
    ],
    strong: withPlurals([
      "race color or national origin",
      "limited english proficiency",
      "limited english proficient",
      "language access",
      "english learner",
      "english language learner",
      "affirmative action",
      "race conscious",
      "students for fair admissions",
      "critical race theory",
      "divisive concepts",
      "shared ancestry",
    ]),
    contextual: [
      { terms: ["title vi"], requireAny: ["civil rights act"] },
      {
        terms: ["dei", "diversity equity and inclusion"],
        requireAny: EDUCATION_WORDS,
      },
      { terms: ["disparate impact"], requireAny: PROGRAM_WORDS },
      // Race and national-origin phrases count only inside a school or a
      // federally funded program; workplace use belongs to Title VII.
      {
        terms: [
          "national origin",
          "race discrimination",
          "racial discrimination",
          "racial harassment",
          "antisemitism",
          "antisemitic",
          "islamophobia",
          "racial preference",
          "racial preferences",
        ],
        requireAny: FEDERAL_PROGRAM_WORDS,
      },
    ],
    // HEA Title VI is international education, not civil rights — unless the
    // same bill also names Title VI of the Civil Rights Act.
    suppressIf: [
      {
        terms: ["title vi"],
        whenAny: ["higher education act"],
        unlessAny: ["civil rights act"],
      },
    ],
    minScore: DEFAULT_MIN_SCORE,
  },
  title_vii: {
    pillarId: "title_vii",
    citations: [
      { label: "42 U.S.C. 2000e", pattern: usc(42, "2000e") },
      { label: "29 C.F.R. Part 1604", pattern: cfr(29, "1604") },
      { label: "29 C.F.R. Part 1605", pattern: cfr(29, "1605") },
      { label: "29 C.F.R. Part 1606", pattern: cfr(29, "1606") },
      // Uniform Guidelines on Employee Selection Procedures.
      { label: "29 C.F.R. Part 1607", pattern: cfr(29, "1607") },
      { label: "29 C.F.R. Part 1608", pattern: cfr(29, "1608") },
      // EEOC Equal Pay Act regulations.
      { label: "29 C.F.R. Part 1620", pattern: cfr(29, "1620") },
      { label: "29 C.F.R. Part 1636", pattern: cfr(29, "1636") },
      // 29 U.S.C. § 206(d) normalizes to `29 u s c 206 d`.
      { label: "29 U.S.C. 206(d)", pattern: usc(29, "206 d") },
      // PWFA is codified at 42 U.S.C. 2000gg et seq.; `2000e\b` above does
      // not reach it.
      { label: "42 U.S.C. 2000gg", pattern: usc(42, "2000gg") },
      // PUMP Act lactation break time, 29 U.S.C. 218d.
      { label: "29 U.S.C. 218d", pattern: usc(29, "218d") },
    ],
    strong: withPlurals([
      "equal employment opportunity",
      "equal employment opportunity commission",
      "eeoc",
      "pregnant workers fairness act",
      "pwfa",
      "pregnancy discrimination act",
      "pump act",
      "providing urgent maternal protections for nursing mothers act",
      "equal pay act",
      "lilly ledbetter",
      "pay transparency",
      "salary range",
      "salary history",
      "equal pay",
      "employment discrimination",
      "fair employment",
      "unlawful employment practice",
      "hostile work environment",
      "crown act",
    ]),
    contextual: [
      { terms: ["title vii"], requireAny: ["civil rights act"] },
      { terms: ["harassment", "retaliation", "dei"], requireAny: WORKPLACE_WORDS },
      {
        terms: [
          "diversity equity and inclusion",
          "affirmative action",
          "quid pro quo",
          "sex discrimination",
          "race discrimination",
          "racial discrimination",
          "national origin",
          "religious discrimination",
          "religious accommodation",
          "religious accommodations",
          "pregnancy",
          "pregnant",
          "lactation",
          "nursing mothers",
          "pay equity",
          "pay gap",
          "wage gap",
          "sexual orientation",
          "gender identity",
        ],
        requireAny: WORKPLACE_WORDS,
      },
    ],
    // PHSA Title VII is health-professions training, not employment — unless
    // the same bill also names Title VII of the Civil Rights Act.
    suppressIf: [
      {
        terms: ["title vii"],
        whenAny: ["public health service act"],
        unlessAny: ["civil rights act"],
      },
    ],
    minScore: DEFAULT_MIN_SCORE,
  },
  ada_504: {
    pillarId: "ada_504",
    citations: [
      // ADA is codified at 42 U.S.C. §§ 12101–12213 (121xx findings and
      // titles I–III, 122xx miscellaneous). 12100 is outside the chapter;
      // 12214 and up belong to other statutes.
      {
        label: "42 U.S.C. 12101-12213",
        pattern: usc(42, "(?:121(?:0[1-9]|[1-9]\\d)|122(?:0\\d|1[0-3]))"),
      },
      { label: "29 U.S.C. 794", pattern: usc(29, "794") },
      // §508 (29 U.S.C. 794d) is the Rehabilitation Act's digital-access
      // clause. Without this citation a bill citing only 794d never becomes a
      // candidate, so the ada-digital tag rule's own 794d pattern is
      // unreachable. `794\b` above correctly does not match `794d`.
      { label: "29 U.S.C. 794d", pattern: usc(29, "794d") },
      { label: "28 C.F.R. Part 35", pattern: cfr(28, "35") },
      { label: "28 C.F.R. Part 36", pattern: cfr(28, "36") },
      { label: "34 C.F.R. Part 104", pattern: cfr(34, "104") },
      // IDEA's Part 300 regulations implement §504/FAPE obligations.
      { label: "34 C.F.R. Part 300", pattern: cfr(34, "300") },
      { label: "45 C.F.R. Part 84", pattern: cfr(45, "84") },
      { label: "29 C.F.R. Part 1630", pattern: cfr(29, "1630") },
      // ACA §1557 also bars disability discrimination in health programs.
      { label: "45 C.F.R. Part 92", pattern: cfr(45, "92") },
      { label: "42 U.S.C. 18116", pattern: usc(42, "18116") },
      { label: "section 1557", pattern: SECTION_1557 },
    ],
    // Never the bare word "idea": only the full IDEA name is strong.
    strong: withPlurals([
      "americans with disabilities act",
      "rehabilitation act",
      "reasonable accommodation",
      "individuals with disabilities education act",
      "individualized education program",
      "subminimum wage",
      "wcag",
      "web accessibility",
      "website accessibility",
      "digital accessibility",
      "section 508",
      "sec 508",
      "assistive technology",
      "screen reader",
      "olmstead",
      "home and community based services",
      "community integration",
      "service animal",
      "free appropriate public education",
      "special education",
      "public accommodation",
      "public entity",
      "accessible parking",
      "curb ramp",
      "curb ramps",
      "wheelchair ramp",
      "wheelchair ramps",
      "barrier removal",
      "architectural barriers",
    ]),
    contextual: [
      { terms: ["ada"], requireAny: DISABILITY_WORDS },
      // `Sec. 504` is as common as `§ 504` in bill text; the section-sign
      // folding only produces `section 504`.
      {
        terms: ["section 504", "sec 504"],
        requireAny: ["rehabilitation act", ...DISABILITY_WORDS],
      },
      // Bare "disability" needs a school/work/access word, which leaves out
      // veterans' compensation and disability insurance bills.
      { terms: DISABILITY_WORDS, requireAny: DISABILITY_CONTEXT_WORDS },
      {
        terms: ["iep", "ieps"],
        requireAny: [...EDUCATION_WORDS, "special education", ...DISABILITY_WORDS],
      },
      {
        terms: ["hcbs"],
        requireAny: ["medicaid", "waiver", "waivers", ...DISABILITY_WORDS],
      },
      // Health-care settings are only relevant when the same text is about
      // disability or §504; a plain "hospital funding" bill stays out.
      {
        terms: [
          "health care",
          "healthcare",
          "hospital",
          "hospitals",
          "medical care",
          "medical services",
          "long term care",
          "long term services",
          "patient care",
        ],
        requireAny: [...DISABILITY_WORDS, "ada", "section 504"],
      },
      {
        terms: ["undue hardship", "essential functions", "qualified individual"],
        requireAny: [...DISABILITY_WORDS, "reasonable accommodation"],
      },
      {
        terms: ["otherwise qualified", "program or activity", "programs or activities"],
        requireAny: DISABILITY_WORDS,
      },
      {
        terms: [
          "institutionalization",
          "group home",
          "group homes",
          "independent living",
          "supported living",
          "community based services",
        ],
        requireAny: DISABILITY_WORDS,
      },
      {
        terms: [
          "civil penalty",
          "civil penalties",
          "private right of action",
          "compliance review",
          "compliance reviews",
          "reasonable modification",
          "reasonable modifications",
        ],
        requireAny: ["ada", "disability", "disabilities", "section 504"],
      },
      {
        terms: ["attorney general", "department of justice", "office for civil rights"],
        requireAny: ["ada", "disability", "disabilities", "section 504"],
      },
    ],
    minScore: DEFAULT_MIN_SCORE,
  },
};

interface CompiledRule {
  pillarId: PillarId;
  citations: CitationRule[];
  strong: string[];
  contextual: { terms: string[]; requireAny: string[] }[];
  suppressIf: { terms: Set<string>; whenAny: string[]; unlessAny: string[] }[];
  minScore: number;
}

function compile(rule: PillarRule): CompiledRule {
  return {
    pillarId: rule.pillarId,
    citations: rule.citations,
    strong: normalizeAll(rule.strong),
    contextual: rule.contextual.map((c) => ({
      terms: normalizeAll(c.terms),
      requireAny: normalizeAll(c.requireAny),
    })),
    suppressIf: (rule.suppressIf ?? []).map((s) => ({
      terms: new Set(normalizeAll(s.terms)),
      whenAny: normalizeAll(s.whenAny),
      unlessAny: normalizeAll(s.unlessAny ?? []),
    })),
    minScore: rule.minScore,
  };
}

const COMPILED: Record<PillarId, CompiledRule> = {
  title_ix: compile(PILLAR_RULES.title_ix),
  title_vi: compile(PILLAR_RULES.title_vi),
  title_vii: compile(PILLAR_RULES.title_vii),
  ada_504: compile(PILLAR_RULES.ada_504),
};

interface CompiledTagRule {
  slug: string;
  terms: string[];
  citations: RegExp[];
}

function compileTagRules(rules: readonly PillarTagRule[]): CompiledTagRule[] {
  return rules.map((rule) => ({
    slug: rule.slug,
    terms: normalizeAll(rule.terms),
    citations: rule.citations ?? [],
  }));
}

/** Tag rules per pillar. Title IX has no keyword tag rules yet. */
const COMPILED_TAG_RULES: Record<PillarId, CompiledTagRule[]> = {
  title_ix: [],
  title_vi: compileTagRules(TITLE_VI_TAG_RULES),
  title_vii: compileTagRules(TITLE_VII_TAG_RULES),
  ada_504: compileTagRules(ADA_TAG_RULES),
};

export function isPillarId(value: string): value is PillarId {
  return (PILLAR_IDS as readonly string[]).includes(value);
}

/**
 * Reads `INGEST_PILLARS` (comma-separated pillar ids). Unknown ids are
 * ignored. Unset, blank, or entirely unknown values fall back to Title IX only.
 */
export function enabledPillarsFromEnv(
  env: Record<string, string | undefined> = process.env
): PillarId[] {
  const raw = env.INGEST_PILLARS;
  if (!raw?.trim()) return [...DEFAULT_ENABLED_PILLARS];
  const ids = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(isPillarId);
  return ids.length ? [...new Set(ids)] : [...DEFAULT_ENABLED_PILLARS];
}

function anyTerm(normalized: string, terms: readonly string[]): boolean {
  return terms.some((t) => hasWordBoundedTerm(normalized, t));
}

/** Score one pillar against already-normalized text, or `null` on no match. */
export function scorePillar(normalized: string, pillarId: PillarId): PillarMatch | null {
  if (!normalized) return null;
  const rule = COMPILED[pillarId];

  const suppressed = new Set<string>();
  for (const s of rule.suppressIf) {
    if (!anyTerm(normalized, s.whenAny)) continue;
    if (anyTerm(normalized, s.unlessAny)) continue;
    for (const t of s.terms) suppressed.add(t);
  }

  const hits: string[] = [];
  let base = 0;
  const hit = (label: string, score: number) => {
    if (hits.includes(label)) return;
    hits.push(label);
    if (score > base) base = score;
  };

  for (const c of rule.citations) {
    if (c.pattern.test(normalized)) hit(c.label, CITATION_SCORE);
  }
  for (const term of rule.strong) {
    if (!suppressed.has(term) && hasWordBoundedTerm(normalized, term)) {
      hit(term, STRONG_SCORE);
    }
  }
  for (const c of rule.contextual) {
    if (!anyTerm(normalized, c.requireAny)) continue;
    for (const term of c.terms) {
      if (!suppressed.has(term) && hasWordBoundedTerm(normalized, term)) {
        hit(term, CONTEXTUAL_SCORE);
      }
    }
  }

  if (!hits.length) return null;
  const score = Math.min(MAX_SCORE, base + EXTRA_HIT_BONUS * (hits.length - 1));
  if (score < rule.minScore) return null;
  return { pillarId, score, terms: hits };
}

/**
 * Every enabled pillar the title and summary match, in {@link PILLAR_IDS}
 * order. An empty array means the row is not a candidate for any pillar.
 */
export function matchPillars(
  title: string,
  summary?: string | null,
  enabled: readonly PillarId[] = enabledPillarsFromEnv()
): PillarMatch[] {
  const normalized = normalizeForPillarMatch(`${title} ${summary ?? ""}`);
  if (!normalized) return [];
  const out: PillarMatch[] = [];
  for (const id of PILLAR_IDS) {
    if (!enabled.includes(id)) continue;
    const m = scorePillar(normalized, id);
    if (m) out.push(m);
  }
  return out;
}

/**
 * Suggest tag slugs for one pillar, in that pillar's catalog order. Text that
 * does not score as a candidate for the pillar returns an empty array, so
 * broad phrases such as "health care", "religion" or "admissions" never tag
 * a bill that is not about that pillar at all. Title IX has no keyword tag
 * rules yet and always returns an empty array.
 */
export function suggestPillarTagSlugs(pillarId: PillarId, text: string): string[] {
  const rules = COMPILED_TAG_RULES[pillarId];
  if (!rules.length) return [];
  const normalized = normalizeForPillarMatch(text);
  if (!normalized) return [];
  if (!scorePillar(normalized, pillarId)) return [];
  return rules
    .filter(
      (rule) =>
        rule.citations.some((pattern) => pattern.test(normalized)) ||
        rule.terms.some((term) => hasWordBoundedTerm(normalized, term))
    )
    .map((rule) => rule.slug);
}

/**
 * Suggest `ada-*` tag slugs for text that is already an ADA / §504 candidate.
 * Returns slugs in {@link ADA_TAG_SLUGS} order (legally grounded matrix rows
 * first). Unrelated text returns an empty array: broad phrases such as
 * "health care" never tag a bill that does not mention disability at all.
 */
export function suggestAdaTagSlugs(text: string): string[] {
  return suggestPillarTagSlugs("ada_504", text);
}

/** Suggest `t7-*` tag slugs for text that is already a Title VII candidate. */
export function suggestTitleViiTagSlugs(text: string): string[] {
  return suggestPillarTagSlugs("title_vii", text);
}

/** Suggest `t6-*` tag slugs for text that is already a Title VI candidate. */
export function suggestTitleViTagSlugs(text: string): string[] {
  return suggestPillarTagSlugs("title_vi", text);
}
