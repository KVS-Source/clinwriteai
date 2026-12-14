// An AI draft that stopped at its length limit (worker cut-off.ts): found from its HTML, closed, and where it stops
// named for the AI Debug panel. The text is not marked. (The worker has no test runner of its own.)

import { describe, expect, it } from 'vitest'
import { closeCutOff, isCutOffHtml, whereCutOff } from '../../../../../worker/src/jobs/cut-off.js'

describe('isCutOffHtml', () => {
  it('finds the ways the M16-289 sections stopped', () => {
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
  it('drops a tag cut in half and closes what is open, adding no text', () => {
    const closed = closeCutOff('<p>Visits.</p><table><tbody><tr><td><strong>Hematology</strong></td><td>X <a href="https://ex')
    expect(closed).toBe('<p>Visits.</p><table><tbody><tr><td><strong>Hematology</strong></td><td>X </td></tr></tbody></table>')
    expect(isCutOffHtml(closed)).toBe(false)
    expect(closeCutOff('<p>Done.</p>')).toBe('<p>Done.</p>')
  })

  it('drops a citation the cut left open, so later steps do not read the rest as part of it (GSK §7, 2026-12-14)', () => {
    expect(closeCutOff('<h3>7.2.9 Safety Oversight</h3><p>No DMC has been constituted for this study. [REF: protocol |'))
      .toBe('<h3>7.2.9 Safety Oversight</h3><p>No DMC has been constituted for this study.</p>')
    expect(closeCutOff('<p>As stated [1] and [TBD: dose] the study')).toBe('<p>As stated [1] and [TBD: dose] the study</p>')
  })
})

describe('whereCutOff', () => {
  it('names the last sub-section and the last words', () => {
    const html = '<h2>7.1 Efficacy</h2><p>Text.</p><p>7.2.8 Laboratory Assessments</p><p>None.</p><h3>7.2.9 Safety Oversight</h3>'
      + '<p>No DMC or DSMB has been constituted for this study; such a body is not applicable given the exploratory, single-dose design.</p>'
    expect(whereCutOff(html, '7')).toEqual({ subsection: '7.2.9 Safety Oversight', lastWords: '…for this study; such a body is not applicable given the exploratory, single-dose design.' })
    // A numbered line counts when it is the section's own; a section without sub-sections has none.
    expect(whereCutOff('<p>7.2.8 Laboratory Assessments</p><p>Short text here.</p>', '7').subsection).toBe('7.2.8 Laboratory Assessments')
    expect(whereCutOff('<p>3.1 Something else</p><p>Short.</p>', '7')).toEqual({ subsection: null, lastWords: '3.1 Something else Short.' })
  })
})
