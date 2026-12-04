-- Phase 5: drop the legacy Title IX triage columns from "instruments".
--
-- Per-pillar triage has lived on "instrument_pillars" since
-- 20261203010000_multi_pillar_and_views, which backfilled a 'title_ix' row for
-- every instrument that existed then. Readers fell back to the legacy columns
-- only for instruments with no pillar row at all, and from now on such an
-- instrument is implicitly Title IX UNREVIEWED with no confidence.
--
-- Zero-data-loss rule: before dropping, copy any legacy Title IX decision that
-- has no 'title_ix' pillar row yet (a non-UNREVIEWED status or a recorded
-- confidence). Existing pillar rows are never overwritten (ON CONFLICT DO
-- NOTHING), so editor decisions made per pillar always win. Legacy rows that
-- are still UNREVIEWED with no confidence carry no information beyond the
-- implicit default and are left without a pillar row, which keeps their queue
-- membership unchanged.
--
-- Idempotent and PGlite-compatible: plain DML plus IF EXISTS drops, no
-- extensions. The backfill is guarded on the column still existing so a
-- re-run after the drop is a no-op.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'instruments'
       AND column_name = 'triage_status'
  ) THEN
    EXECUTE $backfill$
      INSERT INTO "instrument_pillars" ("instrument_id", "pillar_id", "triage_status", "relevance_confidence", "stance", "updated_at")
      SELECT i."id", 'title_ix', i."triage_status", i."relevance_confidence", i."stance", CURRENT_TIMESTAMP
        FROM "instruments" AS i
       WHERE (i."triage_status" <> 'UNREVIEWED' OR i."relevance_confidence" IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1 FROM "instrument_pillars" AS ip
            WHERE ip."instrument_id" = i."id" AND ip."pillar_id" = 'title_ix'
         )
      ON CONFLICT ("instrument_id", "pillar_id") DO NOTHING
    $backfill$;
  END IF;
END
$$;

-- DropIndex
DROP INDEX IF EXISTS "instruments_triage_status_status_idx";

-- AlterTable
ALTER TABLE "instruments" DROP COLUMN IF EXISTS "triage_status",
DROP COLUMN IF EXISTS "relevance_confidence";
