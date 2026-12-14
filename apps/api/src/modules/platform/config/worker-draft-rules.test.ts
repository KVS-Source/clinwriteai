// The drafting and checking rules for [TBD] markers (worker draft-rules.ts). Found on the GSK 204663 Protocol: the AI
// had the facts and still wrote TBDs, because the template's own marker and its "what to write" list read as a
// checklist, it denied a sample the schedule shows (urine pregnancy test), and the checking pass never asked
// whether a TBD was answerable. (The worker has no test runner of its own.)

import { describe, expect, it } from 'vitest'
import {
  ANSWERABLE_TBD_CHECK,
  cleanFuturisticDates,
  cleanRedactionMarkers,
  cleanTemplateNotApplicable,
  DATE_RULES,
  detectMarketedProduct,
  detectSingleApplicationStudy,
  NOT_APPLICABLE_RULES,
  reviewNotesBlock,
  studyMaxYearFromSources,
  TBD_RULES,
} from '../../../../../worker/src/jobs/draft-rules.js'

describe('TBD_RULES', () => {
  it('treats the template\'s own markers as [TBD] and never leaves them in the text', () => {
    expect(TBD_RULES).toContain('"[Information Required]"')
    expect(TBD_RULES).toContain('They mean the same as [TBD: ...]')
    expect(TBD_RULES).toContain('Never leave the template\'s own marker in the text.')
  })

  it('reads the template\'s list of topics as what to cover, not as a checklist of markers', () => {
    expect(TBD_RULES).toContain('It is not a checklist of markers')
    expect(TBD_RULES).toContain('never for a topic the sources answer in other words')
  })

  it('checks the schedule and visit descriptions before saying the study has none of something', () => {
    expect(TBD_RULES).toContain('check the schedule of assessments and the visit descriptions')
    expect(TBD_RULES).toContain('must be described here, never denied')
  })

  it('writes an item the study never defined as a fact, not a [TBD] (GSK 204663 severity scale, humidity)', () => {
    expect(TBD_RULES).toContain('the study itself did not define or specify an item')
    expect(TBD_RULES).toContain('Never turn it into a [TBD] asking for the missing value')
    // A plain "Not provided" in a source still means a missing fact.
    expect(TBD_RULES).toContain('A source that says only "Not provided" or "not stated" is different')
    expect(ANSWERABLE_TBD_CHECK).toContain('a value the source says the study never defined')
  })

  it('keeps the earlier rules', () => {
    expect(TBD_RULES).toContain('When the sources simply do not say, it is not "Not applicable"')
    expect(TBD_RULES).toContain('Never use a marker to ask for confirmation')
  })
})

describe('ANSWERABLE_TBD_CHECK', () => {
  it('flags a TBD or a "none" that an evidence source answers, naming the source, but not a fact-sheet TBD', () => {
    expect(ANSWERABLE_TBD_CHECK).toContain('an attached EVIDENCE source does give the answer')
    expect(ANSWERABLE_TBD_CHECK).toContain('a statement that the study has none of something')
    expect(ANSWERABLE_TBD_CHECK).toContain('name the source and what it says')
    expect(ANSWERABLE_TBD_CHECK).toContain('Do not flag a fact the STUDY FACT SHEET lists as [TBD]')
  })
})

describe('reviewNotesBlock', () => {
  it('lists each reason under one heading', () => {
    expect(reviewNotesBlock(['[TBD: PI name] - Doc 01 names Dr. Ramprakash', ' content too short '])).toBe([
      'REVIEWER NOTES on the previous draft of this section (fix each one in this draft):',
      '- [TBD: PI name] - Doc 01 names Dr. Ramprakash',
      '- content too short',
    ].join('\n'))
  })

  it('is empty when there is nothing to say', () => {
    expect(reviewNotesBlock(undefined)).toBe('')
    expect(reviewNotesBlock([])).toBe('')
    expect(reviewNotesBlock(['  '])).toBe('')
  })
})

// 2026-12-14 — four new drafter guards: futuristic-date stripping, marketed-product
// Not-Applicable rewrites, source-redaction relabelling, and hint detection.
// Fix the GSK pathology where the drafter used 2026 dates for a 2015 study,
// marked [TBD] for Investigator's Brochure / IDMC on a marketed topical, and
// left PPD-marker gaps indistinguishable from drafter errors.

describe('DATE_RULES', () => {
  it('spells out the today-only exception and demands source-cited study-event dates', () => {
    expect(DATE_RULES).toContain("The ONLY date that may be today's date is the document's own drafting date")
    expect(DATE_RULES).toContain('MUST come verbatim from an attached source')
    expect(DATE_RULES).toContain('A date in the future (after today) for a historical study event is always wrong')
  })
})

describe('NOT_APPLICABLE_RULES', () => {
  it('names both exemption classes and forbids over-use', () => {
    expect(NOT_APPLICABLE_RULES).toContain('marketed product')
    expect(NOT_APPLICABLE_RULES).toContain("Investigator's Brochure")
    expect(NOT_APPLICABLE_RULES).toContain('Independent Data Monitoring Committee')
    expect(NOT_APPLICABLE_RULES).toContain('Never use "Not applicable" to avoid a legitimate [TBD]')
  })
})

describe('cleanFuturisticDates', () => {
  it('replaces a future-year study event with [TBD: date]', () => {
    const out = cleanFuturisticDates('<p>The IEC approved the protocol on 15 April 2026.</p>', { studyMaxYear: 2015, nowYear: 2026 })
    expect(out).toBe('<p>The IEC approved the protocol on 15 April [TBD: date].</p>')
  })

  it('leaves a source-year date alone when within the window', () => {
    const html = '<p>The IEC approved the protocol on 15 April 2015.</p>'
    expect(cleanFuturisticDates(html, { studyMaxYear: 2015, nowYear: 2026 })).toBe(html)
  })

  it("keeps today's date when it follows a drafting-date context phrase", () => {
    const out = cleanFuturisticDates('<p>Version 0.1 dated 14 December 2026</p>', { studyMaxYear: 2015, nowYear: 2026 })
    expect(out).toContain('2026')
    expect(out).not.toContain('[TBD: date]')
  })

  it("falls back to 'strictly before this year' when studyMaxYear is not given", () => {
    const out = cleanFuturisticDates('<p>Database lock on 05 Jan 2026 and completion 01 Dec 2027</p>', { nowYear: 2026 })
    expect(out).toContain('[TBD: date]')
    expect(out).not.toContain('2026')
    expect(out).not.toContain('2027')
  })

  it('is idempotent', () => {
    const once  = cleanFuturisticDates('<p>IEC approved on 15 April 2026.</p>', { studyMaxYear: 2015, nowYear: 2026 })
    const twice = cleanFuturisticDates(once,                                      { studyMaxYear: 2015, nowYear: 2026 })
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
    expect(cleanTemplateNotApplicable(html, {})).toBe(html)
    const marketed = cleanTemplateNotApplicable(html, { isMarketedProduct: true })
    expect(marketed).toContain('Not applicable — marketed product (use SmPC)')
  })

  it('rewrites single-application patterns only when isSingleApplicationStudy=true', () => {
    const single = cleanTemplateNotApplicable(html, { isSingleApplicationStudy: true })
    expect(single).toContain('Not applicable — short single-application study, no IDMC needed')
    expect(single).toContain('Not applicable — topical single-application, no systemic PK sampling')
  })

  it('applies both when both hints are true and clears every [TBD] in the fixture', () => {
    const both = cleanTemplateNotApplicable(html, { isMarketedProduct: true, isSingleApplicationStudy: true })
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
    expect(cleanRedactionMarkers('<p>SAE fax: [TBD: SAE fax number (PPD)].</p>')).toBe(
      '<p>SAE fax: [Redacted in source: SAE fax number (PPD) — request from sponsor].</p>'
    )
  })

  it('relabels CCI-marker TBDs', () => {
    expect(cleanRedactionMarkers('<p>Protocol: [TBD: Protocol number — CCI].</p>'))
      .toContain('[Redacted in source: Protocol number — CCI — request from sponsor]')
  })

  it('relabels "Not provided in source materials" TBDs', () => {
    expect(cleanRedactionMarkers('<p>[TBD: placebo composition — Not provided in source materials]</p>'))
      .toContain('[Redacted in source: placebo composition — Not provided in source materials — request from sponsor]')
  })

  it('leaves a non-redaction TBD alone', () => {
    const html = '<p>[TBD: statistician confirmation of imputation rule]</p>'
    expect(cleanRedactionMarkers(html)).toBe(html)
  })

  it('is idempotent', () => {
    const once  = cleanRedactionMarkers('<p>[TBD: email PPD]</p>')
    const twice = cleanRedactionMarkers(once)
    expect(twice).toBe(once)
  })
})

describe('studyMaxYearFromSources', () => {
  it('returns the largest year across all source texts', () => {
    expect(studyMaxYearFromSources(['dated 2015', 'completed 2015-06-09', 'published 2017'])).toBe(2017)
  })

  it('ignores years outside 1900-2100', () => {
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
