import { describe, expect, it } from 'vitest'
import {
  cleanRedactionMarkers,
  cleanTbdPlaceholders,
  cleanTemplateNotApplicable,
  COLLAPSED_TABLE_NOTE,
  collapsePlaceholderTables,
  collapseZeroEventSection,
  DATE_RULES,
  draftEvidence,
  draftingDateLine,
  draftingTimeZone,
  findImpossibleDates,
  LISTING_TABLE_RULE,
  NO_EVIDENCE,
  NOT_APPLICABLE_RULES,
  stripScaffoldingLeaks,
  TBD_RULES,
} from './draft-rules.js'

describe('draftingDateLine', () => {
  it('reads the zone from the settings, and UTC when none or a wrong one is set', () => {
    expect(draftingTimeZone({ timezone: 'America/New_York' })).toBe('America/New_York')
    for (const l of [null, {}, { timezone: '' }, { timezone: 'Mars/Base' }, { timezone: 5 }]) expect(draftingTimeZone(l)).toBe('UTC')
  })

  it('gives the date in the set time zone, where it can already be the next day', () => {
    expect(draftingDateLine(new Date('2026-12-09T21:34:00Z'), 'UTC')).toContain("Today's date is 9 December 2026.")
    expect(draftingDateLine(new Date('2026-12-09T21:34:00Z'), 'Asia/Kolkata')).toContain("Today's date is 10 December 2026.")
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
  it('replaces a bare [TBD: confirm] in a schedule with an em-dash', () => {
    const before = '<table><tr><td>Physical exam</td><td>X</td><td>[TBD: confirm]</td></tr></table>'
    const after  = '<table><tr><td>Physical exam</td><td>X</td><td>—</td></tr></table>'
    expect(cleanTbdPlaceholders(before)).toBe(after)
  })

  it('replaces [TBD: confirm whether required] variants inside <td>', () => {
    const row = (cell: string) => `<table><tr><td>ECG</td><td>✓ <sup>a</sup></td><td>${cell}</td></tr></table>`
    for (const ask of ['confirm', 'confirm whether required', 'confirm if applicable', 'confirm whether it is performed at this visit']) {
      expect(cleanTbdPlaceholders(row(`[TBD: ${ask}]`))).toBe(row('—'))
    }
  })

  it('keeps a marker that names what is missing, in a schedule and anywhere else', () => {
    for (const ask of ['confirm sponsor address', 'confirm dose of comparator', 'confirmed IND number', 'confirm visit window', 'confirm timing']) {
      const schedule = `<table><tr><td>ECG</td><td>X</td><td>[TBD: ${ask}]</td></tr></table>`
      expect(cleanTbdPlaceholders(schedule)).toBe(schedule)
    }
  })

  it('keeps even a bare marker in a table that is not a schedule', () => {
    const contacts = '<table><tr><th>Role</th><th>Name</th></tr><tr><td>Medical monitor</td><td>[TBD: confirm]</td></tr></table>'
    expect(cleanTbdPlaceholders(contacts)).toBe(contacts)
    const methods = '<table><tr><td>X ray</td><td>[TBD: confirm]</td></tr></table>'
    expect(cleanTbdPlaceholders(methods)).toBe(methods)
    expect(cleanTbdPlaceholders(`${contacts}<table><tr><td>ECG</td><td>X</td><td>[TBD: confirm]</td></tr></table>`))
      .toBe(`${contacts}<table><tr><td>ECG</td><td>X</td><td>—</td></tr></table>`)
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
    const before = '<table><tr><td>X</td><td class="v2" colspan="1">[TBD: Confirm Whether Applicable]</td></tr></table>'
    expect(cleanTbdPlaceholders(before)).toBe('<table><tr><td>X</td><td class="v2" colspan="1">—</td></tr></table>')
  })

  it('is idempotent', () => {
    const once  = cleanTbdPlaceholders('<table><tr><td>X</td><td>[TBD: confirm]</td></tr></table>')
    const twice = cleanTbdPlaceholders(once)
    expect(twice).toBe(once)
  })

  it('returns empty or non-string input unchanged', () => {
    expect(cleanTbdPlaceholders('')).toBe('')
    expect(cleanTbdPlaceholders(null as unknown as string)).toBe(null)
  })
})

describe('DATE_RULES', () => {
  it('allows today for the document itself, sources for the rest, and keeps planned dates', () => {
    expect(DATE_RULES).toContain("The ONLY date that may be today's date is the document's own drafting date")
    expect(DATE_RULES).toContain('MUST come verbatim from an attached source')
    expect(DATE_RULES).toContain('may be in the future. When a source gives one, write it as given.')
  })
})

describe('NOT_APPLICABLE_RULES', () => {
  it('asks for a source, not for a kind of study, and names no study, product or country', () => {
    expect(NOT_APPLICABLE_RULES).toContain("Investigator's Brochure")
    expect(NOT_APPLICABLE_RULES).toContain('is not a reason by itself')
    expect(NOT_APPLICABLE_RULES).toContain('Never use "Not applicable" to avoid a legitimate [TBD]')
    expect(NOT_APPLICABLE_RULES).not.toMatch(/India|claim|topical/i)
  })
})

const NOW = new Date(2026, 11, 15)
const ID = 'ABC-1234'
/** Evidence sources that each name this study. */
const from = (...texts: string[]) => draftEvidence(texts.map(text => ({ text: `Protocol ${ID}.\n${text}`, role: 'evidence' })), { attached: texts.length, studyIds: [ID] })
const PAST_STUDY = from('The study was conducted in 2015. IEC approval was obtained.')

describe('findImpossibleDates (a warning only, the draft is not changed)', () => {
  const find = (html: string, e = PAST_STUDY) => findImpossibleDates(html, e, NOW)

  it("reports today's date, or a later one, on an event that has already happened", () => {
    expect(find('<p>First. The IEC approved the protocol on 15 December 2026.</p>')).toEqual(['The IEC approved the protocol on 15 December 2026'])
    expect(find('<p>The study was approved by the IEC on <strong>December 15, 2026</strong>.</p>')).toEqual(['The study was approved by the IEC on December 15, 2026'])
    expect(find('<p>The study was completed on 2028-03-01.</p>')).toEqual(['The study was completed on 2028-03-01'])
  })

  it.each([
    ['planned dates',             '<p>First participant enrolled Q2 2027; study completion planned December 2029.</p>'],
    ['a planned full date',       '<p>The first participant will be enrolled on 1 March 2027.</p>'],
    ['an estimated date',         '<p>Enrolment is estimated to have been completed on 1 March 2028.</p>'],
    ['a data cut-off',            '<p>The data cut-off date is 30 June 2027.</p>'],
    ['a planned database lock',   '<p>Database lock: 31 January 2027</p>'],
    ['a version history row',     '<tr><td>0.1</td><td>15 December 2026</td><td>Initial draft</td></tr>'],
    ['the document version',      '<p>Version 0.1 was approved on 15 December 2026.</p>'],
    ['doses and counts',          '<p>A dose of 2000 mg was given to 2050 participants; 2100 were screened.</p>'],
    ['journal pages',             '<p>N Engl J Med 2018;378:2078-2092.</p>'],
    ['a guideline year',          '<p>ICH E6(R3), final guideline 2025.</p>'],
    ['a year on its own',         '<p>The study was completed in 2027.</p>'],
    ['a past date',               '<p>The study was completed on 14 December 2026.</p>'],
  ])('never reports %s', (_name, html) => {
    expect(find(html)).toEqual([])
  })

  it.each(['Locked on 15 December 2026', 'LOCK 15-DEC-26', 'lock 15/12/26', '15DEC2026', '20261215'])('accepts a date whose year a source names (%s)', text => {
    const html = '<p>The database was locked on 15 December 2026.</p>'
    expect(find(html, from('study 2015', text))).toEqual([])
  })

  it('reports nothing when a source was not read, when there is none, and when the author gave the year', () => {
    const html = '<p>The study was completed on 1 March 2028.</p>'
    expect(find(html, draftEvidence([{ text: 'study 2015' }], { attached: 2 }))).toEqual([])
    expect(find(html, draftEvidence([{ text: 'study 2015' }, { text: null }], { attached: 2 }))).toEqual([])
    expect(find(html, draftEvidence([], { attached: 0 }))).toEqual([])
    expect(find(html, draftEvidence([{ text: 'study 2015' }], { attached: 1, given: 'Completed March 2028' }))).toEqual([])
  })

  it('takes empty input', () => {
    expect(find('')).toEqual([])
    expect(find(null as unknown as string)).toEqual([])
  })
})

describe('cleanTemplateNotApplicable', () => {
  const html = "<p>[TBD: Investigator's Brochure version] [TBD: reference safety information] [TBD: IDMC charter] [TBD: pharmacokinetic sampling schedule] [TBD: overdose management]</p>"
  const clean = (e: ReturnType<typeof from>, h = html) => cleanTemplateNotApplicable(h, e)

  it('changes nothing without a source statement', () => {
    expect(clean(NO_EVIDENCE)).toBe(html)
    expect(clean(from('This Phase 1 exploratory study evaluates single dose oral administration in healthy volunteers.', 'Post-marketing reports for the class include hepatotoxicity.'))).toBe(html)
    expect(clean(from('An exploratory, claim-support study of a single topical application.'))).toBe(html)
  })

  it('uses a statement that the study has none of an item, for that item only', () => {
    const out = clean(from('No Data Safety Monitoring Board (DSMB) was established.'))
    expect(out).toContain('Not applicable — this study has no independent data monitoring committee')
    expect(out).toContain('[TBD: pharmacokinetic sampling schedule]')
    expect(out).toContain("[TBD: Investigator's Brochure version]")
    expect(clean(from('Pharmacokinetic samples will not be collected in this study.'))).toContain('Not applicable — this study has no pharmacokinetic sampling')
  })

  it('needs the statement to be about the whole of this study, and undisputed', () => {
    expect(clean(from('No IDMC was used in the previous study.'))).toBe(html)
    expect(clean(from('No pharmacokinetic samples will be collected after Day 5.'))).toBe(html)
    expect(clean(from('No IDMC is planned.', 'The IDMC will review safety data every six months.'))).toBe(html)
  })

  it('takes a statement only from a source that names this study', () => {
    const earlier = { text: 'Clinical study report XYZ-0009. No DSMB was established. The study drug is a marketed product.' }
    const ids = { attached: 1, studyIds: [ID] }
    expect(clean(draftEvidence([earlier], ids))).toBe(html)
    // Even with this study's own source beside it, and when this study's number isn't known at all.
    expect(clean(draftEvidence([earlier, { text: `Synopsis of ${ID}.` }], { ...ids, attached: 2 }))).toBe(html)
    expect(clean(draftEvidence([{ text: `Synopsis of ${ID}. No DSMB was established.` }], { attached: 1 }))).toBe(html)
    expect(clean(draftEvidence([{ text: 'Trial 12. No DSMB was established.' }], { attached: 1, studyIds: ['12'] }))).toBe(html)
    // The number may be in the file's title, and written with other dashes or spaces.
    expect(clean(draftEvidence([{ title: 'Protocol ABC 1234', text: 'No DSMB was established.' }], ids))).toContain('this study has no independent data monitoring committee')
    expect(clean(draftEvidence([{ text: 'Protocol ABC‑1234\nNo DSMB was established.' }], ids))).toContain('this study has no independent data monitoring committee')
  })

  it('leaves the marker when the statement is not settled', () => {
    for (const text of ['No DSMB is currently planned.', 'No DSMB is planned at this stage.', 'No DSMB is planned (to be confirmed).', 'It was proposed that no DSMB is needed.', 'No DSMB is needed?', 'The investigational product is a marketed product, to be confirmed.']) {
      expect(clean(from(text))).toBe(html)
    }
  })

  it("uses a statement that the study's own product is marketed", () => {
    for (const text of ['The study was performed on an already marketed product.', 'The investigational product is a marketed product.', 'The study drug has been marketed since 1999.']) {
      const out = clean(from(text))
      expect(out.match(/Not applicable — marketed product/g)).toHaveLength(2)
      expect(out).toContain('[TBD: IDMC charter]')
    }
    const named = draftEvidence([{ text: 'Examplol is a marketed product.' }], { attached: 1, productName: 'Examplol' })
    expect(clean(named)).toContain('Not applicable — marketed product')
  })

  it('does not take a comparator, another product or a plan for that, nor a product used outside its authorisation', () => {
    for (const text of [
      'The comparator is a marketed product.',
      'Examplol is a marketed product.',
      'The investigational product is not a marketed product.',
      'Post-marketing surveillance of the class is ongoing. It is currently available.',
    ]) expect(clean(from(text))).toBe(html)
    expect(clean(from('The investigational product is a marketed product.', 'This study supports a new indication.'))).toBe(html)
  })

  it('keeps the marker when a source gives the item, when it asks for more, and when the evidence is incomplete', () => {
    const ib = clean(from("The investigational product is a marketed product. Investigator's Brochure, version 4."))
    expect(ib).toContain("[TBD: Investigator's Brochure version]")
    const noIb = clean(from("The investigational product is a marketed product. An Investigator's Brochure (version, date) is not provided."))
    expect(noIb).not.toContain("[TBD: Investigator's Brochure version]")
    const both = '<p>[TBD: IDMC charter and sponsor fax number]</p>'
    expect(clean(from('No IDMC was established.'), both)).toBe(both)
    expect(clean(draftEvidence([{ text: `${ID}. No IDMC was established.` }], { attached: 2, studyIds: [ID] }))).toBe(html)
    expect(clean(draftEvidence([{ text: `${ID}. No IDMC was established.`, role: 'example' }], { attached: 1, studyIds: [ID] }))).toBe(html)
  })

  it('is idempotent', () => {
    const e = from('The study drug is a marketed product. No DMC was appointed.')
    expect(clean(e, clean(e))).toBe(clean(e))
  })
})

describe('cleanRedactionMarkers', () => {
  const redacted = from('Fax: PPD. Protocol number: CCI (redacted in source).')

  it('relabels a marker that carries a mark the sources use', () => {
    expect(cleanRedactionMarkers('<p>SAE fax: [TBD: SAE fax number (PPD)].</p>', redacted)).toBe('<p>SAE fax: [Redacted in source: SAE fax number (PPD) — request from sponsor].</p>')
    expect(cleanRedactionMarkers('[TBD: Protocol number — CCI]', redacted)).toContain('[Redacted in source: Protocol number — CCI')
    expect(cleanRedactionMarkers('[TBD: monitor name, redacted in source]', redacted)).toContain('[Redacted in source: monitor name')
  })

  it.each([
    '[TBD: block size. Not provided in source materials]',
    '[TBD: block size, not provided in source materials]',
    '[TBD: PPD test result]',
    '[TBD: cutaneous PPD reading]',
    '[TBD: date the redacted report is published]',
    '[TBD: randomisation ratio]',
  ])('leaves %s alone', html => {
    expect(cleanRedactionMarkers(html, redacted)).toBe(html)
  })

  it('leaves a mark alone when the sources do not use it, or use it for something clinical', () => {
    expect(cleanRedactionMarkers('[TBD: result (PPD)]', from('no marks'))).toBe('[TBD: result (PPD)]')
    expect(cleanRedactionMarkers('[TBD: result (PPD)]', from('A tuberculin skin test (PPD) is done at screening.'))).toBe('[TBD: result (PPD)]')
    expect(cleanRedactionMarkers('[TBD: baseline score (CCI)]', from('Charlson Comorbidity Index (CCI)'))).toBe('[TBD: baseline score (CCI)]')
  })

  it('relabels a subject identifier the sources mask, also when the writer says "masked as PPD"', () => {
    for (const body of ['subject identifier', 'Subject 03 ID', 'patient number', 'participant ID']) {
      expect(cleanRedactionMarkers(`[TBD: ${body}]`, redacted)).toBe(`[Redacted in source: ${body} — request from sponsor]`)
    }
    expect(cleanRedactionMarkers('[TBD: subject identifier (masked as PPD in source)]', redacted)).toContain('[Redacted in source: subject identifier (masked as PPD in source)')
  })

  it('leaves an identifier alone when the sources carry no mask, and other identifiers and "masked" wording', () => {
    const plain = from('Subjects were numbered 001 to 014 in the listings.')
    expect(cleanRedactionMarkers('[TBD: subject identifier]', plain)).toBe('[TBD: subject identifier]')
    for (const html of ['[TBD: protocol identifier]', '[TBD: subject identifier and age]', '[TBD: subject age]', '[TBD: masked in the report?]', '[TBD: whether the study was double-masked]', '[TBD: masking procedure for the placebo]']) {
      expect(cleanRedactionMarkers(html, redacted)).toBe(html)
    }
    expect(cleanRedactionMarkers('[TBD: masked weight]', plain)).toBe('[TBD: masked weight]')
  })

  it('is idempotent', () => {
    const once = cleanRedactionMarkers('[TBD: email (PPD)]', redacted)
    expect(cleanRedactionMarkers(once, redacted)).toBe(once)
  })
})

describe('stripScaffoldingLeaks', () => {
  it('strips the full "[TBD: reference for \"source\" — source N is not attached]" marker', () => {
    const input = '<p>The study was compliant with GCP. [TBD: reference for "source" — source 5 is not attached]</p>'
    expect(stripScaffoldingLeaks(input)).toBe('<p>The study was compliant with GCP.</p>')
  })

  it('strips "[TBD: source N not attached]" variants (any digit)', () => {
    expect(stripScaffoldingLeaks('<p>X [TBD: source 1 is not attached].</p>')).toBe('<p>X.</p>')
    expect(stripScaffoldingLeaks('<p>X [TBD: source 12 is not attached].</p>')).toBe('<p>X.</p>')
    expect(stripScaffoldingLeaks('<p>X [TBD: source not loaded].</p>')).toBe('<p>X.</p>')
  })

  it('strips bare "source N is not attached" phrases outside brackets', () => {
    const input = '<p>GCP compliance (source 3 is not attached) was maintained.</p>'
    const out = stripScaffoldingLeaks(input)
    expect(out).not.toMatch(/source 3 is not attached/)
  })

  it('leaves legitimate §2D flags alone', () => {
    const input = '<p>Enrolment began [TBD: date]. [Information Required: PI name].</p>'
    expect(stripScaffoldingLeaks(input)).toBe(input)
  })

  it('is idempotent', () => {
    const input = '<p>X [TBD: source 5 is not attached].</p>'
    const once = stripScaffoldingLeaks(input)
    expect(stripScaffoldingLeaks(once)).toBe(once)
  })

  it('tidies double spaces + leading punctuation left by the removal', () => {
    const out = stripScaffoldingLeaks('<p>GCP compliance  [TBD: source 1 is not attached]  .</p>')
    expect(out).toBe('<p>GCP compliance.</p>')
  })

  it('no-ops on empty / missing input', () => {
    expect(stripScaffoldingLeaks('')).toBe('')
    expect(stripScaffoldingLeaks(null as unknown as string)).toBe(null as unknown as string)
  })
})

describe('collapseZeroEventSection', () => {
  const ZERO_DEATHS = '<p>No deaths occurred during Study 204663. No SAEs were reported during the study. Accordingly, no listings of deaths are presented.</p>'

  it('collapses "Narratives of Deaths..." to "Not applicable." when content is zero-event prose', () => {
    expect(collapseZeroEventSection(ZERO_DEATHS, 'Narratives of Deaths, Other Serious Adverse Events, and Certain Other Significant Adverse Events'))
      .toBe('<p>Not applicable.</p>')
  })

  it('collapses "Listing of Deaths" when content says "no deaths"', () => {
    expect(collapseZeroEventSection('<p>No deaths occurred during the study.</p>', 'Listing of Deaths'))
      .toBe('<p>Not applicable.</p>')
  })

  it('collapses "Analysis and Discussion of Deaths, SAEs..." when zero-event', () => {
    expect(collapseZeroEventSection('<p>No SAEs were reported. No deaths occurred. Not applicable methodology.</p>',
      'Analysis and Discussion of Deaths, Other Serious Adverse Events, and Other Significant Adverse Events'))
      .toBe('<p>Not applicable.</p>')
  })

  it('does NOT collapse when the content has actual tabulated data (patient counts, p-values)', () => {
    const withData = '<p>No deaths occurred. 2 subjects (14.3%) experienced minor protocol deviations. p = 0.04.</p>'
    expect(collapseZeroEventSection(withData, 'Analysis of Deaths and Adverse Events')).toBe(withData)
  })

  it('does NOT collapse non-N/A role headings (Demographics, Discussion, Methods)', () => {
    const input = '<p>No adverse events occurred in this cohort of 14 patients.</p>'
    expect(collapseZeroEventSection(input, 'Demographic and Other Baseline Characteristics')).toBe(input)
    expect(collapseZeroEventSection(input, 'Discussion and Overall Conclusions')).toBe(input)
    expect(collapseZeroEventSection(input, 'Overall Study Design')).toBe(input)
  })

  it('does NOT collapse when there is no zero-event signal', () => {
    const input = '<p>Three patient narratives are provided below, covering the moderate AE cases.</p>'
    expect(collapseZeroEventSection(input, 'Narratives of Deaths and SAEs')).toBe(input)
  })

  it('is idempotent on an already-collapsed section', () => {
    const once = collapseZeroEventSection(ZERO_DEATHS, 'Narratives of Deaths')
    expect(collapseZeroEventSection(once, 'Narratives of Deaths')).toBe(once)
  })

  it('no-ops on empty / missing input', () => {
    expect(collapseZeroEventSection('', 'Narratives of Deaths')).toBe('')
    expect(collapseZeroEventSection('<p>X</p>', null)).toBe('<p>X</p>')
    expect(collapseZeroEventSection('<p>X</p>', '')).toBe('<p>X</p>')
  })
})

describe('LISTING_TABLE_RULE', () => {
  it('is in the clinical drafter\'s rules and keeps the template\'s columns', () => {
    expect(TBD_RULES).toContain(LISTING_TABLE_RULE)
    expect(LISTING_TABLE_RULE).toContain('keep the template\'s columns')
    expect(LISTING_TABLE_RULE).toContain('ONE [TBD: ...] under the table')
    expect(LISTING_TABLE_RULE).toContain('never invent identifiers')
  })
})

describe('collapsePlaceholderTables', () => {
  const listing = (rows: number, cell: (r: number, c: number) => string, cols = 4) =>
    `<table><thead><tr>${Array.from({ length: cols }, (_, c) => `<th>Col ${c}</th>`).join('')}</tr></thead><tbody>`
    + Array.from({ length: rows }, (_, r) => `<tr>${Array.from({ length: cols }, (_, c) => `<td>${cell(r, c)}</td>`).join('')}</tr>`).join('')
    + '</tbody></table>'
  const markers = (h: string) => (h.match(/\[TBD[^\]]*\]/gi) ?? []).length

  it('turns the placeholder cells of a mostly-empty listing into "—" and leaves ONE marker under it', () => {
    const html = `<p>Listing.</p>${listing(10, (r, c) => (c === 0 ? `S${r + 1}` : c === 1 ? '[TBD: age]' : '[TBD]'))}<p>End.</p>`
    expect(markers(html)).toBe(30)
    const out = collapsePlaceholderTables(html)
    expect(markers(out)).toBe(1)
    expect(out).toContain(`</table><p>${COLLAPSED_TABLE_NOTE}</p><p>End.</p>`)
    expect(out.match(/<tr>/g)?.length).toBe(11)                      // the heading row and all 10 rows are kept
    expect(out).toContain('<td>S1</td><td>—</td><td>—</td><td>—</td>') // real values stay, placeholders become "—"
  })

  it('handles formatting and non-breaking spaces inside the marker, and the case of the word', () => {
    const out = collapsePlaceholderTables(listing(6, () => '<strong>[tbd]</strong>&nbsp;'))
    expect(markers(out)).toBe(1)
  })

  it('writes one marker per collapsed table, in the same words', () => {
    const out = collapsePlaceholderTables(listing(6, () => '[TBD]') + listing(6, () => '[TBD: x]'))
    expect(out.split(COLLAPSED_TABLE_NOTE).length - 1).toBe(2)
  })

  it('leaves a table with only a few placeholders, or a small share of them', () => {
    const few = listing(3, (r, c) => (c === 3 ? '[TBD]' : 'x'))                 // 3 placeholders: under the minimum
    expect(collapsePlaceholderTables(few)).toBe(few)
    const share = listing(40, (r, c) => (r === 0 && c > 0 ? '[TBD]' : 'x'), 8)    // 7 of 320 cells
    expect(collapsePlaceholderTables(share)).toBe(share)
  })

  it('leaves a schedule of activities alone ("—" there means not done), a signature table, and "Redacted in source" cells', () => {
    const schedule = '<table><tr><td>X</td><td>[TBD]</td><td>[TBD]</td></tr>' + '<tr><td>X</td><td>[TBD]</td><td>[TBD]</td></tr>'.repeat(4) + '</table>'
    expect(collapsePlaceholderTables(schedule)).toBe(schedule)
    const signature = '<table><tr><th>Function</th><th>Name</th><th>Signature</th><th>Date</th></tr>' + '<tr><td>Author</td><td>[TBD]</td><td>[TBD]</td><td>[TBD]</td></tr>'.repeat(4) + '</table>'
    expect(collapsePlaceholderTables(signature)).toBe(signature)
    const redacted = listing(8, () => '[Redacted in source: name — request from sponsor]')
    expect(collapsePlaceholderTables(redacted)).toBe(redacted)
  })

  it('leaves cells that hold real text, other markers inside a sentence, and text outside tables', () => {
    const html = `<p>Dose [TBD: dose] and [TBD].</p>${listing(8, (r, c) => (c < 2 ? 'Value [TBD: unit]' : 'ok'))}`
    expect(collapsePlaceholderTables(html)).toBe(html)
  })

  it('is idempotent, and passes empty input through', () => {
    const once = collapsePlaceholderTables(listing(10, () => '[TBD]'))
    expect(collapsePlaceholderTables(once)).toBe(once)
    expect(collapsePlaceholderTables('')).toBe('')
  })
})
