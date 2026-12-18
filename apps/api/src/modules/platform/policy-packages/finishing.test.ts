// Finishing in code (worker finishing.ts): cross-references, references from the evidence, abbreviations and fact
// consistency are resolved or checked by code after drafting, never left to the AI.

import { describe, expect, it } from 'vitest'
import { citationLabel, findReference, finishDocument, markerInstructions, parseCitation, unmatchedReason, type FinishInput } from '../../../../../worker/src/jobs/finishing.js'
import type { IndexedSource } from '../../../../../worker/src/jobs/fact-sheet.js'

const IB: IndexedSource = {
  no: 1, id: 'u1', title: 'Investigator’s Brochure', example: false,
  pages: [
    'Moonazumab reduced exacerbations in phase 2 (Smith et al. 2021).',
    'REFERENCES\n12. Smith J, Patel R, Chen L. Moonazumab in moderate asthma: a phase 2 trial.\nLancet Respir Med. 2021;9(4):321-30.\n13. Global Initiative for Asthma. GINA report 2023.\n',
  ],
}
const SAMPLE: IndexedSource = { no: 2, id: 'u2', title: 'Sample protocol', example: true, pages: ['1. Jones A. Otherumab in COPD. N Engl J Med. 2019;380:1-10.'] }

const base = (sections: FinishInput['sections'], over: Partial<FinishInput> = {}): FinishInput => ({
  sections, sources: [IB, SAMPLE], referenceStyle: 'numbered', factSheet: null,
  builtByCode: [{ number: '12', kind: 'references' }],
  options: { crossReferences: true, references: true, abbreviations: true, factConsistency: true },
  ...over,
})
const S = (id: string, number: string, title: string, html: string) => ({ id, number, title, html })
const REFS = S('s12', '12', 'References', '')

describe('cross-references', () => {
  it('a section number or title becomes "Section n"; anything else is [TBD] and flagged', () => {
    const r = finishDocument(base([
      S('s1_3', '1.3', 'Schedule of Activities', '<p>x</p>'),
      S('s7_2', '7.2', 'Safety Assessments', '<p>Visits are in [XREF: 1.3]; see [XREF: Schedule of Activities] and [XREF: 14.2].</p>'),
      REFS,
    ]))
    expect(r.html.get('s7_2')).toBe('<p>Visits are in Section 1.3; see Section 1.3 and [TBD: cross-reference to “14.2”].</p>')
    expect(r.flags.get('s7_2')).toEqual(['dropped_cross_ref'])
    expect(r.report.crossReferences).toEqual({ resolved: 2, broken: [{ section: '7.2', target: '14.2' }] })
  })

  it('a sub-heading the AI numbered inside a section resolves; one that is not there is still broken', () => {
    const r = finishDocument(base([
      S('s10_4', '10.4', 'Secondary and Exploratory Analyses', '<h3>10.4.1 Approach</h3><p>x</p><h3>10.4.3 Secondary Efficacy Analyses</h3><p>y</p>'),
      S('s10_1', '10.1', 'Hypotheses', '<p>See [XREF: 10.4.3] and [XREF: Section 10.4.3.] but not [XREF: 10.4.9] or [XREF: 6.2.3].</p>'),
      REFS,
    ]))
    expect(r.html.get('s10_1')).toBe('<p>See Section 10.4.3 and Section 10.4.3 but not [TBD: cross-reference to “10.4.9”] or [TBD: cross-reference to “6.2.3”].</p>')
    expect(r.report.crossReferences).toEqual({ resolved: 2, broken: [{ section: '10.1', target: '10.4.9' }, { section: '10.1', target: '6.2.3' }] })
  })
})

describe('references to a table, figure or appendix', () => {
  const table = (title: string) => `<p><strong>${title}</strong></p><table><tr><th>A</th></tr><tr><td>b</td></tr></table>`
  const LIST = S('iv', 'iv', 'List of Tables, Figures and Appendices', '')
  const body = (cite: string) => [
    S('s1_3', '1.3', 'Schedule of Activities', table('Table 1: Schedule of Activities')),
    S('s3_1', '3.1', 'Objectives', `${table('Table 3.1-1: Objectives and endpoints')}<p>Figure 1: Study design</p>`),
    S('s3_2', '3.2', 'Secondary Objectives', table('Table 3.2-1: Secondary endpoints')),
    S('s5_1', '5.1', 'Inclusion Criteria', `<p>See ${cite}.</p>`),
    S('s13', '13', 'Appendices', '<h3>Appendix A: Laboratory Tests</h3><p>x</p>'),
    REFS,
  ]
  const write = (cite: string, withList = true) => {
    const r = finishDocument(base(withList ? [LIST, ...body(cite)] : body(cite)))
    return [r.html.get('s5_1'), r.flags.get('s5_1')]
  }

  it('one that exists is written with the number the finished document gives it', () => {
    expect(write('[XREF: Table 3.1-1]')).toEqual(['<p>See Table 3.1-1.</p>', undefined])
    expect(write('[XREF: Table 1]')).toEqual(['<p>See Table 1.3-1.</p>', undefined])
    expect(write('[XREF: Figure 1]')).toEqual(['<p>See Figure 1.</p>', undefined])
    expect(write('[XREF: Appendix A]')).toEqual(['<p>See Appendix A.</p>', undefined])
  })
  it('without a list of tables nothing is renumbered, so the number stays', () => {
    expect(write('[XREF: Table 1]', false)).toEqual(['<p>See Table 1.</p>', undefined])
  })
  it('one that does not exist, or belongs to another document, is still [TBD] and flagged', () => {
    for (const x of ['Table 9', 'Figure 4', 'Appendix B', 'Table 1 of the protocol']) {
      expect(write(`[XREF: ${x}]`)).toEqual([`<p>See [TBD: cross-reference to “${x}”].</p>`, ['dropped_cross_ref']])
    }
  })
})

describe('references', () => {
  it('a citation is read however its details are written', () => {
    expect(parseCitation('source | 1')).toEqual({ citation: 'source', sources: [1], page: null })
    expect(parseCitation('Smith 2021 | 2 | 45')).toEqual({ citation: 'Smith 2021', sources: [2], page: 45 })
    expect(parseCitation('Smith | 3 | pp. 4–5')).toEqual({ citation: 'Smith', sources: [3], page: 4 })
    expect(parseCitation('source | 1 | Table 2')).toEqual({ citation: 'source', sources: [1], page: null })
    expect(parseCitation('Smith | 3 | p. background')).toEqual({ citation: 'Smith', sources: [3], page: null })
    expect(parseCitation('literature | Smith | 3 | 1')).toEqual({ citation: 'Smith', sources: [3], page: 1 })
    expect(parseCitation('source | 1, 2')).toEqual({ citation: 'source', sources: [1, 2], page: null })
  })
  it('no citation code is left in the text, whatever its details say', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>A [REF: source | 1 | Table 2]. B [REF: Smith 2021 | 1 | literature cited in §16]. C [REF: literature | Smith 2021 | 1 | 2]. D [REF: Nobody | 1 | p. background].</p>'),
      REFS,
    ]))
    expect(r.html.get('s2_1')).toBe('<p>A [1]. B [1]. C [1]. D [TBD: reference for “Nobody” — not found in the evidence].</p>')   // B and C are listed in source 1, so they are its number
    expect(r.flags.get('s2_1')).toEqual(['invented_citation'])
  })
  it('two sources in one citation are two references', () => {
    const two: IndexedSource = { ...IB, no: 3, id: 'u3', title: 'Synopsis' }
    const r = finishDocument(base([S('s2_1', '2.1', 'Background', '<p>A [REF: source | 1, 3].</p>'), REFS], { sources: [IB, SAMPLE, two] }))
    expect(r.html.get('s2_1')).toBe('<p>A [1] [2].</p>')
  })

  it('a published work found in a source is cited as that source: only source documents are listed', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>Asthma guidance [REF: GINA 2023 | 1 | 2]. Phase 2 results [REF: Smith 2021 | 1 | 2].</p>'),
      S('s2_3', '2.3', 'Benefit–Risk Assessment', '<p>Reduced exacerbations [REF: Smith et al. 2021 | 1 | 2].</p>'),
      REFS,
    ]))
    // Both works are listed in the IB, so both are the IB's number; the papers themselves are not listed.
    expect(r.html.get('s2_1')).toBe('<p>Asthma guidance [1]. Phase 2 results [1].</p>')
    expect(r.html.get('s2_3')).toBe('<p>Reduced exacerbations [1].</p>')
    expect(r.html.get('s12')).toBe('<ol><li>Investigator’s Brochure</li></ol>')
    expect(r.report.references).toMatchObject({ cited: 3, listed: 1, notFound: [] })
  })

  it('works listed in different sources take those sources\' numbers, in order of first use', () => {
    const digest: IndexedSource = { no: 3, id: 'u3', title: 'Literature Digest', example: false, pages: ['REFERENCES\n1. Brown A. A review. BMJ 2020;1:2.'] }
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>A [REF: Brown 2020 | 3 | 1]. B [REF: source | 1]. C [REF: Smith 2021 | 1 | 2]. D [REF: source | 3].</p>'),
      REFS,
    ], { sources: [IB, SAMPLE, digest] }))
    expect(r.html.get('s2_1')).toBe('<p>A [1]. B [2]. C [2]. D [1].</p>')
    expect(r.html.get('s12')).toBe('<ol><li>Literature Digest</li><li>Investigator’s Brochure</li></ol>')
  })

  it('author-year style, listed alphabetically', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>Results [REF: Smith 2021 | 1 | 2] and guidance [REF: GINA 2023 | 1 | 2].</p>'),
      REFS,
    ], { referenceStyle: 'author_year' }))
    // Author-year: the source's title, the same entry the References section lists.
    expect(r.html.get('s2_1')).toBe('<p>Results (Investigator’s Brochure) and guidance (Investigator’s Brochure).</p>')
    expect(r.html.get('s12')).toBe('<ul><li>Investigator’s Brochure</li></ul>')
  })

  it('a reference not in the evidence, or only in an example source, is [TBD] and flagged', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>Claim [REF: Brown 2020 | 1 | 2]. Other [REF: Jones 2019 | 2 | 1].</p>'),
      REFS,
    ]))
    expect(r.html.get('s2_1')).toBe('<p>Claim [TBD: reference for “Brown 2020” — not found in the evidence]. Other [TBD: reference for “Jones 2019” — not found in the evidence].</p>')
    expect(r.flags.get('s2_1')).toEqual(['invented_citation'])
    expect(r.html.get('s12')).toBe('<p>No references are cited in this document.</p>')
  })

  it('[REF: TBD …] is a TBD to fill, not a citation, and is not flagged', () => {
    const r = finishDocument(base([
      S('s4_4', '4.4', 'Scientific Rationale', '<p>Placebo is standard [REF: TBD: reference needed].</p>'),
      REFS,
    ]))
    expect(r.html.get('s4_4')).toBe('<p>Placebo is standard [TBD: reference needed].</p>')
    expect(r.flags.get('s4_4')).toBeUndefined()
    expect(r.report.references).toMatchObject({ cited: 0, listed: 0, notFound: [] })
  })

  it('the entry is found even when the cited page or source is wrong', () => {
    expect(findReference([IB], 'Smith 2021', 1, 1)).toMatch(/^Smith J, Patel R/)
    expect(findReference([IB], 'Smith 2021', null, null)).toMatch(/Lancet Respir Med\. 2021/)
    expect(findReference([IB], 'Smith 2019', 1, 2)).toBeNull()
  })

  it('[REF: source | N] resolves to the attached source title (direct source citation)', () => {
    // [REF: source | 1] — attached source #1 is the IB
    expect(findReference([IB, SAMPLE], 'source', 1, null)).toBe('Investigator’s Brochure')
    // Example sources (SAMPLE is example=true) cannot be cited directly
    expect(findReference([IB, SAMPLE], 'source', 2, null)).toBeNull()
    // Unknown source number
    expect(findReference([IB], 'source', 9, null)).toBeNull()
    // "source" without a sourceNo is not resolvable
    expect(findReference([IB], 'source', null, null)).toBeNull()
  })

  it('a direct citation that matches nothing says what its number pointed at', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>A [REF: source | 2]. B [REF: source | 9]. C [REF: source]. D [REF: Brown 2020 | 1 | 2].</p>'),
      REFS,
    ]))
    expect(r.html.get('s2_1')).toBe('<p>A [TBD: reference for “source” — source 2 (Sample protocol) is an example, not evidence]. '
      + 'B [TBD: reference for “source” — source 9 is not attached]. '
      + 'C [TBD: reference for “source” — no source number given]. '
      + 'D [TBD: reference for “Brown 2020” — not found in the evidence].</p>')
    expect(r.flags.get('s2_1')).toEqual(['invented_citation'])
    expect(r.report.references.notFound).toHaveLength(4)
  })

  it('an example title is escaped and cannot end the marker early', () => {
    const odd: IndexedSource = { no: 3, id: 'u3', title: 'Sample [v2] <draft> & notes', example: true, pages: [] }
    expect(unmatchedReason([odd], 'source', 3)).toBe('source 3 (Sample v2 &lt;draft&gt; &amp; notes) is an example, not evidence')
  })

  it('a direct citation and a work listed in the same source are one reference', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background',
        '<p>From the IB directly [REF: source | 1]. Literature in the IB [REF: Smith 2021 | 1 | 2].</p>'),
      REFS,
    ]))
    // (IB is in the standard glossary, so its first use is spelled out too.)
    expect(r.html.get('s2_1')).toBe('<p>From the Investigator’s Brochure (IB) directly [1]. Literature in the IB [1].</p>')
    expect(r.html.get('s12')).toBe('<ol><li>Investigator’s Brochure</li></ol>')
    expect(r.html.get('s12')).not.toContain('Smith J, Patel R')
    expect(r.report.references).toMatchObject({ cited: 2, listed: 1, notFound: [] })
  })

  it('direct source citation pointing at an example source is flagged as invented', () => {
    // SAMPLE is example=true (source #2). Citing it directly must fail
    // the same way citing from memory would.
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<p>From the example [REF: source | 2].</p>'),
      REFS,
    ]))
    expect(r.flags.get('s2_1')).toEqual(['invented_citation'])
    expect(r.html.get('s12')).toBe('<p>No references are cited in this document.</p>')
  })
})

describe('references without years in the source', () => {
  const DIGEST: IndexedSource = {
    no: 3, id: 'u3', title: 'Background Literature Digest', example: false,
    pages: [
      [
        'Health Canada defines a counterirritant as an externally applied substance [1].',
        'Lahiri reviewed infrared thermography [4].',
        '5. Reference list (as cited by the sponsor)',
        'Health Canada Monograph on Counterirritants. Accessed 4 February 2015.',
        'Lahiri BB, Bagavathiappan S, Jayakumar T, Philip J. Medical applications of infrared thermography: a review. Infrared Physics & Technology 55; 221-235.',
        'Ammer K. Low muscular activity of the lower leg. Thermol. Osterr. 5; 103-7.',
        'Smith J. A trial. Lancet 2019;1:1-2.',
      ].join('\n'),
    ],
  }
  const run = (html: string, over: Partial<FinishInput> = {}) => finishDocument(base([S('s2_1', '2.1', 'Background', html), REFS], { sources: [DIGEST], ...over }))

  it('a cited author is found by surname when the reference list gives no year, with or without a year in the citation', () => {
    const r = run('<p>Thermography is reviewed [REF: Lahiri 2012 | 3 | 1] and [REF: Ammer | 3]; counterirritants [REF: REF: Health Canada | 3].</p>')
    expect(r.report.references.notFound).toEqual([])
    // All three are found in the digest's reference list, so they are cited as the digest.
    expect(r.html.get('s2_1')).toBe('<p>Thermography is reviewed [1] and [1]; counterirritants [1].</p>')
    expect(r.html.get('s12')).toBe('<ol><li>Background Literature Digest</li></ol>')
    expect(r.flags.size).toBe(0)
  })

  it('only the reference list counts, and an entry with a different year is not the reference', () => {
    const r = run('<p>A trial [REF: Smith 2021 | 3] and an unlisted one [REF: Nadler | 3].</p>')
    expect(r.report.references.notFound.map(n => n.citation)).toEqual(['Smith 2021', 'Nadler'])
    expect(r.flags.get('s2_1')).toEqual(['invented_citation'])
  })

  it('a year the entry does not give is left out of an author-year citation', () => {
    expect(citationLabel('Lahiri 2012', 'Lahiri BB. A review. Infrared Physics & Technology 55; 221-235.')).toBe('Lahiri')
    // In the text an author-year citation names the source the References section lists.
    const r = run('<p>Reviewed [REF: Lahiri 2012 | 3 | 1].</p>', { referenceStyle: 'author_year' })
    expect(r.html.get('s2_1')).toBe('<p>Reviewed (Background Literature Digest).</p>')
  })

  it('the drafter is told to give a year only when the entry has one', () => {
    expect(markerInstructions({ references: true }, [])).toContain('never add a year from memory')
  })
})

describe('abbreviations', () => {
  it('an abbreviation never spelled out is flagged where it is used; headings in capitals are not abbreviations', () => {
    const r = finishDocument(base([
      // BICR and MMRM are not in the standard glossary.
      S('s8_1', '8.1', 'AE and BICR Definitions', '<p>An adverse event (AE) is any untoward event. A BICR is independent.</p><h4>REPORTING TIMELINES AND PROCEDURES</h4>'),
      S('s8_2', '8.2', 'AE/BICR Collection', '<p>AEs and BICRs are collected; MMRM is used.</p>'),
      REFS,
    ]))
    expect(r.report.abbreviations.undefined).toEqual([
      { acronym: 'BICR', sections: ['8.1', '8.2'] },
      { acronym: 'MMRM', sections: ['8.2'] },
    ])
    expect(r.report.abbreviations.defined).toBe(1)
    expect(r.flags.get('s8_2')).toEqual(['undefined_acronym'])
  })

  it('one in the standard glossary is spelled out at its first use; common ones, trial names, regulation citations and placeholders are left alone', () => {
    const r = finishDocument(base([
      S('s2_1', '2.1', 'Background', '<h3>RECIST Assessment</h3><p>In the CASPIAN trial, the US FDA approved it. Tumours are assessed (per RECIST 1.1) and RECIST again. SAEs are reported.</p>'),
      S('s4_2', '4.2', 'Population', '<p>Performance status (ECOG PS) of 0 or 1. Records follow 21 CFR Part 11 [TBD: IND number].</p>'),
      REFS,
    ]))
    expect(r.html.get('s2_1')).toBe('<h3>RECIST Assessment</h3><p>In the CASPIAN trial, the US FDA approved it. Tumours are assessed '
      + '(per Response Evaluation Criteria in Solid Tumors (RECIST) 1.1) and RECIST again. Serious adverse events (SAEs) are reported.</p>')
    expect(r.html.has('s4_2')).toBe(false)                   // "(ECOG PS)" already follows its words: left as written
    expect(r.report.abbreviations.fromGlossary).toEqual(['RECIST', 'SAE', 'ECOG', 'PS'])
    expect(r.report.abbreviations.undefined).toEqual([])
    expect(r.flags.size).toBe(0)
  })

  it('an undefined abbreviation flags only the section of its first use; names, placeholders and degrees are not abbreviations', () => {
    const r = finishDocument(base([
      S('s1_1', '1.1', 'Synopsis', '<p>The TAHOE study uses the VENTANA® assay; Iodex is applied. BICR reviews scans. Site XXXX, Dr Rao MD.</p>'),
      S('s2_1', '2.1', 'Background', '<p>TAHOE enrols patients. IODEX balm and BICR again. DRAFT</p>'),
      S('s3_1', '3.1', 'Design', '<p>TAHOE is randomised; BICR confirms response. The Trinity site and TRINITY data.</p>'),
      REFS,
    ], { names: ['TAHOE Rova-T Test'] }))
    expect(r.report.abbreviations.undefined).toEqual([{ acronym: 'BICR', sections: ['1.1', '2.1', '3.1'] }])
    expect(r.flags.get('s1_1')).toEqual(['undefined_acronym'])
    expect(r.flags.has('s2_1')).toBe(false)
    expect(r.flags.has('s3_1')).toBe(false)
  })

  it('a definition in square brackets or a "TSH = …" footnote counts; a study code is not an abbreviation', () => {
    const r = finishDocument(base([
      S('s1_3', '1.3', 'Schedule of Activities', '<p>Thyroid function (thyroid-stimulating hormone [TSH], free T3).</p><p>MMRM = mixed model for repeated measures. TSH and MMRM are reported.</p>'),
      S('s2_1', '2.1', 'Background', '<p>The IMpower133 trial (Study GO30081) and MK3475 set the standard of care.</p>'),
      REFS,
    ]))
    expect(r.report.abbreviations.undefined).toEqual([])
    expect(r.report.abbreviations.fromGlossary).toEqual([])          // TSH and MMRM are defined in the text
    expect(r.flags.size).toBe(0)
  })

  it('one the evidence sources spell out is written as they do, before the glossary; examples and unclear ones never are', () => {
    const src = (pages: string[], example = false) => ({ no: 1, id: 'x', title: 'X', example, pages })
    const run = (pages: string[], text: string, example = false) =>
      finishDocument(base([S('s2_1', '2.1', 'Background', `<p>The ${text} is reported.</p>`), REFS], { sources: [src(pages, example)] }))
    const own = run(['Wound closure is scored with the Skin Repair Index (SRI) at each visit.'], 'SRI')
    expect(own.html.get('s2_1')).toBe('<p>The Skin Repair Index (SRI) is reported.</p>')
    expect(own.report.abbreviations).toMatchObject({ undefined: [], fromSources: ['SRI'], fromGlossary: [] })
    // Not from an example; not when the words don't spell it; not when two sources disagree.
    for (const r of [
      run(['the Skin Repair Index (SRI)'], 'SRI', true),
      run(['Closure is measured each week (SRI).'], 'SRI'),
      run(['the Skin Repair Index (SRI)', 'the Scar Rating Instrument (SRI)'], 'SRI'),
    ]) expect(r.report.abbreviations.undefined).toEqual([{ acronym: 'SRI', sections: ['2.1'] }])
  })

  it('one with several meanings is used only when the evidence writes exactly one of them', () => {
    const run = (page: string) => finishDocument(base([S('s2_1', '2.1', 'Background', '<p>PCI was given.</p>'), REFS],
      { sources: [{ no: 1, id: 'x', title: 'X', example: false, pages: [page] }] }))
    expect(run('Percutaneous coronary intervention is allowed.').html.get('s2_1')).toBe('<p>Percutaneous coronary intervention (PCI) was given.</p>')
    for (const page of ['Nothing on it.', 'Percutaneous coronary intervention or prophylactic cranial irradiation.']) {
      expect(run(page).report.abbreviations.undefined).toEqual([{ acronym: 'PCI', sections: ['2.1'] }])
    }
  })

  it('a year the reference entry does not give is left out of an author-year label, with the space before it', () => {
    expect(citationLabel('Smith 2012', 'Smith BB. Example Journal 55; 221-235')).toBe('Smith')
    expect(citationLabel('Harris 2019 trial', 'Harris J. Lancet.')).toBe('Harris trial')
  })

  it('the drafter is told to spell abbreviations out and which need no full form', () => {
    const told = markerInstructions({ abbreviations: true }, [])
    expect(told).toContain('spell out every abbreviation the first time')
    expect(told).toContain('US, USA, UK, EU, FDA')
    expect(markerInstructions({ references: true }, [])).not.toContain('ABBREVIATIONS')
  })

  it('an abbreviations section, when the template has one, is written from the definitions', () => {
    const r = finishDocument(base([
      S('s0', '0', 'List of Abbreviations', ''),
      S('s8_1', '8.1', 'Definitions', '<p>Patients with an adverse event (AE) or a serious adverse event (SAE).</p>'),
    ], { builtByCode: [{ number: '0', kind: 'abbreviations' }] }))
    expect(r.html.get('s0')).toBe('<table><thead><tr><th>Abbreviation</th><th>Definition</th></tr></thead><tbody><tr><td>AE</td><td>adverse event</td></tr><tr><td>SAE</td><td>serious adverse event</td></tr></tbody></table>')
  })
})

describe('fact consistency', () => {
  it('a sample size or protocol number different from the fact sheet is flagged', () => {
    const factSheet = { extractedAt: '', model: 'm', sourceIds: [], facts: [
      { key: 'sample_size', label: 'Planned number of participants', value: '1,200 participants', status: 'verified' as const },
      { key: 'protocol_number', label: 'Protocol number', value: 'MP-301', status: 'verified' as const },
    ] }
    const r = finishDocument(base([
      S('s10_1', '10.1', 'Sample Size', '<p>A total of 1,200 participants will be randomised.</p>'),
      S('s5_3', '5.3', 'Recruitment', '<p>Approximately 1000 participants will be enrolled under protocol MP-310.</p>'),
      S('s1_1', '1.1', 'Synopsis', '<p>Protocol MP-301 will randomise approximately 1200 patients.</p>'),
      REFS,
    ], { factSheet }))
    expect(r.report.mismatches).toEqual([
      { section: '5.3', fact: 'Planned number of participants', expected: '1,200 participants', found: 'Approximately 1000 participants' },
      { section: '5.3', fact: 'Protocol number', expected: 'MP-301', found: 'MP-310' },
    ])
    expect([...r.flags.keys()]).toEqual(['s5_3'])
  })

  it('healthy volunteers count too', () => {
    const factSheet = { extractedAt: '', model: 'm', sourceIds: [], facts: [{ key: 'sample_size', label: 'N', value: '20', status: 'verified' as const }] }
    const r = finishDocument(base([
      S('s4_1', '4.1', 'Design', '<p>A total of 30 healthy adult volunteers will be enrolled.</p>'),
      S('s4_2', '4.2', 'Rationale', '<p>A total of 20 volunteers will be enrolled.</p>'),
      REFS,
    ], { factSheet }))
    expect(r.report.mismatches.map(m => m.section)).toEqual(['4.1'])
  })

  it('a number per arm or group is a share of the total, not a different sample size', () => {
    const factSheet = { extractedAt: '', model: 'm', sourceIds: [], facts: [
      { key: 'sample_size', label: 'Planned number of participants', value: 'Approximately 600 participants', status: 'verified' as const },
    ] }
    const r = finishDocument(base([
      S('s10_1', '10.1', 'Sample Size', '<p>Approximately 600 participants will be randomized 1:1, giving approximately 300 participants per arm. '
        + 'Up to 300 participants in each treatment group are expected.</p>'),
      S('s4_1', '4.1', 'Overall Design', '<p>Approximately 500 participants will be enrolled.</p>'),
      REFS,
    ], { factSheet }))
    expect(r.report.mismatches.map(m => m.section)).toEqual(['4.1'])
  })

  it('participants of an earlier study are not this study\'s sample size; "prior to" still checks', () => {
    const factSheet = { extractedAt: '', model: 'm', sourceIds: [], facts: [
      { key: 'sample_size', label: 'Planned number of participants', value: 'Approximately 600 participants', status: 'verified' as const },
    ] }
    const r = finishDocument(base([
      S('s2_2', '2.2', 'Investigational Product', '<p>Prior clinical experience includes a Phase I/II program in which approximately 420 participants were exposed to the product.</p>'),
      S('s2_3', '2.3', 'Risks', '<p>In a previous study, approximately 150 patients received it.</p>'),
      S('s4_1', '4.1', 'Overall Design', '<p>Prior to randomisation, approximately 500 participants will be enrolled.</p>'),
      REFS,
    ], { factSheet }))
    expect(r.report.mismatches.map(m => m.section)).toEqual(['4.1'])
  })
})

describe('what the drafter is told', () => {
  it('the markers and the outline, only for what the plan finishes', () => {
    const outline = [{ number: '1.3', title: 'Schedule of Activities' }]
    expect(markerInstructions({ crossReferences: true, references: true }, outline)).toContain('[XREF: <section number>]')
    expect(markerInstructions({ crossReferences: true }, outline)).toContain('1.3 Schedule of Activities')
    expect(markerInstructions({ references: true }, outline)).not.toContain('XREF')
    expect(markerInstructions({}, outline)).toBe('')
    // The references block now covers BOTH direct-source and literature citations.
    const refBlock = markerInstructions({ references: true }, outline)
    expect(refBlock).toContain('[REF: source | <source number>]')
    expect(refBlock).toContain('Smith 2021 | 2 | 45')
  })
})
