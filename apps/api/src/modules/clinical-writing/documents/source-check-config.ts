// What the New Document source check (source-check.ts) looks for, by kind of source and by document type. Add a
// document type or a source here, not in the check. General clinical-writing knowledge only: no study, product or
// sponsor. Everything here is a warning; the writer may always go ahead.

import type { SourceCategory } from './source-categories.js'

/** Kinds of document a study has one current version of; two evidence files of one kind usually means an old one
 *  was left in. */
export const SINGLE_VERSION_KINDS: ReadonlySet<string> = new Set<SourceCategory>(['protocol', 'ib', 'sap', 'icf'])

export interface EssentialSource {
  /** Any ONE of these categories, when found in evidence, satisfies this
   *  requirement. Most entries list a single category; the IB entry lists
   *  both 'ib' and 'smpc' because the latter is the marketed-product
   *  equivalent and carries the same background / benefit-risk content. */
  categories: readonly SourceCategory[]
  code:       'missing_protocol_input' | 'missing_ib' | 'missing_input'
  message:    string
}

const PROTOCOL: EssentialSource = {
  categories: ['protocol'], code: 'missing_input',
  message:    'No evidence file is this study’s protocol, so its design, population and treatment will mostly be [TBD].',
}

/** The sources a document type can't be written without, by type as stored (underscores). A type not listed here
 *  gets no such warning. */
export const ESSENTIAL_SOURCES: Readonly<Record<string, readonly EssentialSource[]>> = {
  protocol: [
    { categories: ['protocol'], code: 'missing_protocol_input', message: 'No evidence file is a protocol, synopsis or concept for this study, so its design, population, treatment and endpoints will mostly be [TBD].' },
    // 2026-12-16 — accept SmPC / Prescribing information as the marketed-product
    // equivalent of an Investigator's Brochure. A marketed product (e.g. IODEX
    // balm, sold in India for 50+ years) has no IB — it has an SmPC. Both
    // carry the background / mechanism / benefit-risk content a protocol's
    // introduction needs, so either satisfies the preflight requirement.
    { categories: ['ib', 'smpc'], code: 'missing_ib', message: 'No Investigator’s Brochure or SmPC is marked as evidence, so the background, rationale and benefit/risk sections will mostly be [TBD]. For a marketed product, tag the product information file as "SmPC / Prescribing information".' },
  ],
  protocol_amendment: [PROTOCOL],
  icf:                [PROTOCOL],
  csr_full: [
    PROTOCOL,
    { categories: ['tlf'], code: 'missing_input', message: 'No tables, listings or figures are marked as evidence, so the results sections will mostly be [TBD].' },
  ],
  csr_synopsis: [
    PROTOCOL,
    { categories: ['tlf'], code: 'missing_input', message: 'No tables, listings or figures are marked as evidence, so the results will mostly be [TBD].' },
  ],
}
