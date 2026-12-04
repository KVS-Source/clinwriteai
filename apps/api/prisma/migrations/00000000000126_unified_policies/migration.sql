-- Unified policy stack — consolidates the five per-module policy
-- triples into three cross-module tables (migration 126, 2026-12-04).
-- Follows the same pattern as migrations 124 (templates) + 125
-- (uploads): one table + a `module_key` discriminator + a
-- `module_specific` JSONB for the fields only a subset of modules
-- carry. Preserves IDs on backfill so the many downstream references
-- (documents.policyVersionAtCreate, publications.publicationAiPromptRecordId,
-- MedContentItem.aiPromptRecordId, etc.) keep resolving without a
-- rewrite.
--
-- WHAT GETS CONSOLIDATED
--
-- Policies (5 → 1):
--   document_type_policies           → module_key='A'
--   publication_type_policies        → module_key='B'
--   med_content_type_policies        → module_key='C'
--   regulatory_type_policies         → module_key='D'
--   ideation_type_policies           → module_key='E'
--
-- AI prompt records (5 → 1):
--   ai_prompt_records                → module_key='A'
--   publication_ai_prompt_records    → module_key='B'
--   med_content_ai_prompt_records    → module_key='C'
--   regulatory_ai_prompt_records     → module_key='D'
--   ideation_ai_prompt_records       → module_key='E'
--
-- Best-practice records (5 → 1):
--   best_practice_records            → module_key='A'
--   publication_best_practice_records → module_key='B'
--   med_content_best_practice_records → module_key='C'
--   regulatory_best_practice_records  → module_key='D'
--   ideation_best_practice_records    → module_key='E'
--
-- The 15 legacy tables stay in place one-release as rollback safety.
-- Follow-up migration drops them once service + route cutover (next
-- commits) is verified end-to-end.

-- ===================================================================
-- 1. policies
-- ===================================================================
-- Shared columns match across all 5 source tables. moduleSpecific JSONB
-- carries the 2-3 unique columns per module (CW has ichFrameworkNames
-- + build plan + reference style + cost flags; SW has guideline keys
-- + same build-plan cluster; MW/RW/IP each have a 2-field cluster).

CREATE TABLE "policies" (
  "id"                   TEXT        NOT NULL,
  "moduleKey"            TEXT        NOT NULL,            -- 'A' | 'B' | 'C' | 'D' | 'E'
  "docType"              TEXT        NOT NULL,
  "version"              INTEGER     NOT NULL DEFAULT 1,
  "isCurrent"            BOOLEAN     NOT NULL DEFAULT TRUE,
  "templateId"           TEXT,
  "checklistTemplateId"  TEXT,
  "smePrompt"            TEXT        NOT NULL DEFAULT '',
  "bestPracticeDigest"   JSONB       NOT NULL DEFAULT '{"principles":[]}',
  "sectionRules"         JSONB       NOT NULL DEFAULT '{}',
  "requirements"         JSONB       NOT NULL DEFAULT '{"requireSources": true, "requireTemplate": true, "requirePurpose": true}',
  -- Per-module extension payload. Shape per module:
  --   A: { ichFramework?, ichFrameworkNames, buildPlan?, buildPlanSource?, referenceStyle, costEstimateEnabled, costLimitEnabled }
  --   B: { guidelineKey?, guidelineKeys, buildPlan?, buildPlanSource?, referenceStyle, costEstimateEnabled, costLimitEnabled }
  --   C: { complianceTrack?, reviewTierFormula? }
  --   D: { regulatoryTrack?, reviewTierFormula? }
  --   E: { channelHint?, reviewTierFormula? }
  "moduleSpecific"       JSONB       NOT NULL DEFAULT '{}',
  "effectiveDate"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "retiredAt"            TIMESTAMP(3),
  "retiredBy"            TEXT,
  "retireReason"         TEXT,
  "supersededBy"         TEXT,
  "createdBy"            TEXT        NOT NULL,
  "updatedBy"            TEXT        NOT NULL,
  "createdAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"            TIMESTAMP(3) NOT NULL,
  CONSTRAINT "policies_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "policies_moduleKey_docType_version_key"
  ON "policies"("moduleKey", "docType", "version");
CREATE INDEX "policies_moduleKey_docType_isCurrent_idx"
  ON "policies"("moduleKey", "docType", "isCurrent");
CREATE INDEX "policies_moduleKey_idx"
  ON "policies"("moduleKey");

-- Backfill from Module A (document_type_policies).
-- CW is missing `updatedBy` historically — some older rows have it NULL.
-- Fall back to createdBy to satisfy the NOT NULL constraint.
INSERT INTO "policies" (
  "id", "moduleKey", "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  "moduleSpecific",
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'A', "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  jsonb_build_object(
    'ichFramework',         "ichFramework",
    'ichFrameworkNames',    "ich_framework_names",
    'buildPlan',            "buildPlan",
    'buildPlanSource',      "buildPlanSource",
    'referenceStyle',       "referenceStyle",
    'costEstimateEnabled',  "costEstimateEnabled",
    'costLimitEnabled',     "costLimitEnabled"
  ),
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", COALESCE("updatedBy", "createdBy"), "createdAt", "updatedAt"
FROM "document_type_policies"
ON CONFLICT ("id") DO NOTHING;

-- Backfill from Module B (publication_type_policies).
INSERT INTO "policies" (
  "id", "moduleKey", "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  "moduleSpecific",
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'B', "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  jsonb_build_object(
    'guidelineKey',         "guidelineKey",
    'guidelineKeys',        "guideline_keys",
    'buildPlan',            "build_plan",
    'buildPlanSource',      "build_plan_source",
    'referenceStyle',       "reference_style",
    'costEstimateEnabled',  "cost_estimate_enabled",
    'costLimitEnabled',     "cost_limit_enabled"
  ),
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "publication_type_policies"
ON CONFLICT ("id") DO NOTHING;

-- Backfill from Module C (med_content_type_policies).
INSERT INTO "policies" (
  "id", "moduleKey", "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  "moduleSpecific",
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'C', "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  jsonb_build_object(
    'complianceTrack',    "complianceTrack",
    'reviewTierFormula',  "reviewTierFormula"
  ),
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "med_content_type_policies"
ON CONFLICT ("id") DO NOTHING;

-- Backfill from Module D (regulatory_type_policies).
INSERT INTO "policies" (
  "id", "moduleKey", "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  "moduleSpecific",
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'D', "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  jsonb_build_object(
    'regulatoryTrack',    "regulatoryTrack",
    'reviewTierFormula',  "reviewTierFormula"
  ),
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "regulatory_type_policies"
ON CONFLICT ("id") DO NOTHING;

-- Backfill from Module E (ideation_type_policies).
INSERT INTO "policies" (
  "id", "moduleKey", "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  "moduleSpecific",
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'E', "docType", "version", "isCurrent",
  "templateId", "checklistTemplateId",
  "smePrompt", "bestPracticeDigest", "sectionRules", "requirements",
  jsonb_build_object(
    'channelHint',        "channelHint",
    'reviewTierFormula',  "reviewTierFormula"
  ),
  "effectiveDate", "retiredAt", "retiredBy", "retireReason", "supersededBy",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "ideation_type_policies"
ON CONFLICT ("id") DO NOTHING;

-- ===================================================================
-- 2. ai_prompts (unified)
-- ===================================================================
-- All 5 source tables have the same shape; `crossCuttingRules` exists
-- only on Module A's table (migration 95) — modules B-E land with an
-- empty `[]` default.

CREATE TABLE "ai_prompts" (
  "id"                 TEXT        NOT NULL,
  "moduleKey"          TEXT        NOT NULL,
  "docType"            TEXT        NOT NULL,
  "version"            INTEGER     NOT NULL,
  "status"             TEXT        NOT NULL DEFAULT 'draft',  -- 'draft' | 'approved' | 'retired'
  "smePrompt"          TEXT        NOT NULL,
  "sectionRules"       JSONB       NOT NULL DEFAULT '{}',
  "crossCuttingRules"  JSONB       NOT NULL DEFAULT '[]',
  "supersededBy"       TEXT,
  "effectiveDate"      TIMESTAMP(3),
  "retiredAt"          TIMESTAMP(3),
  "retireReason"       TEXT,
  "approvedBy"         TEXT,
  "approvedAt"         TIMESTAMP(3),
  "createdBy"          TEXT        NOT NULL,
  "updatedBy"          TEXT        NOT NULL,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ai_prompts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ai_prompts_moduleKey_docType_version_key"
  ON "ai_prompts"("moduleKey", "docType", "version");
CREATE INDEX "ai_prompts_moduleKey_docType_status_idx"
  ON "ai_prompts"("moduleKey", "docType", "status");
CREATE INDEX "ai_prompts_moduleKey_status_idx"
  ON "ai_prompts"("moduleKey", "status");

-- Backfill Module A (ai_prompt_records — carries crossCuttingRules).
INSERT INTO "ai_prompts" (
  "id", "moduleKey", "docType", "version", "status",
  "smePrompt", "sectionRules", "crossCuttingRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT
  "id", 'A', "docType", "version", "status",
  "smePrompt", "sectionRules", "crossCuttingRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "ai_prompt_records"
ON CONFLICT ("id") DO NOTHING;

-- Backfill Modules B-E (no crossCuttingRules column; default to '[]').
INSERT INTO "ai_prompts" (
  "id", "moduleKey", "docType", "version", "status",
  "smePrompt", "sectionRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT "id", 'B', "docType", "version", "status",
       "smePrompt", "sectionRules",
       "supersededBy", "effectiveDate", "retiredAt", "retireReason",
       "approvedBy", "approvedAt",
       "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "publication_ai_prompt_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "ai_prompts" (
  "id", "moduleKey", "docType", "version", "status",
  "smePrompt", "sectionRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT "id", 'C', "docType", "version", "status",
       "smePrompt", "sectionRules",
       "supersededBy", "effectiveDate", "retiredAt", "retireReason",
       "approvedBy", "approvedAt",
       "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "med_content_ai_prompt_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "ai_prompts" (
  "id", "moduleKey", "docType", "version", "status",
  "smePrompt", "sectionRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT "id", 'D', "docType", "version", "status",
       "smePrompt", "sectionRules",
       "supersededBy", "effectiveDate", "retiredAt", "retireReason",
       "approvedBy", "approvedAt",
       "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "regulatory_ai_prompt_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "ai_prompts" (
  "id", "moduleKey", "docType", "version", "status",
  "smePrompt", "sectionRules",
  "supersededBy", "effectiveDate", "retiredAt", "retireReason",
  "approvedBy", "approvedAt",
  "createdBy", "updatedBy", "createdAt", "updatedAt"
)
SELECT "id", 'E', "docType", "version", "status",
       "smePrompt", "sectionRules",
       "supersededBy", "effectiveDate", "retiredAt", "retireReason",
       "approvedBy", "approvedAt",
       "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "ideation_ai_prompt_records"
ON CONFLICT ("id") DO NOTHING;

-- ===================================================================
-- 3. best_practices (unified)
-- ===================================================================

CREATE TABLE "best_practices" (
  "id"             TEXT        NOT NULL,
  "moduleKey"      TEXT        NOT NULL,
  "docType"        TEXT        NOT NULL,
  "version"        INTEGER     NOT NULL,
  "status"         TEXT        NOT NULL DEFAULT 'draft',
  "digest"         JSONB       NOT NULL DEFAULT '{"principles":[]}',
  "sourcePdfId"    TEXT,
  "distilledAt"    TIMESTAMP(3),
  "distilledModel" TEXT,
  "supersededBy"   TEXT,
  "effectiveDate"  TIMESTAMP(3),
  "retiredAt"      TIMESTAMP(3),
  "retireReason"   TEXT,
  "approvedBy"     TEXT,
  "approvedAt"     TIMESTAMP(3),
  "createdBy"      TEXT        NOT NULL,
  "updatedBy"      TEXT        NOT NULL,
  "createdAt"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"      TIMESTAMP(3) NOT NULL,
  CONSTRAINT "best_practices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "best_practices_moduleKey_docType_version_key"
  ON "best_practices"("moduleKey", "docType", "version");
CREATE INDEX "best_practices_moduleKey_docType_status_idx"
  ON "best_practices"("moduleKey", "docType", "status");

-- Backfill from each module's BP table.
INSERT INTO "best_practices" ("id", "moduleKey", "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
SELECT "id", 'A', "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "best_practice_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "best_practices" ("id", "moduleKey", "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
SELECT "id", 'B', "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "publication_best_practice_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "best_practices" ("id", "moduleKey", "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
SELECT "id", 'C', "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "med_content_best_practice_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "best_practices" ("id", "moduleKey", "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
SELECT "id", 'D', "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "regulatory_best_practice_records"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "best_practices" ("id", "moduleKey", "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
SELECT "id", 'E', "docType", "version", "status", "digest", "sourcePdfId", "distilledAt", "distilledModel", "supersededBy", "effectiveDate", "retiredAt", "retireReason", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt"
FROM "ideation_best_practice_records"
ON CONFLICT ("id") DO NOTHING;
