-- ===========================================================================
-- fresh-reset.sql — wipe all content + templates + policies + master library
-- for a FRESH start. Intended to be run on both local dev + staging
-- (115.84.171.81). Users, tenants, projects, and static catalogues survive.
--
-- WARNING — this is destructive. Run only after confirming with the team on
-- staging. There is no undo short of restoring a DB backup. Consider
-- `pg_dump` first on staging.
--
-- HOW TO RUN
--
--   Local:
--     psql "${DATABASE_URL}" -f scripts/fresh-reset.sql
--
--   Staging (QA Postgres at 115.84.171.81; creds in docs/.clinwrite-db-
--   credentials.local.md — ask Chetan for the password):
--     psql "postgresql://platform:<password>@115.84.171.81:5432/platform" \
--       -f scripts/fresh-reset.sql
--
-- WHAT STAYS (preserved so you can log in + resume work)
--   users, tenants, memberships, sessions, user_invitations, guest_invitations,
--   sso_connections, projects, project_members, project_team_members,
--   subscriptions, licenses, external_api_credentials, platform_settings,
--   allowed_transfer_jurisdictions, ai_tenant_quotas, therapeutic_areas,
--   source_categories, regulatory_frameworks, rate_card_entries,
--   rate_card_versions, journals (the catalogue of journal names),
--   audit_events (append-only compliance table — preserved for hash-chain
--   continuity; deleted entityIds will dangle but that's expected on reset).
--
-- WHAT GETS WIPED
--   • Every Document / Publication / MedContentItem / RegulatoryDocument /
--     IdeationArtefact + their sections / versions / comments / locks /
--     RACI / signatures / provenance / edit history.
--   • All uploads (document_uploads + legacy content_uploads) and source
--     distillations. Blob storage must be cleaned separately (see below).
--   • All templates — unified `templates` plus the five per-module template
--     tables plus checklist templates.
--   • All policies, AI prompts, BP digests — unified 3 tables plus the
--     15 per-module legacy tables.
--   • Master Library sections + adoptions + shares.
--   • journal_profiles (publisher-specific formatting; wipe to re-author
--     fresh). The `journals` catalogue of journal NAMES stays.
--   • AI call records, drafting passes, section traces, conversation
--     messages (cost + AI telemetry is content-tied).
--   • Notifications, CRM meetings, TLF packages, consent records, DOI
--     records, Dublin Core metadata, KOL / MA contacts, calendar + publish
--     records.
--
-- BLOB STORAGE (filesystem, not SQL — run separately)
--
--   Local dev:
--     rm -rf ./blob/* ./tmp-blob/*    # whatever BLOB_LOCAL_ROOT_DIR says
--
--   Staging VPS (under /opt/platform/data/blob — SSH as the platform user):
--     ssh genrac-staging 'sudo -u platform find /opt/platform/data/blob -mindepth 1 -delete'
--
--   Verify after: directory exists but is empty.

BEGIN;

-- ===========================================================================
-- Section 1 — deliverables + their versions / sections / comments / locks
-- ===========================================================================
--
-- TRUNCATE ... CASCADE handles children automatically. Order is roots-first
-- for readability; Postgres resolves the cascade graph internally.

-- Clinical Writing (Module A)
TRUNCATE TABLE
  "documents",
  "document_versions",
  "section_contents",
  "section_locks",
  "document_sources",
  "document_raci",
  "document_briefs",
  "document_brief_open_flags",
  "comments",
  "citations",
  "voice_notes",
  "presence_sessions",
  "crm_meetings",
  "crm_attendees",
  "crm_meeting_transcripts",
  "crm_resolutions",
  "crm_ai_draft_notes",
  "signature_chains",
  "signature_records",
  "tlf_items",
  "tlf_packages",
  "tlf_section_links",
  "provenance_records",
  "raci_assignments",
  "slide_deck_jobs",
  "slides",
  "slide_figures",
  "ai_draft_steps",
  "ai_drafting_passes",
  "ai_section_draft_traces",
  "ai_footprint_spans",
  "ai_conversation_messages",
  "ai_call_records",
  "edit_history",
  "version_restore_jobs",
  "notifications",
  "notification_deliveries",
  "framework_status_requests"
RESTART IDENTITY CASCADE;

-- Scientific Writing (Module B) — publications + related
TRUNCATE TABLE
  "publications",
  "publication_versions",
  "publication_section_contents",
  "publication_section_comments",
  "publication_section_locks",
  "publication_section_totals",
  "publication_authors",
  "pub_icmje_acknowledgements",
  "pub_icmje_criteria",
  "peer_review_rounds",
  "reviewer_comments",
  "response_letter_versions",
  "congress_submissions",
  "journal_profiles",
  -- Publisher profiles (migration 127, 2026-12-04). Cross-module but
  -- authored primarily for Publications — wipe them with the rest of
  -- the Module B content so QA + staging truly re-authors from scratch.
  "publisher_profiles"
RESTART IDENTITY CASCADE;

-- Medical Writing (Module C) — content items + slides + MLR + claims
TRUNCATE TABLE
  "med_content_items",
  "med_content_versions",
  "med_content_sections",
  "med_content_section_comments",
  "med_content_section_locks",
  "med_slide_deck_jobs",
  "med_slides",
  "med_slide_figures",
  "med_slide_comments",
  "med_slide_locks",
  "mlr_comments",
  "mlr_decision_records",
  "mlr_reviewers",
  "pre_mlr_check_results",
  "pre_mlr_issues",
  "claims_matrix_items",
  "review_tier_records",
  "fk_score_records"
RESTART IDENTITY CASCADE;

-- Regulatory Writing (Module D) — submissions + CTD + consistency + redaction
TRUNCATE TABLE
  "regulatory_submissions",
  "regulatory_documents",
  "regulatory_document_versions",
  "regulatory_document_sections",
  "regulatory_document_section_comments",
  "regulatory_document_section_locks",
  "ectd_granularity_nodes",
  "ectd_validation_results",
  "redaction_records",
  "consistency_check_results",
  "consistency_contradictions",
  "cmc_readiness_reports",
  "canonical_json_entries",
  "ich_section_waivers",
  "submission_checks",
  "aggregate_safety_reports",
  "odd_assessments",
  "regulatory_alerts",
  "debarment_check_runs",
  "ha_correspondence",
  "ha_loq_questions",
  "ha_response_drafts"
RESTART IDENTITY CASCADE;

-- Ideation & Publishing (Module E) — projects + artefacts + cards + atomised
TRUNCATE TABLE
  "ideation_projects",
  "ideation_artefacts",
  "ideation_artefact_versions",
  "ideation_artefact_sections",
  "ideation_artefact_section_comments",
  "ideation_artefact_section_locks",
  "ideation_content_cards",
  "atomised_content",
  "claim_currency_checks",
  "kol_contacts",
  "ma_contacts",
  "calendar_entries",
  "publish_records",
  "doi_records",
  "dublin_core_metadata",
  "consent_records"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Section 2 — Sources + uploads + distillations
-- ===========================================================================

TRUNCATE TABLE
  "document_uploads",       -- cross-module after migration 125
  "content_uploads",        -- legacy MW uploads table (one-release holdover)
  "example_distillations",
  "source_references",
  "source_reference_removals"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Section 3 — Templates (unified + 5 per-module legacy + checklists)
-- ===========================================================================

TRUNCATE TABLE
  "templates",                                      -- unified (migration 124)
  "document_templates",                             -- A (legacy)
  "publication_templates",                          -- B
  "med_content_templates",                          -- C
  "regulatory_document_templates",                  -- D
  "ideation_artefact_templates",                    -- E
  "checklist_templates",
  "checklist_template_items",
  "checklist_template_project_links",
  "publication_checklist_templates",
  "med_content_checklist_templates",
  "regulatory_document_checklist_templates",
  "ideation_artefact_checklist_templates",
  "checklist_instances",
  "checklist_instance_items"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Section 4 — Policies + AI prompts + BP digests (unified 3 + 15 legacy)
-- ===========================================================================

TRUNCATE TABLE
  -- Unified (migration 126)
  "policies",
  "ai_prompts",
  "best_practices",
  -- Module A legacy
  "document_type_policies",
  "ai_prompt_records",
  "best_practice_records",
  -- Module B legacy
  "publication_type_policies",
  "publication_ai_prompt_records",
  "publication_best_practice_records",
  -- Module C legacy
  "med_content_type_policies",
  "med_content_ai_prompt_records",
  "med_content_best_practice_records",
  -- Module D legacy
  "regulatory_type_policies",
  "regulatory_ai_prompt_records",
  "regulatory_best_practice_records",
  -- Module E legacy
  "ideation_type_policies",
  "ideation_ai_prompt_records",
  "ideation_best_practice_records"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Section 5 — Master Library
-- ===========================================================================

TRUNCATE TABLE
  "library_sections",
  "library_adoption_records",
  "library_shares"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Section 6 — Other content-adjacent (DPDPA requests + misc stubs)
-- ===========================================================================

TRUNCATE TABLE
  "data_principal_requests"
RESTART IDENTITY CASCADE;

-- ===========================================================================
-- Verification — counts of what should now be empty + what should remain
-- ===========================================================================
--
-- Run these SELECTs after the COMMIT (same psql session is fine) to
-- confirm the wipe landed and preservation held.

COMMIT;

-- Empty tables (all should be 0):
SELECT 'documents' AS t, COUNT(*) FROM "documents"
UNION ALL SELECT 'publications',             COUNT(*) FROM "publications"
UNION ALL SELECT 'med_content_items',        COUNT(*) FROM "med_content_items"
UNION ALL SELECT 'regulatory_documents',     COUNT(*) FROM "regulatory_documents"
UNION ALL SELECT 'ideation_artefacts',       COUNT(*) FROM "ideation_artefacts"
UNION ALL SELECT 'document_uploads',         COUNT(*) FROM "document_uploads"
UNION ALL SELECT 'templates',                COUNT(*) FROM "templates"
UNION ALL SELECT 'policies',                 COUNT(*) FROM "policies"
UNION ALL SELECT 'ai_prompts',               COUNT(*) FROM "ai_prompts"
UNION ALL SELECT 'best_practices',           COUNT(*) FROM "best_practices"
UNION ALL SELECT 'document_type_policies',   COUNT(*) FROM "document_type_policies"
UNION ALL SELECT 'publication_type_policies',COUNT(*) FROM "publication_type_policies"
UNION ALL SELECT 'library_sections',         COUNT(*) FROM "library_sections"
UNION ALL SELECT 'journal_profiles',         COUNT(*) FROM "journal_profiles"
UNION ALL SELECT 'publisher_profiles',       COUNT(*) FROM "publisher_profiles"
UNION ALL SELECT 'example_distillations',    COUNT(*) FROM "example_distillations"
ORDER BY 1;

-- Preserved tables (should still have data):
SELECT 'users' AS t, COUNT(*) FROM "users"
UNION ALL SELECT 'projects',                 COUNT(*) FROM "projects"
UNION ALL SELECT 'tenants',                  COUNT(*) FROM "tenants"
UNION ALL SELECT 'source_categories',        COUNT(*) FROM "source_categories"
UNION ALL SELECT 'regulatory_frameworks',    COUNT(*) FROM "regulatory_frameworks"
UNION ALL SELECT 'therapeutic_areas',        COUNT(*) FROM "therapeutic_areas"
UNION ALL SELECT 'journals',                 COUNT(*) FROM "journals"
UNION ALL SELECT 'rate_card_entries',        COUNT(*) FROM "rate_card_entries"
ORDER BY 1;
