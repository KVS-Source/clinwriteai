-- Per-publication batch-validation toggle (2026-12-04, deferred #3).
--
-- FEATURE_BATCH_VALIDATION gates the validator's Batch-API path at the
-- deployment level today. Authors sometimes want the sync path for
-- speed (batch adds ~minutes of polling) or want the batch path on a
-- deployment where it isn't the default. This column overrides the env
-- flag per Publication.
--
-- Semantics:
--   NULL (default): use FEATURE_BATCH_VALIDATION env flag
--   TRUE:           force batch path for this publication
--   FALSE:          force sync path for this publication
--
-- Set in the wizard's Step 5 (AI). Read by pub-ai-validation-pass.ts
-- before submitting the LLM check.

ALTER TABLE "publications"
  ADD COLUMN "use_batch_validation" BOOLEAN;
