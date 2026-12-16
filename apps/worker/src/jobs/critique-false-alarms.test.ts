// The AI check's false alarms (2026-12-16): what it is told not to flag, and the flags code refuses.
import { describe, expect, it } from 'vitest'
import { draftingDateLine, isOwnVersionDate, notAProblemRules, quoteIsInSection } from './draft-rules.js'

const now = new Date('2026-12-16T05:00:00Z')

describe('the AI check', () => {
  it('is told the date the drafter was told', () => {
    const line = draftingDateLine(now, 'Asia/Kolkata')
    expect(notAProblemRules(line)).toContain("Today's date is 16 December 2026")
  })

  it('a flag about the version and drafting date alone is refused; any other date is not', () => {
    const own = (q: string) => isOwnVersionDate(q, now, 'UTC')
    expect(own('Version 0.1, 16 December 2026')).toBe(true)
    expect(own('Version / date | Version 0.1, 14 December 2026')).toBe(true)
    expect(own('Version 0.1, 16 December 2025')).toBe(false)
    expect(own('Ethics approval was granted on 16 December 2026')).toBe(false)
    expect(own('16 December 2026')).toBe(false)
    expect(own('Protocol version 2.0 approved by the sponsor 16 December 2026')).toBe(false)
  })

  it('a quote the section does not have is refused; a loosely copied one is kept', () => {
    const html = '<p>An unblinding log is kept at the site [REF: source | 1] with dose &ge;5 mg and <b>15 subjects</b>.</p>'
    expect(quoteIsInSection('', html)).toBe(true)
    expect(quoteIsInSection('An unblinding log is kept at the site with dose ≥5 mg', html)).toBe(true)
    expect(quoteIsInSection('15 subjects', html)).toBe(true)
    expect(quoteIsInSection('Vital signs are measured at Visit 1 only', html)).toBe(false)
  })
})
