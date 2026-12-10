import { describe, expect, it } from 'vitest'
import { cleanTbdPlaceholders, draftingDateLine, TBD_RULES } from './draft-rules.js'

describe('draftingDateLine', () => {
  it('gives the date in India, where it can already be the next day', () => {
    expect(draftingDateLine(new Date('2026-12-09T21:34:00Z'))).toContain("Today's date is 10 December 2026.")
  })
})

describe('TBD_RULES', () => {
  it('keeps a TBD for what the sources do not say', () => {
    expect(TBD_RULES).toContain('When the sources simply do not say, it is not "Not applicable"')
  })

  it('tells the model to use em-dash in schedule-table cells for activities not at that visit', () => {
    expect(TBD_RULES).toContain('schedule, grid, or activity table')
    expect(TBD_RULES).toContain('must be an em-dash "—"')
  })
})

describe('cleanTbdPlaceholders', () => {
  it('replaces a bare [TBD: confirm] inside a <td> with an em-dash', () => {
    const before = '<tr><td>Physical exam</td><td>X</td><td>[TBD: confirm]</td></tr>'
    const after  = '<tr><td>Physical exam</td><td>X</td><td>—</td></tr>'
    expect(cleanTbdPlaceholders(before)).toBe(after)
  })

  it('replaces [TBD: confirm whether required] variants inside <td>', () => {
    const before = '<td>[TBD: confirm whether required]</td>'
    expect(cleanTbdPlaceholders(before)).toBe('<td>—</td>')
  })

  it('leaves a substantive TBD alone (long content past the confirm prefix)', () => {
    const before = '<p>[TBD: confirm whether a formal central adjudication of IRT images is required for the primary endpoint analysis]</p>'
    expect(cleanTbdPlaceholders(before)).toBe(before)
  })

  it('does not touch TBDs outside table cells (paragraph TBDs are legitimate real-gap asks)', () => {
    const before = '<p>Sponsor to provide [TBD: confirm] protocol version date.</p>'
    expect(cleanTbdPlaceholders(before)).toBe(before)
  })

  it('handles <td> with attributes + case-variant TBD confirms', () => {
    const before = '<td class="v2" colspan="1">[TBD: Confirm Whether Applicable]</td>'
    expect(cleanTbdPlaceholders(before)).toBe('<td class="v2" colspan="1">—</td>')
  })

  it('is idempotent', () => {
    const once  = cleanTbdPlaceholders('<td>[TBD: confirm]</td>')
    const twice = cleanTbdPlaceholders(once)
    expect(twice).toBe(once)
  })

  it('returns empty or non-string input unchanged', () => {
    expect(cleanTbdPlaceholders('')).toBe('')
    expect(cleanTbdPlaceholders(null as unknown as string)).toBe(null)
  })
})
