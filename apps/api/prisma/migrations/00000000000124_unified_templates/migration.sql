-- Unified `templates` table — consolidates five parallel per-module
-- template tables (document_templates, publication_templates,
-- med_content_templates, regulatory_document_templates,
-- ideation_artefact_templates) into one. The five modules differ in
-- only a handful of columns (Module A carries framework / spec /
-- required_source_categories; the other four carry nothing extra), so a
-- single table + `module_key` discriminator + `module_specific` JSONB
-- payload captures everything without collapsing typed columns into JSON
-- for the four modules that genuinely share the same shape.
--
-- The old tables stay in place after this migration — they're the
-- rollback safety net during the one-release deprecation window. A
-- follow-up migration drops them once the dual-write + verify cycle
-- completes.
--
-- IDs are preserved on backfill so every soft FK that points at the
-- old tables (publication_type_policies.template_id,
-- med_content_type_policies.template_id, documents.template_id, etc.)
-- keeps resolving against the new table without a referrer rewrite.

CREATE TABLE "templates" (
  "id"                   TEXT        NOT NULL,
  "module_key"           TEXT        NOT NULL,             -- 'A' | 'B' | 'C' | 'D' | 'E'
  "doc_type"             TEXT        NOT NULL,             -- was `type` on document_templates; renamed to doc_type for uniformity
  "label"                TEXT        NOT NULL,
  "description"          TEXT        NOT NULL DEFAULT '',
  "sections"             JSONB       NOT NULL DEFAULT '[]',
  "version"              INTEGER     NOT NULL DEFAULT 1,
  "is_current"           BOOLEAN     NOT NULL DEFAULT TRUE,
  "superseded_by"        TEXT,
  "retired_at"           TIMESTAMP(3),
  "retired_by"           TEXT,
  -- Module-specific extension payload. For module_key='A':
  --   { framework, requiredSourceCategories, spec }
  -- Empty object for B/C/D/E (their schemas have no extras today).
  "module_specific"      JSONB       NOT NULL DEFAULT '{}',
  "created_by"           TEXT        NOT NULL,
  "updated_by"           TEXT        NOT NULL,             -- CW document_templates has no updated_by; backfill copies created_by
  "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"           TIMESTAMP(3) NOT NULL,
  CONSTRAINT "templates_pkey" PRIMARY KEY ("id")
);

-- (module_key, doc_type, version) matches the per-table unique in B/C/D/E
-- and makes the Module-A `(type, isCurrent)` lookup natural too.
CREATE UNIQUE INDEX "templates_module_key_doc_type_version_key"
  ON "templates"("module_key", "doc_type", "version");
CREATE INDEX "templates_module_key_doc_type_is_current_idx"
  ON "templates"("module_key", "doc_type", "is_current");
CREATE INDEX "templates_module_key_idx"
  ON "templates"("module_key");

-- ---- Backfill from the five per-module tables ------------------------
-- Preserve id so soft-FK referrers keep resolving.

INSERT INTO "templates" (
  "id", "module_key", "doc_type", "label", "description", "sections",
  "version", "is_current", "superseded_by", "retired_at", "retired_by",
  "module_specific", "created_by", "updated_by", "created_at", "updated_at"
)
SELECT
  "id",
  'A',                                                   -- Module A (Clinical Writing)
  "type",                                                -- CW's slug column was `type`, canonicalise to doc_type
  "label",
  "description",
  "sections",
  "version",
  "isCurrent",
  "supersededBy",
  "retiredAt",
  NULL,                                                   -- CW has no retired_by column
  jsonb_build_object(
    'framework',                "framework",
    'requiredSourceCategories', "requiredSourceCategories",
    'spec',                     "spec"
  ),
  "createdBy",
  "createdBy",                                            -- CW has no updated_by; preserve createdBy as both
  "createdAt",
  "updatedAt"
FROM "document_templates"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "templates" (
  "id", "module_key", "doc_type", "label", "description", "sections",
  "version", "is_current", "retired_at", "retired_by",
  "module_specific", "created_by", "updated_by", "created_at", "updated_at"
)
SELECT
  "id",
  'B',                                                   -- Module B (Scientific Writing)
  "docType",
  "label",
  "description",
  "sections",
  "version",
  "isCurrent",
  "retiredAt",
  "retiredBy",
  '{}'::jsonb,
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt"
FROM "publication_templates"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "templates" (
  "id", "module_key", "doc_type", "label", "description", "sections",
  "version", "is_current", "retired_at", "retired_by",
  "module_specific", "created_by", "updated_by", "created_at", "updated_at"
)
SELECT
  "id",
  'C',                                                   -- Module C (Medical Writing)
  "docType",
  "label",
  "description",
  "sections",
  "version",
  "isCurrent",
  "retiredAt",
  "retiredBy",
  '{}'::jsonb,
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt"
FROM "med_content_templates"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "templates" (
  "id", "module_key", "doc_type", "label", "description", "sections",
  "version", "is_current", "retired_at", "retired_by",
  "module_specific", "created_by", "updated_by", "created_at", "updated_at"
)
SELECT
  "id",
  'D',                                                   -- Module D (Regulatory Writing)
  "docType",
  "label",
  "description",
  "sections",
  "version",
  "isCurrent",
  "retiredAt",
  "retiredBy",
  '{}'::jsonb,
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt"
FROM "regulatory_document_templates"
ON CONFLICT ("id") DO NOTHING;

INSERT INTO "templates" (
  "id", "module_key", "doc_type", "label", "description", "sections",
  "version", "is_current", "retired_at", "retired_by",
  "module_specific", "created_by", "updated_by", "created_at", "updated_at"
)
SELECT
  "id",
  'E',                                                   -- Module E (Ideation & Publishing)
  "docType",
  "label",
  "description",
  "sections",
  "version",
  "isCurrent",
  "retiredAt",
  "retiredBy",
  '{}'::jsonb,
  "createdBy",
  "updatedBy",
  "createdAt",
  "updatedAt"
FROM "ideation_artefact_templates"
ON CONFLICT ("id") DO NOTHING;
