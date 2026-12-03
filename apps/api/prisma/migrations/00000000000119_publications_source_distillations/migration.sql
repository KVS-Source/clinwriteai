-- Publications source-distillation wiring (2026-12-04, scientific-writing wizard).
--
-- The new Publications wizard lets the author pick sources from a unified
-- distilled pool: Project Source Uploads + Master Library documents, both
-- having been run through the Phase 1 distillation pipeline (migration 114,
-- X-9) and the Master Library distillation worker (Commit M, 2026-12-03).
-- Picked sources are stored as a list of ExampleDistillation ids on the
-- Publication row, and the drafter reads them to swap PDFs for distilled
-- style references.
--
-- Two columns land here:
--
--   1) publications.source_distillation_ids
--      Postgres TEXT[] of ExampleDistillation ids — the full list of
--      sources the author chose in the wizard. Default '{}' so existing
--      rows stay valid. Not a foreign key — ExampleDistillation can be
--      superseded in place without cascading to the Publication, and the
--      drafter degrades gracefully if an id can't be resolved.
--
--   2) library_sections.content_hash
--      SHA-256 hex of the file bytes a PM uploaded through the Master
--      Library. Today the distill-master-doc worker computes this hash
--      on every run but doesn't persist it — the wizard's source-pool
--      endpoint needs a cheap lookup from LibrarySection → distillation,
--      so the column lands here and the worker stamps it on completion.
--      Partial index for the hot "approved + hash set" lookup.
--
-- Additive only; rollback = DROP COLUMN each + DROP INDEX.

ALTER TABLE "publications"
  ADD COLUMN "source_distillation_ids" TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE "library_sections"
  ADD COLUMN "content_hash" TEXT;

CREATE INDEX "library_sections_content_hash_idx"
  ON "library_sections" ("content_hash")
  WHERE "content_hash" IS NOT NULL;
