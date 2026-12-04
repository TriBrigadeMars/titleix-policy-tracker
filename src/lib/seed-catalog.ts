import type { PrismaClient } from "@prisma/client";

export const JURISDICTIONS_CATALOG = [
  { code: "US", name: "United States", level: "FEDERAL" },
  { code: "AL", name: "Alabama", level: "STATE" },
  { code: "AK", name: "Alaska", level: "STATE" },
  { code: "AZ", name: "Arizona", level: "STATE" },
  { code: "AR", name: "Arkansas", level: "STATE" },
  { code: "CA", name: "California", level: "STATE" },
  { code: "CO", name: "Colorado", level: "STATE" },
  { code: "CT", name: "Connecticut", level: "STATE" },
  { code: "DE", name: "Delaware", level: "STATE" },
  { code: "DC", name: "District of Columbia", level: "STATE" },
  { code: "FL", name: "Florida", level: "STATE" },
  { code: "GA", name: "Georgia", level: "STATE" },
  { code: "HI", name: "Hawaii", level: "STATE" },
  { code: "ID", name: "Idaho", level: "STATE" },
  { code: "IL", name: "Illinois", level: "STATE" },
  { code: "IN", name: "Indiana", level: "STATE" },
  { code: "IA", name: "Iowa", level: "STATE" },
  { code: "KS", name: "Kansas", level: "STATE" },
  { code: "KY", name: "Kentucky", level: "STATE" },
  { code: "LA", name: "Louisiana", level: "STATE" },
  { code: "ME", name: "Maine", level: "STATE" },
  { code: "MD", name: "Maryland", level: "STATE" },
  { code: "MA", name: "Massachusetts", level: "STATE" },
  { code: "MI", name: "Michigan", level: "STATE" },
  { code: "MN", name: "Minnesota", level: "STATE" },
  { code: "MS", name: "Mississippi", level: "STATE" },
  { code: "MO", name: "Missouri", level: "STATE" },
  { code: "MT", name: "Montana", level: "STATE" },
  { code: "NE", name: "Nebraska", level: "STATE" },
  { code: "NV", name: "Nevada", level: "STATE" },
  { code: "NH", name: "New Hampshire", level: "STATE" },
  { code: "NJ", name: "New Jersey", level: "STATE" },
  { code: "NM", name: "New Mexico", level: "STATE" },
  { code: "NY", name: "New York", level: "STATE" },
  { code: "NC", name: "North Carolina", level: "STATE" },
  { code: "ND", name: "North Dakota", level: "STATE" },
  { code: "OH", name: "Ohio", level: "STATE" },
  { code: "OK", name: "Oklahoma", level: "STATE" },
  { code: "OR", name: "Oregon", level: "STATE" },
  { code: "PA", name: "Pennsylvania", level: "STATE" },
  { code: "RI", name: "Rhode Island", level: "STATE" },
  { code: "SC", name: "South Carolina", level: "STATE" },
  { code: "SD", name: "South Dakota", level: "STATE" },
  { code: "TN", name: "Tennessee", level: "STATE" },
  { code: "TX", name: "Texas", level: "STATE" },
  { code: "UT", name: "Utah", level: "STATE" },
  { code: "VT", name: "Vermont", level: "STATE" },
  { code: "VA", name: "Virginia", level: "STATE" },
  { code: "WA", name: "Washington", level: "STATE" },
  { code: "WV", name: "West Virginia", level: "STATE" },
  { code: "WI", name: "Wisconsin", level: "STATE" },
  { code: "WY", name: "Wyoming", level: "STATE" },
] as const;

/**
 * Canonical policy pillars. Migration 20261203010000_multi_pillar_and_views
 * inserts the same rows (ON CONFLICT DO NOTHING) and
 * 20261203040000_custom_datasets_and_ada_pillar flips `ada_504` on,
 * 20261203050000_activate_title_vii_and_title_vi flips `title_vi` and
 * `title_vii` on; the migration drift test fails if the two disagree.
 */
export const POLICY_PILLARS_CATALOG = [
  {
    id: "title_ix",
    urlToken: "ix",
    label: "Title IX — Sex discrimination in education",
    shortLabel: "Title IX",
    description:
      "Title IX of the Education Amendments of 1972 (20 U.S.C. 1681 et seq.) and related state law.",
    sortOrder: 1,
    enabled: true,
  },
  {
    id: "title_vi",
    urlToken: "vi",
    label: "Title VI — Race, color & national origin",
    shortLabel: "Title VI",
    description:
      "Title VI of the Civil Rights Act of 1964 (42 U.S.C. 2000d et seq.) and related state law.",
    sortOrder: 2,
    // Activated by migration 20261203050000_activate_title_vii_and_title_vi.
    enabled: true,
  },
  {
    id: "title_vii",
    urlToken: "vii",
    label: "Title VII — Employment discrimination",
    shortLabel: "Title VII",
    description:
      "Title VII of the Civil Rights Act of 1964 (42 U.S.C. 2000e et seq.) and related state employment law.",
    sortOrder: 3,
    // Activated by migration 20261203050000_activate_title_vii_and_title_vi.
    enabled: true,
  },
  {
    id: "ada_504",
    urlToken: "ada",
    label: "ADA & Section 504 — Disability",
    shortLabel: "ADA / §504",
    description:
      "Americans with Disabilities Act (42 U.S.C. 12101 et seq.) and Section 504 of the Rehabilitation Act (29 U.S.C. 794).",
    sortOrder: 4,
    // Activated by migration 20261203040000_custom_datasets_and_ada_pillar.
    enabled: true,
  },
] as const;

/**
 * Top-level matrix rows. Slugs are stable public identifiers (URLs, fixture
 * corpus) and must never change. Kept free of hierarchy fields so the
 * packaged desktop entry can pass each entry straight to `issueTag.create`.
 */
export const ISSUE_TAGS_CATALOG = [
  {
    slug: "coverage",
    pillarId: "title_ix",
    theme: "coverage",
    label: "Who is covered — sex, sexual orientation, gender identity",
    sortOrder: 1,
    description:
      "Which categories of people are protected under Title IX or related state law.",
  },
  {
    slug: "athletics",
    pillarId: "title_ix",
    theme: "athletics",
    label: "Athletics eligibility",
    sortOrder: 2,
    description:
      "Rules governing participation in sex-separated athletics programs.",
  },
  {
    slug: "facilities",
    pillarId: "title_ix",
    theme: "facilities",
    label: "Facilities & housing — bathrooms, lockers, dorms",
    sortOrder: 3,
    description: "Access to restrooms, locker rooms, and student housing.",
  },
  {
    slug: "harassment",
    pillarId: "title_ix",
    theme: "harassment",
    label: "Harassment standard — what conduct is covered",
    sortOrder: 4,
    description:
      "Definitions and thresholds for sexual harassment and misconduct.",
  },
  {
    slug: "grievance",
    pillarId: "title_ix",
    theme: "enforcement",
    label: "Grievance / due process — notice, hearings, evidence, advisors",
    sortOrder: 5,
    description:
      "Procedural requirements for investigating complaints and adjudicating cases.",
  },
  {
    slug: "pregnancy",
    pillarId: "title_ix",
    theme: "pregnancy",
    label: "Pregnancy & parental status",
    sortOrder: 6,
    description:
      "Protections for pregnant and parenting students and employees.",
  },
  {
    slug: "exemptions",
    pillarId: "title_ix",
    theme: "religious-exemption",
    label: "Religious and statutory exemptions",
    sortOrder: 7,
    description:
      "Exemptions from Title IX requirements for religious institutions or other specified entities.",
  },
  {
    slug: "reporting",
    pillarId: "title_ix",
    theme: "retaliation",
    label: "Reporting duties & retaliation",
    sortOrder: 8,
    description:
      "Mandatory reporting requirements and anti-retaliation protections.",
  },
  // ADA / §504 matrix rows (blueprint Track 5.1). Migration
  // 20261203040000_custom_datasets_and_ada_pillar inserts the same rows; the
  // sort-order range 101-108 is reserved for this pillar.
  {
    slug: "ada-coverage",
    pillarId: "ada_504",
    theme: "coverage",
    label: "Who & what is covered",
    sortOrder: 101,
    description:
      "Which impairments, programs and entities fall under the ADA and Section 504, including how disability is defined.",
  },
  {
    slug: "ada-employment",
    pillarId: "ada_504",
    theme: "enforcement",
    label: "Employment & reasonable accommodations",
    sortOrder: 102,
    description:
      "Title I employment protections, reasonable accommodations and the undue-hardship defense (42 U.S.C. 12111 et seq.; 29 C.F.R. 1630).",
  },
  {
    slug: "ada-education",
    pillarId: "ada_504",
    theme: "accessibility",
    label: "K-12 & higher-ed §504 / IDEA",
    sortOrder: 103,
    description:
      "Section 504 and IDEA duties for K-12 and higher education, including a free appropriate public education (34 C.F.R. 104, 34 C.F.R. 300).",
  },
  {
    slug: "ada-digital",
    pillarId: "ada_504",
    theme: "accessibility",
    label: "Digital & web accessibility (Title II/III)",
    sortOrder: 104,
    description:
      "Web and digital accessibility duties for public entities and places of public accommodation (28 C.F.R. 35 and 36).",
  },
  {
    slug: "ada-health",
    pillarId: "ada_504",
    theme: "accessibility",
    label: "Healthcare access & §504 HHS rules",
    sortOrder: 105,
    description:
      "Healthcare access, effective communication and the HHS Section 504 rule (45 C.F.R. 84).",
  },
  {
    slug: "ada-built-env",
    pillarId: "ada_504",
    theme: "accessibility",
    label: "Built environment & public accommodations",
    sortOrder: 106,
    description:
      "Physical accessibility of government facilities and public accommodations (28 C.F.R. 35 and 36; ADA Accessibility Guidelines).",
  },
  {
    slug: "ada-community-living",
    pillarId: "ada_504",
    theme: "accessibility",
    label: "Olmstead & community integration",
    sortOrder: 107,
    description:
      "The Olmstead integration mandate and community-based services in place of institutional settings.",
  },
  {
    slug: "ada-enforcement",
    pillarId: "ada_504",
    theme: "enforcement",
    label: "Enforcement, remedies & private right of action",
    sortOrder: 108,
    description:
      "Agency enforcement, remedies and the private right of action for disability discrimination (42 U.S.C. 12101 et seq.; 29 U.S.C. 794a).",
  },
  // Title VI matrix rows. Migration
  // 20261203050000_activate_title_vii_and_title_vi inserts the same rows; the
  // sort-order range 201-208 is reserved for this pillar.
  {
    slug: "t6-coverage",
    pillarId: "title_vi",
    theme: "coverage",
    label: "Who & what is covered",
    sortOrder: 201,
    description:
      "Which programs and recipients of federal financial assistance are covered, and how race, color and national origin (including shared ancestry) are defined (42 U.S.C. 2000d et seq.).",
  },
  {
    slug: "t6-admissions",
    pillarId: "title_vi",
    theme: "dei",
    label: "Race-conscious admissions",
    sortOrder: 202,
    description:
      "Use of race, color or national origin in admissions, scholarships and program eligibility.",
  },
  {
    slug: "t6-curriculum-dei",
    pillarId: "title_vi",
    theme: "dei",
    label: "Curriculum, DEI programs & training",
    sortOrder: 203,
    description:
      "Diversity, equity and inclusion offices, programming, training and curriculum content in federally funded programs.",
  },
  {
    slug: "t6-harassment",
    pillarId: "title_vi",
    theme: "harassment",
    label: "Racial & shared-ancestry harassment",
    sortOrder: 204,
    description:
      "Hostile-environment standards for harassment based on race, color or national origin, including antisemitism and other shared-ancestry harassment.",
  },
  {
    slug: "t6-discipline",
    pillarId: "title_vi",
    theme: "enforcement",
    label: "School discipline & disparate impact",
    sortOrder: 205,
    description:
      "Discipline policies, disparate-impact analysis and the administration of federally funded programs.",
  },
  {
    slug: "t6-language-access",
    pillarId: "title_vi",
    theme: "accessibility",
    label: "Language access & English learners",
    sortOrder: 206,
    description:
      "Meaningful access for people with limited English proficiency and services for English learners.",
  },
  {
    slug: "t6-health-1557",
    pillarId: "title_vi",
    theme: "coverage",
    label: "Healthcare & ACA Section 1557",
    sortOrder: 207,
    description:
      "Race, color and national-origin nondiscrimination in health programs, including Section 1557 of the Affordable Care Act (42 U.S.C. 18116).",
  },
  {
    slug: "t6-enforcement",
    pillarId: "title_vi",
    theme: "enforcement",
    label: "Enforcement, funding & remedies",
    sortOrder: 208,
    description:
      "Agency investigations, fund termination, compliance reviews and private remedies for Title VI violations.",
  },
  // Title VII matrix rows (same migration); sort-order range 301-308.
  {
    slug: "t7-coverage",
    pillarId: "title_vii",
    theme: "coverage",
    label: "Who & what is covered",
    sortOrder: 301,
    description:
      "Covered employers and protected characteristics under Title VII (42 U.S.C. 2000e et seq.), including sexual orientation and gender identity.",
  },
  {
    slug: "t7-harassment",
    pillarId: "title_vii",
    theme: "harassment",
    label: "Workplace harassment standard",
    sortOrder: 302,
    description:
      "Hostile-work-environment and quid-pro-quo harassment standards and employer liability.",
  },
  {
    slug: "t7-retaliation",
    pillarId: "title_vii",
    theme: "retaliation",
    label: "Retaliation & protected activity",
    sortOrder: 303,
    description:
      "Protections for employees who oppose discrimination or participate in a charge, investigation or proceeding.",
  },
  {
    slug: "t7-pay",
    pillarId: "title_vii",
    theme: "coverage",
    label: "Pay equity & compensation",
    sortOrder: 304,
    description:
      "Compensation discrimination, pay transparency and equal-pay requirements alongside Title VII.",
  },
  {
    slug: "t7-pregnancy",
    pillarId: "title_vii",
    theme: "pregnancy",
    label: "Pregnancy & accommodations",
    sortOrder: 305,
    description:
      "Pregnancy discrimination and accommodation duties, including the Pregnancy Discrimination Act and the Pregnant Workers Fairness Act.",
  },
  {
    slug: "t7-dei-hiring",
    pillarId: "title_vii",
    theme: "dei",
    label: "DEI, affirmative action & hiring",
    sortOrder: 306,
    description:
      "Diversity programs, affirmative action and race- or sex-conscious hiring, promotion and training practices.",
  },
  {
    slug: "t7-religion",
    pillarId: "title_vii",
    theme: "religious-exemption",
    label: "Religious accommodation & exemptions",
    sortOrder: 307,
    description:
      "Religious accommodation, undue hardship and the exemptions for religious employers.",
  },
  {
    slug: "t7-enforcement",
    pillarId: "title_vii",
    theme: "enforcement",
    label: "EEOC enforcement & remedies",
    sortOrder: 308,
    description:
      "EEOC charges, agency enforcement, litigation and remedies for employment discrimination.",
  },
] as const;

/**
 * Title IX SV/DV/SA sub-tags, linked to a top-level row by `parentSlug` and
 * sorted within their parent. Mirrored in migration
 * 20261203010000_multi_pillar_and_views.
 */
export const ISSUE_SUBTAGS_CATALOG = [
  {
    slug: "campus-sa-clery",
    parentSlug: "harassment",
    pillarId: "title_ix",
    theme: "harassment",
    label: "Campus sexual assault & Clery Act",
    sortOrder: 1,
    description:
      "Campus sexual assault response, Clery Act crime statistics, and timely-warning duties.",
  },
  {
    slug: "dating-dv-stalking",
    parentSlug: "harassment",
    pillarId: "title_ix",
    theme: "harassment",
    label: "Dating violence, domestic violence & stalking",
    sortOrder: 2,
    description:
      "Coverage of dating violence, domestic violence, and stalking as sex-based misconduct.",
  },
  {
    slug: "mandatory-reporting",
    parentSlug: "reporting",
    pillarId: "title_ix",
    theme: "retaliation",
    label: "Mandatory / responsible-employee reporting",
    sortOrder: 1,
    description:
      "Which employees must report sex-based misconduct, to whom, and on what timeline.",
  },
  {
    slug: "confidential-advocates",
    parentSlug: "reporting",
    pillarId: "title_ix",
    theme: "retaliation",
    label: "Confidential advocates & privileged resources",
    sortOrder: 2,
    description:
      "Confidential employees, advocates, and privileged resources exempt from reporting duties.",
  },
  {
    slug: "supportive-measures",
    parentSlug: "grievance",
    pillarId: "title_ix",
    theme: "enforcement",
    label: "Supportive measures & interim protections",
    sortOrder: 1,
    description:
      "Non-disciplinary supportive measures and interim protections available to parties.",
  },
  {
    slug: "off-campus-jurisdiction",
    parentSlug: "coverage",
    pillarId: "title_ix",
    theme: "coverage",
    label: "Off-campus & online conduct jurisdiction",
    sortOrder: 1,
    description:
      "Whether off-campus, study-abroad, and online conduct falls within a recipient's program or activity.",
  },
] as const;

export interface FixtureInstrument {
  jurisdictionCode: string;
  type: "BILL" | "STATUTE" | "REGULATION";
  identifier: string;
  title: string;
  status:
    | "PROPOSED"
    | "PASSED"
    | "EFFECTIVE"
    | "ENJOINED"
    | "FAILED"
    | "VETOED"
    | "REPEALED";
  triageStatus: "UNREVIEWED" | "RELEVANT" | "NOT_RELEVANT";
  relevanceConfidence: number | null;
  source: string | null;
  sourceId: string | null;
  sourceUrl: string | null;
  rawSummary: string | null;
  issueTagSlugs: string[];
}

export interface FixtureCellNote {
  jurisdictionCode: string;
  issueTagSlug: string;
  body: string;
}

export interface DemoCorpus {
  checkedAt: string;
  instruments: FixtureInstrument[];
  cellNotes: FixtureCellNote[];
}

export async function seedCatalog(prisma: PrismaClient): Promise<void> {
  for (const pillar of POLICY_PILLARS_CATALOG) {
    await prisma.policyPillar.upsert({
      where: { id: pillar.id },
      update: {},
      create: pillar,
    });
  }

  for (const j of JURISDICTIONS_CATALOG) {
    await prisma.jurisdiction.upsert({
      where: { code: j.code },
      update: {},
      create: j,
    });
  }

  for (const tag of ISSUE_TAGS_CATALOG) {
    await prisma.issueTag.upsert({
      where: { slug: tag.slug },
      update: {},
      create: tag,
    });
  }

  for (const { parentSlug, ...tag } of ISSUE_SUBTAGS_CATALOG) {
    const parent = await prisma.issueTag.findUniqueOrThrow({
      where: { slug: parentSlug },
      select: { id: true },
    });
    await prisma.issueTag.upsert({
      where: { slug: tag.slug },
      update: {},
      create: { ...tag, parentId: parent.id },
    });
  }
}

export async function seedDemoCorpus(
  prisma: PrismaClient,
  corpus: DemoCorpus
): Promise<{ instruments: number; cellNotes: number }> {
  const checkedAt = new Date(corpus.checkedAt);

  const jurisdictions = await prisma.jurisdiction.findMany({
    select: { id: true, code: true },
  });
  const codeToId = new Map(jurisdictions.map((j) => [j.code, j.id]));

  const issueTags = await prisma.issueTag.findMany({
    select: { id: true, slug: true },
  });
  const slugToId = new Map(issueTags.map((t) => [t.slug, t.id]));

  for (const row of corpus.instruments) {
    const jurisdictionId = codeToId.get(row.jurisdictionCode);
    if (!jurisdictionId) {
      throw new Error(`Fixture jurisdiction missing: ${row.jurisdictionCode}`);
    }

    const tagIds = row.issueTagSlugs.map((slug) => {
      const id = slugToId.get(slug);
      if (!id) throw new Error(`Fixture issue tag missing: ${slug}`);
      return id;
    });

    await prisma.instrument.upsert({
      where: {
        jurisdictionId_type_identifier: {
          jurisdictionId,
          type: row.type,
          identifier: row.identifier,
        },
      },
      create: {
        jurisdictionId,
        type: row.type,
        identifier: row.identifier,
        title: row.title,
        status: row.status,
        triageStatus: row.triageStatus,
        relevanceConfidence: row.relevanceConfidence,
        source: row.source,
        sourceId: row.sourceId,
        sourceUrl: row.sourceUrl,
        rawSummary: row.rawSummary,
        lastCheckedAt: checkedAt,
        issueTags: { create: tagIds.map((issueTagId) => ({ issueTagId })) },
        pillars: {
          create: [
            {
              pillarId: "title_ix",
              triageStatus: row.triageStatus,
              relevanceConfidence: row.relevanceConfidence,
            },
          ],
        },
      },
      update: {},
    });
  }

  for (const note of corpus.cellNotes) {
    const jurisdictionId = codeToId.get(note.jurisdictionCode);
    const issueTagId = slugToId.get(note.issueTagSlug);
    if (!jurisdictionId || !issueTagId) {
      throw new Error(
        `Fixture cell note missing keys: ${note.jurisdictionCode}/${note.issueTagSlug}`
      );
    }
    await prisma.cellNote.upsert({
      where: {
        jurisdictionId_issueTagId: { jurisdictionId, issueTagId },
      },
      create: {
        jurisdictionId,
        issueTagId,
        body: note.body,
      },
      update: {},
    });
  }

  if (!(await prisma.ingestRun.findFirst({ where: { source: "fixture" } }))) {
    await prisma.ingestRun.create({
      data: {
        source: "fixture",
        status: "SUCCESS",
        startedAt: checkedAt,
        finishedAt: checkedAt,
        upserted: corpus.instruments.length,
        skipped: 0,
        dropped: 0,
      },
    });
  }

  return {
    instruments: corpus.instruments.length,
    cellNotes: corpus.cellNotes.length,
  };
}

/** Compatibility entry point for desktop first-run initialization. */
export async function seedCatalogAndCorpus(
  prisma: PrismaClient,
  corpus: DemoCorpus
): Promise<{ instruments: number; cellNotes: number }> {
  await seedCatalog(prisma);
  return seedDemoCorpus(prisma, corpus);
}
