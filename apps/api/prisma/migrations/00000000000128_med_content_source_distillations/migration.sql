-- MedContentItem.sourceDistillationIds — mirrors the same column on
-- Publication (migration 119). The New Content Item wizard lets the
-- Author pick sources from the unified distilled pool at create time;
-- this column stores the picks so the drafter and AI-suggest workers
-- can resolve them to distilled records at runtime.
--
-- Not nullable, defaults to empty array. Pre-existing rows get an
-- empty array (they were created before the wizard carried a Sources
-- step; the drafter still falls back to project-scoped sources via
-- the existing resolver).

ALTER TABLE "med_content_items"
  ADD COLUMN "source_distillation_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
