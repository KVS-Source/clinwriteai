import { describe, expect, it } from 'vitest'
import { moveTableFootnotesBelow } from './table-footnotes.js'

const table = (foot: string) => `<table><tbody><tr><td>Visit<sup>a</sup></td><td>X</td></tr></tbody>${foot}</table>`

describe('moveTableFootnotesBelow', () => {
  it('moves footer notes to paragraphs below the table', () => {
    const html = table('<tfoot><tr><td colspan="2"><p><strong>Footnotes</strong></p><p><sup>a</sup> Day 0.</p></td></tr></tfoot>')
    expect(moveTableFootnotesBelow(`${html}<p>After.</p>`)).toBe(
      `${table('')}\n<p><strong>Footnotes</strong></p><p><sup>a</sup> Day 0.</p><p>After.</p>`)
  })

  it('wraps a note that has no paragraph, one per footer row', () => {
    const html = table('<tfoot><tr><td colspan="2"><sup>a</sup> One.</td></tr><tr><td colspan="2"><sup>b</sup> Two.</td></tr></tfoot>')
    expect(moveTableFootnotesBelow(html)).toBe(`${table('')}\n<p><sup>a</sup> One.</p>\n<p><sup>b</sup> Two.</p>`)
  })

  it('keeps a footer that holds table data', () => {
    const html = table('<tfoot><tr><td>Total</td><td>12</td></tr></tfoot>')
    expect(moveTableFootnotesBelow(html)).toBe(html)
  })

  it('leaves a table without a footer, and a second run, unchanged', () => {
    expect(moveTableFootnotesBelow(table(''))).toBe(table(''))
    const once = moveTableFootnotesBelow(table('<tfoot><tr><td>Note.</td></tr></tfoot>'))
    expect(moveTableFootnotesBelow(once)).toBe(once)
  })
})
