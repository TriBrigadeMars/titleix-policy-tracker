-- Spatial / statistical geography schema.
--
-- Statistical geographies (geo_units) are kept separate from legal
-- jurisdictions. Deliberately no PostGIS or other extension: every table
-- here must run unchanged on PGlite 0.5.16. Coordinates are plain lat/lon
-- doubles and a [minLon, minLat, maxLon, maxLat] bbox array; geometry lives
-- in bundled PMTiles/GeoJSON assets, not in the database.

-- CreateTable
CREATE TABLE "geo_units" (
    "id" TEXT NOT NULL,
    "scale" "geo_scale" NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "state_code" TEXT,
    "parent_id" TEXT,
    "vintage" TEXT NOT NULL DEFAULT '2022',
    "lat" DOUBLE PRECISION,
    "lon" DOUBLE PRECISION,
    "bbox" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "geo_units_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geo_datasets" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source_agency" TEXT NOT NULL,
    "source_url" TEXT NOT NULL,
    "license" TEXT,
    "redistributable" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "default_scale" "geo_scale" NOT NULL,
    "is_community_mirror" BOOLEAN NOT NULL DEFAULT false,
    "provenance_note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "geo_datasets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geo_dataset_pillars" (
    "dataset_id" TEXT NOT NULL,
    "pillar_id" TEXT NOT NULL,

    CONSTRAINT "geo_dataset_pillars_pkey" PRIMARY KEY ("dataset_id","pillar_id")
);

-- CreateTable
CREATE TABLE "geo_dataset_releases" (
    "id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "release_label" TEXT NOT NULL,
    "vintage" TEXT NOT NULL,
    "released_at" TIMESTAMP(3),
    "frozen_at" TIMESTAMP(3),
    "content_sha256" TEXT,
    "source_url" TEXT,
    "record_count" INTEGER NOT NULL DEFAULT 0,
    "is_current" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "geo_dataset_releases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geo_metrics" (
    "id" TEXT NOT NULL,
    "dataset_id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "unit" TEXT,
    "measure_type" "measure_type" NOT NULL,
    "higher_is_worse" BOOLEAN,
    "interpretation" TEXT,
    "description" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "geo_metrics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geo_observations" (
    "id" TEXT NOT NULL,
    "release_id" TEXT NOT NULL,
    "metric_id" TEXT NOT NULL,
    "geo_unit_id" TEXT NOT NULL,
    "value" DOUBLE PRECISION,
    "ci_low" DOUBLE PRECISION,
    "ci_high" DOUBLE PRECISION,
    "numerator" DOUBLE PRECISION,
    "denominator" DOUBLE PRECISION,
    "coverage" DOUBLE PRECISION,
    "suppression" "suppression_reason" NOT NULL DEFAULT 'NONE',
    "period_start" INTEGER,
    "period_end" INTEGER,
    "footnote" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "geo_observations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geo_crosswalks" (
    "id" TEXT NOT NULL,
    "from_geo_unit_id" TEXT NOT NULL,
    "to_geo_unit_id" TEXT NOT NULL,
    "relationship" TEXT NOT NULL,
    "weight" DOUBLE PRECISION NOT NULL DEFAULT 1.0,
    "vintage" TEXT NOT NULL DEFAULT '2022',

    CONSTRAINT "geo_crosswalks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "policy_codings" (
    "id" TEXT NOT NULL,
    "jurisdiction_id" TEXT NOT NULL,
    "pillar_id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "score" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "rationale" TEXT,
    "coded_by_id" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "policy_codings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "geo_units_scale_state_code_idx" ON "geo_units"("scale", "state_code");

-- CreateIndex
CREATE INDEX "geo_units_parent_id_idx" ON "geo_units"("parent_id");

-- CreateIndex
CREATE UNIQUE INDEX "geo_units_scale_code_vintage_key" ON "geo_units"("scale", "code", "vintage");

-- CreateIndex
CREATE UNIQUE INDEX "geo_datasets_slug_key" ON "geo_datasets"("slug");

-- CreateIndex
CREATE INDEX "geo_dataset_pillars_pillar_id_idx" ON "geo_dataset_pillars"("pillar_id");

-- CreateIndex
CREATE UNIQUE INDEX "geo_dataset_releases_dataset_id_release_label_key" ON "geo_dataset_releases"("dataset_id", "release_label");

-- CreateIndex
CREATE UNIQUE INDEX "geo_metrics_dataset_id_code_key" ON "geo_metrics"("dataset_id", "code");

-- CreateIndex
CREATE INDEX "geo_observations_metric_id_release_id_idx" ON "geo_observations"("metric_id", "release_id");

-- CreateIndex
CREATE INDEX "geo_observations_geo_unit_id_idx" ON "geo_observations"("geo_unit_id");

-- CreateIndex
CREATE UNIQUE INDEX "geo_observations_release_id_metric_id_geo_unit_id_key" ON "geo_observations"("release_id", "metric_id", "geo_unit_id");

-- CreateIndex
CREATE INDEX "geo_crosswalks_to_geo_unit_id_idx" ON "geo_crosswalks"("to_geo_unit_id");

-- CreateIndex
CREATE UNIQUE INDEX "geo_crosswalks_from_geo_unit_id_to_geo_unit_id_relationship_key" ON "geo_crosswalks"("from_geo_unit_id", "to_geo_unit_id", "relationship", "vintage");

-- CreateIndex
CREATE INDEX "policy_codings_pillar_id_domain_idx" ON "policy_codings"("pillar_id", "domain");

-- CreateIndex
CREATE UNIQUE INDEX "policy_codings_jurisdiction_id_pillar_id_domain_key" ON "policy_codings"("jurisdiction_id", "pillar_id", "domain");

-- AddForeignKey
ALTER TABLE "geo_units" ADD CONSTRAINT "geo_units_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "geo_units"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_dataset_pillars" ADD CONSTRAINT "geo_dataset_pillars_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "geo_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_dataset_pillars" ADD CONSTRAINT "geo_dataset_pillars_pillar_id_fkey" FOREIGN KEY ("pillar_id") REFERENCES "policy_pillars"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_dataset_releases" ADD CONSTRAINT "geo_dataset_releases_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "geo_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_metrics" ADD CONSTRAINT "geo_metrics_dataset_id_fkey" FOREIGN KEY ("dataset_id") REFERENCES "geo_datasets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_observations" ADD CONSTRAINT "geo_observations_release_id_fkey" FOREIGN KEY ("release_id") REFERENCES "geo_dataset_releases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_observations" ADD CONSTRAINT "geo_observations_metric_id_fkey" FOREIGN KEY ("metric_id") REFERENCES "geo_metrics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_observations" ADD CONSTRAINT "geo_observations_geo_unit_id_fkey" FOREIGN KEY ("geo_unit_id") REFERENCES "geo_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_crosswalks" ADD CONSTRAINT "geo_crosswalks_from_geo_unit_id_fkey" FOREIGN KEY ("from_geo_unit_id") REFERENCES "geo_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "geo_crosswalks" ADD CONSTRAINT "geo_crosswalks_to_geo_unit_id_fkey" FOREIGN KEY ("to_geo_unit_id") REFERENCES "geo_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "policy_codings" ADD CONSTRAINT "policy_codings_jurisdiction_id_fkey" FOREIGN KEY ("jurisdiction_id") REFERENCES "jurisdictions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "policy_codings" ADD CONSTRAINT "policy_codings_pillar_id_fkey" FOREIGN KEY ("pillar_id") REFERENCES "policy_pillars"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "policy_codings" ADD CONSTRAINT "policy_codings_coded_by_id_fkey" FOREIGN KEY ("coded_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

