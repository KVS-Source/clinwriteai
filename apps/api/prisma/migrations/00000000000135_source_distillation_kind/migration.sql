-- Source distillation rebuild — Phase 2 (user-agreed 2026-12-10).
--
-- Renames example_distillations → source_distillations and extends it to carry
-- BOTH example and evidence distillations. Rationale:
--   - Example sources get a style-only distillation (numbers stripped, Layer A
--     deterministic schema check).
--   - Evidence sources get a fact-preserving distillation (numbers verbatim,
--     per-section fact list, stricter verifier thresholds).
--   - Hash-shared: both kinds can coexist for the same file so a project that
--     attaches a Master Library doc as evidence AND another project attaches
--     the same bytes as an example each get what they need.
--
-- Backfill: example_distillations is empty on demo (confirmed 2026-12-10), so
-- no data-move is required. The DEFAULT 'example' on the kind column is a
-- safety net for any rows that land before the app is restarted.
--
-- Rollback: reverse the ALTER TABLE statements below in reverse order. The
-- active-unique index change needs a drop+recreate of the hash-only variant.

-- 1) Rename the table.
ALTER TABLE "example_distillations" RENAME TO "source_distillations";

-- 2) Rename indexes to follow the new table name.
ALTER INDEX "example_distillations_sourceContentHash_status_idx"
  RENAME TO "source_distillations_sourceContentHash_status_idx";
ALTER INDEX "example_distillations_status_idx"
  RENAME TO "source_distillations_status_idx";
ALTER INDEX "example_distillations_reviewedById_idx"
  RENAME TO "source_distillations_reviewedById_idx";

-- 3) Rename the self-FK constraint to match.
ALTER TABLE "source_distillations"
  RENAME CONSTRAINT "example_distillations_supersededById_fkey"
    TO "source_distillations_supersededById_fkey";

-- 4) Add the kind discriminator. Default 'example' so any in-flight rows the
--    worker was about to write remain correct; new evidence distillations set
--    kind explicitly.
ALTER TABLE "source_distillations"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'example';

-- 5) Rebuild the active-uniqueness index to be per-(hash, kind). The old
--    index enforced one active row per contentHash — which would block
--    evidence + example of the same file from coexisting.
DROP INDEX "example_distillations_sourceContentHash_active_unique";
CREATE UNIQUE INDEX "source_distillations_hash_kind_active_unique"
  ON "source_distillations" ("sourceContentHash", "kind")
  WHERE "status" IN ('distilling', 'awaiting_review', 'approved');

-- 6) Retry counter + failure reason columns (bug G5 pattern — surface parse
--    failures to the UI, queue retries explicitly rather than silently
--    looping).
ALTER TABLE "source_distillations"
  ADD COLUMN "retryCount"    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "failureReason" TEXT;

-- (status is still a TEXT column; the app layer adds 'failed' to the allowed
-- set — no SQL check-constraint is enforced on status, matching prior rows.)
