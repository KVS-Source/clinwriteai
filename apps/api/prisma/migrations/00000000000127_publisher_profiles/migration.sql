-- PublisherProfile — cross-module publisher/venue formatting layer
-- (migration 127, 2026-12-04). Overlays onto the structural Template +
-- the SME Policy at drafting time: Template says WHICH sections to
-- produce, Policy says WHAT to say, PublisherProfile says HOW the
-- specific venue (NEJM / FDA / ESMO / …) wants it formatted.
--
-- Same consolidation pattern as migrations 124 (templates), 125
-- (uploads), 126 (policies): one table + moduleKey discriminator +
-- publisherKind sub-type + parsed JSONB payload. One admin screen
-- for every publisher across all five modules.
--
-- Version-every-upload semantics: new PDF upload OR signed-pack
-- import ALWAYS inserts a new row at version N+1 with status='draft'.
-- There is no edit-in-place — approved + retired rows are immutable
-- audit snapshots. This matches AiPrompt + BestPractice lifecycles.
--
-- Hash sharing (sourceContentHash): the parser indexes by SHA-256 of
-- the uploaded bytes. A second tenant / publisher uploading the same
-- NEJM exemplar reuses the parsed output from the first distillation,
-- cutting repeat parse cost to zero.
--
-- Validation rails: three independent gates between Claude's raw
-- output and this table:
--   1. Zod schemas on each parsed field (format_rules, word_count_caps,
--      citation_style enum, section_overrides) — rejects malformed JSON
--      at the service layer before an UPDATE even reaches here.
--   2. The Phase 4 second-pass verifier (template-distill-common.ts)
--      re-reads the exemplar + drops unsupported claims.
--   3. The Phase 3.5 regex fact scrubber — strips dates / trial IDs /
--      patient counts / doses that leaked in (publishers have house
--      style, not study facts).
--   4. DB-level CHECK below enforces: at least one source provenance
--      field is populated (sourceUploadId OR sourceUrl OR
--      importedFromPackage) and status is one of the allowed values.

CREATE TABLE "publisher_profiles" (
  "id"                     TEXT        NOT NULL,
  "moduleKey"              TEXT        NOT NULL,            -- 'A' | 'B' | 'C' | 'D' | 'E'
  "publisherKind"          TEXT        NOT NULL,            -- 'journal' | 'congress' | 'health_authority' | 'society' | 'press' | 'other'
  "publisherKey"           TEXT        NOT NULL,            -- stable slug — 'nejm', 'lancet', 'fda_er', 'ema', 'esmo_abstract'
  "name"                   TEXT        NOT NULL,            -- display — 'New England Journal of Medicine'
  "version"                INTEGER     NOT NULL DEFAULT 1,  -- 1-based, unique per (moduleKey, publisherKey)
  "status"                 TEXT        NOT NULL DEFAULT 'draft',  -- 'draft' | 'approved' | 'retired'

  -- Parsed output — distiller writes once + drafter reads verbatim.
  -- Each field validated at the service layer before INSERT.
  "formatRules"            JSONB       NOT NULL DEFAULT '{}',
  "wordCountCaps"          JSONB       NOT NULL DEFAULT '{}',
  "citationStyle"          TEXT,                            -- 'numbered' | 'author_year' | 'ama' | 'vancouver' | 'apa' | null
  "sectionOverrides"       JSONB       NOT NULL DEFAULT '{}',
  "buildPlanDelta"         JSONB,                           -- optional patches applied over the Policy's build plan

  -- Source provenance (your "store raw so user can view, parse output in NL + hash")
  "sourceUploadId"         TEXT,                            -- DocumentUpload.id — the raw PDF stays viewable
  "sourceUrl"              TEXT,                            -- public URL if PM fetched that way
  "sourceContentHash"      TEXT,                            -- SHA-256 of the raw bytes — hash-shared for repeat uploads
  "importedFromPackage"    TEXT,                            -- 'nejm.v3.2.publisher-pack.json' if signed import

  -- Verifier / scrubber summary (for admin review + audit replay)
  "verifierReport"         JSONB,                           -- { claimsTotal, supportedCount, unsupportedCount, supportRatio, droppedFields }
  "scrubberReport"         JSONB,                           -- { totalMatches, byPattern }

  -- Lifecycle
  "effectiveDate"          TIMESTAMP(3),
  "supersededBy"           TEXT,
  "retiredAt"              TIMESTAMP(3),
  "retireReason"           TEXT,
  "approvedBy"             TEXT,
  "approvedAt"             TIMESTAMP(3),

  "createdBy"              TEXT        NOT NULL,
  "updatedBy"              TEXT        NOT NULL,
  "createdAt"              TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"              TIMESTAMP(3) NOT NULL,

  CONSTRAINT "publisher_profiles_pkey" PRIMARY KEY ("id"),

  -- At least one provenance field must be set so the parsed output is
  -- always traceable back to its source. Admin can't accidentally insert
  -- a floating row.
  CONSTRAINT "publisher_profiles_has_source" CHECK (
    "sourceUploadId" IS NOT NULL
    OR "sourceUrl" IS NOT NULL
    OR "importedFromPackage" IS NOT NULL
  ),

  CONSTRAINT "publisher_profiles_status_valid" CHECK (
    "status" IN ('draft', 'approved', 'retired')
  ),

  CONSTRAINT "publisher_profiles_module_key_valid" CHECK (
    "moduleKey" IN ('A', 'B', 'C', 'D', 'E')
  ),

  CONSTRAINT "publisher_profiles_citation_style_valid" CHECK (
    "citationStyle" IS NULL
    OR "citationStyle" IN ('numbered', 'author_year', 'ama', 'vancouver', 'apa', 'chicago')
  )
);

-- Unique: one version at a time per (moduleKey, publisherKey, version).
-- Mirror of the templates / policies / ai_prompts shape.
CREATE UNIQUE INDEX "publisher_profiles_moduleKey_publisherKey_version_key"
  ON "publisher_profiles"("moduleKey", "publisherKey", "version");

-- At most one 'approved' row per (moduleKey, publisherKey) — enforced
-- by the service's approve() transaction, but the partial unique index
-- is a defence-in-depth safety net.
CREATE UNIQUE INDEX "publisher_profiles_moduleKey_publisherKey_approved_key"
  ON "publisher_profiles"("moduleKey", "publisherKey")
  WHERE "status" = 'approved';

-- Admin screen's primary list — one row per (moduleKey, publisherKey)
-- at latest status. Covers the "list all current publisher profiles"
-- read path.
CREATE INDEX "publisher_profiles_moduleKey_publisherKey_status_idx"
  ON "publisher_profiles"("moduleKey", "publisherKey", "status");

-- Cross-module admin filter + hash-share lookup indexes.
CREATE INDEX "publisher_profiles_moduleKey_idx"
  ON "publisher_profiles"("moduleKey");
CREATE INDEX "publisher_profiles_sourceContentHash_idx"
  ON "publisher_profiles"("sourceContentHash")
  WHERE "sourceContentHash" IS NOT NULL;
CREATE INDEX "publisher_profiles_sourceUploadId_idx"
  ON "publisher_profiles"("sourceUploadId")
  WHERE "sourceUploadId" IS NOT NULL;
