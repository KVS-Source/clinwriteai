-- Journal profiles (2026-12-04, deferred item #1 from the Publications wizard).
--
-- Publication.journal was captured as free text but not consumed. This
-- table holds per-journal format rules the drafter weaves into its
-- system prompt when the author's `journal` matches a profile name
-- (case-insensitive). Admin-maintained; seed rows for the four most
-- common targets ship below so the drafter has something to use on day
-- one without an admin UI.
--
-- The match is intentionally loose (profile hit = ILIKE equality on
-- journal name). A sharper journal-id FK on Publication is a Phase 2
-- refactor if we start enforcing journal lists in the wizard.

CREATE TABLE "journal_profiles" (
  "id"                 TEXT PRIMARY KEY,
  "name"               TEXT NOT NULL,                -- "New England Journal of Medicine"
  "formatRules"        TEXT NOT NULL,                -- natural-language format rules (short — fed into every drafter call)
  "wordCountCaps"      JSONB,                        -- { abstract?: number; manuscript?: number; discussion?: number }
  "submissionNotes"    TEXT,                         -- author-facing notes (shown in the wizard)
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"          TIMESTAMP(3) NOT NULL
);

-- Case-insensitive uniqueness on name — same journal, one profile. The
-- functional index also serves the drafter's lookup (ILIKE by name).
CREATE UNIQUE INDEX "journal_profiles_name_ci_idx"
  ON "journal_profiles" (LOWER("name"));

-- Seed four well-known targets. Short format rules — every char is tokens
-- injected into every section call. Admins can add more rows / tune later.
INSERT INTO "journal_profiles" ("id", "name", "formatRules", "wordCountCaps", "submissionNotes", "updatedAt") VALUES
  ('jp-nejm', 'New England Journal of Medicine',
   'Follow NEJM house style: active voice; "Methods" subsections (Study Design, Patients, Procedures, Outcomes, Statistical Analysis); structured abstract (Background, Methods, Results, Conclusions); Vancouver numeric citations in-text and in reference list.',
   '{"abstract": 350, "manuscript": 3500, "discussion": 1000}',
   'Original Article word cap 3500 excluding abstract/figures/tables/references. Structured abstract required. Submit via NEJM.org.',
   CURRENT_TIMESTAMP),
  ('jp-lancet', 'The Lancet',
   'Lancet-style structured abstract (Background, Methods, Findings, Interpretation, Funding); Methods section strictly reproducible; Results report effect sizes with 95% CIs; Vancouver-style references.',
   '{"abstract": 300, "manuscript": 4500, "discussion": 1200}',
   'Articles ≤ 4500 words excluding abstract and references. Structured abstract required (Background, Methods, Findings, Interpretation, Funding).',
   CURRENT_TIMESTAMP),
  ('jp-jama', 'JAMA',
   'JAMA conventions: structured abstract; Methods section under subheadings (Study Design, Setting, Participants, Interventions, Main Outcomes and Measures, Statistical Analysis); Results narratively summarised with key figures in the text.',
   '{"abstract": 350, "manuscript": 3000, "discussion": 1000}',
   'Original Investigation: ≤ 3000 words. Structured abstract (≤ 350 words). Trial registration required.',
   CURRENT_TIMESTAMP),
  ('jp-bmj', 'The BMJ',
   'BMJ house style: "Patient and Public Involvement" subsection required in Methods; Discussion ends with "Strengths and Limitations" subsection; declarations section separate (Funding, Competing Interests, Transparency, Data Sharing).',
   '{"abstract": 400, "manuscript": 4000, "discussion": 1500}',
   'Research article ≤ 4000 words. Requires PPI, Strengths & Limitations, and a Transparency statement.',
   CURRENT_TIMESTAMP);
