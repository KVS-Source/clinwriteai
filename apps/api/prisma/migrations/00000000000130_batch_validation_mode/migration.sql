-- Batch-mode validation (migration 130, 2026-12-08).
--
-- Two-tier control: an IT admin enables the Anthropic Message Batches API on
-- platform_settings.aiExecution.batchAvailable, and each PM opts in per
-- document via documents.useBatchValidation. The worker reads the per-doc
-- flag when enqueueing the validation pass and routes to the batch queue
-- (clinical.ai_validation_pass_batch) when both are true. Default: available
-- platform-wide, opted-out per-document — PM makes the choice each time.
--
-- Rollback = DROP COLUMN "aiExecution" FROM platform_settings;
--            ALTER TABLE documents DROP COLUMN "useBatchValidation";

ALTER TABLE "platform_settings"
  ADD COLUMN IF NOT EXISTS "aiExecution" JSONB NOT NULL DEFAULT '{"batchAvailable": true}'::jsonb;

ALTER TABLE "documents"
  ADD COLUMN IF NOT EXISTS "useBatchValidation" BOOLEAN NOT NULL DEFAULT FALSE;
