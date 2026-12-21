import { describe, expect, it } from 'vitest'
import { evaluateStageTransition, type RaciRowForEval } from './transition-engine.js'

function row(overrides: Partial<RaciRowForEval>): RaciRowForEval {
  return {
    letter: 'R',
    signatureRequired: false,
    submittedAt: null,
    reviewedAt: null,
    approvedAt: null,
    signatureId: null,
    rejectedAt: null,
    removedAt: null,
    ...overrides,
  }
}

describe('evaluateStageTransition — gating letter per status', () => {
  it('in_authoring is gated by R → in_review', () => {
    const r = evaluateStageTransition('in_authoring', [])
    expect(r.gatingLetters).toEqual(['R'])
    expect(r.gatingLetter).toBe('R')
    expect(r.nextStatus).toBe('in_review')
  })

  it('in_review is gated by C (Reviewers) → in_qc (sent there by the lead author)', () => {
    const r = evaluateStageTransition('in_review', [])
    expect(r.gatingLetters).toEqual(['C'])
    expect(r.gatingLetter).toBe('C')  // legacy single-letter alias
    expect(r.nextStatus).toBe('in_qc')
  })

  it('in_qc is gated by Q (every QC releases it) → qc_released', () => {
    const r = evaluateStageTransition('in_qc', [])
    expect(r.gatingLetters).toEqual(['Q'])
    expect(r.nextStatus).toBe('qc_released')
  })

  it('qc_released waits on nobody: the lead author sends it to approval', () => {
    const r = evaluateStageTransition('qc_released', [])
    expect(r.gatingLetters).toEqual([])
    expect(r.nextStatus).toBeNull()
  })

  it('pending_signature is gated by A → signed', () => {
    const r = evaluateStageTransition('pending_signature', [])
    expect(r.gatingLetters).toEqual(['A'])
    expect(r.gatingLetter).toBe('A')
    expect(r.nextStatus).toBe('signed')
  })

  it('signed is terminal — no gating letters, no next status', () => {
    const r = evaluateStageTransition('signed', [])
    expect(r.gatingLetters).toEqual([])
    expect(r.gatingLetter).toBeNull()
    expect(r.nextStatus).toBeNull()
    expect(r.cohortComplete).toBe(false)
  })
})

describe('evaluateStageTransition — cohort completion', () => {
  it('empty cohort is never complete (PM must assign someone first)', () => {
    const r = evaluateStageTransition('in_authoring', [])
    expect(r.cohortTotal).toBe(0)
    expect(r.cohortDone).toBe(0)
    expect(r.cohortComplete).toBe(false)
  })

  it('all R rows submitted → cohort complete', () => {
    const rows = [
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'R', submittedAt: new Date() }),
    ]
    const r = evaluateStageTransition('in_authoring', rows)
    expect(r.cohortTotal).toBe(3)
    expect(r.cohortDone).toBe(3)
    expect(r.cohortComplete).toBe(true)
  })

  it('partial submission → cohort not complete', () => {
    const rows = [
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'R', submittedAt: null }),
      row({ letter: 'R', submittedAt: new Date() }),
    ]
    const r = evaluateStageTransition('in_authoring', rows)
    expect(r.cohortDone).toBe(2)
    expect(r.cohortTotal).toBe(3)
    expect(r.cohortComplete).toBe(false)
  })

  it('removed rows are excluded from the cohort', () => {
    const rows = [
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'R', submittedAt: null, removedAt: new Date() }),  // excluded
    ]
    const r = evaluateStageTransition('in_authoring', rows)
    expect(r.cohortTotal).toBe(2)
    expect(r.cohortDone).toBe(2)
    expect(r.cohortComplete).toBe(true)
  })

  it('non-gating letters are ignored', () => {
    const rows = [
      row({ letter: 'R', submittedAt: new Date() }),
      row({ letter: 'C', reviewedAt: new Date() }),  // ignored in in_authoring
      row({ letter: 'I' }),                           // ignored
      row({ letter: 'A', approvedAt: new Date() }),   // ignored
      row({ letter: 'Q', reviewedAt: new Date() }),   // ignored
    ]
    const r = evaluateStageTransition('in_authoring', rows)
    expect(r.cohortTotal).toBe(1)
    expect(r.cohortDone).toBe(1)
    expect(r.cohortComplete).toBe(true)
  })
})

describe('evaluateStageTransition — only Reviewers (C) gate review; QC (Q) is not counted', () => {
  it('QC rows are not part of the cohort', () => {
    const rows = [
      row({ letter: 'C', reviewedAt: new Date() }),
      row({ letter: 'C', reviewedAt: new Date() }),
      row({ letter: 'Q', reviewedAt: null }),   // QC never holds review up
    ]
    const r = evaluateStageTransition('in_review', rows)
    expect(r.cohortTotal).toBe(2)
    expect(r.cohortDone).toBe(2)
    expect(r.cohortComplete).toBe(true)
  })

  it('C not done blocks transition, whatever QC has done', () => {
    const rows = [
      row({ letter: 'C', reviewedAt: null }),
      row({ letter: 'Q', reviewedAt: new Date() }),
    ]
    const r = evaluateStageTransition('in_review', rows)
    expect(r.cohortDone).toBe(0)
    expect(r.cohortTotal).toBe(1)
    expect(r.cohortComplete).toBe(false)
  })

  it('a rejected QC row does not block the gate', () => {
    const rows = [
      row({ letter: 'C', reviewedAt: new Date() }),
      row({ letter: 'Q', rejectedAt: new Date() }),
    ]
    const r = evaluateStageTransition('in_review', rows)
    expect(r.rejectedRows).toBe(0)
    expect(r.cohortComplete).toBe(true)
  })

  it('crm_in_progress is gated by C only (same as in_review)', () => {
    const r = evaluateStageTransition('crm_in_progress', [
      row({ letter: 'C', reviewedAt: new Date() }),
      row({ letter: 'Q', reviewedAt: null }),
    ])
    expect(r.gatingLetters).toEqual(['C'])
    expect(r.cohortComplete).toBe(true)
    expect(r.nextStatus).toBe('pending_signature')
  })
})

describe('evaluateStageTransition — signature requirement', () => {
  it('signature-required row without signatureId is NOT done', () => {
    const rows = [
      row({
        letter: 'A',
        approvedAt: new Date(),
        signatureRequired: true,
        signatureId: null,       // missing
      }),
    ]
    const r = evaluateStageTransition('pending_signature', rows)
    expect(r.cohortDone).toBe(0)
    expect(r.cohortComplete).toBe(false)
  })

  it('signature-required row with signatureId IS done', () => {
    const rows = [
      row({
        letter: 'A',
        approvedAt: new Date(),
        signatureRequired: true,
        signatureId: 'SIG-0001-01',
      }),
    ]
    const r = evaluateStageTransition('pending_signature', rows)
    expect(r.cohortDone).toBe(1)
    expect(r.cohortTotal).toBe(1)
    expect(r.cohortComplete).toBe(true)
  })

  it('mixed signature requirements evaluated per row', () => {
    const rows = [
      row({ letter: 'A', approvedAt: new Date(), signatureRequired: true,  signatureId: 'SIG-1' }),  // done
      row({ letter: 'A', approvedAt: new Date(), signatureRequired: false, signatureId: null }),       // done (no sig needed)
      row({ letter: 'A', approvedAt: new Date(), signatureRequired: true,  signatureId: null }),       // NOT done
    ]
    const r = evaluateStageTransition('pending_signature', rows)
    expect(r.cohortDone).toBe(2)
    expect(r.cohortTotal).toBe(3)
    expect(r.cohortComplete).toBe(false)
  })
})

describe('evaluateStageTransition — rejection blocks the gate', () => {
  it('any rejected row prevents cohortComplete even when others are done', () => {
    const rows = [
      row({ letter: 'A', approvedAt: new Date() }),
      row({ letter: 'A', approvedAt: new Date() }),
      row({ letter: 'A', rejectedAt: new Date(), approvedAt: null }),
    ]
    const r = evaluateStageTransition('pending_signature', rows)
    expect(r.rejectedRows).toBe(1)
    expect(r.cohortComplete).toBe(false)
  })

  it('reports rejected rows count independently of done count', () => {
    const rows = [
      row({ letter: 'C', reviewedAt: new Date() }),
      row({ letter: 'C', rejectedAt: new Date() }),
      row({ letter: 'C', rejectedAt: new Date() }),
    ]
    const r = evaluateStageTransition('in_review', rows)
    expect(r.rejectedRows).toBe(2)
    expect(r.cohortDone).toBe(1)
    expect(r.cohortComplete).toBe(false)
  })
})
