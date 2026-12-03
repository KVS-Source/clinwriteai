-- PublicationTypePolicy structural parity with DocumentTypePolicy
-- (2026-12-04 follow-up). Five additive fields land here; semantics
-- mirror the equivalent columns on document_type_policies so admins
-- can run the same lifecycle (bump + retire + build-plan import +
-- cost caps) against publication types with only the data differing
-- (EQUATOR guidelines vs ICH frameworks; author-year citation default
-- per common journal conventions vs CW's "numbered" default).
--
-- Additive only; rollback = DROP COLUMN each.

ALTER TABLE "publication_type_policies"
  -- Multi-value guideline pins (analogue of document_type_policies.ich_framework_names).
  -- Each entry is a known guideline slug (CONSORT, STROBE, PRISMA, MOOSE, ICMJE_RECOMMENDATIONS, …).
  -- Empty array → resolver falls back to the single guidelineKey column.
  ADD COLUMN "guideline_keys" TEXT[] NOT NULL DEFAULT '{}',
  -- AI build plan (same shape + semantics as document_type_policies.build_plan):
  --   { sectionOrder, sectionDependencies, buildRules, factSheet?, sourcePages? }
  -- buildPlanSource carries { packageId, packageVersion, sha256, importedAt, importedBy }.
  -- NULL = no plan; drafter falls back to default behaviour.
  ADD COLUMN "build_plan"        JSONB,
  ADD COLUMN "build_plan_source" JSONB,
  -- Reference-style default for the References section builder.
  -- CW defaults to 'numbered' (ICH tradition). Publications default to
  -- 'numbered' too (Vancouver numeric is the most common journal style);
  -- author_year is the common alternative (APA, Chicago).
  ADD COLUMN "reference_style"      TEXT    NOT NULL DEFAULT 'numbered',
  -- Admin toggles the New-Publication wizard surfaces separately:
  --   costEstimateEnabled — show the cost band in the AI step
  --   costLimitEnabled    — allow the author to set a cost ceiling
  -- Both OFF by default — mirrors DocumentTypePolicy. Replaces the
  -- requirements.enforceCostLimit stand-in the wizard was reading.
  ADD COLUMN "cost_estimate_enabled" BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN "cost_limit_enabled"    BOOLEAN NOT NULL DEFAULT FALSE;
