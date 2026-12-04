-- Title VI and Title VII pillar activation + matrix rows.
--
-- Data-only migration: no DDL and no extension of any kind, so it runs
-- unchanged on PGlite 0.5.16.
--
-- Every statement is idempotent (ON CONFLICT DO NOTHING, guarded UPDATEs) and
-- mirrored in src/lib/seed-catalog.ts; the drift test in
-- src/lib/local-runtime/migrations.test.ts keeps the two in sync. Never
-- overwrite an editor's label, description, sort order or enablement.

-- Activate both pillars (rows inserted by 20261203010000_multi_pillar_and_views).
-- Must precede the tag rows below so the tagged pillars exist on every
-- upgrade path.
UPDATE "policy_pillars" SET "enabled" = true, "updated_at" = CURRENT_TIMESTAMP WHERE "id" IN ('title_vi', 'title_vii') AND "enabled" = false;

-- Canonical Title VI (sort 201-208) and Title VII (sort 301-308) matrix rows.
-- Each pillar owns its own sort-order range; Title IX's 1-8 and ADA's 101-108
-- stay untouched.
INSERT INTO "issue_tags" ("id", "slug", "label", "sort_order", "description", "pillar_id", "theme", "updated_at") VALUES
  ('tag_t6-coverage', 't6-coverage', 'Who & what is covered', 201, 'Which programs and recipients of federal financial assistance are covered, and how race, color and national origin (including shared ancestry) are defined (42 U.S.C. 2000d et seq.).', 'title_vi', 'coverage', CURRENT_TIMESTAMP),
  ('tag_t6-admissions', 't6-admissions', 'Race-conscious admissions', 202, 'Use of race, color or national origin in admissions, scholarships and program eligibility.', 'title_vi', 'dei', CURRENT_TIMESTAMP),
  ('tag_t6-curriculum-dei', 't6-curriculum-dei', 'Curriculum, DEI programs & training', 203, 'Diversity, equity and inclusion offices, programming, training and curriculum content in federally funded programs.', 'title_vi', 'dei', CURRENT_TIMESTAMP),
  ('tag_t6-harassment', 't6-harassment', 'Racial & shared-ancestry harassment', 204, 'Hostile-environment standards for harassment based on race, color or national origin, including antisemitism and other shared-ancestry harassment.', 'title_vi', 'harassment', CURRENT_TIMESTAMP),
  ('tag_t6-discipline', 't6-discipline', 'School discipline & disparate impact', 205, 'Discipline policies, disparate-impact analysis and the administration of federally funded programs.', 'title_vi', 'enforcement', CURRENT_TIMESTAMP),
  ('tag_t6-language-access', 't6-language-access', 'Language access & English learners', 206, 'Meaningful access for people with limited English proficiency and services for English learners.', 'title_vi', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_t6-health-1557', 't6-health-1557', 'Healthcare & ACA Section 1557', 207, 'Race, color and national-origin nondiscrimination in health programs, including Section 1557 of the Affordable Care Act (42 U.S.C. 18116).', 'title_vi', 'coverage', CURRENT_TIMESTAMP),
  ('tag_t6-enforcement', 't6-enforcement', 'Enforcement, funding & remedies', 208, 'Agency investigations, fund termination, compliance reviews and private remedies for Title VI violations.', 'title_vi', 'enforcement', CURRENT_TIMESTAMP),
  ('tag_t7-coverage', 't7-coverage', 'Who & what is covered', 301, 'Covered employers and protected characteristics under Title VII (42 U.S.C. 2000e et seq.), including sexual orientation and gender identity.', 'title_vii', 'coverage', CURRENT_TIMESTAMP),
  ('tag_t7-harassment', 't7-harassment', 'Workplace harassment standard', 302, 'Hostile-work-environment and quid-pro-quo harassment standards and employer liability.', 'title_vii', 'harassment', CURRENT_TIMESTAMP),
  ('tag_t7-retaliation', 't7-retaliation', 'Retaliation & protected activity', 303, 'Protections for employees who oppose discrimination or participate in a charge, investigation or proceeding.', 'title_vii', 'retaliation', CURRENT_TIMESTAMP),
  ('tag_t7-pay', 't7-pay', 'Pay equity & compensation', 304, 'Compensation discrimination, pay transparency and equal-pay requirements alongside Title VII.', 'title_vii', 'coverage', CURRENT_TIMESTAMP),
  ('tag_t7-pregnancy', 't7-pregnancy', 'Pregnancy & accommodations', 305, 'Pregnancy discrimination and accommodation duties, including the Pregnancy Discrimination Act and the Pregnant Workers Fairness Act.', 'title_vii', 'pregnancy', CURRENT_TIMESTAMP),
  ('tag_t7-dei-hiring', 't7-dei-hiring', 'DEI, affirmative action & hiring', 306, 'Diversity programs, affirmative action and race- or sex-conscious hiring, promotion and training practices.', 'title_vii', 'dei', CURRENT_TIMESTAMP),
  ('tag_t7-religion', 't7-religion', 'Religious accommodation & exemptions', 307, 'Religious accommodation, undue hardship and the exemptions for religious employers.', 'title_vii', 'religious-exemption', CURRENT_TIMESTAMP),
  ('tag_t7-enforcement', 't7-enforcement', 'EEOC enforcement & remedies', 308, 'EEOC charges, agency enforcement, litigation and remedies for employment discrimination.', 'title_vii', 'enforcement', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- Turn both pillars on for this deployment. The array guards keep re-runs and
-- editor edits (e.g. a trimmed list) intact; only missing ids are appended.
UPDATE "app_feature_config"
   SET "enabled_pillars" = array_append("enabled_pillars", 'title_vi'),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "id" = 'default'
   AND NOT ('title_vi' = ANY("enabled_pillars"));

UPDATE "app_feature_config"
   SET "enabled_pillars" = array_append("enabled_pillars", 'title_vii'),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "id" = 'default'
   AND NOT ('title_vii' = ANY("enabled_pillars"));
