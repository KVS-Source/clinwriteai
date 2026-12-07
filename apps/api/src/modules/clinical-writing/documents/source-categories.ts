// Categories for uploaded source documents (evidence a CW document is written
// from). Deliberately separate from the output document types in templates.ts:
// sources come from many systems and often fit none of the authored types.
//
// The list lives in the source_categories table (migration 116): the built-in
// rows below, shared by every organisation, plus the ones an organisation's
// Project Managers add (source-category-routes.ts). A built-in has no tenantId
// and no createdBy. Accounts not linked to an organisation form one group of
// their own: what their PMs add has a createdBy but no tenantId.

import type { PrismaClient } from '@prisma/client'

export const SOURCE_CATEGORIES = [
  // Clinical Writing
  'protocol', 'sap', 'tlf', 'ib', 'icf', 'crf', 'lab_data', 'csr', 'regulatory',
  // Scientific Writing / Publications (migration 129)
  'publication', 'abstract_poster', 'author_guidelines', 'data_on_file',
  // Medical Writing / Content
  'label', 'smpc', 'approved_claim', 'slide_deck', 'kol_material',
  // Regulatory Writing
  'prior_submission', 'ha_correspondence', 'cmc', 'nonclinical', 'safety_report', 'rmp',
  // Ideation & Publishing
  'market_research', 'kol_insight', 'strategy_deck',
] as const
export type SourceCategory = (typeof SOURCE_CATEGORIES)[number]

// Display names of the built-ins — a copy of apps/web/src/utils/sourceCategories.ts (the API can't import
// the web package at runtime). source-category-labels.test.ts fails if the two lists drift apart. Search
// matches these, so "Brochure" or "Tables" finds what the Category column shows.
export const SOURCE_CATEGORY_LABEL: Record<SourceCategory | 'other', string> = {
  // Clinical Writing
  protocol:   'Protocol',
  sap:        'Statistical Analysis Plan (SAP)',
  tlf:        'Tables, listings & figures (TLF)',
  ib:         "Investigator's Brochure",
  icf:        'Informed Consent Form',
  crf:        'CRF / EDC export',
  lab_data:   'Lab data',
  csr:        'Prior CSR',
  regulatory: 'Regulatory correspondence',
  // Scientific Writing / Publications
  publication:        'Prior publication',
  abstract_poster:    'Abstract / Poster',
  author_guidelines:  'Journal author guidelines',
  data_on_file:       'Data on file / internal report',
  // Medical Writing / Content
  label:          'Approved product label',
  smpc:           'SmPC / Prescribing information',
  approved_claim: 'Approved MLR content',
  slide_deck:     'Scientific slide deck',
  kol_material:   'KOL / HCP-facing material',
  // Regulatory Writing
  prior_submission:   'Prior submission (IND / CTA / NDA / MAA)',
  ha_correspondence:  'Health Authority correspondence',
  cmc:                'CMC / Manufacturing',
  nonclinical:        'Nonclinical / Preclinical report',
  safety_report:      'Pharmacovigilance / Safety report (PSUR/DSUR)',
  rmp:                'Risk Management Plan',
  // Ideation & Publishing
  market_research:    'Market research / Competitive intel',
  kol_insight:        'KOL interview / Advisory board minutes',
  strategy_deck:      'Internal strategy deck',
  // No longer offered; files saved with it before migration 116 still show it.
  other:      'Other',
}

export interface SourceCategoryOption {
  key:     string
  label:   string
  builtIn: boolean
}

/** What an organisation can pick: the built-ins in their fixed order, then its own, oldest first. */
export async function listSourceCategories(prisma: PrismaClient, tenantId: string | null): Promise<SourceCategoryOption[]> {
  const rows = await prisma.sourceCategory.findMany({
    where: tenantId ? { OR: [{ tenantId: null, createdBy: null }, { tenantId }] } : { tenantId: null },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  })
  return rows.map(r => ({ key: r.key, label: r.label, builtIn: r.createdBy === null }))
}

/** Key → display name, for everything a file in this organisation may be filed under. */
export async function sourceCategoryLabels(prisma: PrismaClient, tenantId: string | null): Promise<Record<string, string>> {
  const rows = await listSourceCategories(prisma, tenantId)
  return { ...SOURCE_CATEGORY_LABEL, ...Object.fromEntries(rows.map(r => [r.key, r.label])) }
}

// A filename token match. `_` counts as a separator (unlike \b).
const tok = (words: string) => new RegExp(`(^|[^a-z0-9])(${words})([^a-z0-9]|$)`)

const RULES: Array<[SourceCategory, RegExp, number]> = [
  // Highest-signal / most specific first — first match wins.
  ['sap',      /statistical.?analysis.?plan|(^|[^a-z0-9])sap([^a-z0-9]|$)/, 90],
  ['lab_data', /lab(oratory)?[^a-z0-9]?(data|listing|results?)|(^|[^a-z0-9])lab([^a-z0-9]|$)/, 75],
  ['tlf',      tok('tlfs?|tables?|listings?|figures?'), 85],
  ['protocol', /protocol/, 90],
  ['ib',       /investigator.?brochure|(^|[^a-z0-9])ib([^a-z0-9]|$)/, 88],
  ['icf',      /informed.?consent|(^|[^a-z0-9])icf([^a-z0-9]|$)/, 85],
  ['crf',      tok('crfs?|edc|case.?report.?forms?'), 80],
  ['csr',      /csr|clinical.?study.?report/, 85],
  // Scientific Writing
  ['abstract_poster',    tok('abstracts?|posters?'), 85],
  ['author_guidelines',  /author[-_ ]?(guidelines?|instructions?)|guide.?for.?authors|submission.?guidelines?/, 85],
  ['publication',        /manuscript|publication|journal.?article|reprint|(^|[^a-z0-9])pubmed([^a-z0-9]|$)/, 75],
  ['data_on_file',       /data.?on.?file|(^|[^a-z0-9])dof([^a-z0-9]|$)|internal.?report/, 80],
  // Medical Writing
  ['smpc',               /(^|[^a-z0-9])smpc([^a-z0-9]|$)|summary.?of.?product.?characteristics|prescribing.?information|(^|[^a-z0-9])spi([^a-z0-9]|$)/, 90],
  ['label',              /(package|product).?(insert|label)|(^|[^a-z0-9])(usp?i|epar)([^a-z0-9]|$)/, 85],
  ['approved_claim',     /(approved|mlr).?(claims?|content|copy)|claims?.?library/, 80],
  ['slide_deck',         /slide.?deck|(^|[^a-z0-9])(deck|slides?)([^a-z0-9]|$)|presentation|\.pptx?$/, 70],
  ['kol_material',       /kol[-_ ]|key.?opinion.?leader|hcp[-_ ].?material/, 75],
  // Regulatory Writing (ha_correspondence / prior_submission must precede the generic 'regulatory')
  ['safety_report',      /psur|dsur|pbrer|pharmacovigilance|safety.?report/, 90],
  ['rmp',                /(^|[^a-z0-9])rmp([^a-z0-9]|$)|risk.?management.?plan/, 90],
  ['cmc',                /(^|[^a-z0-9])cmc([^a-z0-9]|$)|chemistry.?manufacturing|module.?3/, 85],
  ['nonclinical',        /nonclinical|non.?clinical|preclinical|module.?4|toxicology|pharmacolog/, 80],
  ['prior_submission',   /(^|[^a-z0-9])(ind|cta|nda|maa|anda|bla|dmf)([^a-z0-9]|$)|submission.?package/, 80],
  ['ha_correspondence',  /(ha|agency).?(correspondence|letter|response)|meeting.?minutes|type.?[a-c].?meeting/, 80],
  ['regulatory', /(^|[^a-z0-9])(fda|ema|hpra|correspondence)([^a-z0-9]|$)/, 70],
  // Ideation & Publishing
  ['market_research',    /market.?research|competitive.?intel|competitor.?analysis/, 85],
  ['kol_insight',        /advisory.?board|kol.?insight|kol.?interview|ad.?board/, 85],
  ['strategy_deck',      /strategy.?deck|brand.?plan|launch.?plan/, 80],
]

/** Filename-based guess among the built-ins. No match gives null (confidence 0): the user picks. */
export function suggestSourceCategory(fileName: string): { category: SourceCategory | null; confidence: number } {
  const lc = fileName.toLowerCase()
  for (const [category, re, confidence] of RULES) if (re.test(lc)) return { category, confidence }
  return { category: null, confidence: 0 }
}
