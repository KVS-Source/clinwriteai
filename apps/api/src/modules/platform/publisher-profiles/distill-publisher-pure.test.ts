// Tests for the pure helpers in apps/worker/src/jobs/publisher-distill-common.ts
// (migration 127, 2026-12-04). The Claude call lives in the worker; these
// helpers wrap the JSON-parse / fact-scrub / sanitise pipeline the worker
// runs on the raw response before writing to the PublisherProfile row.
//
// Mirror of distill-template-verifier.test.ts — pure in, pure out, no
// mocks needed.

import { describe, expect, it } from 'vitest'
import {
  stripJsonFence,
  parsePublisherExtractResponse,
  scrubPublisherFormatRules,
  sanitisePublisherExtract,
  PUBLISHER_CITATION_STYLES,
} from '../../../../../worker/src/jobs/publisher-distill-common.js'

// ────────────────────────────────────────────────────────────────────────
// stripJsonFence

describe('stripJsonFence', () => {
  it('strips a ```json fence', () => {
    const wrapped = '```json\n{"a":1}\n```'
    expect(stripJsonFence(wrapped)).toBe('{"a":1}')
  })
  it('strips a bare ``` fence', () => {
    expect(stripJsonFence('```\n{"a":1}\n```')).toBe('{"a":1}')
  })
  it('passes raw JSON through unchanged', () => {
    expect(stripJsonFence('{"a":1}')).toBe('{"a":1}')
  })
  it('does nothing when only a partial fence is present', () => {
    expect(stripJsonFence('```\n{"a":1}')).toBe('```\n{"a":1}')
  })
})

// ────────────────────────────────────────────────────────────────────────
// parsePublisherExtractResponse

describe('parsePublisherExtractResponse', () => {
  it('extracts all four fields when the JSON is well-formed', () => {
    const resp = JSON.stringify({
      formatRules:      { abstract: 'Max 250 words.' },
      wordCountCaps:    { abstract: 250 },
      citationStyle:    'numbered',
      sectionOverrides: { methods: { rename: 'Materials and Methods' } },
    })
    const got = parsePublisherExtractResponse(resp)
    expect('ok' in got).toBe(true)
    if ('ok' in got) {
      expect(got.ok.formatRules).toEqual({ abstract: 'Max 250 words.' })
      expect(got.ok.wordCountCaps).toEqual({ abstract: 250 })
      expect(got.ok.citationStyle).toBe('numbered')
      expect(got.ok.sectionOverrides).toEqual({ methods: { rename: 'Materials and Methods' } })
    }
  })

  it('tolerates markdown fences', () => {
    const resp = '```json\n{"formatRules":{"abstract":"Max 250 words."}}\n```'
    const got = parsePublisherExtractResponse(resp)
    expect('ok' in got).toBe(true)
  })

  it('fails on unparseable JSON', () => {
    const got = parsePublisherExtractResponse('not json at all')
    expect('fail' in got).toBe(true)
    if ('fail' in got) expect(got.fail).toMatch(/^json_parse:/)
  })

  it('fails when the top level is an array', () => {
    const got = parsePublisherExtractResponse('[]')
    expect('fail' in got).toBe(true)
    if ('fail' in got) expect(got.fail).toMatch(/top-level JSON object/)
  })

  it('tolerates missing optional fields', () => {
    const got = parsePublisherExtractResponse('{"formatRules":{}}')
    expect('ok' in got).toBe(true)
    if ('ok' in got) {
      expect(got.ok.formatRules).toEqual({})
      expect(got.ok.wordCountCaps).toBeUndefined()
      expect(got.ok.citationStyle).toBeUndefined()
      expect(got.ok.sectionOverrides).toBeUndefined()
    }
  })
})

// ────────────────────────────────────────────────────────────────────────
// scrubPublisherFormatRules

describe('scrubPublisherFormatRules', () => {
  it('leaves clean rules untouched', () => {
    const rules = { abstract: 'Max 250 words. Single paragraph. Vancouver citations.' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules).toEqual(rules)
    expect(got.report.totalMatches).toBe(0)
  })

  it('strips dose-concentration leakage', () => {
    const rules = { methods: 'Report primary endpoint results. Doses: 50mg BID.' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules.methods).toContain('[QTY]')
    expect(got.formatRules.methods).not.toContain('50mg')
    expect(got.report.totalMatches).toBeGreaterThan(0)
    expect(got.report.byKey['pattern:dose-conc']).toBe(1)
  })

  it('strips NCT trial IDs', () => {
    const rules = { methods: 'State the registration number (NCT01234567).' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules.methods).toContain('[TRIAL-ID]')
    expect(got.report.byKey['pattern:nct-id']).toBe(1)
  })

  it('strips ISO dates and EU-format dates', () => {
    const rules = { header: 'Submission deadline: 2026-03-15 (or 15/03/2026).' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules.header).toContain('[DATE]')
    expect(got.report.byKey['pattern:date-iso']).toBe(1)
    expect(got.report.byKey['pattern:date-eu']).toBe(1)
  })

  it('strips patient-count n= shapes', () => {
    const rules = { methods: 'Report enrolment (n=250) in the first sentence.' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules.methods).toContain('n=[N]')
    expect(got.formatRules.methods).not.toContain('n=250')
  })

  it('leaves legitimate style numerics untouched', () => {
    // Font size + line spacing are legitimate style specs — must NOT be
    // stripped. (Compare to the template scrubber which does strip 3+
    // digit integers; publisher scrubber omits that rule for this reason.)
    const rules = { whole_doc: 'Use 12pt Arial with 1.5 line spacing. Page margins 2.54 cm.' }
    const got = scrubPublisherFormatRules(rules)
    expect(got.formatRules.whole_doc).toBe('Use 12pt Arial with 1.5 line spacing. Page margins 2.54 cm.')
    expect(got.report.totalMatches).toBe(0)
  })

  it('does not mutate the input', () => {
    const rules = { methods: 'Dose level 50mg once daily.' }
    const copy = { ...rules }
    scrubPublisherFormatRules(rules)
    expect(rules).toEqual(copy)
  })
})

// ────────────────────────────────────────────────────────────────────────
// sanitisePublisherExtract

describe('sanitisePublisherExtract', () => {
  it('keeps a well-formed payload intact', () => {
    const got = sanitisePublisherExtract({
      formatRules:      { abstract: 'Max 250 words.', methods: 'Past tense.' },
      wordCountCaps:    { abstract: 250, body: 3000 },
      citationStyle:    'numbered',
      sectionOverrides: { methods: { rename: 'Materials and Methods' } },
    })
    expect(got.formatRules).toEqual({ abstract: 'Max 250 words.', methods: 'Past tense.' })
    expect(got.wordCountCaps).toEqual({ abstract: 250, body: 3000 })
    expect(got.citationStyle).toBe('numbered')
    expect(got.sectionOverrides).toEqual({ methods: { rename: 'Materials and Methods' } })
    expect(got.report.droppedFormatRuleKeys).toEqual([])
    expect(got.report.droppedWordCapKeys).toEqual([])
    expect(got.report.droppedSectionOverrideKeys).toEqual([])
    expect(got.report.droppedCitationStyle).toBe(false)
  })

  it('returns empty records when input is empty', () => {
    const got = sanitisePublisherExtract({})
    expect(got.formatRules).toEqual({})
    expect(got.wordCountCaps).toEqual({})
    expect(got.citationStyle).toBeNull()
    expect(got.sectionOverrides).toEqual({})
  })

  it('drops bad formatRule values (non-string, empty, too long)', () => {
    const got = sanitisePublisherExtract({
      formatRules: {
        good:   'Max 250 words.',
        bad1:   123 as unknown as string,
        empty:  '',
        toolong: 'x'.repeat(2_001),
      },
    })
    expect(got.formatRules).toEqual({ good: 'Max 250 words.' })
    expect(got.report.droppedFormatRuleKeys.sort()).toEqual(['bad1', 'empty', 'toolong'])
  })

  it('drops bad section keys (non-slug)', () => {
    const got = sanitisePublisherExtract({
      formatRules: {
        'valid_key':     'ok rule',
        'has spaces':    'bad key',
        '!bang':         'bad key',
      },
    })
    expect(got.formatRules).toEqual({ valid_key: 'ok rule' })
    expect(got.report.droppedFormatRuleKeys.sort()).toEqual(['!bang', 'has spaces'])
  })

  it('drops word caps outside [1, 100_000] range and non-integers', () => {
    const got = sanitisePublisherExtract({
      wordCountCaps: {
        abstract: 250,
        zero:     0,
        negative: -1,
        huge:     100_001,
        float:    1.5,
        notnum:   'ten' as unknown as number,
      },
    })
    expect(got.wordCountCaps).toEqual({ abstract: 250 })
    expect(got.report.droppedWordCapKeys.sort()).toEqual(['float', 'huge', 'negative', 'notnum', 'zero'])
  })

  it('normalises citationStyle synonyms', () => {
    expect(sanitisePublisherExtract({ citationStyle: 'Author-Year' }).citationStyle).toBe('author_year')
    expect(sanitisePublisherExtract({ citationStyle: 'Harvard' }).citationStyle).toBe('author_year')
    expect(sanitisePublisherExtract({ citationStyle: 'author date' }).citationStyle).toBe('author_year')
    expect(sanitisePublisherExtract({ citationStyle: 'AMA' }).citationStyle).toBe('ama')
    expect(sanitisePublisherExtract({ citationStyle: 'vancouver' }).citationStyle).toBe('vancouver')
  })

  it('nullifies an unknown citationStyle and flags it', () => {
    const got = sanitisePublisherExtract({ citationStyle: 'bibtex' })
    expect(got.citationStyle).toBeNull()
    expect(got.report.droppedCitationStyle).toBe(true)
  })

  it('returns null without flagging when citationStyle is missing', () => {
    const got = sanitisePublisherExtract({})
    expect(got.citationStyle).toBeNull()
    expect(got.report.droppedCitationStyle).toBe(false)
  })

  it('drops sectionOverrides missing any directive', () => {
    const got = sanitisePublisherExtract({
      sectionOverrides: {
        good:     { rename: 'Materials and Methods' },
        hideOnly: { hide: true },
        empty:    {},
        notObj:   'bad' as unknown,
      },
    })
    expect(Object.keys(got.sectionOverrides).sort()).toEqual(['good', 'hideOnly'])
    expect(got.report.droppedSectionOverrideKeys.sort()).toEqual(['empty', 'notObj'])
  })

  it('accepts insertBeforeKey / insertAfterKey directives', () => {
    const got = sanitisePublisherExtract({
      sectionOverrides: {
        acknowledgments: { insertBeforeKey: 'references' },
        appendix:        { insertAfterKey: 'references' },
      },
    })
    expect(got.sectionOverrides.acknowledgments?.insertBeforeKey).toBe('references')
    expect(got.sectionOverrides.appendix?.insertAfterKey).toBe('references')
  })

  it('exports every citation style constant', () => {
    expect(PUBLISHER_CITATION_STYLES).toEqual([
      'numbered', 'author_year', 'ama', 'vancouver', 'apa', 'chicago',
    ])
  })
})
