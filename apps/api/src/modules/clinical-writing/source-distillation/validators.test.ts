import { describe, expect, it } from 'vitest'
import { checkTocAnchor, runLayerA, stripNumerics, validateSchema } from '../../../../../worker/src/jobs/source-distillation/validators.js'

describe('validateSchema', () => {
  it('accepts a minimally correct record', () => {
    const { value, report } = validateSchema({
      sections: [{ id: 's1', number: '1', title: 'Introduction' }],
    })
    expect(report.ok).toBe(true)
    expect(report.errors).toEqual([])
    expect(value.sections).toHaveLength(1)
    expect(value.sections[0]).toEqual({ id: 's1', number: '1', title: 'Introduction' })
  })

  it('drops invalid sections individually rather than failing the whole record', () => {
    const { value, report } = validateSchema({
      sections: [
        { id: 's1', number: '1', title: 'Introduction' },         // ok
        { id: 'bad id!', number: '2', title: 'Bad' },             // id fails regex
        { id: 's3', number: '3', title: '' },                     // empty title
        { id: 's1', number: '4', title: 'dup id' },               // duplicate
        null,                                                      // not an object
      ],
    })
    expect(value.sections).toHaveLength(1)
    expect(report.ok).toBe(false)
    expect(report.errors.length).toBeGreaterThanOrEqual(3)
  })

  it('keeps front-matter sections that have no numeric section number (title page, TOC, abbreviations)', () => {
    // ICH E3 / M11 protocols and CSRs legitimately carry unnumbered front
    // matter — "Title Page", "Protocol Approval", "Table of Contents",
    // "Abbreviations". A distilled record that drops them loses the outline.
    const { value, report } = validateSchema({
      sections: [
        { id: 'title_page',          number: '',  title: 'Title Page' },
        { id: 'protocol_approval',   number: '',  title: 'Protocol Approval' },
        { id: 'abbreviations',       number: '',  title: 'Abbreviations' },
        { id: 's1',                  number: '1', title: 'Introduction' },
      ],
    })
    expect(report.ok).toBe(true)
    expect(report.errors).toEqual([])
    expect(value.sections).toHaveLength(4)
    expect(value.sections.map(s => s.id)).toEqual(['title_page', 'protocol_approval', 'abbreviations', 's1'])
    expect(value.sections[0]!.number).toBe('')
  })

  it('returns a hard failure when the root is not an object', () => {
    expect(validateSchema(null).report.ok).toBe(false)
    expect(validateSchema('string').report.ok).toBe(false)
    expect(validateSchema([{ id: 's1' }]).report.ok).toBe(false)
  })

  it('returns a hard failure when every section is invalid (no survivors)', () => {
    const { value, report } = validateSchema({
      sections: [{ id: 'bad id!', number: '', title: 'x' }],
    })
    expect(value.sections).toHaveLength(0)
    expect(report.ok).toBe(false)
    expect(report.errors.join(' ')).toContain('no valid sections')
  })

  it('preserves optional fields (style, mustMention, avoid, tables, wholeDocStyle)', () => {
    const { value, report } = validateSchema({
      wholeDocStyle: ['Use past tense for completed study steps.', 'No first-person pronouns.'],
      sections: [{
        id: 's1', number: '1', title: 'Introduction',
        style: 'Formal academic voice; short paragraphs.',
        mustMention: ['objective', 'rationale', '  '],
        avoid: ['marketing language'],
        tables: [{ headers: ['Assessment', 'Visit'], rowPatternHint: 'one row per assessment' }],
      }],
    })
    expect(report.ok).toBe(true)
    expect(value.wholeDocStyle).toEqual(['Use past tense for completed study steps.', 'No first-person pronouns.'])
    expect(value.sections[0]!.style).toBe('Formal academic voice; short paragraphs.')
    expect(value.sections[0]!.mustMention).toEqual(['objective', 'rationale'])        // blank filtered
    expect(value.sections[0]!.tables?.[0]?.headers).toEqual(['Assessment', 'Visit'])
  })

  it('truncates past the per-section limit (max 200)', () => {
    const many = Array.from({ length: 205 }, (_, i) => ({ id: `s${i}`, number: String(i + 1), title: `T${i}` }))
    const { value, report } = validateSchema({ sections: many })
    expect(value.sections).toHaveLength(200)
    expect(report.errors.join(' ')).toContain('truncated')
  })
})

describe('stripNumerics — fact-leak guard', () => {
  it('strips dates, trial IDs, CAS, doses, patient counts, decimals, 3+ digit integers', () => {
    const { value, report } = stripNumerics({
      sections: [{
        id: 's1', number: '1', title: 'Introduction',
        style: 'Study ran from 2023-04-12 to 2024-03-01. 128 patients (n=128). Dose 400 mg/kg/day.',
        mustMention: ['NCT01234567', 'EudraCT 2024-001234-56', 'CAS 15687-27-1', 'p=0.023'],
      }],
    })
    const style = value.sections[0]!.style!
    // Numeric tokens are replaced with safe placeholders
    expect(style).not.toContain('2023-04-12')
    expect(style).not.toContain('2024-03-01')
    expect(style).not.toContain('128')
    expect(style).not.toContain('400')
    expect(style).toContain('[DATE]')
    expect(style).toContain('[NUM]')
    expect(style).toContain('[QTY]')
    expect(style).toMatch(/n=\[N\]/)
    const mm = value.sections[0]!.mustMention!
    // NCT id is fully replaced (whole token matches); EudraCT / CAS / p= keep their
    // text prefix because only the trailing numeric was the match target.
    expect(mm[0]).toBe('[TRIAL-ID]')
    expect(mm[1]).toBe('EudraCT [TRIAL-ID]')
    expect(mm[2]).toBe('CAS [CAS]')
    expect(mm[3]).toBe('p=[NUM]')
    expect(report.totalMatches).toBeGreaterThan(0)
  })

  it('does not alter plain structural text', () => {
    const { value, report } = stripNumerics({
      sections: [{
        id: 's1', number: '1', title: 'Introduction',
        style: 'Formal academic voice; short paragraphs; cite inline.',
        mustMention: ['objective', 'rationale'],
      }],
    })
    expect(value.sections[0]!.style).toBe('Formal academic voice; short paragraphs; cite inline.')
    expect(report.totalMatches).toBe(0)
  })

  it('reports matches per-field for debugging a leaky distillation', () => {
    const { report } = stripNumerics({
      sections: [{ id: 's1', number: '1', title: 'T', style: '400 mg/kg + 123 patients (n=12)' }],
    })
    expect(report.byField['sections.s1.style']).toBeGreaterThan(0)
    expect(report.byField['pattern:dose-conc']).toBeGreaterThan(0)
  })
})

describe('checkTocAnchor', () => {
  const toc = [
    { number: '1',   title: 'Introduction' },
    { number: '2',   title: 'Study design' },
    { number: '2.1', title: 'Objectives' },
  ]

  it('keeps distilled sections whose number OR title is in the source TOC', () => {
    const { value, report } = checkTocAnchor({
      sections: [
        { id: 's1', number: '1',   title: 'Introduction' },         // matches both
        { id: 's2', number: '9.9', title: 'Objectives' },           // matches by title
        { id: 's3', number: '2.1', title: 'Different wording' },    // matches by number
      ],
    }, toc)
    expect(value.sections).toHaveLength(3)
    expect(report.ok).toBe(true)
    expect(report.matched).toBe(3)
  })

  it('drops distilled sections that the source TOC does not carry', () => {
    const { value, report } = checkTocAnchor({
      sections: [
        { id: 's1', number: '1',    title: 'Introduction' },
        { id: 'xx', number: '99',   title: 'Hallucinated' },
      ],
    }, toc)
    expect(value.sections.map(s => s.id)).toEqual(['s1'])
    expect(report.ok).toBe(false)
    expect(report.unmatched).toEqual(['xx'])
  })

  it('passes with a note when the source has no extractable TOC', () => {
    const { value, report } = checkTocAnchor({
      sections: [{ id: 's1', number: '1', title: 'Introduction' }],
    }, [])
    expect(report.ok).toBe(true)
    expect(value.sections).toHaveLength(1)
  })

  it('normalises casing + whitespace + §-prefix for the anchor compare', () => {
    const { report } = checkTocAnchor({
      sections: [{ id: 's1', number: '§2', title: 'STUDY DESIGN  ' }],
    }, toc)
    expect(report.matched).toBe(1)
  })
})

describe('runLayerA — full pipeline', () => {
  it('passes for a clean record aligned with the TOC', () => {
    const { value, results } = runLayerA({
      sections: [
        { id: 's1', number: '1', title: 'Introduction', style: 'Formal voice.' },
        { id: 's2', number: '2', title: 'Study design', style: 'Describe the design concisely.' },
      ],
    }, [
      { number: '1', title: 'Introduction' },
      { number: '2', title: 'Study design' },
    ])
    expect(results.pass).toBe(true)
    expect(results.schema.ok).toBe(true)
    expect(results.tocAnchor.ok).toBe(true)
    expect(value.sections).toHaveLength(2)
  })

  it('fails hard when a hallucinated section is present AND strips numerics along the way', () => {
    const { value, results } = runLayerA({
      sections: [
        { id: 's1', number: '1', title: 'Introduction', style: 'Study ran in 2023 with 128 patients.' },
        { id: 'xx', number: '99', title: 'Fake' },
      ],
    }, [{ number: '1', title: 'Introduction' }])
    // schema was fine; strip did its job; TOC failed → overall pass=false
    expect(results.pass).toBe(false)
    expect(results.tocAnchor.unmatched).toEqual(['xx'])
    expect(value.sections).toHaveLength(1)
    expect(value.sections[0]!.style).not.toContain('128')
    expect(results.strip.totalMatches).toBeGreaterThan(0)
  })
})
