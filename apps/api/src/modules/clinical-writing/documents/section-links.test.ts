// Cross-references between sections as links (2026-12-18): which "Section x.y" / "Table N" mentions open another section,
// in the editor (web sectionLinks.ts) and in the Final Document PDF (section-links.ts + final-pdf-renderer.ts).

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { findSectionLinks, type LinkItem } from './section-links.js'
import { renderFinalDocumentPdf, withSectionLinks, type FinalPdfInput } from './final-pdf-renderer.js'

const SECTIONS = [
  { id: 'a', number: '1', title: 'Protocol Summary' },
  { id: 'b', number: '1.1', title: 'Synopsis' },
  { id: 'c', number: '1.2', title: 'Schema' },
  { id: 'd', number: '1.3', title: 'Schedule of Activities' },
  { id: 'e', number: '10.4', title: 'Statistical Analyses' },
  { id: 'f', number: '§11', title: 'Ethics' },
]
const ITEMS: LinkItem[] = [
  { kind: 'table', number: '1', sectionId: 'd' },
  { kind: 'table', number: '2', sectionId: 'a' },
  { kind: 'figure', number: '1', sectionId: 'c' },
  { kind: 'table', number: '10.4-1', sectionId: 'e' },
]
/** Each link as [the text it covers, the section it opens]. */
const links = (text: string, from: string | null = 'a') =>
  findSectionLinks(text, SECTIONS, ITEMS, from).map(l => [text.slice(l.start, l.end), l.sectionId])

describe('findSectionLinks', () => {
  it('links "Section x.y" to that section, with the word', () => {
    expect(links('a synopsis table (see Section 1.1); a schema (see Section 1.2).')).toEqual([['Section 1.1', 'b'], ['Section 1.2', 'c']])
    expect(links('as set out in section 1.3.')).toEqual([['section 1.3', 'd']])
    expect(links('see §11 and Sect. 1.1')).toEqual([['§11', 'f'], ['Sect. 1.1', 'b']])
  })

  it('links each number of a list, the first with its word', () => {
    expect(links('Sections 1.1, 1.2 and 1.3 describe it')).toEqual([['Sections 1.1', 'b'], ['1.2', 'c'], ['1.3', 'd']])
    expect(links('Sections 1.1–1.3')).toEqual([['Sections 1.1', 'b'], ['1.3', 'd']])
  })

  it('a numbered heading inside a section opens that section', () => {
    expect(links('described in Section 10.4.3')).toEqual([['Section 10.4.3', 'e']])
  })

  it('leaves a section that does not exist, the section the text is in, and other documents alone', () => {
    expect(links('see Section 9.9 and Section 15')).toEqual([])
    expect(links('see Section 1 above')).toEqual([])                                     // the text is in Section 1
    expect(links('see Section 1.1 of the Investigator’s Brochure')).toEqual([])
    expect(links('per ICH E6 (R2) Section 1.3, and SmPC Section 1.2')).toEqual([])
    expect(links('see Section 1.1 of this protocol')).toEqual([['Section 1.1', 'b']])
    expect(links('a single topical application. 10 subjects')).toEqual([])
  })

  it('links "Table N" / "Figure N" to the section the table or figure is in, unless that is this one', () => {
    expect(links('the visits in Table 1 and the flow in Figure 1')).toEqual([['Table 1', 'd'], ['Figure 1', 'c']])
    expect(links('see Table 10.4-1')).toEqual([['Table 10.4-1', 'e']])
    expect(links('the endpoint in Table 1 of Section 1.3')).toEqual([['Table 1', 'd'], ['Section 1.3', 'd']])
    expect(links('the visits in table 1')).toEqual([['table 1', 'd']])
    expect(links('as shown in Table 2')).toEqual([])                                     // Table 2 is in this section
    expect(links('as shown in Table 2', 'b')).toEqual([['Table 2', 'a']])
    expect(links('Tables 1 and 2', 'b')).toEqual([['Tables 1', 'd'], ['2', 'a']])
    expect(links('Table 7 and Table 1 of the IB')).toEqual([])                           // no Table 7; another document
  })

  it('is the same code in the API and the web app', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(read('./section-links.ts')).toBe(read('../../../../../web/src/screens/clinical-writing/sectionLinks.ts'))
  })
})

describe('the Final Document PDF', () => {
  const S = [{ id: '0', number: '1', title: 'Summary' }, { id: '1', number: '2', title: 'Design' }]

  it('splits a paragraph so each reference jumps to its section, across bold and around web links', () => {
    const runs = withSectionLinks([{ text: 'See ' }, { text: 'Section 2', bold: true }, { text: ' or Section 2 at ' }, { text: 'Section 2', link: 'https://x.io' }], S, [], '0')
    expect(runs).toEqual([
      { text: 'See ' },
      { text: 'Section 2', bold: true, goTo: 'section-1', underline: true },
      { text: ' or ' },
      { text: 'Section 2', goTo: 'section-1', underline: true },
      { text: ' at ' },
      { text: 'Section 2', link: 'https://x.io' },
    ])
    expect(withSectionLinks([{ text: 'nothing here' }], S, [], '0')).toEqual([{ text: 'nothing here' }])
  })

  it('has a destination at each section heading and a jump for each cross-reference', async () => {
    const { pdf } = await renderFinalDocumentPdf({
      exportId: 'x', generatedAt: new Date('2026-12-18T00:00:00Z'), generatedBy: 'A', mode: 'draft',
      document: { id: 'D', title: 'T', version: 'v1', statusLabel: 'draft', signedAt: null },
      sections: [
        { number: '1', title: 'Summary', contentHtml: '<p>See <strong>Section 2</strong> and Table 1. Section 5 of the IB.</p>' },
        { number: '2', title: 'Design', contentHtml: '<p>Table 1: Visits</p><table><tr><td>a</td><td>b</td></tr></table><p>Back to Section 1.</p>' },
      ],
    } as unknown as FinalPdfInput)
    const raw = pdf.toString('latin1')
    expect(raw).toMatch(/\(section-0\) \[\d+ 0 R \/XYZ/)
    expect(raw).toMatch(/\(section-1\) \[\d+ 0 R \/XYZ/)
    expect(raw.match(/\/S \/GoTo\s*\/D \(section-1\)/g)?.length).toBe(2)               // "Section 2" and "Table 1"
    expect(raw.match(/\/S \/GoTo\s*\/D \(section-0\)/g)?.length).toBe(1)               // "Section 1"
  })
})
