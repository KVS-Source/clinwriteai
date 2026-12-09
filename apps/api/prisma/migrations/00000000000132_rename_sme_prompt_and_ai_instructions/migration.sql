-- Rename for conceptual clarity (migration 132, 2026-12-09).
--
-- Agreed model (user, 2026-12-09):
--   • "AI Prompt"  = standing admin-authored prompt per (moduleKey, docType).
--                   Column name: body  (was: smePrompt)
--   • "SME Prompt" = per-document author input (optional, document-specific).
--                   Column name: sme_prompt  (was: ai_instructions)
--
-- All renames are column-level and preserve data (no DROP).
--
-- Rollback: reverse each RENAME COLUMN pair below.

-- === 1. Rename AiPromptRecord.smePrompt → body across all 5 per-module tables ===
ALTER TABLE "ai_prompt_records"             RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "publication_ai_prompt_records" RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "med_content_ai_prompt_records" RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "regulatory_ai_prompt_records"  RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "ideation_ai_prompt_records"    RENAME COLUMN "smePrompt" TO "body";

-- === 2. Rename *TypePolicy.smePrompt → body across all 5 legacy policy tables ===
ALTER TABLE "document_type_policies"    RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "publication_type_policies" RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "med_content_type_policies" RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "regulatory_type_policies"  RENAME COLUMN "smePrompt" TO "body";
ALTER TABLE "ideation_type_policies"    RENAME COLUMN "smePrompt" TO "body";

-- === 3. Rename unified Policy.smePrompt → body ===
ALTER TABLE "policies"                  RENAME COLUMN "smePrompt" TO "body";

-- === 4. Rename unified AiPrompt.smePrompt → body ===
ALTER TABLE "ai_prompts"                RENAME COLUMN "smePrompt" TO "body";

-- === 5. Rename Document.aiInstructions → smePrompt across all 5 doc tables ===
ALTER TABLE "documents"              RENAME COLUMN "ai_instructions"   TO "sme_prompt";
ALTER TABLE "publications"           RENAME COLUMN "ai_instructions"   TO "sme_prompt";
ALTER TABLE "med_content_items"      RENAME COLUMN "ai_instructions_c" TO "sme_prompt";
ALTER TABLE "regulatory_documents"   RENAME COLUMN "ai_instructions_d" TO "sme_prompt";
ALTER TABLE "ideation_artefacts"     RENAME COLUMN "ai_instructions_e" TO "sme_prompt";
