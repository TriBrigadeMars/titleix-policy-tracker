-- Multi-pillar foundation, saved views and feature flags.
--
-- Zero-data-loss rule: production CI never runs `prisma db seed` and desktop
-- PGlite only seeds empty databases, so every canonical catalog row below is
-- inserted here with ON CONFLICT DO NOTHING (idempotent, never overwrites
-- editor changes) and mirrored in src/lib/seed-catalog.ts. The drift test in
-- src/lib/local-runtime/migrations.test.ts keeps the two in sync.
--
-- Legacy instruments.triage_status / relevance_confidence stay in place; they
-- are backfilled into instrument_pillars and dropped only in Phase 5.

-- CreateTable
CREATE TABLE "policy_pillars" (
    "id" TEXT NOT NULL,
    "url_token" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "short_label" TEXT NOT NULL,
    "description" TEXT,
    "sort_order" INTEGER NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "policy_pillars_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "policy_pillars_url_token_key" ON "policy_pillars"("url_token");

-- Seed canonical pillars (must precede the issue_tags.pillar_id foreign key).
INSERT INTO "policy_pillars" ("id", "url_token", "label", "short_label", "description", "sort_order", "enabled", "updated_at") VALUES
  ('title_ix', 'ix', 'Title IX — Sex discrimination in education', 'Title IX', 'Title IX of the Education Amendments of 1972 (20 U.S.C. 1681 et seq.) and related state law.', 1, true, CURRENT_TIMESTAMP),
  ('title_vi', 'vi', 'Title VI — Race, color & national origin', 'Title VI', 'Title VI of the Civil Rights Act of 1964 (42 U.S.C. 2000d et seq.) and related state law.', 2, false, CURRENT_TIMESTAMP),
  ('title_vii', 'vii', 'Title VII — Employment discrimination', 'Title VII', 'Title VII of the Civil Rights Act of 1964 (42 U.S.C. 2000e et seq.) and related state employment law.', 3, false, CURRENT_TIMESTAMP),
  ('ada_504', 'ada', 'ADA & Section 504 — Disability', 'ADA / §504', 'Americans with Disabilities Act (42 U.S.C. 12101 et seq.) and Section 504 of the Rehabilitation Act (29 U.S.C. 794).', 4, false, CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- AlterTable
ALTER TABLE "issue_tags" ADD COLUMN     "parent_id" TEXT,
ADD COLUMN     "pillar_id" TEXT NOT NULL DEFAULT 'title_ix',
ADD COLUMN     "theme" TEXT;

-- AlterTable
ALTER TABLE "instruments" ADD COLUMN     "comments_close_at" TIMESTAMP(3),
ADD COLUMN     "settings" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "stance" "policy_stance" NOT NULL DEFAULT 'UNCODED';

-- AlterTable
ALTER TABLE "ingest_runs" ADD COLUMN     "cursor_at" TEXT,
ADD COLUMN     "pillar_counts" JSONB,
ADD COLUMN     "stop_reason" TEXT;

-- CreateTable
CREATE TABLE "instrument_pillars" (
    "instrument_id" TEXT NOT NULL,
    "pillar_id" TEXT NOT NULL,
    "triage_status" "triage_status" NOT NULL DEFAULT 'UNREVIEWED',
    "relevance_confidence" INTEGER,
    "match_score" INTEGER,
    "matched_terms" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "stance" "policy_stance" NOT NULL DEFAULT 'UNCODED',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "instrument_pillars_pkey" PRIMARY KEY ("instrument_id","pillar_id")
);

-- CreateTable
CREATE TABLE "saved_views" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "query" TEXT NOT NULL,
    "is_preset" BOOLEAN NOT NULL DEFAULT false,
    "is_public" BOOLEAN NOT NULL DEFAULT false,
    "owner_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "saved_views_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_feature_config" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "enabled_pillars" TEXT[] DEFAULT ARRAY['title_ix']::TEXT[],
    "stance_enabled" BOOLEAN NOT NULL DEFAULT false,
    "geo_enabled" BOOLEAN NOT NULL DEFAULT true,
    "library_enabled" BOOLEAN NOT NULL DEFAULT false,
    "custom_imports_enabled" BOOLEAN NOT NULL DEFAULT false,
    "nibrs_coverage_floor" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "updated_by_id" TEXT,

    CONSTRAINT "app_feature_config_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "issue_tags_pillar_id_parent_id_idx" ON "issue_tags"("pillar_id", "parent_id");

-- CreateIndex
CREATE INDEX "instrument_pillars_pillar_id_triage_status_idx" ON "instrument_pillars"("pillar_id", "triage_status");

-- CreateIndex
CREATE INDEX "saved_views_owner_id_idx" ON "saved_views"("owner_id");

-- AddForeignKey
ALTER TABLE "issue_tags" ADD CONSTRAINT "issue_tags_pillar_id_fkey" FOREIGN KEY ("pillar_id") REFERENCES "policy_pillars"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "issue_tags" ADD CONSTRAINT "issue_tags_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "issue_tags"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instrument_pillars" ADD CONSTRAINT "instrument_pillars_instrument_id_fkey" FOREIGN KEY ("instrument_id") REFERENCES "instruments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "instrument_pillars" ADD CONSTRAINT "instrument_pillars_pillar_id_fkey" FOREIGN KEY ("pillar_id") REFERENCES "policy_pillars"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_feature_config" ADD CONSTRAINT "app_feature_config_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Canonical Title IX matrix rows. Existing databases already hold these
-- slugs (with cuid ids), so this only fills fresh databases; it never
-- rewrites an existing label, description or sort order.
INSERT INTO "issue_tags" ("id", "slug", "label", "sort_order", "description", "pillar_id", "theme", "updated_at") VALUES
  ('tag_coverage', 'coverage', 'Who is covered — sex, sexual orientation, gender identity', 1, 'Which categories of people are protected under Title IX or related state law.', 'title_ix', 'coverage', CURRENT_TIMESTAMP),
  ('tag_athletics', 'athletics', 'Athletics eligibility', 2, 'Rules governing participation in sex-separated athletics programs.', 'title_ix', 'athletics', CURRENT_TIMESTAMP),
  ('tag_facilities', 'facilities', 'Facilities & housing — bathrooms, lockers, dorms', 3, 'Access to restrooms, locker rooms, and student housing.', 'title_ix', 'facilities', CURRENT_TIMESTAMP),
  ('tag_harassment', 'harassment', 'Harassment standard — what conduct is covered', 4, 'Definitions and thresholds for sexual harassment and misconduct.', 'title_ix', 'harassment', CURRENT_TIMESTAMP),
  ('tag_grievance', 'grievance', 'Grievance / due process — notice, hearings, evidence, advisors', 5, 'Procedural requirements for investigating complaints and adjudicating cases.', 'title_ix', 'enforcement', CURRENT_TIMESTAMP),
  ('tag_pregnancy', 'pregnancy', 'Pregnancy & parental status', 6, 'Protections for pregnant and parenting students and employees.', 'title_ix', 'pregnancy', CURRENT_TIMESTAMP),
  ('tag_exemptions', 'exemptions', 'Religious and statutory exemptions', 7, 'Exemptions from Title IX requirements for religious institutions or other specified entities.', 'title_ix', 'religious-exemption', CURRENT_TIMESTAMP),
  ('tag_reporting', 'reporting', 'Reporting duties & retaliation', 8, 'Mandatory reporting requirements and anti-retaliation protections.', 'title_ix', 'retaliation', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- Set the cross-pillar theme on pre-existing Title IX rows. Only fills NULLs,
-- so a re-run or an editor-chosen theme is never overwritten.
UPDATE "issue_tags" AS t
SET "theme" = v."theme"
FROM (VALUES
  ('coverage', 'coverage'),
  ('athletics', 'athletics'),
  ('facilities', 'facilities'),
  ('harassment', 'harassment'),
  ('grievance', 'enforcement'),
  ('pregnancy', 'pregnancy'),
  ('exemptions', 'religious-exemption'),
  ('reporting', 'retaliation')
) AS v("slug", "theme")
WHERE t."slug" = v."slug" AND t."theme" IS NULL;

-- Title IX SV/DV/SA sub-tags, attached to their parent row by slug (the
-- parent's id is a cuid on existing databases).
INSERT INTO "issue_tags" ("id", "slug", "label", "sort_order", "description", "pillar_id", "parent_id", "theme", "updated_at")
SELECT v."id", v."slug", v."label", v."sort_order", v."description", 'title_ix', p."id", v."theme", CURRENT_TIMESTAMP
FROM (VALUES
  ('tag_campus-sa-clery', 'campus-sa-clery', 'Campus sexual assault & Clery Act', 1, 'Campus sexual assault response, Clery Act crime statistics, and timely-warning duties.', 'harassment', 'harassment'),
  ('tag_dating-dv-stalking', 'dating-dv-stalking', 'Dating violence, domestic violence & stalking', 2, 'Coverage of dating violence, domestic violence, and stalking as sex-based misconduct.', 'harassment', 'harassment'),
  ('tag_mandatory-reporting', 'mandatory-reporting', 'Mandatory / responsible-employee reporting', 1, 'Which employees must report sex-based misconduct, to whom, and on what timeline.', 'reporting', 'retaliation'),
  ('tag_confidential-advocates', 'confidential-advocates', 'Confidential advocates & privileged resources', 2, 'Confidential employees, advocates, and privileged resources exempt from reporting duties.', 'reporting', 'retaliation'),
  ('tag_supportive-measures', 'supportive-measures', 'Supportive measures & interim protections', 1, 'Non-disciplinary supportive measures and interim protections available to parties.', 'grievance', 'enforcement'),
  ('tag_off-campus-jurisdiction', 'off-campus-jurisdiction', 'Off-campus & online conduct jurisdiction', 1, 'Whether off-campus, study-abroad, and online conduct falls within a recipient''s program or activity.', 'coverage', 'coverage')
) AS v("id", "slug", "label", "sort_order", "description", "parent_slug", "theme")
JOIN "issue_tags" AS p ON p."slug" = v."parent_slug"
ON CONFLICT DO NOTHING;

-- Backfill per-pillar triage from the legacy instrument columns.
INSERT INTO "instrument_pillars" ("instrument_id", "pillar_id", "triage_status", "relevance_confidence", "updated_at")
SELECT i."id", 'title_ix', i."triage_status", i."relevance_confidence", CURRENT_TIMESTAMP
FROM "instruments" AS i
ON CONFLICT DO NOTHING;

-- Singleton feature-flag row.
INSERT INTO "app_feature_config" ("id", "updated_at") VALUES ('default', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;
