-- Cross-module source categories (migration 129, 2026-12-07).
--
-- The source_categories table (migration 116) seeded only Clinical Writing
-- types. With Source Documents now a project-level library shared across
-- every module (CW/SW/MW/RW/IP), the Upload source document wizard needs the
-- full set of source types the other modules draw from: publications +
-- labels + submissions + market research + …
--
-- sortOrder slots:
--   10-99   Clinical Writing (existing)
--   100-199 Scientific Writing / Publications
--   200-299 Medical Writing / Content
--   300-399 Regulatory Writing
--   400-499 Ideation & Publishing
--
-- ON CONFLICT DO NOTHING so re-running is safe; a row keyed elsewhere by a
-- tenant keeps its own label. Rollback = DELETE WHERE key IN (new keys) AND
-- "tenantId" IS NULL.

INSERT INTO "source_categories" ("id", "key", "label", "sortOrder") VALUES
  -- Scientific Writing
  ('srccat-publication',        'publication',        'Prior publication',                         100),
  ('srccat-abstract-poster',    'abstract_poster',    'Abstract / Poster',                         110),
  ('srccat-author-guidelines',  'author_guidelines',  'Journal author guidelines',                 120),
  ('srccat-data-on-file',       'data_on_file',       'Data on file / internal report',            130),
  -- Medical Writing
  ('srccat-label',              'label',              'Approved product label',                    200),
  ('srccat-smpc',               'smpc',               'SmPC / Prescribing information',            210),
  ('srccat-approved-claim',     'approved_claim',     'Approved MLR content',                      220),
  ('srccat-slide-deck',         'slide_deck',         'Scientific slide deck',                     230),
  ('srccat-kol-material',       'kol_material',       'KOL / HCP-facing material',                 240),
  -- Regulatory Writing
  ('srccat-prior-submission',   'prior_submission',   'Prior submission (IND / CTA / NDA / MAA)',  300),
  ('srccat-ha-correspondence',  'ha_correspondence',  'Health Authority correspondence',           310),
  ('srccat-cmc',                'cmc',                'CMC / Manufacturing',                       320),
  ('srccat-nonclinical',        'nonclinical',        'Nonclinical / Preclinical report',          330),
  ('srccat-safety-report',      'safety_report',      'Pharmacovigilance / Safety report (PSUR/DSUR)', 340),
  ('srccat-rmp',                'rmp',                'Risk Management Plan',                      350),
  -- Ideation & Publishing
  ('srccat-market-research',    'market_research',    'Market research / Competitive intel',       400),
  ('srccat-kol-insight',        'kol_insight',        'KOL interview / Advisory board minutes',    410),
  ('srccat-strategy-deck',      'strategy_deck',      'Internal strategy deck',                    420)
ON CONFLICT ("key") DO NOTHING;
