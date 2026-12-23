import { describe, expect, it } from 'vitest'
import { isReferenceListTitle, stripNumberedCitations } from './strip-citations.js'

describe('stripNumberedCitations', () => {
  it('removes single, list and range citations', () => {
    expect(stripNumberedCitations('<p>Safe [1]. Also safe [1, 4] and [2–4][5].</p>')).toBe('<p>Safe. Also safe.</p>')
  })
  it('leaves attributes and non-citation brackets alone', () => {
    const html = '<p><a href="https://x.org/a[1]">link</a> [TBD: dose] [Section 2]</p>'
    expect(stripNumberedCitations(html)).toBe(html)
  })
  it('takes a chained run out whole, leaving no stray "and"', () => {
    expect(stripNumberedCitations('<p>shown here [2, 3] and [4–6].</p>')).toBe('<p>shown here.</p>')
    expect(stripNumberedCitations('<p>one [1] and two</p>')).toBe('<p>one and two</p>')
  })
  it('does not rewrite spacing inside attributes', () => {
    const html = '<p style="margin: 1px ;x">Dose 5 mg [3] .</p>'
    expect(stripNumberedCitations(html)).toBe('<p style="margin: 1px ;x">Dose 5 mg.</p>')
  })
  it('recognises the References section by its title', () => {
    expect(isReferenceListTitle('References')).toBe(true)
    expect(isReferenceListTitle(' List of References ')).toBe(true)
    expect(isReferenceListTitle('Reference Standards')).toBe(false)
  })
  it('passes null through', () => { expect(stripNumberedCitations(null)).toBeNull() })
})
