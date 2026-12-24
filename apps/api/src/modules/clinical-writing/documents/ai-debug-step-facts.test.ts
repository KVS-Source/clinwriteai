// The AI Debug panel's readings of drafted and cut-off sections, fed with the API's facts over every step
// (stepFacts) instead of only the 500 steps it lists. On a long document a section the AI wrote in an older run
// read "kept, it already had text", and an older cut-off answer went unreported.

import { describe, expect, it } from 'vitest'
import { stepFacts } from './ai-draft-rollup.js'
import { keptSectionNotes, sectionsAtLimit, validationCutOff } from '../../../../../web/src/components/ai-drafter/aiDebugSteps.js'

let n = 0
const row = (kind: string, sectionId: string | null, details: Record<string, unknown> = {}, message = kind) =>
  ({ id: BigInt(++n), kind, message, sectionId, details, timestamp: new Date(Date.parse('2026-12-23T09:00:00Z') + n * 1000) })

const keptStep = (sectionId: string) => ({
  id: 'k1', kind: 'section_skipped', sectionId, timestamp: '2026-12-24T09:00:00Z',
  message: 'Skipped §2 Synopsis — writer already filled it in.', details: { reason: 'writer_edit' },
})

describe('keptSectionNotes with the sections the AI drafted in any run', () => {
  it('says "already drafted by AI" for a section drafted before the listed steps', () => {
    const sections = [{ sectionId: 's2', lastEditedAt: '2026-12-23T10:00:00Z' }]
    expect(keptSectionNotes([keptStep('s2')], sections).get('k1')).toBe('§2 Synopsis — kept, it already had text.')
    expect(keptSectionNotes([keptStep('s2')], sections, ['s2']).get('k1')).toBe('§2 Synopsis — already drafted by AI in an earlier run.')
  })
})

describe('stepFacts feeding the cut-off readings', () => {
  it('reports a section whose latest answer was cut off, however long ago', () => {
    const facts = stepFacts([
      row('section_response', 's5', { cutOff: true, cutOffIn: '5.2 Dosing', sectionNumber: '5', sectionTitle: 'Dosing', model: 'm', inputTokens: 9 }),
      row('section_committed', 's5'),
      row('section_response', 's6', { outputTokens: 100, outputLimit: 8000, sectionNumber: '6' }),
      row('section_committed', 's6'),
    ])
    expect(facts.aiDraftedSectionIds).toEqual(['s5', 's6'])
    expect(sectionsAtLimit(facts.latestResponses)).toEqual(['§5 Dosing (cut off in 5.2 Dosing)'])
  })

  it('a later full answer for the same section clears its cut-off', () => {
    const facts = stepFacts([
      row('section_response', 's5', { cutOff: true, sectionNumber: '5' }),
      row('section_response', 's5', { outputTokens: 10, outputLimit: 8000, sectionNumber: '5' }),
    ])
    expect(sectionsAtLimit(facts.latestResponses)).toEqual([])
  })

  it('takes the latest validation answer', () => {
    const cut = stepFacts([row('section_ai_call', null, { outputTokens: 4000, outputLimit: 4000, sectionsFlagged: 0 })])
    expect(validationCutOff([cut.latestValidationCall!])).toBe(true)
    const later = stepFacts([
      row('section_ai_call', null, { outputTokens: 4000, outputLimit: 4000, sectionsFlagged: 0 }),
      row('section_ai_call', null, { outputTokens: 900, outputLimit: 4000, sectionsFlagged: 3 }),
    ])
    expect(validationCutOff([later.latestValidationCall!])).toBe(false)
    expect(stepFacts([]).latestValidationCall).toBeNull()
  })
})
