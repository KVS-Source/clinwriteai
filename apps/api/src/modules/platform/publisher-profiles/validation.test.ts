// Tests for the PublisherProfile validation rails (migration 127,
// 2026-12-04). Every gate the distiller passes through on its way from
// Claude's raw output to the publisher_profiles row.

import { describe, expect, it } from 'vitest'
import {
  parsePublisherFormatRules,
  parsePublisherWordCountCaps,
  parsePublisherCitationStyle,
  parsePublisherSectionOverrides,
  parsePublisherBuildPlanDelta,
  validatePublisherParsedOutput,
} from './validation.js'

describe('parsePublisherFormatRules', () => {
  it('accepts a valid record of section → rule string', () => {
    const r = parsePublisherFormatRules({
      abstract: 'Max 250 words. Single paragraph. Structured headings.',
      methods:  'Past tense. Vancouver-numbered citations.',
    })
    expect('ok' in r).toBe(true)
    if ('ok' in r) expect(Object.keys(r.ok)).toHaveLength(2)
  })

  it('treats null / undefined as empty', () => {
    expect(parsePublisherFormatRules(null)).toEqual({ ok: {} })
    expect(parsePublisherFormatRules(undefined)).toEqual({ ok: {} })
  })

  it('rejects a section key with spaces', () => {
    const r = parsePublisherFormatRules({ 'bad key': 'rules' })
    expect('fail' in r).toBe(true)
  })

  it('rejects an empty rule string', () => {
    const r = parsePublisherFormatRules({ abstract: '' })
    expect('fail' in r).toBe(true)
  })

  it('rejects a rule over 2000 chars', () => {
    const r = parsePublisherFormatRules({ abstract: 'x'.repeat(2_001) })
    expect('fail' in r).toBe(true)
  })

  it('rejects more than 200 section keys (hallucination guard)', () => {
    const big: Record<string, string> = {}
    for (let i = 0; i < 201; i += 1) big[`s${i}`] = 'rule'
    const r = parsePublisherFormatRules(big)
    expect('fail' in r).toBe(true)
  })

  it('rejects non-string rule values', () => {
    const r = parsePublisherFormatRules({ abstract: 250 })
    expect('fail' in r).toBe(true)
  })
})

describe('parsePublisherWordCountCaps', () => {
  it('accepts positive integer caps', () => {
    const r = parsePublisherWordCountCaps({ abstract: 250, body: 3000, references: 50 })
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok.abstract).toBe(250)
      expect(r.droppedKeys).toEqual([])
    }
  })

  it('drops zero / negative / excessively large caps individually, keeps the rest', () => {
    const r = parsePublisherWordCountCaps({ abstract: 250, body: 0, tables: 500_000, refs: -1 })
    expect('ok' in r).toBe(true)
    if ('ok' in r) {
      expect(r.ok).toEqual({ abstract: 250 })
      expect(r.droppedKeys.sort()).toEqual(['body', 'refs', 'tables'])
    }
  })

  it('rejects non-numeric values wholesale', () => {
    const r = parsePublisherWordCountCaps({ abstract: 'two hundred' })
    expect('fail' in r).toBe(true)
  })

  it('treats null as empty record', () => {
    const r = parsePublisherWordCountCaps(null)
    expect('ok' in r && r.ok).toEqual({})
  })
})

describe('parsePublisherCitationStyle', () => {
  it('accepts the canonical enum values', () => {
    for (const style of ['numbered', 'author_year', 'ama', 'vancouver', 'apa', 'chicago']) {
      const r = parsePublisherCitationStyle(style)
      expect('ok' in r && r.ok).toBe(style)
    }
  })

  it('normalises common synonyms', () => {
    expect(parsePublisherCitationStyle('Author-Year')).toEqual({ ok: 'author_year' })
    expect(parsePublisherCitationStyle('author date')).toEqual({ ok: 'author_year' })
    expect(parsePublisherCitationStyle('Harvard')).toEqual({ ok: 'author_year' })
    expect(parsePublisherCitationStyle('AMA')).toEqual({ ok: 'ama' })
  })

  it('accepts null → null', () => {
    expect(parsePublisherCitationStyle(null)).toEqual({ ok: null })
    expect(parsePublisherCitationStyle(undefined)).toEqual({ ok: null })
  })

  it('rejects unknown styles with an informative message', () => {
    const r = parsePublisherCitationStyle('turabian')
    expect('fail' in r).toBe(true)
    if ('fail' in r) expect(r.fail).toContain('citationStyle')
  })
})

describe('parsePublisherSectionOverrides', () => {
  it('accepts valid overrides', () => {
    const r = parsePublisherSectionOverrides({
      methods: { rename: 'Materials and Methods' },
      conflicts_of_interest: { insertBeforeKey: 'references' },
      ethics: { hide: true },
    })
    expect('ok' in r).toBe(true)
    if ('ok' in r) expect(Object.keys(r.ok)).toHaveLength(3)
  })

  it('rejects an override with none of the four actions', () => {
    const r = parsePublisherSectionOverrides({ methods: {} })
    expect('fail' in r).toBe(true)
  })

  it('rejects an override with invalid insertBeforeKey slug', () => {
    const r = parsePublisherSectionOverrides({ methods: { insertBeforeKey: 'bad slug' } })
    expect('fail' in r).toBe(true)
  })

  it('null / undefined → empty record', () => {
    expect(parsePublisherSectionOverrides(null)).toEqual({ ok: {} })
  })
})

describe('parsePublisherBuildPlanDelta', () => {
  it('accepts a valid delta', () => {
    const r = parsePublisherBuildPlanDelta({
      headings: 'full',
      referencesBuiltByCode: true,
      additionalGuidance: 'Spell out all acronyms on first use.',
    })
    expect('ok' in r).toBe(true)
  })

  it('rejects unknown keys (strict mode)', () => {
    const r = parsePublisherBuildPlanDelta({ hallucinatedField: 'x' })
    expect('fail' in r).toBe(true)
  })

  it('rejects an invalid headings value', () => {
    const r = parsePublisherBuildPlanDelta({ headings: 'maybe' })
    expect('fail' in r).toBe(true)
  })

  it('null → null', () => {
    expect(parsePublisherBuildPlanDelta(null)).toEqual({ ok: null })
  })
})

describe('validatePublisherParsedOutput (end-to-end)', () => {
  it('passes a clean parser payload through and surfaces droppedWordCapKeys', () => {
    const r = validatePublisherParsedOutput({
      formatRules:   { abstract: 'Max 250 words.' },
      wordCountCaps: { abstract: 250, body: 0 },                  // body dropped
      citationStyle: 'vancouver',
      sectionOverrides: { methods: { rename: 'Materials and Methods' } },
      buildPlanDelta: { headings: 'full' },
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.formatRules.abstract).toBe('Max 250 words.')
      expect(r.wordCountCaps).toEqual({ abstract: 250 })
      expect(r.droppedWordCapKeys).toEqual(['body'])
      expect(r.citationStyle).toBe('vancouver')
    }
  })

  it('collects every failing gate before returning', () => {
    const r = validatePublisherParsedOutput({
      formatRules:     { 'bad key': 'rules' },
      wordCountCaps:   { abstract: 'not a number' },
      citationStyle:   'turabian',
      sectionOverrides: { methods: {} },
      buildPlanDelta:  { hallucinatedField: 'x' },
    })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors.length).toBe(5)
      expect(r.errors.some(e => e.startsWith('formatRules:'))).toBe(true)
      expect(r.errors.some(e => e.startsWith('wordCountCaps:'))).toBe(true)
      expect(r.errors.some(e => e.startsWith('citationStyle:'))).toBe(true)
      expect(r.errors.some(e => e.startsWith('sectionOverrides:'))).toBe(true)
      expect(r.errors.some(e => e.startsWith('buildPlanDelta:'))).toBe(true)
    }
  })

  it('accepts an entirely empty parser payload (nothing extracted)', () => {
    const r = validatePublisherParsedOutput({})
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.formatRules).toEqual({})
      expect(r.wordCountCaps).toEqual({})
      expect(r.citationStyle).toBeNull()
      expect(r.sectionOverrides).toEqual({})
      expect(r.buildPlanDelta).toBeNull()
    }
  })
})
