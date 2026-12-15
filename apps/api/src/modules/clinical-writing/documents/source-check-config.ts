// What the New Document source check (source-check.ts) looks for, by kind of source and by document type. Add a
// document type or a source here, not in the check. General clinical-writing knowledge only: no study, product or
// sponsor. Everything here is a warning; the writer may always go ahead.

import type { SourceCategory } from './source-categories.js'

/** Kinds of document a study has one current version of; two evidence files of one kind usually means an old one
 *  was left in. */
export const SINGLE_VERSION_KINDS: ReadonlySet<string> = new Set<SourceCategory>(['protocol', 'ib', 'sap', 'icf'])

export interface EssentialSource {
  category: SourceCategory
  code:     'missing_protocol_input' | 'missing_ib' | 'missing_input'
  message:  string
}

const PROTOCOL: EssentialSource = {
  category: 'protocol', code: 'missing_input',
  message:  'No evidence file is this study’s protocol, so its design, population and treatment will mostly be [TBD].',
}

/** The sources a document type can't be written without, by type as stored (underscores). A type not listed here
 *  gets no such warning. */
export const ESSENTIAL_SOURCES: Readonly<Record<string, readonly EssentialSource[]>> = {
  protocol: [
    { category: 'protocol', code: 'missing_protocol_input', message: 'No evidence file is a protocol, synopsis or concept for this study, so its design, population, treatment and endpoints will mostly be [TBD].' },
    { category: 'ib', code: 'missing_ib', message: 'No Investigator’s Brochure is marked as evidence, so the background, rationale and benefit/risk sections will mostly be [TBD].' },
  ],
  protocol_amendment: [PROTOCOL],
  icf:                [PROTOCOL],
  csr_full: [
    PROTOCOL,
    { category: 'tlf', code: 'missing_input', message: 'No tables, listings or figures are marked as evidence, so the results sections will mostly be [TBD].' },
  ],
  csr_synopsis: [
    PROTOCOL,
    { category: 'tlf', code: 'missing_input', message: 'No tables, listings or figures are marked as evidence, so the results will mostly be [TBD].' },
  ],
}
