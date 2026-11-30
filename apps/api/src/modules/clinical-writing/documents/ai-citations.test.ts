import { describe, expect, it } from 'vitest'
import { countNumberedCitations } from './ai-citations.js'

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
