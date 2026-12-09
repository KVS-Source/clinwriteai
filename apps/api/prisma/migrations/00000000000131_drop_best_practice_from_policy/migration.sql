-- Drop BestPractice from the Policy pipeline (migration 131, 2026-12-09).
--
-- Rationale: product decision (M-F.1, confirmed again 2026-12-09) is that
-- Best Practices are READ-ONLY author guidance in the Library, not AI steering.
-- The 5 module drafters already discard the loaded BP digest (`whole = ""` in
-- all *-policy-prompt.ts files). This migration cuts the dead schema paths:
--   1. bestPracticeDigest JSON column on every policy table (6 total)
--   2. bestPracticeRecordId + bestPracticeVersionAtCreate pin columns on
--      the 5 document-type tables
--
-- BestPracticeRecord tables stay intact: they feed the Master Library →
-- Best Practices read-only screens that authors browse manually.
--
-- Rollback: ADD COLUMN each dropped column back as nullable + its default.

-- === Policy tables — drop BP digest ===
ALTER TABLE "document_type_policies"       DROP COLUMN IF EXISTS "bestPracticeDigest";
ALTER TABLE "publication_type_policies"    DROP COLUMN IF EXISTS "bestPracticeDigest";
ALTER TABLE "med_content_type_policies"    DROP COLUMN IF EXISTS "bestPracticeDigest";
ALTER TABLE "regulatory_type_policies"     DROP COLUMN IF EXISTS "bestPracticeDigest";
ALTER TABLE "ideation_type_policies"       DROP COLUMN IF EXISTS "bestPracticeDigest";
-- Unified policies table (migration 126 consolidated the 5 above).
ALTER TABLE "policies"                     DROP COLUMN IF EXISTS "bestPracticeDigest";

-- === Document-type tables — drop BP pin columns ===
ALTER TABLE "documents"
  DROP COLUMN IF EXISTS "best_practice_record_id",
  DROP COLUMN IF EXISTS "best_practice_version_at_create";

ALTER TABLE "publications"
  DROP COLUMN IF EXISTS "publication_best_practice_record_id",
  DROP COLUMN IF EXISTS "publication_best_practice_version_at_create";

ALTER TABLE "med_content_items"
  DROP COLUMN IF EXISTS "med_content_best_practice_record_id",
  DROP COLUMN IF EXISTS "med_content_best_practice_version_at_create";

ALTER TABLE "regulatory_documents"
  DROP COLUMN IF EXISTS "reg_best_practice_record_id",
  DROP COLUMN IF EXISTS "reg_best_practice_version_at_create";

ALTER TABLE "ideation_artefacts"
  DROP COLUMN IF EXISTS "ideation_best_practice_record_id",
  DROP COLUMN IF EXISTS "ideation_best_practice_version_at_create";
