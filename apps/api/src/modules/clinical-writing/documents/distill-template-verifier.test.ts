// Tests for Phase 4 of the unified template distiller (second-pass
// verifier, 2026-12-03). Only the pure helpers are covered here —
// the Claude call is an integration concern. These helpers are the
// hallucination firewall for template extractions (mirror of the
// ExampleDistillation verifier for source files).

import { describe, expect, it } from 'vitest'
import {
  flattenSectionsToClaims,
  parseVerifierResponse,
  applyVerifierDrops,
  scrubTemplateFacts,
  type ParsedSection,
  type TemplateClaim,
} from '../../../../../worker/src/jobs/template-distill-common.js'

const baseSection = (over: Partial<ParsedSection> = {}): ParsedSection => ({
  id:     over.id     ?? 's1',
  number: over.number ?? '1',
  title:  over.title  ?? 'Section one',
  ...over,
})

describe('flattenSectionsToClaims', () => {
  it('emits one claim per non-empty NL field per section', () => {
    const sections: ParsedSection[] = [
      baseSection({ id: 's1', instructions: 'Cover the primary endpoint.' }),
      baseSection({ id: 's2', guidance: 'Use active voice.', formatRules: 'Vancouver numbered citations.' }),
    ]
    const claims = flattenSectionsToClaims(sections)
    expect(claims).toHaveLength(3)
    expect(claims[0]).toMatchObject({ sectionId: 's1', field: 'instructions', path: 'sections.s1.instructions' })
    expect(claims[1]).toMatchObject({ sectionId: 's2', field: 'guidance' })
    expect(claims[2]).toMatchObject({ sectionId: 's2', field: 'formatRules' })
  })

  it('skips sections with no NL fields (structural-only rows)', () => {
    const sections: ParsedSection[] = [baseSection(), baseSection({ id: 's2' })]
    expect(flattenSectionsToClaims(sections)).toHaveLength(0)
  })

  it('treats whitespace-only fields as absent', () => {
    const sections: ParsedSection[] = [
      baseSection({ instructions: '   ', guidance: '\n\t' }),
    ]
    expect(flattenSectionsToClaims(sections)).toHaveLength(0)
  })
})

describe('parseVerifierResponse', () => {
  const claims: TemplateClaim[] = [
    { path: 'sections.s1.instructions', text: 'Cover the primary endpoint.', field: 'instructions', sectionId: 's1' },
    { path: 'sections.s2.guidance',     text: 'Use active voice.',           field: 'guidance',     sectionId: 's2' },
    { path: 'sections.s2.formatRules',  text: 'Vancouver numbered.',         field: 'formatRules',  sectionId: 's2' },
  ]

  it('marks all claims supported when the model agrees', () => {
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 2, supported: true },
      { n: 3, supported: true },
    ])
    const r = parseVerifierResponse(raw, claims)
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.supportedCount).toBe(3)
      expect(r.ok.unsupportedCount).toBe(0)
      expect(r.ok.supportRatio).toBe(1)
      expect(r.ok.unsupported).toEqual([])
    }
  })

  it('collects unsupported claims with their path + reason', () => {
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 2, supported: false, reason: 'Exemplar is written in passive voice throughout.' },
      { n: 3, supported: false },
    ])
    const r = parseVerifierResponse(raw, claims)
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.supportedCount).toBe(1)
      expect(r.ok.unsupportedCount).toBe(2)
      expect(r.ok.supportRatio).toBeCloseTo(1 / 3, 2)
      expect(r.ok.unsupported.map(u => u.path)).toEqual([
        'sections.s2.guidance',
        'sections.s2.formatRules',
      ])
      expect(r.ok.unsupported[0]!.reason).toContain('passive voice')
      expect(r.ok.unsupported[1]!.reason).toBeUndefined()
    }
  })

  it('strips markdown fences before parsing', () => {
    const raw = "```json\n[{\"n\":1,\"supported\":true},{\"n\":2,\"supported\":true},{\"n\":3,\"supported\":true}]\n```"
    const r = parseVerifierResponse(raw, claims)
    expect('ok' in r).toBe(true)
  })

  it('ignores entries with out-of-range n', () => {
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 42, supported: false, reason: 'hallucinated index' },
    ])
    const r = parseVerifierResponse(raw, claims)
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.supportedCount).toBe(1)
      expect(r.ok.unsupportedCount).toBe(0)
      expect(r.ok.claimsTotal).toBe(3)
    }
  })

  it('deduplicates repeated n values (verifier double-answered)', () => {
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 1, supported: false },
    ])
    const r = parseVerifierResponse(raw, claims)
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.supportedCount).toBe(1)
      expect(r.ok.unsupportedCount).toBe(0)
    }
  })

  it('returns fail on non-array top-level', () => {
    const raw = JSON.stringify({ supported: true })
    const r = parseVerifierResponse(raw, claims)
    expect('fail' in r).toBe(true)
  })

  it('returns fail on invalid JSON', () => {
    const r = parseVerifierResponse('not json at all', claims)
    expect('fail' in r).toBe(true)
  })

  it('full-support on empty claims list returns ratio=1 (safe default)', () => {
    const r = parseVerifierResponse('[]', [])
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.claimsTotal).toBe(0)
      expect(r.ok.supportRatio).toBe(1)
    }
  })
})

describe('applyVerifierDrops', () => {
  const sections: ParsedSection[] = [
    { id: 's1', number: '1', title: 'Methods', instructions: 'Cover randomisation.' },
    { id: 's2', number: '2', title: 'Results', guidance: 'Use active voice.', formatRules: 'Vancouver numbered.' },
    { id: 's3', number: '3', title: 'Discussion', instructions: 'Interpret the primary endpoint.', guidance: 'Match tone of Lancet exemplar.' },
  ]

  it('drops only the specific field the verifier rejected', () => {
    const { sections: out, dropped } = applyVerifierDrops(sections, [
      { path: 'sections.s2.formatRules', text: 'Vancouver numbered.', sectionId: 's2', field: 'formatRules', reason: 'exemplar uses author-year' },
    ])
    expect(dropped).toBe(1)
    const s2 = out.find(s => s.id === 's2')!
    expect(s2.guidance).toBe('Use active voice.')
    expect(s2.formatRules).toBeUndefined()
    // Other sections untouched.
    expect(out.find(s => s.id === 's1')!.instructions).toBe('Cover randomisation.')
  })

  it('drops multiple fields on the same section', () => {
    const { sections: out, dropped } = applyVerifierDrops(sections, [
      { path: 'sections.s3.instructions', text: 'x', sectionId: 's3', field: 'instructions' },
      { path: 'sections.s3.guidance',     text: 'y', sectionId: 's3', field: 'guidance' },
    ])
    expect(dropped).toBe(2)
    const s3 = out.find(s => s.id === 's3')!
    expect(s3.instructions).toBeUndefined()
    expect(s3.guidance).toBeUndefined()
    // Structural fields preserved.
    expect(s3.title).toBe('Discussion')
  })

  it('is a no-op when unsupported list is empty', () => {
    const { sections: out, dropped } = applyVerifierDrops(sections, [])
    expect(dropped).toBe(0)
    expect(out).toEqual(sections)
  })

  it('ignores drops pointing at a non-existent section', () => {
    const { sections: out, dropped } = applyVerifierDrops(sections, [
      { path: 'sections.sX.instructions', text: 'x', sectionId: 'sX', field: 'instructions' },
    ])
    expect(dropped).toBe(0)
    expect(out).toEqual(sections)
  })

  it('is pure — does not mutate the input array', () => {
    const before = JSON.parse(JSON.stringify(sections))
    applyVerifierDrops(sections, [
      { path: 'sections.s1.instructions', text: 'x', sectionId: 's1', field: 'instructions' },
    ])
    expect(sections).toEqual(before)
  })
})

describe('scrubTemplateFacts — deterministic fact firewall', () => {
  const makeSec = (over: Partial<ParsedSection>): ParsedSection => ({
    id: 's1', number: '1', title: 'Methods', ...over,
  })

  it('tokenises ISO dates in guidance', () => {
    const { sections, report } = scrubTemplateFacts([
      makeSec({ guidance: 'Describe the enrolment period starting 2023-04-12.' }),
    ])
    expect(sections[0]!.guidance).toBe('Describe the enrolment period starting [DATE].')
    expect(report.totalMatches).toBe(1)
    expect(report.byKey['pattern:date-iso']).toBe(1)
  })

  it('tokenises NCT trial IDs + EudraCT ids in instructions', () => {
    const { sections, report } = scrubTemplateFacts([
      makeSec({ instructions: 'Reference trial NCT01234567 and 2024-001234-56.' }),
    ])
    expect(sections[0]!.instructions).toBe('Reference trial [TRIAL-ID] and [TRIAL-ID].')
    expect(report.byKey['pattern:nct-id']).toBe(1)
    expect(report.byKey['pattern:eudract-id']).toBe(1)
  })

  it('tokenises doses + percentages in guidance', () => {
    const { sections } = scrubTemplateFacts([
      makeSec({ guidance: 'State the 100 mg BID regimen; response rate was 42.5%.' }),
    ])
    // 100 mg → [QTY], 42.5% → [QTY]
    expect(sections[0]!.guidance).toBe('State the [QTY] BID regimen; response rate was [QTY].')
  })

  it('tokenises n=X patient counts', () => {
    const { sections, report } = scrubTemplateFacts([
      makeSec({ guidance: 'Report the ITT population (n=128).' }),
    ])
    expect(sections[0]!.guidance).toBe('Report the ITT population (n=[N]).')
    expect(report.byKey['pattern:patient-n']).toBe(1)
  })

  it('tokenises decimals (p-values, hazard ratios)', () => {
    const { sections } = scrubTemplateFacts([
      makeSec({ guidance: 'Primary endpoint p=0.023; HR 0.68 (95% CI 0.51-0.91).' }),
    ])
    expect(sections[0]!.guidance).toContain('[NUM]')
    expect(sections[0]!.guidance).not.toContain('0.023')
    expect(sections[0]!.guidance).not.toContain('0.68')
  })

  it('leaves formatRules untouched (numeric formatting metadata is legitimate)', () => {
    const { sections, report } = scrubTemplateFacts([
      makeSec({ formatRules: 'Use 12pt Arial, 1.5 line-height, 150% paragraph spacing.' }),
    ])
    expect(sections[0]!.formatRules).toBe('Use 12pt Arial, 1.5 line-height, 150% paragraph spacing.')
    expect(report.totalMatches).toBe(0)
  })

  it('is a no-op on sections with no NL fields', () => {
    const { sections, report } = scrubTemplateFacts([makeSec({})])
    expect(sections[0]).toEqual({ id: 's1', number: '1', title: 'Methods' })
    expect(report.totalMatches).toBe(0)
  })

  it('does not mutate the input array', () => {
    const input: ParsedSection[] = [makeSec({ guidance: 'Study NCT01234567 enrolled n=42.' })]
    const before = JSON.parse(JSON.stringify(input))
    scrubTemplateFacts(input)
    expect(input).toEqual(before)
  })

  it('aggregates per-field + per-pattern counts', () => {
    const { report } = scrubTemplateFacts([
      makeSec({ id: 's1', guidance: 'NCT01234567 enrolled n=42 on 2023-05-01.' }),
      makeSec({ id: 's2', instructions: 'Dose was 400 mg/kg.' }),
    ])
    expect(report.totalMatches).toBe(4)
    expect(report.byKey['sections.s1.guidance']).toBe(3)
    expect(report.byKey['sections.s2.instructions']).toBe(1)
    expect(report.byKey['pattern:nct-id']).toBe(1)
    expect(report.byKey['pattern:patient-n']).toBe(1)
    expect(report.byKey['pattern:date-iso']).toBe(1)
    expect(report.byKey['pattern:dose-conc']).toBe(1)
  })

  it('leaves clean guidance unchanged', () => {
    const clean = 'Write in active voice; cite primary sources; keep paragraphs to 4-6 sentences.'
    const { sections, report } = scrubTemplateFacts([makeSec({ guidance: clean })])
    expect(sections[0]!.guidance).toBe(clean)
    expect(report.totalMatches).toBe(0)
  })
})
