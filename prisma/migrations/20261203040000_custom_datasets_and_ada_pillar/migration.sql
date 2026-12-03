-- Custom user data piping ("Pipe In Data") + ADA / §504 pillar activation.
--
-- No extension of any kind: these tables must run unchanged on PGlite 0.5.16,
-- so geography links are plain text keys into geo_units / jurisdictions /
-- instruments rather than PostGIS geometry.
--
-- The ADA / §504 catalog rows and the feature-flag updates below are
-- idempotent (ON CONFLICT DO NOTHING, guarded UPDATEs) and mirrored in
-- src/lib/seed-catalog.ts; the drift test in
-- src/lib/local-runtime/migrations.test.ts keeps the two in sync. Never
-- overwrite an editor's label, description, sort order or enablement.

-- CreateEnum
CREATE TYPE "custom_source_kind" AS ENUM ('FILE', 'URL', 'ARCGIS', 'DATAPACKAGE');

-- CreateEnum
CREATE TYPE "custom_import_status" AS ENUM ('UPLOADED', 'PREVIEWED', 'COMMITTED', 'FAILED');

-- CreateEnum
CREATE TYPE "custom_geo_kind" AS ENUM ('NONE', 'STATE', 'COUNTY', 'TRACT', 'BLOCK_GROUP', 'ZCTA', 'CAMPUS', 'BILL');

-- CreateTable
CREATE TABLE "custom_datasets" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "visibility" "doc_visibility" NOT NULL DEFAULT 'PRIVATE',
    "source_kind" "custom_source_kind" NOT NULL,
    "owner_id" TEXT NOT NULL,
    "active_import_id" TEXT,
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "geo_kind" "custom_geo_kind" NOT NULL DEFAULT 'NONE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "custom_datasets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_dataset_fields" (
    "id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "data_type" TEXT NOT NULL,
    "is_geo_key" BOOLEAN NOT NULL DEFAULT false,
    "is_metric" BOOLEAN NOT NULL DEFAULT false,
    "unit" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "custom_dataset_fields_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_dataset_imports" (
    "id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "status" "custom_import_status" NOT NULL DEFAULT 'UPLOADED',
    "raw_blob_sha256" TEXT,
    "errors_blob_sha256" TEXT,
    "source_url" TEXT,
    "row_count" INTEGER NOT NULL DEFAULT 0,
    "inserted_count" INTEGER NOT NULL DEFAULT 0,
    "rejected_count" INTEGER NOT NULL DEFAULT 0,
    "column_mapping" JSONB,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committed_at" TIMESTAMP(3),

    CONSTRAINT "custom_dataset_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "custom_dataset_rows" (
    "id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "import_id" TEXT NOT NULL,
    "row_index" INTEGER NOT NULL,
    "geo_kind" "custom_geo_kind" NOT NULL DEFAULT 'NONE',
    "geo_key" TEXT,
    "geo_unit_id" TEXT,
    "jurisdiction_id" TEXT,
    "instrument_id" TEXT,
    "values" JSONB NOT NULL,

    CONSTRAINT "custom_dataset_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "custom_datasets_slug_key" ON "custom_datasets"("slug");

-- CreateIndex
CREATE INDEX "custom_datasets_owner_id_idx" ON "custom_datasets"("owner_id");

-- CreateIndex
CREATE UNIQUE INDEX "custom_dataset_fields_dataset_id_name_key" ON "custom_dataset_fields"("dataset_id", "name");

-- CreateIndex
CREATE INDEX "custom_dataset_rows_dataset_id_import_id_idx" ON "custom_dataset_rows"("dataset_id", "import_id");

-- CreateIndex
CREATE INDEX "custom_dataset_rows_geo_kind_geo_key_idx" ON "custom_dataset_rows"("geo_kind", "geo_key");

-- AddForeignKey
ALTER TABLE "custom_datasets" ADD CONSTRAINT "custom_datasets_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_datasets" ADD CONSTRAINT "custom_datasets_approved_by_id_fkey" FOREIGN KEY ("approved_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_dataset_fields" ADD CONSTRAINT "custom_dataset_fields_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "custom_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_dataset_imports" ADD CONSTRAINT "custom_dataset_imports_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "custom_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_dataset_rows" ADD CONSTRAINT "custom_dataset_rows_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "custom_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "custom_dataset_rows" ADD CONSTRAINT "custom_dataset_rows_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "custom_dataset_imports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Activate the ADA / §504 pillar (row inserted by
-- 20261203010000_multi_pillar_and_views). Must precede the tag rows below so
-- the tagged pillar exists on every upgrade path.
UPDATE "policy_pillars" SET "enabled" = true, "updated_at" = CURRENT_TIMESTAMP WHERE "id" = 'ada_504';

-- Canonical ADA / §504 matrix rows (blueprint Track 5.1). Sort orders start at
-- 101 so each pillar owns a range and Title IX's 1-8 stay untouched.
INSERT INTO "issue_tags" ("id", "slug", "label", "sort_order", "description", "pillar_id", "theme", "updated_at") VALUES
  ('tag_ada-coverage', 'ada-coverage', 'Who & what is covered', 101, 'Which impairments, programs and entities fall under the ADA and Section 504, including how disability is defined.', 'ada_504', 'coverage', CURRENT_TIMESTAMP),
  ('tag_ada-employment', 'ada-employment', 'Employment & reasonable accommodations', 102, 'Title I employment protections, reasonable accommodations and the undue-hardship defense (42 U.S.C. 12111 et seq.; 29 C.F.R. 1630).', 'ada_504', 'enforcement', CURRENT_TIMESTAMP),
  ('tag_ada-education', 'ada-education', 'K-12 & higher-ed §504 / IDEA', 103, 'Section 504 and IDEA duties for K-12 and higher education, including a free appropriate public education (34 C.F.R. 104, 34 C.F.R. 300).', 'ada_504', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_ada-digital', 'ada-digital', 'Digital & web accessibility (Title II/III)', 104, 'Web and digital accessibility duties for public entities and places of public accommodation (28 C.F.R. 35 and 36).', 'ada_504', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_ada-health', 'ada-health', 'Healthcare access & §504 HHS rules', 105, 'Healthcare access, effective communication and the HHS Section 504 rule (45 C.F.R. 84).', 'ada_504', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_ada-built-env', 'ada-built-env', 'Built environment & public accommodations', 106, 'Physical accessibility of government facilities and public accommodations (28 C.F.R. 35 and 36; ADA Accessibility Guidelines).', 'ada_504', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_ada-community-living', 'ada-community-living', 'Olmstead & community integration', 107, 'The Olmstead integration mandate and community-based services in place of institutional settings.', 'ada_504', 'accessibility', CURRENT_TIMESTAMP),
  ('tag_ada-enforcement', 'ada-enforcement', 'Enforcement, remedies & private right of action', 108, 'Agency enforcement, remedies and the private right of action for disability discrimination (42 U.S.C. 12101 et seq.; 29 U.S.C. 794a).', 'ada_504', 'enforcement', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;

-- Turn the pillar on for this deployment. The array guard keeps re-runs and
-- editor edits (e.g. a trimmed list) intact; only the missing id is appended.
UPDATE "app_feature_config"
   SET "enabled_pillars" = array_append("enabled_pillars", 'ada_504'),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "id" = 'default'
   AND NOT ('ada_504' = ANY("enabled_pillars"));
