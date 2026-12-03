-- Document vault ("Library") + upstream fetch policy.
--
-- Content-addressed blobs, versioned documents and page/~8 KB text chunks
-- with a STORED generated tsvector + GIN index for full-text search
-- (websearch_to_tsquery / ts_rank / ts_headline). Core Postgres only: no
-- CREATE EXTENSION, so this runs unchanged on PGlite 0.5.16.

-- CreateEnum
CREATE TYPE "document_kind" AS ENUM ('BILL_TEXT', 'STATUTE', 'REGULATION', 'GUIDANCE', 'COURT_FILING', 'FISCAL_NOTE', 'REPORT', 'OTHER');

-- CreateEnum
CREATE TYPE "doc_visibility" AS ENUM ('PRIVATE', 'INTERNAL', 'PUBLIC');

-- CreateEnum
CREATE TYPE "extraction_status" AS ENUM ('PENDING', 'EXTRACTED', 'NO_TEXT_LAYER', 'FAILED');

-- CreateEnum
CREATE TYPE "blob_storage_kind" AS ENUM ('FS', 'S3');

-- CreateTable
CREATE TABLE "stored_blobs" (
    "sha256" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "mime_type" TEXT NOT NULL,
    "storage_kind" "blob_storage_kind" NOT NULL DEFAULT 'FS',
    "storage_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_referenced_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "stored_blobs_pkey" PRIMARY KEY ("sha256")
);

-- CreateTable
CREATE TABLE "archived_documents" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "kind" "document_kind" NOT NULL,
    "visibility" "doc_visibility" NOT NULL DEFAULT 'INTERNAL',
    "source" TEXT,
    "source_id" TEXT,
    "citation" TEXT,
    "published_at" TIMESTAMP(3),
    "owner_id" TEXT,
    "current_version_id" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "archived_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_versions" (
    "id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_number" INTEGER NOT NULL,
    "blob_sha256" TEXT NOT NULL,
    "request_url" TEXT,
    "final_url" TEXT,
    "http_status" INTEGER,
    "etag" TEXT,
    "retrieved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sniffed_mime" TEXT NOT NULL,
    "upstream_hash" TEXT,
    "extraction_status" "extraction_status" NOT NULL DEFAULT 'PENDING',
    "page_count" INTEGER,
    "word_count" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_text_chunks" (
    "id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "chunk_index" INTEGER NOT NULL,
    "page_number" INTEGER,
    "content" TEXT NOT NULL,
    -- Postgres maintains this; Prisma models it as Unsupported("tsvector")?
    -- and never writes it. 'english' is spelled out so the expression is
    -- immutable (required for a STORED generated column).
    "search_vector" tsvector GENERATED ALWAYS AS (to_tsvector('english', "content")) STORED,

    CONSTRAINT "document_text_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_instruments" (
    "document_id" TEXT NOT NULL,
    "instrument_id" TEXT NOT NULL,

    CONSTRAINT "document_instruments_pkey" PRIMARY KEY ("document_id","instrument_id")
);

-- CreateTable
CREATE TABLE "document_jurisdictions" (
    "document_id" TEXT NOT NULL,
    "jurisdiction_id" TEXT NOT NULL,

    CONSTRAINT "document_jurisdictions_pkey" PRIMARY KEY ("document_id","jurisdiction_id")
);

-- CreateTable
CREATE TABLE "document_issue_tags" (
    "document_id" TEXT NOT NULL,
    "issue_tag_id" TEXT NOT NULL,

    CONSTRAINT "document_issue_tags_pkey" PRIMARY KEY ("document_id","issue_tag_id")
);

-- CreateTable
CREATE TABLE "document_geo_refs" (
    "document_id" TEXT NOT NULL,
    "geo_unit_id" TEXT NOT NULL,

    CONSTRAINT "document_geo_refs_pkey" PRIMARY KEY ("document_id","geo_unit_id")
);

-- CreateTable
CREATE TABLE "document_collections" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "visibility" "doc_visibility" NOT NULL DEFAULT 'PRIVATE',
    "owner_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "document_collections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "document_collection_items" (
    "id" TEXT NOT NULL,
    "collection_id" TEXT NOT NULL,
    "document_id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "note" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "added_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "document_collection_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_quota_ledger" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "period_key" TEXT NOT NULL,
    "used_count" INTEGER NOT NULL DEFAULT 0,
    "limit_count" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "api_quota_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fetch_host_policies" (
    "id" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "allowed" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "updated_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "fetch_host_policies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "archived_documents_source_source_id_idx" ON "archived_documents"("source", "source_id");

-- CreateIndex
CREATE INDEX "archived_documents_kind_idx" ON "archived_documents"("kind");

-- CreateIndex
CREATE INDEX "archived_documents_owner_id_idx" ON "archived_documents"("owner_id");

-- CreateIndex
CREATE INDEX "document_versions_blob_sha256_idx" ON "document_versions"("blob_sha256");

-- CreateIndex
CREATE UNIQUE INDEX "document_versions_document_id_version_number_key" ON "document_versions"("document_id", "version_number");

-- CreateIndex
CREATE INDEX "document_text_chunks_search_vector_idx" ON "document_text_chunks" USING GIN ("search_vector");

-- CreateIndex
CREATE UNIQUE INDEX "document_text_chunks_version_id_chunk_index_key" ON "document_text_chunks"("version_id", "chunk_index");

-- CreateIndex
CREATE INDEX "document_instruments_instrument_id_idx" ON "document_instruments"("instrument_id");

-- CreateIndex
CREATE INDEX "document_jurisdictions_jurisdiction_id_idx" ON "document_jurisdictions"("jurisdiction_id");

-- CreateIndex
CREATE INDEX "document_issue_tags_issue_tag_id_idx" ON "document_issue_tags"("issue_tag_id");

-- CreateIndex
CREATE INDEX "document_geo_refs_geo_unit_id_idx" ON "document_geo_refs"("geo_unit_id");

-- CreateIndex
CREATE INDEX "document_collections_owner_id_idx" ON "document_collections"("owner_id");

-- CreateIndex
CREATE INDEX "document_collection_items_document_id_idx" ON "document_collection_items"("document_id");

-- CreateIndex
CREATE INDEX "document_collection_items_version_id_idx" ON "document_collection_items"("version_id");

-- CreateIndex
CREATE UNIQUE INDEX "document_collection_items_collection_id_document_id_version_key" ON "document_collection_items"("collection_id", "document_id", "version_id");

-- CreateIndex
CREATE UNIQUE INDEX "api_quota_ledger_source_period_key_key" ON "api_quota_ledger"("source", "period_key");

-- CreateIndex
CREATE UNIQUE INDEX "fetch_host_policies_host_key" ON "fetch_host_policies"("host");

-- AddForeignKey
ALTER TABLE "archived_documents" ADD CONSTRAINT "archived_documents_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_versions" ADD CONSTRAINT "document_versions_blob_sha256_fkey" FOREIGN KEY ("blob_sha256") REFERENCES "stored_blobs"("sha256") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_text_chunks" ADD CONSTRAINT "document_text_chunks_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_instruments" ADD CONSTRAINT "document_instruments_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_instruments" ADD CONSTRAINT "document_instruments_instrument_id_fkey" FOREIGN KEY ("instrument_id") REFERENCES "instruments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_jurisdictions" ADD CONSTRAINT "document_jurisdictions_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_jurisdictions" ADD CONSTRAINT "document_jurisdictions_jurisdiction_id_fkey" FOREIGN KEY ("jurisdiction_id") REFERENCES "jurisdictions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_issue_tags" ADD CONSTRAINT "document_issue_tags_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_issue_tags" ADD CONSTRAINT "document_issue_tags_issue_tag_id_fkey" FOREIGN KEY ("issue_tag_id") REFERENCES "issue_tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_geo_refs" ADD CONSTRAINT "document_geo_refs_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_geo_refs" ADD CONSTRAINT "document_geo_refs_geo_unit_id_fkey" FOREIGN KEY ("geo_unit_id") REFERENCES "geo_units"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_collections" ADD CONSTRAINT "document_collections_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_collection_items" ADD CONSTRAINT "document_collection_items_collection_id_fkey" FOREIGN KEY ("collection_id") REFERENCES "document_collections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_collection_items" ADD CONSTRAINT "document_collection_items_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "archived_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "document_collection_items" ADD CONSTRAINT "document_collection_items_version_id_fkey" FOREIGN KEY ("version_id") REFERENCES "document_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "fetch_host_policies" ADD CONSTRAINT "fetch_host_policies_updated_by_id_fkey" FOREIGN KEY ("updated_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Default exact-host allowlist for server-side document fetches. Editors can
-- flip `allowed` later; re-running never overwrites their changes.
INSERT INTO "fetch_host_policies" ("id", "host", "allowed", "note", "updated_at") VALUES
  ('fhp_default_ed_gov',                'ed.gov',                    true, 'U.S. Department of Education', CURRENT_TIMESTAMP),
  ('fhp_default_ocrcas_ed_gov',         'ocrcas.ed.gov',             true, 'ED Office for Civil Rights case search', CURRENT_TIMESTAMP),
  ('fhp_default_www_ed_gov',            'www.ed.gov',                true, 'U.S. Department of Education', CURRENT_TIMESTAMP),
  ('fhp_default_www_govinfo_gov',       'www.govinfo.gov',           true, 'GovInfo (GPO)', CURRENT_TIMESTAMP),
  ('fhp_default_govinfo_gov',           'govinfo.gov',               true, 'GovInfo (GPO)', CURRENT_TIMESTAMP),
  ('fhp_default_www_congress_gov',      'www.congress.gov',          true, 'Congress.gov', CURRENT_TIMESTAMP),
  ('fhp_default_api_congress_gov',      'api.congress.gov',          true, 'Congress.gov API', CURRENT_TIMESTAMP),
  ('fhp_default_www_federalregister',   'www.federalregister.gov',   true, 'Federal Register', CURRENT_TIMESTAMP),
  ('fhp_default_api_legiscan_com',      'api.legiscan.com',          true, 'LegiScan API', CURRENT_TIMESTAMP),
  ('fhp_default_v3_openstates_org',     'v3.openstates.org',         true, 'Open States API v3', CURRENT_TIMESTAMP),
  ('fhp_default_www_courtlistener_com', 'www.courtlistener.com',     true, 'CourtListener', CURRENT_TIMESTAMP),
  ('fhp_default_storage_courtlistener', 'storage.courtlistener.com', true, 'CourtListener document storage', CURRENT_TIMESTAMP)
ON CONFLICT DO NOTHING;
