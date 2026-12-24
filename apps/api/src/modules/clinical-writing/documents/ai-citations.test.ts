import { describe, expect, it } from 'vitest'
import { citedNumbers, countNumberedCitations, isReferenceList, numberedSources, referenceEntries } from './ai-citations.js'

const section = (sectionId: string, sectionTitle: string, contentHtml: string) => ({ sectionId, sectionTitle, contentHtml })
const sources = [
  { uploadId: 'ib', names: ['Investigators_Brochure_Extract', 'Investigators_Brochure_Extract.pdf'] },
  { uploadId: 'sap', names: [null, 'Statistical_Design_Input.pdf'] },
  { uploadId: 'unused', names: ['Safety_and_Risk_Input'] },
]
const refs = section('s12', 'References', '<ol><li>Statistical_Design_Input</li><li>Smith J. A published trial. 2021.</li><li><p>Investigators_Brochure_Extract</p></li></ol>')

describe('countNumberedCitations', () => {
  it('counts each section’s [n] citations against the source named by entry n', () => {
    const out = countNumberedCitations([
      section('s1', 'Summary', '<p>Dose [3]. Size [1]. Again [3].</p>'),
      section('s2', 'Design', '<p>Both [1, 3].</p>'),
      refs,
    ], sources)
    expect(Object.fromEntries(out.get('ib')!)).toEqual({ s1: 2, s2: 1 })
    expect(Object.fromEntries(out.get('sap')!)).toEqual({ s1: 1, s2: 1 })
    expect(out.has('unused')).toBe(false)
  })

  it('ignores published works, unknown numbers, TBD markers and the reference list itself', () => {
    const out = countNumberedCitations([
      section('s1', 'Summary', '<p>[2] [9] [TBD: reference 1] [1.2]</p>'),
      refs,
    ], sources)
    expect(out.size).toBe(0)
  })

  it('counts nothing without a numbered References list', () => {
    const body = section('s1', 'Summary', '<p>[1]</p>')
    expect(countNumberedCitations([body], sources).size).toBe(0)
    expect(countNumberedCitations([body, section('s12', 'References', '<ul><li>Statistical_Design_Input</li></ul>')], sources).size).toBe(0)
  })
})

// Every document type's References section works the same way: a Protocol calls it "References", a CSR (ICH E3)
// "Reference List". Web: referenceEntries.test.ts has the same table.
describe('the References section, by any of its names', () => {
  it.each([
    'References', 'List of References', 'Reference List', 'References List', 'Bibliography', 'Literature cited', 'Works Cited', '15 Reference List', '§15 References',
  ])('%s', title => { expect(isReferenceList(title)).toBe(true) })

  it.each(['Reference Standards', 'Reference Product', 'Introduction', 'Cross-references', 'Civil references', 'Reference'])('%s is not', title => {
    expect(isReferenceList(title)).toBe(false)
  })

  it('a CSR "Reference List" numbers its sources and counts the citations to them', () => {
    const sections = [
      { sectionId: 's7', sectionTitle: 'Introduction', contentHtml: '<p>Single-centre study.[1] Shown here [2].</p>' },
      { sectionId: 's15', sectionTitle: 'Reference List', contentHtml: '<ol><li>Study Brief</li><li>Protocol 204663</li></ol>' },
    ]
    const sources = [{ uploadId: 'u1', names: ['Study Brief.pdf'] }, { uploadId: 'u2', names: ['Protocol 204663'] }]
    expect(referenceEntries(sections)).toEqual(['Study Brief', 'Protocol 204663'])
    expect([...numberedSources(referenceEntries(sections), sources)]).toEqual([[1, 'u1'], [2, 'u2']])
    expect(citedNumbers(sections[0]!.contentHtml)).toEqual([1, 2])
    expect(countNumberedCitations(sections, sources).get('u1')?.get('s7')).toBe(1)
    expect(countNumberedCitations(sections, sources).get('u2')?.get('s7')).toBe(1)
  })
})
