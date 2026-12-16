// Opening a reference at the place it cites in a Word source (web: screens/clinical-writing/sourceTarget.ts).
// The viewer shows a Word file as mammoth's HTML; the reference's "Section / table" (or its quoted text) picks the
// block to open at and highlight.

import { describe, expect, it } from 'vitest'
import { findTarget, markReferenceTarget, TARGET_ID } from '../../../../../web/src/screens/clinical-writing/sourceTarget.js'

// What the API serves for a .docx (source-routes.ts docxToHtml), trimmed.
const DOC = '<!doctype html><meta charset="utf-8"><style>body{}</style>'
  + '<h1>1 Introduction</h1><p>The study tests a balm. See Table 3 for visits.</p>'
  + '<h2>9.3 Sample size</h2><p>Forty participants.</p>'
  + '<h2>9.4 Statistical analysis</h2><p>Means are compared with a t-test.</p>'
  + '<h2>9.40 Not this one</h2>'
  + '<p><strong>Table 31</strong> Laboratory tests</p><table><tr><td><p>Haematology</p></td></tr></table>'
  + '<p><strong>Table 3</strong> Schedule of Assessments</p>'
  + '<table><tr><td><p>Procedure</p></td><td><p>Visit 1</p></td></tr><tr><td><p>Thermography</p></td><td><p>X</p></td></tr></table>'
  + '<h2>Inclusion &amp; exclusion criteria</h2><ul><li><p>Aged 18–65 with knee pain &lt; 6 months</p></li></ul>'

const text = (ref: Parameters<typeof findTarget>[1]) => findTarget(DOC, ref)?.text ?? null

describe('findTarget — where a reference opens in a Word source', () => {
  it('a table: its caption, not an earlier sentence that mentions it, and not Table 31', () => {
    expect(text({ locator: 'Table 3' })).toBe('table 3 schedule of assessments')
  })

  it('a section number: the heading so numbered, not 9.40', () => {
    expect(text({ locator: '§9.4' })).toBe('9.4 statistical analysis')
    expect(text({ locator: 'Section 9.3' })).toBe('9.3 sample size')
  })

  it('both: the table first', () => {
    expect(text({ locator: '§9.4 Table 3' })).toBe('table 3 schedule of assessments')
  })

  it('a number Word numbered automatically (not in the HTML): the heading words instead', () => {
    expect(text({ locator: '§5.1 Inclusion & exclusion criteria' })).toBe('inclusion & exclusion criteria')
  })

  it('words alone, in any case', () => {
    expect(text({ locator: 'schedule of assessments' })).toBe('table 3 schedule of assessments')
  })

  it('no section / table: the quoted text, in the smallest block that holds it', () => {
    expect(text({ quote: 'knee pain < 6 months' })).toBe('aged 18-65 with knee pain < 6 months')
  })

  it('a reference entry whose italics, spacing or punctuation differ from the source, or that runs on past the block', () => {
    const list = '<p>Ammer K. Low activity of the lower leg in a painful ankle. <em>Thermol</em>. Osterr. 5; 103–7.</p><p>Harrison, Chapter 16.</p>'
    const quote = 'Ammer K. Low activity of the lower leg in a painful ankle.  *Thermol. Osterr.* 5; 103–7. Harrison , Chapter 16.'
    expect(findTarget(list, { quote })?.text).toMatch(/^ammer k\./)
  })

  it('an inserted citation "[file, p. 3]" is not searched for, and nothing found is null', () => {
    expect(text({ quote: '[03_Background.docx, p. 3]' })).toBeNull()
    expect(text({ locator: 'Table 9' })).toBeNull()
    expect(text({})).toBeNull()
  })
})

describe('markReferenceTarget', () => {
  it('marks the block with the target id and adds the highlight after the doctype', () => {
    const { html, found } = markReferenceTarget(DOC, { locator: 'Table 3' })
    expect(found).toBe(true)
    expect(html).toContain(`<p id="${TARGET_ID}"><strong>Table 3</strong> Schedule of Assessments</p>`)
    expect(html.startsWith('<!doctype html><style>#cw-ref-target')).toBe(true)
    expect(html.match(new RegExp(`id="${TARGET_ID}"`, 'g'))).toHaveLength(1)
  })

  it('a heading that already has an id keeps one id: ours', () => {
    const { html } = markReferenceTarget('<h2 id="_Toc1" class="x">9.4 Statistical analysis</h2>', { locator: '9.4' })
    expect(html).toContain(`<h2 id="${TARGET_ID}" class="x">`)
    expect(html).not.toContain('_Toc1')
  })

  it('leaves the file untouched when nothing matches', () => {
    expect(markReferenceTarget(DOC, { locator: 'Table 9' })).toEqual({ html: DOC, found: false })
  })
})
