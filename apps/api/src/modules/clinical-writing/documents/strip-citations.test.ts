import { describe, expect, it } from 'vitest'
import { stripNumberedCitations } from './strip-citations.js'

describe('stripNumberedCitations', () => {
  it('removes single, list and range citations', () => {
    expect(stripNumberedCitations('<p>Safe [1]. Also safe [1, 4] and [2–4][5].</p>')).toBe('<p>Safe. Also safe and.</p>')
  })
  it('leaves attributes and non-citation brackets alone', () => {
    const html = '<p><a href="https://x.org/a[1]">link</a> [TBD: dose] [Section 2]</p>'
    expect(stripNumberedCitations(html)).toBe(html)
  })
  it('passes null through', () => { expect(stripNumberedCitations(null)).toBeNull() })
})
