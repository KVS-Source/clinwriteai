// The study fact sheet (worker fact-sheet.ts) and relevant pages (worker source-pages.ts): facts are only used when
// code finds their quote in the evidence; each section of a long source set gets the pages that match it.

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { factSheetBlock, factSheetPrompt, indexSources, parseFactAnswer, sameSources, verifyFacts, type Fact, type IndexedSource } from '../../../../../worker/src/jobs/fact-sheet.js'
import { metadataConflicts, studyIds, withAppMetadata, type AppMetadata } from '../../../../../worker/src/jobs/app-metadata.js'
import { isContentsPage, pageBlocks, rankPages, scannedPages } from '../../../../../worker/src/jobs/source-pages.js'

const SYNOPSIS: IndexedSource = {
  no: 1, id: 'u1', title: 'Moon synopsis', example: false,
  pages: [
    'Protocol MP-301: A Phase 3, randomised, double-blind study of Moonazumab in adults with moderate asthma.',
    'Participants receive Moonazumab 10 mg/kg every 2 weeks. A total of 1,200 participants will be randomised\n2:1 to Moonazumab or placebo.',
    '',
  ],
}
const SAMPLE: IndexedSource = { no: 2, id: 'u2', title: 'Sample protocol', example: true, pages: ['Protocol XY-12 enrols 300 participants receiving Otherumab 5 mg.'] }
const FIELDS = [
  { key: 'protocol_number', label: 'Protocol number' },
  { key: 'dose_regimen', label: 'Dose and regimen' },
  { key: 'sample_size', label: 'Planned number of participants' },
  { key: 'randomisation', label: 'Randomisation' },
  { key: 'sponsor', label: 'Sponsor' },
]
const answer = (key: string, value: string, source: number | null, page: number | null, quote: string) => ({ key, value, source, page, quote })

describe('verifying the facts in code', () => {
  it('a fact is used only when its quote is in the evidence and holds its numbers', () => {
    const facts = verifyFacts(FIELDS, [
      answer('protocol_number', 'MP-301', 1, 1, 'Protocol MP-301: A Phase 3, randomised'),
      answer('dose_regimen', '10 mg/kg every 2 weeks', 1, 1, 'Participants receive Moonazumab 10 mg/kg every 2 weeks'),       // wrong page: found on page 2
      answer('sample_size', '1200', 1, 2, 'A total of 1,200 participants will be randomised'),                                 // 1,200 = 1200
      answer('randomisation', '2:1', 1, 2, 'will be randomised 2:1 to Moonazumab or placebo'),                                  // across a line break
      answer('sponsor', 'TBD', null, null, ''),
    ], [SYNOPSIS, SAMPLE])
    expect(facts.map(f => [f.key, f.status, f.value, f.source?.page ?? null])).toEqual([
      ['protocol_number', 'verified', 'MP-301', 1],
      ['dose_regimen', 'verified', '10 mg/kg every 2 weeks', 2],
      ['sample_size', 'verified', '1200', 2],
      ['randomisation', 'verified', '2:1', 2],
      ['sponsor', 'not_stated', '[TBD]', null],
    ])
  })

  it('an invented quote, a changed number, an example source or no source is [TBD] with the reason', () => {
    const facts = verifyFacts(FIELDS.slice(0, 4), [
      answer('protocol_number', 'MP-301', 1, 1, 'The protocol number is MP-301'),
      answer('dose_regimen', '20 mg/kg every 2 weeks', 1, 2, 'Participants receive Moonazumab 10 mg/kg every 2 weeks'),
      answer('sample_size', '300', 2, 1, 'Protocol XY-12 enrols 300 participants'),
      answer('randomisation', '2:1', null, null, 'randomised 2:1'),
    ], [SYNOPSIS, SAMPLE])
    expect(facts.map(f => [f.status, f.value, f.claimed, f.reason])).toEqual([
      ['failed_check', '[TBD]', 'MP-301', 'The quote was not found in the source.'],
      ['failed_check', '[TBD]', '20 mg/kg every 2 weeks', 'The number 20 in the value is not in the quote.'],
      ['failed_check', '[TBD]', '300', 'It was taken from an example source, which is never used for facts.'],
      ['failed_check', '[TBD]', '2:1', 'No source was named for it.'],
    ])
    expect(verifyFacts([FIELDS[0]!], [answer('protocol_number', 'MP-301', 1, 3, 'MP-301 appears here')], [SYNOPSIS])[0]!.reason)
      .toBe('Its page is a scan with no text, so the quote could not be checked.')
  })

  const check = (value: string, quote: string, pages: string[], source = 1) =>
    verifyFacts([{ key: 'k', label: 'K' }], [answer('k', value, source, 1, quote)], [{ ...SYNOPSIS, pages }])[0]!

  it('a quote put together from several places counts when every piece is there, word for word', () => {
    const pages = ['Age range | 35-65 years. The study is open-label. Some other text.', 'Approximately 225 clinical sites will participate. Sponsor: Moon Ltd.']
    expect(check('Open-label; 225 sites', 'The study is open-label... Approximately 225 clinical sites will participate.', pages).status).toBe('verified')
    expect(check('35-65 years', 'Age range: 35-65 years; The study is open-label', pages).status).toBe('verified')
    expect(check('Open-label; 225 sites', 'The study is open-label. Approximately 225 clinical sites will participate.', pages)).toMatchObject({ status: 'verified', source: { page: 1 } })
    // One invented piece, or one too short to prove anything, and it is not used.
    expect(check('Open-label; 225 sites', 'The study is double-blind... Approximately 225 clinical sites will participate.', pages).status).toBe('failed_check')
    expect(check('B', 'The study is open-label; B', pages).status).toBe('failed_check')
  })

  it('a number in a quote must be whole in the source', () => {
    expect(check('10 mg', 'dose of 10', ['a dose of 100 mg']).status).toBe('failed_check')
    expect(check('10 mg', '10 mg daily', ['given 110 mg daily']).status).toBe('failed_check')
    expect(check('10 mg', '10 mg daily', ['given 10 mg daily']).status).toBe('verified')
  })

  it('a number written as a word is the same number', () => {
    for (const [value, quote] of [['2 weeks', 'treated for two weeks'], ['24 hours', 'within twenty-four hours'], ['Phase 3', 'a Phase III study'], ['Phase 1/2', 'a Phase I/II study'], ['2 times a day', 'applied twice a day'], ['1 application', 'a single application']] as const) {
      expect([value, check(value, quote, [`It is ${quote} here.`]).status]).toEqual([value, 'verified'])
    }
    expect(check('3 weeks', 'treated for two weeks', ['treated for two weeks']).status).toBe('failed_check')
  })

  it('"None" is an answer when the evidence says so, and not found when it does not', () => {
    expect(check('None (single arm)', 'Comparator: None', ['Comparator: None'])).toMatchObject({ status: 'verified', value: 'None (single arm)' })
    expect(check('None', 'no comparator is used', ['In this study no comparator is used.']).status).toBe('verified')
    expect(check('None', '', ['x']).status).toBe('not_stated')
    expect(check('N/A', 'Sponsor details', ['Sponsor details']).status).toBe('not_stated')
    expect(check('None', 'Comparator: not stated', ['Comparator: not stated']).status).toBe('not_stated')
    expect(check('None', 'Study No. 12', ['Study No. 12']).status).toBe('not_stated')
    expect(check('None stated', 'no comparator is used', ['no comparator is used']).status).toBe('not_stated')
    expect(check('None', 'no comparator is used', ['Placebo is the comparator.']).status).toBe('failed_check')
  })

  it('a source keeps all its text: "<20%" is not a tag, entities are characters, long text is cut between words', async () => {
    const index = async (text: string) => (await indexSources([{ id: 'u', title: 'S', bytes: Buffer.alloc(0), text, example: false }]))[0]!
    const found = (src: IndexedSource, quote: string) => verifyFacts([{ key: 'k', label: 'K' }], [answer('k', 'x', 1, 1, quote)], [src])[0]!.status
    const plain = await index('Dropouts were <20% of subjects. Planned enrolment is fifteen subjects. Pain for >3 months.')
    expect(found(plain, 'Planned enrolment is fifteen subjects')).toBe('verified')
    const word = await index('<table><tr><td>Age</td><td colspan="2">35 &amp; over</td></tr></table>')
    expect(word.pages[0]).not.toMatch(/td|colspan|amp/)
    expect(found(word, 'Age 35 & over')).toBe('verified')
    const long = await index(Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' '))
    expect(long.pages.length).toBeGreaterThan(2)
    expect(long.pages.join('')).toBe(Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' '))
    const edge = long.pages[0]!.trim().split(' ').at(-1)!
    expect(found(long, `${edge} word${Number(edge.slice(4)) + 1} word${Number(edge.slice(4)) + 2}`)).toBe('verified')
    const paged = await index(`[Page 1]\nThe study will enrol\n\n[Page 2]\nhealthy adults only. ${'x '.repeat(20)}`)
    expect(found(paged, 'The study will enrol healthy adults only')).toBe('verified')
  })

  it('reads the answer even with text around it; a missing fact is not stated', () => {
    expect(parseFactAnswer('Here:\n[{"key":"phase","value":"Phase 3","source":1,"page":1,"quote":"A Phase 3"}] done')).toEqual([answer('phase', 'Phase 3', 1, 1, 'A Phase 3')])
    expect(parseFactAnswer('no json')).toEqual([])
    expect(verifyFacts([{ key: 'phase', label: 'Phase' }], [], [SYNOPSIS])[0]).toMatchObject({ status: 'not_stated', value: '[TBD]' })
  })

  it('the prompt marks examples; sections see checked values and [TBD] for the rest', () => {
    expect(factSheetPrompt(FIELDS, [SYNOPSIS, SAMPLE])).toContain('2. Sample protocol (EXAMPLE: never take facts from it)')
    const block = factSheetBlock({ extractedAt: '', model: 'm', sourceIds: ['u1'], facts: [
      { key: 'protocol_number', label: 'Protocol number', value: 'MP-301', status: 'verified', source: { id: 'u1', title: 'Moon synopsis', page: 1 } },
      { key: 'sponsor', label: 'Sponsor', value: '[TBD]', status: 'not_stated' },
      { key: 'dose', label: 'Dose', value: '[TBD]', status: 'failed_check', claimed: '20 mg' },
    ] })
    expect(block).toContain('- Protocol number: MP-301 (Moon synopsis, p. 1)')
    expect(block).toContain('- Sponsor: [TBD]')
    expect(block).toContain('- Dose: [TBD]')
    expect(block).not.toContain('20 mg')
  })

  it('a stored sheet is reused only for the same sources', () => {
    const sheet = { extractedAt: '', model: 'm', sourceIds: ['a', 'b'], facts: [] }
    expect(sameSources(sheet, ['b', 'a'])).toBe(true)
    expect(sameSources(sheet, ['a'])).toBe(false)
    expect(sameSources(null, ['a'])).toBe(false)
  })
})

describe('relevant pages per section', () => {
  const LONG: IndexedSource = {
    no: 1, id: 'u1', title: 'Protocol draft', example: false,
    pages: [
      'Inclusion criteria: adults aged 18 to 75 years with moderate asthma and a documented diagnosis.',
      'Exclusion criteria: current smokers, pregnancy, and participation in another clinical trial.',
      'Sample size: 1,200 participants give 90% power for the primary endpoint analysis.',
      'Statistical analysis: the primary endpoint is analysed with a mixed model for repeated measures.',
      '',
    ],
  }
  it('the pages that match the section come first, within the budget', () => {
    expect(rankPages([LONG], 'Inclusion Criteria', 10_000)).toEqual([{ no: 1, page: 1 }, { no: 1, page: 2 }])   // "criteria" also matches the exclusion page, ranked after
    expect(rankPages([LONG], 'Hypotheses and Sample Size statistical power', 10_000).map(r => r.page).slice(0, 2)).toEqual([3, 4])
    expect(rankPages([LONG], 'Hypotheses and Sample Size statistical power', 90).map(r => r.page)).toEqual([3])
    expect(rankPages([LONG], 'the and of', 10_000)).toEqual([])
  })
  it('a table of contents is never chosen; the page headed with the section title beats pages sharing its words', () => {
    const contents = Array.from({ length: 12 }, (_, i) => `${i + 1}.1 Inclusion Criteria and other things ........ ${i + 10}`).join('\n')
    expect(isContentsPage(contents)).toBe(true)
    expect(isContentsPage(LONG.pages[0]!)).toBe(false)
    const withContents: IndexedSource = { ...LONG, pages: [contents, ...LONG.pages] }
    expect(rankPages([withContents], 'Inclusion Criteria', 10_000)[0]).toEqual({ no: 1, page: 2 })
    const sharing: IndexedSource = { ...LONG, pages: ['Criteria for inclusion of laboratory values, criteria criteria inclusion.', 'Inclusion criteria: adults aged 18 to 75.'] }
    expect(rankPages([sharing], 'Inclusion Criteria', 10_000)[0]).toEqual({ no: 1, page: 2 })
  })

  it('a title word also finds what protocols call it instead', () => {
    const drug: IndexedSource = { ...LONG, pages: ['Study drug administration: 10 mg/kg intravenous dosing every 2 weeks.', 'Laboratory assessments at each visit.'] }
    expect(rankPages([drug], 'Trial Intervention', 10_000)).toEqual([{ no: 1, page: 1 }])
  })

  it('the chosen pages go as one block per source, in page order, under their page numbers; scans are listed', () => {
    const blocks = pageBlocks([LONG, { ...LONG, no: 2, id: 'u2', title: 'Sample', example: true }], [{ no: 1, page: 3 }, { no: 1, page: 1 }, { no: 2, page: 2 }])
    expect(blocks.map(b => b.title)).toEqual(['Protocol draft (pages 1, 3)', 'EXAMPLE ONLY, not this study: Sample (pages 2)'])
    expect(blocks[0]!.source.data).toBe(`[Page 1]\n${LONG.pages[0]}\n\n[Page 3]\n${LONG.pages[2]}`)
    expect(scannedPages(LONG)).toEqual([5])
  })
})

describe('withAppMetadata', () => {
  const tbdFact = (key: string, label: string): Fact => ({ key, label, value: '[TBD]', status: 'not_stated' })
  const verifiedFact = (key: string, label: string, value: string): Fact => ({
    key, label, value, status: 'verified',
    source: { id: 'u1', title: 'Evidence', page: 3 }, quote: `Some quote mentioning ${value}`,
  })
  const ALL: AppMetadata = {
    studyTitle: 'A study of drug X', protocolNumber: 'MP-301', protocolVersion: '2.0', sponsor: 'Sponsor Ltd', investigationalProduct: 'Drug X',
    projectName: 'Project X', shortTitle: 'X-ONE', nctNumber: 'NCT00000001', therapeuticArea: 'Cardiology', regulatoryRegion: 'eu',
  }

  it('gets all ten app fields to the sections, with the Protocol plan facts', () => {
    const plan = JSON.parse(readFileSync(new URL('../../../../../../policy-packages/protocol-build-plan/build-plan.json', import.meta.url), 'utf8')) as { factSheet: { fields: Array<{ key: string; label: string }> } }
    const facts = withAppMetadata(plan.factSheet.fields.map(f => tbdFact(f.key, f.label)), ALL)
    const block = factSheetBlock({ extractedAt: '', model: '', sourceIds: [], facts })
    for (const v of ['A study of drug X', 'MP-301', '2.0', 'Sponsor Ltd', 'Drug X', 'NCT00000001']) expect(block).toContain(`: ${v} (from the project record`)
    expect(block.split('\n').at(-1)).toContain('context only')
    expect(block.split('\n').at(-1)).toContain('Project name: Project X; Project short name: X-ONE; Therapeutic area: Cardiology; Regulatory region: European Union')
  })

  it('a working label never fills or contradicts a study fact', () => {
    const facts = withAppMetadata([tbdFact('short_title', 'Short title'), verifiedFact('therapeutic_area', 'Therapeutic area', 'Oncology')], { shortTitle: 'demo test', therapeuticArea: 'Cardiology' })
    expect(facts[0]!.status).toBe('not_stated')
    expect(metadataConflicts(facts)).toEqual([])
  })

  it('never replaces a fact checked against a source, and reports the difference', () => {
    const facts = withAppMetadata([verifiedFact('protocol_number', 'Protocol number', 'MP-999')], { protocolNumber: 'MP-301' })
    expect(facts[0]).toMatchObject({ value: 'MP-999', source: { id: 'u1' }, appValue: 'MP-301' })
    expect(metadataConflicts(facts)).toEqual([{ fact: 'Protocol number', used: 'MP-999', source: 'Evidence', app: 'MP-301' }])
  })

  it('sees no difference in spelling or detail', () => {
    for (const [a, b] of [['MP-301', 'mp 301'], ['Drug X (code 12)', 'Drug X'], ['Sponsor', 'Sponsor Ltd.']]) {
      expect(metadataConflicts(withAppMetadata([verifiedFact('sponsor', 'Sponsor', a!)], { sponsor: b }))).toEqual([])
    }
    expect(metadataConflicts(withAppMetadata([verifiedFact('protocol_number', 'Protocol number', 'MP-301')], { protocolNumber: 'MP-30' }))).toHaveLength(1)
  })

  it('fills a fact whose check failed', () => {
    const failed: Fact = { key: 'sponsor', label: 'Sponsor', value: '[TBD]', status: 'failed_check', reason: 'r', claimed: 'c' }
    expect(withAppMetadata([failed], { sponsor: 'S Ltd' })[0]).toEqual({ key: 'sponsor', label: 'Sponsor', value: 'S Ltd', status: 'verified', source: { id: 'app:metadata', title: 'Project metadata (entered in the app)', page: null } })
  })

  it('matches whole names only', () => {
    const facts = withAppMetadata([tbdFact('comparator_sponsor', 'Comparator sponsor'), tbdFact('title_page_note', 'Title page note'), tbdFact('primary_endpoint', 'Primary endpoint')], { sponsor: 'S Ltd', studyTitle: 'T' })
    expect(facts.slice(0, 3).every(f => f.status === 'not_stated')).toBe(true)
    expect(facts.slice(3).map(f => f.key)).toEqual(['app_studyTitle', 'app_sponsor'])
  })

  it('leaves out empty fields, placeholders and a project name that repeats the title', () => {
    expect(withAppMetadata([], { sponsor: ' ', protocolNumber: 'TBD', protocolVersion: '[TBD: version]', investigationalProduct: 'N/A', regulatoryRegion: 'other', shortTitle: '—' })).toEqual([])
    expect(withAppMetadata([], { studyTitle: 'Same', projectName: 'same' })).toHaveLength(1)
  })

  it('run again, it follows the app: same values change nothing, an edited or emptied field is taken over', () => {
    const start = [tbdFact('sponsor', 'Sponsor'), verifiedFact('protocol_number', 'Protocol number', 'MP-999')]
    const once = withAppMetadata(start, { sponsor: 'A', protocolNumber: 'B', projectName: 'P' })
    expect(withAppMetadata(once, { sponsor: 'A', protocolNumber: 'B', projectName: 'P' })).toEqual(once)
    expect(withAppMetadata(once, { sponsor: 'C' })[0]!.value).toBe('C')
    expect(withAppMetadata(once, {})).toEqual(start)
  })

  it('studyIds gives each protocol and registry number on its own, from the checked facts and the app', () => {
    const facts = [verifiedFact('protocol_number', 'Protocol number', 'Protocol No. MP-301'), verifiedFact('registry_ids', 'Registry IDs', 'NCT01234567; EudraCT 2020-001234-12 (IND 123456)'), verifiedFact('sample_size', 'Sample size', '1200')]
    expect(studyIds(facts, { protocolNumber: 'MP-999' })).toEqual(['MP-301', 'NCT01234567', '2020-001234-12', '123456'])
    expect(studyIds([tbdFact('protocol_number', 'Protocol number')], { protocolNumber: 'MP-301' })).toEqual(['MP-301'])
    expect(studyIds([], { protocolNumber: 'MP-301', sponsor: 'S1 Ltd' })).toEqual(['MP-301'])
    expect(studyIds([tbdFact('protocol_number', 'Protocol number')], {})).toEqual([])
  })
})
