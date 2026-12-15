// The drafting and checking rules for [TBD] markers (worker draft-rules.ts). Found on the GSK 204663 Protocol: the AI
// had the facts and still wrote TBDs, because the template's own marker and its "what to write" list read as a
// checklist, it denied a sample the schedule shows (urine pregnancy test), and the checking pass never asked
// whether a TBD was answerable. (The worker has no test runner of its own.)

import { describe, expect, it } from 'vitest'
import {
  ANSWERABLE_TBD_CHECK,
  reviewNotesBlock,
  TBD_RULES,
} from '../../../../../worker/src/jobs/draft-rules.js'
// The date, "Not applicable" and redaction rules are tested next to their code; importing the file runs it here.
import '../../../../../worker/src/jobs/draft-rules.test.js'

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

  it('writes an item the study never defined as a fact, not a [TBD], with no wording of one study as the example', () => {
    expect(TBD_RULES).toContain('the study itself did not define or specify an item')
    expect(TBD_RULES).toContain('Never turn it into a [TBD] asking for the missing value')
    // A plain "Not provided" in a source still means a missing fact.
    expect(TBD_RULES).toContain('A source that says only "Not provided" or "not stated" is different')
    expect(ANSWERABLE_TBD_CHECK).toContain('a value the source says the study never defined')
    for (const rules of [TBD_RULES, ANSWERABLE_TBD_CHECK]) expect(rules).not.toMatch(/perspiration|humidity|severity scale|pregnancy test|present or absent/i)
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
