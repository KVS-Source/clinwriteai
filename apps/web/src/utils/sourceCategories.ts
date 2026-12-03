// Source-document categories. The list comes from GET /source-categories (useSourceCategories): the
// built-ins below plus the ones the organisation's Project Managers add. The built-ins are mirrored here
// from apps/api/.../documents/source-categories.ts so they show translated.
// Sources are evidence from many systems, so this is separate from the authored
// document types (CSR, Protocol, …) that Clinical Writing generates.

import i18n from '../i18n'

export const SOURCE_CATEGORIES: { value: string; labelKey: string }[] = [
  { value: 'protocol',   labelKey: 'component.source_categories.protocol' },
  { value: 'sap',        labelKey: 'component.source_categories.sap' },
  { value: 'tlf',        labelKey: 'component.source_categories.tlf' },
  { value: 'ib',         labelKey: 'component.source_categories.ib' },
  { value: 'icf',        labelKey: 'component.source_categories.icf' },
  { value: 'crf',        labelKey: 'component.source_categories.crf' },
  { value: 'lab_data',   labelKey: 'component.source_categories.lab_data' },
  { value: 'csr',        labelKey: 'component.source_categories.csr' },
  { value: 'regulatory', labelKey: 'component.source_categories.regulatory' },
]

// No longer offered; files saved with it earlier still show it.
const LEGACY_CATEGORIES = [{ value: 'other', labelKey: 'component.source_categories.other' }]

export interface SourceCategoryOption {
  key:     string
  label:   string
  builtIn: boolean
}

/** Display name: a built-in is translated, an added category shows the name it was given. */
export const sourceCategoryLabel = (v: string | null | undefined, options: readonly SourceCategoryOption[] = []): string => {
  const known = [...SOURCE_CATEGORIES, ...LEGACY_CATEGORIES].find(c => c.value === v)
  if (known) return i18n.t(known.labelKey)
  return options.find(c => c.key === v)?.label ?? (v ? v.replace(/[_-]+/g, ' ') : '—')
}
