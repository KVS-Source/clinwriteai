import { describe, expect, it } from 'vitest'
import {
  cleanFuturisticDates,
  cleanRedactionMarkers,
  cleanTbdPlaceholders,
  cleanTemplateNotApplicable,
  DATE_RULES,
  detectMarketedProduct,
  detectSingleApplicationStudy,
  draftingDateLine,
  NOT_APPLICABLE_RULES,
  studyMaxYearFromSources,
  TBD_RULES,
} from './draft-rules.js'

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

describe('DATE_RULES', () => {
  it('names today-only exception and demands source-cited study-event dates', () => {
    expect(DATE_RULES).toContain("The ONLY date that may be today's date is the document's own drafting date")
    expect(DATE_RULES).toContain('MUST come verbatim from an attached source')
    expect(DATE_RULES).toContain('A date in the future (after today) for a historical study event is always wrong')
  })
})

describe('NOT_APPLICABLE_RULES', () => {
  it('spells out marketed-product and single-application exemptions', () => {
    expect(NOT_APPLICABLE_RULES).toContain('marketed product')
    expect(NOT_APPLICABLE_RULES).toContain("Investigator's Brochure")
    expect(NOT_APPLICABLE_RULES).toContain('Independent Data Monitoring Committee')
    expect(NOT_APPLICABLE_RULES).toContain('Never use "Not applicable" to avoid a legitimate [TBD]')
  })
})

describe('cleanFuturisticDates', () => {
  it('replaces a future-year study event with [TBD: date]', () => {
    const html = '<p>The IEC approved the protocol on 15 April 2026.</p>'
    const out = cleanFuturisticDates(html, { studyMaxYear: 2015, nowYear: 2026 })
    expect(out).toBe('<p>The IEC approved the protocol on 15 April [TBD: date].</p>')
  })

  it('leaves a source-year date alone when within the window', () => {
    const html = '<p>The IEC approved the protocol on 15 April 2015.</p>'
    const out = cleanFuturisticDates(html, { studyMaxYear: 2015, nowYear: 2026 })
    expect(out).toBe(html)
  })

  it("keeps today's date when it follows a drafting-date context phrase", () => {
    const html = '<p>Version 0.1 dated 14 December 2026</p>'
    const out = cleanFuturisticDates(html, { studyMaxYear: 2015, nowYear: 2026 })
    expect(out).toContain('2026')
    expect(out).not.toContain('[TBD: date]')
  })

  it("falls back to 'strictly before this year' when studyMaxYear is not given", () => {
    const html = '<p>Database lock on 05 Jan 2026 and completion 01 Dec 2027</p>'
    const out = cleanFuturisticDates(html, { nowYear: 2026 })
    // 2026 is current-year → replaced; 2027 is future → replaced; both become [TBD: date]
    expect(out).toContain('[TBD: date]')
    expect(out).not.toContain('2026')
    expect(out).not.toContain('2027')
  })

  it('is idempotent', () => {
    const html = '<p>IEC approved on 15 April 2026.</p>'
    const once  = cleanFuturisticDates(html, { studyMaxYear: 2015, nowYear: 2026 })
    const twice = cleanFuturisticDates(once,  { studyMaxYear: 2015, nowYear: 2026 })
    expect(twice).toBe(once)
  })

  it('handles non-string / empty input', () => {
    expect(cleanFuturisticDates('')).toBe('')
    expect(cleanFuturisticDates(null as unknown as string)).toBe(null)
  })
})

describe('cleanTemplateNotApplicable', () => {
  const html = '<p>See the [TBD: Investigator\'s Brochure version].</p><p>PK samples: [TBD: pharmacokinetic sampling schedule]</p><p>Monitoring: [TBD: IDMC meeting frequency].</p>'

  it('rewrites marketed-product patterns only when isMarketedProduct=true', () => {
    const neither = cleanTemplateNotApplicable(html, {})
    expect(neither).toBe(html)
    const marketed = cleanTemplateNotApplicable(html, { isMarketedProduct: true })
    expect(marketed).toContain('Not applicable — marketed product (use SmPC)')
    expect(marketed).toContain('[TBD: pharmacokinetic sampling schedule]') // not touched without single-app flag
  })

  it('rewrites single-application patterns only when isSingleApplicationStudy=true', () => {
    const single = cleanTemplateNotApplicable(html, { isSingleApplicationStudy: true })
    expect(single).toContain('Not applicable — short single-application study, no IDMC needed')
    expect(single).toContain('Not applicable — topical single-application, no systemic PK sampling')
    expect(single).toContain("[TBD: Investigator's Brochure version]") // not touched without marketed flag
  })

  it('applies both when both hints are true', () => {
    const both = cleanTemplateNotApplicable(html, { isMarketedProduct: true, isSingleApplicationStudy: true })
    expect(both).toContain('Not applicable — marketed product')
    expect(both).toContain('Not applicable — short single-application study')
    expect(both).toContain('Not applicable — topical single-application')
    expect(both).not.toContain('[TBD:')
  })

  it('is idempotent', () => {
    const once  = cleanTemplateNotApplicable(html, { isMarketedProduct: true, isSingleApplicationStudy: true })
    const twice = cleanTemplateNotApplicable(once,  { isMarketedProduct: true, isSingleApplicationStudy: true })
    expect(twice).toBe(once)
  })
})

describe('cleanRedactionMarkers', () => {
  it('relabels PPD-marker TBDs as redacted-in-source', () => {
    const html = '<p>SAE fax: [TBD: SAE fax number (PPD)].</p>'
    expect(cleanRedactionMarkers(html)).toBe(
      '<p>SAE fax: [Redacted in source: SAE fax number (PPD) — request from sponsor].</p>'
    )
  })

  it('relabels CCI-marker TBDs', () => {
    const html = '<p>Protocol: [TBD: Protocol number — CCI].</p>'
    expect(cleanRedactionMarkers(html)).toContain('[Redacted in source: Protocol number — CCI — request from sponsor]')
  })

  it('relabels "Not provided in source materials" TBDs', () => {
    const html = '<p>[TBD: placebo composition — Not provided in source materials]</p>'
    expect(cleanRedactionMarkers(html)).toContain('[Redacted in source: placebo composition — Not provided in source materials — request from sponsor]')
  })

  it('leaves a non-redaction TBD alone', () => {
    const html = '<p>[TBD: statistician confirmation of imputation rule]</p>'
    expect(cleanRedactionMarkers(html)).toBe(html)
  })

  it('is idempotent', () => {
    const html = '<p>[TBD: email PPD]</p>'
    const once  = cleanRedactionMarkers(html)
    const twice = cleanRedactionMarkers(once)
    expect(twice).toBe(once)
  })
})

describe('studyMaxYearFromSources', () => {
  it('returns the largest year across all source texts', () => {
    expect(studyMaxYearFromSources(['dated 2015', 'completed 2015-06-09', 'published 2017'])).toBe(2017)
  })

  it('ignores years outside the 1900-2100 window', () => {
    expect(studyMaxYearFromSources(['v3.2.1 build 2099', 'page 3200 of 4500'])).toBe(2099)
  })

  it('returns null when no year is present', () => {
    expect(studyMaxYearFromSources(['no dates here', 'none either'])).toBeNull()
  })

  it('handles null / undefined source texts', () => {
    expect(studyMaxYearFromSources([null, undefined, '2015'])).toBe(2015)
  })
})

describe('detectMarketedProduct', () => {
  it('detects "marketed in India"', () => {
    expect(detectMarketedProduct(['IODEX balm has been marketed in India for more than five decades'])).toBe(true)
  })

  it('detects "post-marketing"', () => {
    expect(detectMarketedProduct(['post-marketing surveillance confirms safety'])).toBe(true)
  })

  it('returns false for an investigational-only source', () => {
    expect(detectMarketedProduct(['Phase 1 study of new molecular entity ABC-123, first-in-human'])).toBe(false)
  })

  it('handles nulls defensively', () => {
    expect(detectMarketedProduct([null, undefined])).toBe(false)
  })
})

describe('detectSingleApplicationStudy', () => {
  it('requires BOTH topical and claim-support phrases', () => {
    expect(detectSingleApplicationStudy(['single topical application of X'])).toBe(false)
    expect(detectSingleApplicationStudy(['claim-support study'])).toBe(false)
    expect(detectSingleApplicationStudy(['single topical application', 'claim-support study with no obligation'])).toBe(true)
  })

  it('accepts "no intent or obligation to submit" as the claim-support phrase', () => {
    expect(detectSingleApplicationStudy(['topical application on skin', 'no intent or obligation to submit it for regulatory authority review'])).toBe(true)
  })
})
