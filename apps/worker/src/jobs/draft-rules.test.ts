import { describe, expect, it } from 'vitest'
import { draftingDateLine, TBD_RULES } from './draft-rules.js'

describe('draftingDateLine', () => {
  it('gives the date in India, where it can already be the next day', () => {
    expect(draftingDateLine(new Date('2026-12-09T21:34:00Z'))).toContain("Today's date is 10 December 2026.")
  })
})

describe('TBD_RULES', () => {
  it('keeps a TBD for what the sources do not say', () => {
    expect(TBD_RULES).toContain('When the sources simply do not say, it is not "Not applicable"')
  })
})
