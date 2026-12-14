// An AI draft that stopped at its length limit (cut-off.ts): found from its HTML, closed and marked where it stops.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CUT_OFF_MARKER, closeCutOff, isCutOffHtml, wasCutOff } from './cut-off.js'

describe('isCutOffHtml', () => {
  it('finds the four ways the M16-289 sections stopped', () => {
    for (const html of [
      '<p>Visits.</p><table><tbody><tr><td>Hematology [8]</td><td>X</td><td>X (Day 1)',   // in a table row
      '<p>Text.</p>\n\n<hr/>\n\n<h2>Appendix M — DLL',                                       // in a heading
      '<p>Biomarkers such as achaete-scute homolog 1 (ASCL1), or neuronal differentiation 1 (NEU',  // mid-sentence
      '<ul><li>LDH level at Screening. [REF: source |',                                       // in a list
      '<p>Text.</p><p class="no',                                                             // in a tag
    ]) expect(isCutOffHtml(html)).toBe(true)
  })

  it('leaves finished HTML alone, end tags HTML lets a writer leave out included', () => {
    for (const html of [
      '<p>Visits.</p><table><tr><td>1</td></tr></table>', '<h2>Appendix A</h2><p>Text.</p>\n',
      '<ul><li>One<li>Two</ul>', '<p>One<p>Two</p>', '<p>a<br>b</p><hr/>', 'Plain text with no tags', '', null,
    ]) expect(isCutOffHtml(html)).toBe(false)
  })
})

describe('closeCutOff', () => {
  it('drops a tag cut in half, closes what is open and marks where the text stops', () => {
    const closed = closeCutOff('<p>Visits.</p><table><tbody><tr><td><strong>Hematology</strong></td><td>X <a href="https://ex')
    expect(closed).toBe(`<p>Visits.</p><table><tbody><tr><td><strong>Hematology</strong></td><td>X </td></tr></tbody></table><p>${CUT_OFF_MARKER}</p>`)
    expect(isCutOffHtml(closed)).toBe(false)
    expect(wasCutOff(closed)).toBe(true)
    // An answer that reached the limit at the end of a paragraph is still marked.
    expect(closeCutOff('<p>Done.</p>')).toBe(`<p>Done.</p><p>${CUT_OFF_MARKER}</p>`)
  })

  it('drops a [REF: ...] marker cut in half, so the notice is not read as its citation (GSK 204663 §7)', () => {
    const closed = closeCutOff('<p>No DMC is constituted. [REF: 3] Stopping rules do not apply. [REF: ')
    expect(closed).toBe(`<p>No DMC is constituted. [REF: 3] Stopping rules do not apply.</p><p>${CUT_OFF_MARKER}</p>`)
    expect(closeCutOff('<p>Humidity [REF: CSR §9.')).toBe(`<p>Humidity</p><p>${CUT_OFF_MARKER}</p>`)
    // Finished markers stay.
    expect(closeCutOff('<p>Done. [REF: 2]')).toBe(`<p>Done. [REF: 2]</p><p>${CUT_OFF_MARKER}</p>`)
  })

  it('writes a marker the placeholder checks count as a [TBD]', () => {
    expect(CUT_OFF_MARKER).toMatch(/^\[TBD: [^\]]+\]$/)
    expect(wasCutOff('<p>Finished.</p>')).toBe(false)
  })
})

describe('the copies', () => {
  it('is the same code in the API and the worker', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(read('./cut-off.ts')).toBe(read('../../../../../worker/src/jobs/cut-off.ts'))
  })
})
