import { describe, expect, it } from 'vitest'
import { isReferenceList } from './referenceEntries'

// Every document type's References section opens its sources from the citations: a Protocol calls it "References", a
// CSR (ICH E3) "Reference List". The API has the same table: apps/api .../documents/ai-citations.test.ts.
describe('isReferenceList', () => {
  it.each([
    'References', 'references', 'REFERENCES', 'List of References', 'Reference List', 'reference list', 'References List',
    'Bibliography', 'Literature cited', 'Works Cited', 'Cited literature', '  Reference List  ', '15 Reference List', '§15 References', '12. References', 'References:',
  ])('%s is the References section', title => { expect(isReferenceList(title)).toBe(true) })

  it.each([
    'Reference Standards', 'Reference Product', 'Introduction', 'Appendices', 'Table of References and Figures', 'Civil references', 'Reference', '', 'Cross-references',
  ])('%s is not', title => { expect(isReferenceList(title)).toBe(false) })
})
