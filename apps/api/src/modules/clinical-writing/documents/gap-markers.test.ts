// One rule for what is still a gap (gap-markers.ts), used by the TBD tab, the section status, the checklist and the
// signing check: what blocks signing is always listed.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { scanDocumentForTbds, placeholderPattern } from '../../../../../web/src/screens/clinical-writing/tbd-scanner.js'
import { countMissingItems, extractMissingItems } from '../../../../../worker/src/jobs/missing-items.js'
import { evaluateContentNoPlaceholders } from '../checklist/autocheck/content-strategies.js'
import { sectionPlaceholderCount } from '../ich-e3/catalog.js'
import { checkSignableContent } from '../signatures/content-gate.js'
import { htmlToBlocks } from './final-pdf-html.js'
import { gapMarkers, markSignatureCells } from './gap-markers.js'
import { fillSignatureBlock } from './signature-block.js'

const GAPS = [
  '[TBD]', '[TBD: dose]', '[tbd : dose]', '[TBD:&nbsp;dose]', '[TBD: ]', '[TBD - dose]', '[<strong>TBD</strong>: dose]', '[TBC: dose]', '[X]', '[XX]', '[REF]', '[INSERT TABLE]', '[PLACEHOLDER]',
  '[Information Required]', '[Information Required: visit window]', '[Information&nbsp;required: visit window]', '[Reference Verification Required]',
  '[Conflict: source 1 says 1 week, source 2 says 3 weeks]', '[Redacted in source: fax number — request from sponsor]', '[Pending]',
]
const NOT_GAPS = ['[1]', '[1, 3]', '[2–4]', '[REF: source | 1]', '[XREF: 8.3]', '[As applicable]', '[Conflict of interest]', '[pending approval of the committee]', '[xenograft]', 'TBD']

const section = (contentHtml: string) => ({ id: 's1', number: '1', title: 'T', contentHtml }) as never
const signing = (contentHtml: string) => checkSignableContent({ documentType: 'protocol', sections: [{ sectionId: 's1', sectionNumber: '1', sectionTitle: 'T', contentHtml }] })

describe('gap markers', () => {
  it('the three copies are the same', () => {
    const read = (p: string) => readFileSync(new URL(`../../../../../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    const api = read('api/src/modules/clinical-writing/documents/gap-markers.ts')
    expect(read('worker/src/jobs/gap-markers.ts')).toBe(api)
    expect(read('web/src/screens/clinical-writing/gap-markers.ts')).toBe(api)
  })

  it('every gap is listed, counted, and holds back signing and the checklist', () => {
    for (const gap of GAPS) {
      const html = `<p>Text ${gap} text</p>`
      const groups = scanDocumentForTbds([section(html)])
      expect([gap, groups.length, groups[0]?.totalCount, sectionPlaceholderCount(html), countMissingItems(html), signing(html).ok]).toEqual([gap, 1, 1, 1, 1, false])
      expect(evaluateContentNoPlaceholders([], [{ sectionId: 's1', sectionNumber: '1', contentHtml: html, wordCount: 1 }]).kind).toBe('pending')
    }
  })

  it('a row can be replaced: its placeholder matches exactly what it counts', () => {
    for (const gap of GAPS) {
      const html = `<p>${gap}</p><p>${gap}</p>`
      const group = scanDocumentForTbds([section(html)])[0]!
      expect([gap, html.match(placeholderPattern(group.placeholder))?.length]).toEqual([gap, group.totalCount])
    }
  })

  it('citations and other bracketed text are not gaps', () => {
    for (const text of NOT_GAPS) {
      const html = `<p>${text}</p>`
      expect([text, gapMarkers(html).length, scanDocumentForTbds([section(html)]).length, signing(html).ok]).toEqual([text, 0, 0, true])
    }
  })

  it('"[Pending]" where people sign is filled by signing, so it is not a gap; anywhere else it is', () => {
    const table = '<table><tr><th>Function / signatory</th><th>Name / title</th><th>Signature / date</th></tr><tr><td>Approver</td><td>A B</td><td>[Pending]</td></tr></table>'
    expect(gapMarkers(table)).toEqual([])
    expect(gapMarkers(`${table}<p>Ethics approval: [Pending]</p>`).map(m => m.text)).toEqual(['[Pending]'])
    expect(gapMarkers(table.replace('A B', '[TBD: name]'))).toEqual([])
  })

  const sigTable = (heads: string[], ...rows: string[][]) =>
    `<table><thead><tr>${heads.map(h => `<th><p>${h}</p></th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td><p>${c}</p></td>`).join('')}</tr>`).join('')}</tbody></table>`
  const cellsOf = (html: string) => [...html.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(m => m[1]!.replace(/<[^>]*>/g, ''))

  it('signature and date cells say "SIGN" and an unknown name "Name and title": never a TBD, even where a saved document still has one', () => {
    const three = sigTable(['Function / signatory', 'Name / title', 'Signature / date'], ['Approver', '[TBD: name]', '[TBD: signature and date]'], ['QA', 'A B', '[TBD: signature] / [TBD: date]'])
    expect(gapMarkers(three)).toEqual([])
    expect(cellsOf(markSignatureCells(three))).toEqual(['Approver', 'Name and title', 'SIGN', 'QA', 'A B', 'SIGN'])
    const four = sigTable(['Role', 'Name (Print)', 'Signature', 'Date'], ['Approver', 'A B', '[TBD: signature]', '[TBD: approval date]'], ['QA', 'C D', 'Wet ink', '[TBD: date]'])
    expect(cellsOf(markSignatureCells(four))).toEqual(['Approver', 'A B', 'SIGN', 'SIGN', 'QA', 'C D', 'Wet ink', '[TBD: date]'])
    expect(signing(markSignatureCells(three)).ok).toBe(true)
    // A row signed by hand is not filled by signing: what it misses is still a gap. So is part of a name.
    const kept = sigTable(['Role', 'Name', 'Signature'], ['QA', '[TBD: name]', 'Wet ink'], ['PI', 'Dr A, [TBD: title]', 'SIGN'])
    expect(markSignatureCells(kept)).toBe(kept)
    expect(gapMarkers(kept).map(m => m.text)).toEqual(['[TBD: name]', '[TBD: title]'])
    expect(markSignatureCells(markSignatureCells(four))).toBe(markSignatureCells(four))
  })

  it('a title row above the headings (what the editor makes of a table title) changes nothing', () => {
    const body = '<tr><th><p>Function / Signatory</p></th><th><p>Name / Title</p></th><th><p>Signature / Date</p></th></tr><tr><td><p>QA</p></td><td><p>[TBD: name]</p></td><td><p>[TBD: signature and date]</p></td></tr></tbody></table>'
    for (const title of ['<tr><td><p></p></td><td><p></p></td><td><p><strong>Approval Signatories</strong></p></td></tr>', '<tr><td colspan="3"><p>Approval Signatories</p></td></tr>']) {
      const html = `<table><colgroup><col></colgroup><tbody>${title}${body}`
      expect(gapMarkers(html)).toEqual([])
      expect(cellsOf(markSignatureCells(html)).slice(-3)).toEqual(['QA', 'Name and title', 'SIGN'])
      const r = fillSignatureBlock(htmlToBlocks(html), [{ role: 'Approver', name: 'Sam Lee', signature: 'SIG-1' }])!
      const t = r.blocks[r.index]!
      const rows = t.kind === 'table' ? t.rows.map(x => x.map(c => c.text)) : []
      expect(rows[0]!.filter(Boolean)).toEqual(['Approval Signatories'])
      expect(rows.slice(1)).toEqual([['Function / Signatory', 'Name / Title', 'Signature / Date'], ['Approver', 'Sam Lee', 'SIG-1']])
    }
  })

  it('a table signing cannot fill keeps its TBDs, so nothing is hidden', () => {
    for (const html of [
      sigTable(['Participant name', 'Signature'], ['A B', '[TBD: signature]']),
      sigTable(['Version', 'Date', 'Summary'], ['0.1', '[TBD: date]', 'First']),
      '<p>Signature: [TBD: signature]</p>',
    ]) {
      expect(markSignatureCells(html)).toBe(html)
      expect(gapMarkers(html)).toHaveLength(1)
    }
  })

  it('a row shows what is asked, or the marker\'s own words', () => {
    const messages = (html: string) => scanDocumentForTbds([section(html)]).map(g => g.message)
    expect(messages('<p>[TBD: dose]</p>')).toEqual(['dose'])
    expect(messages('<p>[TBD]</p>')).toEqual([''])
    expect(messages('<p>[Conflict: A vs B]</p>')).toEqual(['Conflict: A vs B'])
    expect(extractMissingItems('<p>[TBD: dose] [Information Required: visit window]</p>')).toEqual(['dose', 'Information Required: visit window'])
  })
})
