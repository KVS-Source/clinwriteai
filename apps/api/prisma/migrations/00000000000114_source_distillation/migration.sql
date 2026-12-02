-- Source distillation — Phase 1.1 data model (X-9, docs/pending-cross-module.md).
-- Migration 114. (113 is `document_heading_reviews`.)
--
-- Fixes the V2 Sun Pharma protocol 785-TBD explosion by splitting evidence
-- (sent full-fidelity) from example sources (ingested once per unique file
-- into a compact per-section JSON that strips all facts). Full design in
-- the `project-source-distillation` memory.
--
-- This migration is ADDITIVE ONLY — no backfill of existing uploads. The
-- backfill job (Phase 1.6) is run separately and requires explicit go-ahead
-- because distillation has per-source AI cost.
--
-- Rollback (if ever needed):
--   DROP TABLE "example_distillations";
--   ALTER TABLE "document_uploads"
--     DROP COLUMN "sourceKind",
--     DROP COLUMN "contentHash",
--     DROP COLUMN "classifierDecision";
--   ALTER TABLE "projects" DROP COLUMN "distillationReviewerId";

-- ---------------------------------------------------------------------------
-- 1) document_uploads: tag each upload as evidence or example + its content hash
-- ---------------------------------------------------------------------------
ALTER TABLE "document_uploads"
  ADD COLUMN "sourceKind"         TEXT,
  ADD COLUMN "contentHash"        TEXT,
  ADD COLUMN "classifierDecision" JSONB;

CREATE INDEX "document_uploads_contentHash_idx" ON "document_uploads" ("contentHash");
CREATE INDEX "document_uploads_sourceKind_idx"  ON "document_uploads" ("sourceKind");

-- ---------------------------------------------------------------------------
-- 2) projects: default reviewer for the distillation hold queue
-- ---------------------------------------------------------------------------
ALTER TABLE "projects"
  ADD COLUMN "distillationReviewerId" TEXT;

-- (Informational pointer only; not a FK — consistent with other reviewer
-- pointers on projects. The app treats a missing user as "fall back to any
-- Author on the project.")

-- ---------------------------------------------------------------------------
-- 3) example_distillations — hash-shared per-file distilled record
-- ---------------------------------------------------------------------------
-- One row per unique source file (keyed by sourceContentHash). Superseded
-- when the source is re-uploaded with different content; rejected when the
-- Author review turns it down. At most one "active" distillation per hash
-- at any time, enforced by the partial unique index below.
CREATE TABLE "example_distillations" (
  "id"                   TEXT PRIMARY KEY,
  "sourceContentHash"    TEXT                            NOT NULL,
  "originalFileName"     TEXT                            NOT NULL,
  "originalPageCount"    INTEGER,
  "status"               TEXT                            NOT NULL DEFAULT 'distilling',
  "distilledJson"        JSONB,
  "classifierDecision"   JSONB,
  "layerAResults"        JSONB,
  "layerBResults"        JSONB,
  "layerCResults"        JSONB,
  "distilledWith"        TEXT,
  "supersededById"       TEXT,
  "supersededAt"         TIMESTAMP(3),
  "reviewedById"         TEXT,
  "reviewedAt"           TIMESTAMP(3),
  "reviewerNote"         TEXT,
  "rejectionReason"      TEXT,
  "createdBy"            TEXT                            NOT NULL,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMP(3) NOT NULL
);

-- Queue lookups (status='awaiting_review' for the review queue; multiple hash
-- rows for history) all route through this compound index.
CREATE INDEX "example_distillations_sourceContentHash_status_idx"
  ON "example_distillations" ("sourceContentHash", "status");

CREATE INDEX "example_distillations_status_idx"
  ON "example_distillations" ("status");

CREATE INDEX "example_distillations_reviewedById_idx"
  ON "example_distillations" ("reviewedById");

-- Active-distillation uniqueness: at most one row per hash whose status is
-- in the "live" set. Historical (superseded / rejected) rows may freely share
-- the hash. This is the integrity rail that keeps hash-shared re-use honest.
CREATE UNIQUE INDEX "example_distillations_sourceContentHash_active_unique"
  ON "example_distillations" ("sourceContentHash")
  WHERE "status" IN ('distilling', 'awaiting_review', 'approved');

-- Self-FK for the supersession chain. ON DELETE SET NULL: if someone purges
-- a historical distillation, the newer row that replaced it just loses its
-- back-pointer; nothing breaks.
ALTER TABLE "example_distillations"
  ADD CONSTRAINT "example_distillations_supersededById_fkey"
    FOREIGN KEY ("supersededById") REFERENCES "example_distillations"("id")
    ON DELETE SET NULL
    ON UPDATE CASCADE;
