// While validation re-drafts the sections a pass flagged, the status says so, with how many are done, so the toast
// and AI Debug footer move (they kept showing "Validation pass 2 · 92%" for minutes and the draft looked stuck).
// lastSectionWrittenId changes with every section written, so the editor reloads re-drafted text.

import { describe, expect, it } from 'vitest'
import { draftActivity, type ActivityStep } from './ai-draft-progress.js'

const s = (kind: string, sectionId: string | null = null, message = '', details: unknown = {}): ActivityStep => ({ kind, sectionId, message, details })

describe('draftActivity', () => {
  it('a re-draft of flagged sections: how many are written, and the one being written now', () => {
    const run = [
      s('job_started', null, 'Initial draft worker picked up job — targeted retry of 3 sections.', { targetSectionCount: 3 }),
      s('section_start', 'a', '§3.2 Secondary Objectives — starting AI call with 15 sources.'),
      s('section_committed', 'a'),
      s('section_start', 'b', '§5.1 Inclusion Criteria — starting AI call with 15 sources.'),
    ]
    expect(draftActivity(run, 3)).toEqual({ kind: 'redraft', nextPass: 3, done: 1, total: 3, current: '§5.1 Inclusion Criteria' })
    expect(draftActivity([...run, s('section_committed', 'b')], 3)).toMatchObject({ done: 2, current: null })
  })
  it('a validation pass running', () => {
    expect(draftActivity([s('validation_pass_start', null, 'Validation pass 3 starting.', { iteration: 3 })], 3)).toEqual({ kind: 'validation', pass: 3 })
  })
  it('the full draft, or nothing yet: no activity (the drafted count shows the full draft)', () => {
    expect(draftActivity([s('job_started', null, '', { targetSectionCount: 0 })], null)).toBeNull()
    expect(draftActivity([], null)).toBeNull()
  })
})
