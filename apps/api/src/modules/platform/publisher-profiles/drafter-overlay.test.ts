// Drafter overlay — PublisherProfile → journalProfile-shape adapter
// (migration 127 step 6, 2026-12-04). The Publications drafter already
// has a journal-profile block in its system prompt; this test proves
// the PublisherProfile adapter feeds that same block without changing
// the drafter's render path.

import { describe, expect, it } from 'vitest'
import { adaptPublisherProfileToJournalProfile } from '../../../../../worker/src/jobs/pub-ai-initial-draft.js'

describe('adaptPublisherProfileToJournalProfile', () => {
  it('uses whole_doc as the primary formatRules blob', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'NEJM',
      formatRules:   { whole_doc: 'Arial 12pt, double-spaced.' },
      wordCountCaps: { abstract: 250 },
      citationStyle: null,
    })
    expect(got.name).toBe('NEJM')
    expect(got.formatRules).toBe('Arial 12pt, double-spaced.')
    expect(got.wordCountCaps).toEqual({ abstract: 250 })
  })

  it('appends per-section rules as bullets', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'JAMA',
      formatRules: {
        whole_doc: 'Serif 11pt, 1.5 line.',
        abstract:  'Max 350 words.',
        methods:   'Past tense.',
      },
      wordCountCaps: {},
      citationStyle: 'numbered',
    })
    expect(got.formatRules).toContain('Serif 11pt, 1.5 line.')
    expect(got.formatRules).toContain('Per-section rules:')
    expect(got.formatRules).toContain('abstract: Max 350 words.')
    expect(got.formatRules).toContain('methods: Past tense.')
    expect(got.formatRules).toContain('Citation style: numbered.')
  })

  it('works when whole_doc is absent — bullets-only', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'The Lancet',
      formatRules: {
        abstract:   'Structured: Background/Methods/Findings/Interpretation/Funding.',
        references: 'Vancouver numbered.',
      },
      wordCountCaps: {},
      citationStyle: null,
    })
    expect(got.formatRules).toContain('Per-section rules:')
    expect(got.formatRules).toContain('abstract: ')
    expect(got.formatRules).toContain('references: ')
    expect(got.formatRules).not.toMatch(/^.{0,50}Serif/)  // no whole_doc leakage
  })

  it('returns an empty formatRules when both input and citationStyle are empty', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'X',
      formatRules:   {},
      wordCountCaps: {},
      citationStyle: null,
    })
    expect(got.formatRules).toBe('')
  })

  it('tolerates malformed formatRules shapes', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'Y',
      formatRules:   null,
      wordCountCaps: { abstract: 300 },
      citationStyle: 'ama',
    })
    expect(got.formatRules).toBe('Citation style: ama.')
    expect(got.wordCountCaps).toEqual({ abstract: 300 })
  })

  it('drops non-string per-section values but keeps the rest', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'Z',
      formatRules:   { abstract: 'Max 250 words.', methods: 42 as unknown as string, results: '' },
      wordCountCaps: {},
      citationStyle: null,
    })
    expect(got.formatRules).toContain('abstract: Max 250 words.')
    expect(got.formatRules).not.toContain('methods:')
    expect(got.formatRules).not.toContain('results:')
  })

  it('collapses multi-line per-section rules to one line (bullet style)', () => {
    const got = adaptPublisherProfileToJournalProfile({
      name:          'BMJ',
      formatRules:   { abstract: 'Max 400 words.\nStructured.\nPast tense.' },
      wordCountCaps: {},
      citationStyle: null,
    })
    expect(got.formatRules).toContain('abstract: Max 400 words. Structured. Past tense.')
    expect(got.formatRules).not.toMatch(/abstract: Max 400 words\.\n\s*Structured\./)
  })

  it('passes wordCountCaps through unchanged', () => {
    const caps = { abstract: 250, body: 3000, references: 50 }
    const got = adaptPublisherProfileToJournalProfile({
      name:          'NEJM',
      formatRules:   {},
      wordCountCaps: caps,
      citationStyle: null,
    })
    expect(got.wordCountCaps).toBe(caps)
  })
})
