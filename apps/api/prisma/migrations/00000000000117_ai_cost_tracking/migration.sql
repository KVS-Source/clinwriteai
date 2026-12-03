-- AI cost-tracking overhaul (Commit A, cost-optimisation plan 2026-12-03).
-- Migration 117. Addresses the root cause of the DB-vs-Anthropic bill
-- mismatch: ~20 worker Claude call sites never wrote an AiCallRecord, so
-- 80%+ of real AI spend was invisible to the dashboards. This migration
-- adds the columns the shared callClaudeTracked() helper needs so EVERY
-- future AI call can be priced + attributed accurately.
--
-- Additive only; no data moves. Rollback = DROP COLUMN each + DROP INDEX.

-- ---------------------------------------------------------------------------
-- 1) ai_call_records
-- ---------------------------------------------------------------------------
-- Old `cachedTokens` conflated cache_write (~$3.75/MTok) and cache_read
-- (~$0.30/MTok). A 12x pricing gap means the conflated column mis-prices
-- every call that had any caching activity. New columns split them. The
-- old `cachedTokens` stays for backward compat; the helper fills BOTH
-- (new columns authoritative, old = sum of the two).
ALTER TABLE "ai_call_records"
  ADD COLUMN "cacheWriteTokens" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "cacheReadTokens"  INTEGER NOT NULL DEFAULT 0;

-- Context-window tier. Anthropic Sonnet 4.x prices extended context (>200k
-- input tokens on one call) at 2x the standard tier. 'le200k' = standard;
-- 'gt200k' = extended. Nullable for records pre-dating the column.
ALTER TABLE "ai_call_records"
  ADD COLUMN "contextTier" TEXT;

-- Entity tagging. Lets the cost dashboard slice by what the call was
-- operating on without joining through AiSectionDraftTrace or similar.
-- Values the helper accepts (expand as modules land):
--   'document_section' | 'document' | 'template' | 'ai_prompt' |
--   'checklist' | 'ich_framework' | 'example_distillation' |
--   'source_classifier' | 'fact_sheet' | 'validation_pass' |
--   'master_document' | 'publication' | 'med_content' |
--   'regulatory_document' | 'ideation_artefact' | 'slide' | 'other'
ALTER TABLE "ai_call_records"
  ADD COLUMN "entityType" TEXT,
  ADD COLUMN "entityId"   TEXT;

CREATE INDEX "ai_call_records_entityType_entityId_idx"
  ON "ai_call_records" ("entityType", "entityId");
CREATE INDEX "ai_call_records_contextTier_idx"
  ON "ai_call_records" ("contextTier");

-- ---------------------------------------------------------------------------
-- 2) rate_card_entries
-- ---------------------------------------------------------------------------
-- cachedInputPer1M stays for backward compat but is now the "cache READ"
-- side only. Writes get their own column (new, nullable so pre-migration
-- cards still work via fallback in the helper).
ALTER TABLE "rate_card_entries"
  ADD COLUMN "cacheWritePer1M" DECIMAL(10, 4),
  ADD COLUMN "cacheReadPer1M"  DECIMAL(10, 4);

-- Extended-context multiplier. 2.0 for Sonnet 4.x (input + output double
-- above 200k on one call). 1.0 (default) for models with no tier.
-- Null means unknown / legacy — helper falls back to 1.0.
ALTER TABLE "rate_card_entries"
  ADD COLUMN "extendedContextMultiplier" DECIMAL(5, 2) DEFAULT 1.0;

-- Backfill: existing rate cards priced `cachedTokens` using cachedInputPer1M.
-- That was reasonable for a cache_read-heavy workload (most of ours). Set
-- cacheReadPer1M to the old value so historical cost math stays stable
-- for already-written records. Writes go to the new helper from now.
UPDATE "rate_card_entries"
  SET "cacheReadPer1M" = "cachedInputPer1M"
  WHERE "cacheReadPer1M" IS NULL;

-- Populate cacheWritePer1M + extendedContextMultiplier per Anthropic published
-- pricing (2026-12-03). Writes cost ~12.5x reads; Sonnet 4.x doubles above
-- 200k input tokens. Other models (opus, haiku) have no published tier gate
-- at the time of writing — multiplier stays 1.0 (default).
UPDATE "rate_card_entries" SET "cacheWritePer1M" = 18.75, "extendedContextMultiplier" = 1.0  WHERE "model" = 'claude-opus-4-7'           AND "cacheWritePer1M" IS NULL;
UPDATE "rate_card_entries" SET "cacheWritePer1M" = 3.75,  "extendedContextMultiplier" = 2.0  WHERE "model" = 'claude-sonnet-4-6'          AND "cacheWritePer1M" IS NULL;
UPDATE "rate_card_entries" SET "cacheWritePer1M" = 1.00,  "extendedContextMultiplier" = 1.0  WHERE "model" = 'claude-haiku-4-5-20251001' AND "cacheWritePer1M" IS NULL;
UPDATE "rate_card_entries" SET "cacheWritePer1M" = 6.25,  "extendedContextMultiplier" = 1.0  WHERE "model" = 'unknown'                   AND "cacheWritePer1M" IS NULL;
