// What the project and the document record in the app (title, protocol number, sponsor …), added to the study fact
// sheet so that no section asks for something the app already knows.
//
// A fact the code checked against an evidence source is never replaced: when the app holds something else, the
// source's value stays and the difference is reported (AI Debug). The app's value is used where the evidence states
// nothing, or where the AI's answer failed its check. A value no fact of the plan covers is added as a fact.
//
// The project's names, the therapeutic area and the region are working labels someone chose in the app. They are
// passed on as context only: they never fill or contradict a fact, so a working name can't become the study's title.

import type { Fact, FactSheet } from './fact-sheet.js'

export interface AppMetadata {
  studyTitle?:             string | null
  protocolNumber?:         string | null
  protocolVersion?:        string | null
  sponsor?:                string | null
  investigationalProduct?: string | null
  projectName?:            string | null
  shortTitle?:             string | null
  /** This study's own registry number. The app has no field for it yet. */
  nctNumber?:              string | null
  therapeuticArea?:        string | null
  regulatoryRegion?:       string | null
}

/** Each app field and the fact it fills. `keys` and `labels` are whole names, never words inside one: "Comparator
 *  sponsor" is not the sponsor. A plan that names a fact differently gets its name added here. */
const FIELDS: ReadonlyArray<{ field: keyof AppMetadata; label: string; keys?: readonly string[]; labels?: readonly string[]; context?: true }> = [
  { field: 'studyTitle',             label: 'Study title',             keys: ['study_title', 'full_title', 'protocol_title', 'title'], labels: ['full study title', 'full title', 'protocol title'] },
  { field: 'protocolNumber',         label: 'Protocol number',         keys: ['protocol_number', 'protocol_id', 'study_number', 'study_code'] },
  { field: 'protocolVersion',        label: 'Protocol version',        keys: ['protocol_version', 'document_version'] },
  { field: 'sponsor',                label: 'Sponsor',                 keys: ['sponsor', 'sponsor_name'] },
  { field: 'investigationalProduct', label: 'Investigational product', keys: ['investigational_product', 'study_drug', 'study_product', 'product_name'] },
  { field: 'nctNumber',              label: 'Registry number',         keys: ['registry_ids', 'registry_number', 'nct_number', 'ctgov_id'] },
  { field: 'projectName',            label: 'Project name',            context: true },
  { field: 'shortTitle',             label: 'Project short name',      context: true },
  { field: 'therapeuticArea',        label: 'Therapeutic area',        context: true },
  { field: 'regulatoryRegion',       label: 'Regulatory region',       context: true },
]

/** Region codes as the New Document panel stores them. "other" says nothing, so it is left out. */
const REGIONS: Record<string, string> = { us: 'United States', eu: 'European Union', india: 'India', global: 'Global', other: '' }

export const APP_SOURCE_ID = 'app:metadata'
const APP_SOURCE = { id: APP_SOURCE_ID, title: 'Project metadata (entered in the app)', page: null }
const ADDED = 'app_'

const norm = (s: string) => ` ${s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
const PLACEHOLDER = /^\s*$|^[\W_]+$|^\W*(?:tbd|tbc|n\/?a|none|unknown|not\s+(?:stated|applicable|known|available)|to\s+be\s+\w+)\b|\[[^\]]*\]/i

function appValue(meta: AppMetadata, field: keyof AppMetadata): string | null {
  const raw = (meta[field] ?? '').trim()
  const value = field === 'regulatoryRegion' ? REGIONS[raw.toLowerCase()] ?? raw : raw
  return !value || PLACEHOLDER.test(value) ? null : value
}

/** The facts with the app's values in them. Safe to run again on a stored sheet: what an earlier run took from the
 *  app is taken out first, so an edited or emptied app field is followed. */
export function withAppMetadata(facts: readonly Fact[], meta: AppMetadata): Fact[] {
  const out: Fact[] = facts
    .filter(f => !f.key.startsWith(ADDED))
    .map(f => {
      if (f.source?.id === APP_SOURCE_ID) return { key: f.key, label: f.label, value: '[TBD]', status: 'not_stated' }
      const { appValue: _earlier, ...rest } = f
      return rest
    })
  for (const { field, label, keys = [], labels = [], context } of FIELDS) {
    const value = appValue(meta, field)
    if (!value) continue
    const at = context ? -1 : out.findIndex(f => keys.includes(f.key) || [label, ...labels].some(l => norm(l) === norm(f.label)))
    const fact = out[at]
    if (!fact) {
      // The project's name often repeats the study title or its own short name: once is enough.
      if (!out.some(f => f.status === 'verified' && norm(f.value) === norm(value))) out.push({ key: `${ADDED}${field}`, label, value, status: 'verified', source: APP_SOURCE, ...(context ? { context } : {}) })
    } else if (fact.status !== 'verified') {
      out[at] = { key: fact.key, label: fact.label, value, status: 'verified', source: APP_SOURCE }
    } else if (!norm(fact.value).includes(norm(value)) && !norm(value).includes(norm(fact.value))) {
      out[at] = { ...fact, appValue: value }
    }
  }
  return out
}

/** The numbers that identify this study (protocol number, registry numbers), as the drafter knows them: the fact
 *  sheet's checked values and the app's. Empty when none is known. */
export function studyIds(facts: readonly Fact[], meta: AppMetadata): string[] {
  const fields = FIELDS.filter(f => f.field === 'protocolNumber' || f.field === 'nctNumber')
  const keys = new Set(fields.flatMap(f => [...(f.keys ?? []), `${ADDED}${f.field}`]))
  return withAppMetadata(facts, meta)
    .filter(f => f.status === 'verified' && keys.has(f.key))
    // "NCT01234567; EudraCT 2020-001234-12 (IND 123456)": each number on its own.
    .flatMap(f => f.value.split(/[;,()|]|\s+(?:and|or)\s+/i))
    // Without the words before it ("Protocol No. ABC-123").
    .map(v => v.trim().replace(/^(?:[^\d\s]+\s+)+(?=\S*\d)/, ''))
    .filter(Boolean)
}

/** The facts where the app and the evidence say different things. The evidence is what the draft uses. */
export const metadataConflicts = (facts: readonly Fact[]) =>
  facts.filter(f => f.appValue).map(f => ({ fact: f.label, used: f.value, source: f.source?.title ?? '', app: f.appValue! }))

export const sameFacts = (a: FactSheet['facts'], b: FactSheet['facts']) => JSON.stringify(a) === JSON.stringify(b)
