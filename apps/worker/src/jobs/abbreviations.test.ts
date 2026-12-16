import { describe, expect, it } from 'vitest'
import { findDefinitions, fullFormBefore, namesInCapitals, notAbbreviation, notAbbreviationHere, redactionMarks } from './abbreviations.js'
import { finishDocument } from './finishing.js'

const full = (a: string, before: string) => fullFormBefore(a, before)?.full ?? null

describe('the full form of an abbreviation', () => {
  it.each([
    ['FDA', 'approved by the Food and Drug Administration', 'Food and Drug Administration'],
    ['ACR', 'meets the American College of Rheumatology', 'American College of Rheumatology'],
    ['CTCAE', 'graded by the Common Terminology Criteria for Adverse Events', 'Common Terminology Criteria for Adverse Events'],
    ['PK', 'No pharmacokinetic', 'pharmacokinetic'],
    ['ECG', 'Electrocardiogram ¶ Electrocardiogram', 'Electrocardiogram'],
    ['SUSAR', 'a suspected unexpected serious adverse reaction', 'suspected unexpected serious adverse reaction'],
    ['NSAID', 'use of non-steroidal anti-inflammatory drug', 'non-steroidal anti-inflammatory drug'],
    ['TRPM8', 'the transient receptor potential channel M8', 'transient receptor potential channel M8'],
    ['DPDPA', 'The Digital Personal Data Protection Act 2023', 'Digital Personal Data Protection Act 2023'],
    ['RPTD', 'the drug at the recommended Phase 2 dose', 'recommended Phase 2 dose'],
    ['ICH', 'the International Council for Harmonisation of Technical Requirements for Pharmaceuticals for Human Use', 'International Council for Harmonisation of Technical Requirements for Pharmaceuticals for Human Use'],
  ])('%s', (a, before, expected) => { expect(full(a, before)).toBe(expected) })

  it('words that do not spell it are never taken', () => {
    expect(full('SRI', 'Closure is measured each week')).toBeNull()
    expect(full('W3', 'the empty glass')).toBeNull()
    expect(full('AE', 'ends here. Next')).toBeNull()
  })

  it('is listed singular, and one explained in other words is not a problem', () => {
    const d = findDefinitions(['All adverse events (AEs) are graded. The dose is 5 mg twice daily (BID). The EMA (European Medicines Agency) agreed. W1 = weight. ¶ SOP ¶ Standard operating procedure ¶'])
    expect(Object.fromEntries(d.full)).toEqual({ AE: 'adverse event', EMA: 'European Medicines Agency', SOP: 'standard operating procedure', BID: 'twice daily' })
    expect(d.explained.has('BID')).toBe(true)
  })
})

it('a full form in brackets after the abbreviation keeps its last words', () => {
  const d = findDefinitions(['Run by CDRP (Centre de Développement et Recherche Pharmaceutique — CDRP Biotech). Listed on CTRI (Clinical Trials Registry – India). MMRM = mixed model for repeated measures analysis'])
  expect(Object.fromEntries(d.full)).toEqual({ CDRP: 'Centre de Développement et Recherche Pharmaceutique', CTRI: 'Clinical Trials Registry – India', MMRM: 'mixed model for repeated measures' })
})

describe('what is not an abbreviation', () => {
  it('placeholders, visit codes, guideline codes and emphasised words', () => {
    for (const a of ['XXXX', 'SXXXXX', 'C2D1', 'E2A', 'OR', 'SAS']) expect(notAbbreviation(a)).toBe(true)
    for (const a of ['BICR', 'MMRM', 'AE']) expect(notAbbreviation(a)).toBe(false)
  })

  it('a degree, a person’s initials, a state before its postcode, a rule’s number', () => {
    expect(notAbbreviationHere('DMRD', 'Dr. A. Example, MBBS, ', ', MD (Radiology)')).toBe(true)
    expect(notAbbreviationHere('EA', 'Eisenhauer ', ', et al. New criteria')).toBe(true)
    expect(notAbbreviationHere('IL', 'North Chicago, ', ' 60064')).toBe(true)
    expect(notAbbreviationHere('DAB', 'in accordance with Rule 122 ', ' of the Act')).toBe(true)
    expect(notAbbreviationHere('BICR', 'response is confirmed by ', ' at each visit')).toBe(false)
  })

  it('company and brand names, and a company’s initials', () => {
    const n = namesInCapitals(['made by ABCD Biotech India Pvt. Ltd.', 'the ZYNTRA® assay', 'sponsored by GlaxoSmithKline'])
    expect([...n]).toEqual(expect.arrayContaining(['ABCD', 'ZYNTRA', 'GSK']))
    expect(namesInCapitals(['BICR and MMRM at the site']).size).toBe(0)
  })

  it('redaction marks only where text was redacted and the mark has no clinical meaning', () => {
    expect(redactionMarks('Redactions (PPD, CCI) are kept').has('PPD')).toBe(true)
    expect(redactionMarks('PPD skin test for tuberculosis; text redacted').has('PPD')).toBe(false)
    expect(redactionMarks('PPD was measured').size).toBe(0)
  })
})

it('a real undefined abbreviation is still flagged, with its name', () => {
  const S = (id: string, html: string) => ({ id, number: id, title: 'Design', html })
  const r = finishDocument({
    sections: [S('1', '<p>Dr. A. Example, MBBS, DMRD, MD. Rule 122 DAB applies.</p>'), S('2', '<p>BICR confirms each response.</p>')],
    sources: [], referenceStyle: 'numbered', factSheet: null, builtByCode: [], options: { abbreviations: true },
  })
  expect([...r.flags]).toEqual([['2', ['undefined_acronym']]])
  expect(r.reasons.get('2')![0]).toContain('BICR')
})
