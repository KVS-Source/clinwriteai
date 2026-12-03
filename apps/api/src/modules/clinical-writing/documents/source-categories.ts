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
  'protocol', 'sap', 'tlf', 'ib', 'icf', 'crf', 'lab_data', 'csr', 'regulatory',
] as const
export type SourceCategory = (typeof SOURCE_CATEGORIES)[number]

// Display names of the built-ins — a copy of apps/web/src/utils/sourceCategories.ts (the API can't import
// the web package at runtime). source-category-labels.test.ts fails if the two lists drift apart. Search
// matches these, so "Brochure" or "Tables" finds what the Category column shows.
export const SOURCE_CATEGORY_LABEL: Record<SourceCategory | 'other', string> = {
  protocol:   'Protocol',
  sap:        'Statistical Analysis Plan (SAP)',
  tlf:        'Tables, listings & figures (TLF)',
  ib:         "Investigator's Brochure",
  icf:        'Informed Consent Form',
  crf:        'CRF / EDC export',
  lab_data:   'Lab data',
  csr:        'Prior CSR',
  regulatory: 'Regulatory correspondence',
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
  ['sap',      /statistical.?analysis.?plan|(^|[^a-z0-9])sap([^a-z0-9]|$)/, 90],
  ['lab_data', /lab(oratory)?[^a-z0-9]?(data|listing|results?)|(^|[^a-z0-9])lab([^a-z0-9]|$)/, 75],
  ['tlf',      tok('tlfs?|tables?|listings?|figures?'), 85],
  ['protocol', /protocol/, 90],
  ['ib',       /investigator.?brochure|(^|[^a-z0-9])ib([^a-z0-9]|$)/, 88],
  ['icf',      /informed.?consent|(^|[^a-z0-9])icf([^a-z0-9]|$)/, 85],
  ['crf',      tok('crfs?|edc|case.?report.?forms?'), 80],
  ['csr',      /csr|clinical.?study.?report/, 85],
  ['regulatory', /(^|[^a-z0-9])(fda|ema|hpra|correspondence|ind|cta)([^a-z0-9]|$)/, 70],
]

/** Filename-based guess among the built-ins. No match gives null (confidence 0): the user picks. */
export function suggestSourceCategory(fileName: string): { category: SourceCategory | null; confidence: number } {
  const lc = fileName.toLowerCase()
  for (const [category, re, confidence] of RULES) if (re.test(lc)) return { category, confidence }
  return { category: null, confidence: 0 }
}
