import { describe, expect, it } from 'vitest'
import { stripNumberedCitations } from './stripCitations'

describe('stripNumberedCitations (Final Document screen)', () => {
  it('removes single, list and range citations, with the space before them', () => {
    expect(stripNumberedCitations('<p>Safe [1]. Also safe [1, 4] and [2–4][5].</p>')).toBe('<p>Safe. Also safe.</p>')
  })
  it('removes a citation stuck to the full stop, as in a table cell or a sentence end', () => {
    expect(stripNumberedCitations('<td>Technique[1]</td><p>in India.[1] The study</p>')).toBe('<td>Technique</td><p>in India. The study</p>')
  })
  it('takes a chained run out whole, leaving no stray "and"', () => {
    expect(stripNumberedCitations('<p>shown here [2, 3] and [4–6].</p>')).toBe('<p>shown here.</p>')
    expect(stripNumberedCitations('<p>one [1] and two</p>')).toBe('<p>one and two</p>')
  })
  it('leaves attributes, links and non-citation brackets alone', () => {
    const html = '<p style="margin: 1px ;x"><a href="https://x.org/a[1]">link</a> [TBD: dose] [Section 2] [12 weeks]</p>'
    expect(stripNumberedCitations(html)).toBe(html)
  })
  it('keeps the section as it is when there is nothing to strip', () => {
    expect(stripNumberedCitations('')).toBe('')
    expect(stripNumberedCitations('<p>Plain text.</p>')).toBe('<p>Plain text.</p>')
  })
})
