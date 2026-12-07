// Stalled-draft check (GET /ai-draft-status): a draft that shows as running but whose worker stopped is marked failed
// with the reason, instead of showing "33 of 67" for good. Seen 2026-12-07: the worker stopped during §1.3 and the
// draft stayed 'drafting' for 40+ minutes with nothing logged.

import { describe, expect, it, vi } from 'vitest'
import { failStalledDraft, isDraftStalled, STALLED_DRAFT_MINUTES, stalledMessage } from './ai-draft-stalled.js'

const NOW = new Date('2026-12-07T11:14:00Z')
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60_000)

function fakePrisma(opts: { state: string | null; lastStepAt?: Date; movedOnTo?: string }) {
  const doc = { aiDraftState: opts.state }
  const steps: Array<{ kind: string; message: string; details: Record<string, unknown> }> = []
  return {
    doc, steps,
    prisma: {
      aiDraftStep: {
        findFirst: vi.fn(async () => (opts.lastStepAt ? { timestamp: opts.lastStepAt } : null)),
        create: vi.fn(async ({ data }: { data: (typeof steps)[number] }) => { steps.push(data); return data }),
      },
      document: {
        // movedOnTo: the worker changed the state between the read and this write.
        updateMany: vi.fn(async ({ where, data }: { where: { aiDraftState: string }; data: { aiDraftState: string } }) => {
          if (opts.movedOnTo) { doc.aiDraftState = opts.movedOnTo; return { count: 0 } }
          if (doc.aiDraftState !== where.aiDraftState) return { count: 0 }
          doc.aiDraftState = data.aiDraftState
          return { count: 1 }
        }),
        findUnique: vi.fn(async () => ({ aiDraftState: doc.aiDraftState })),
      },
    },
  }
}

describe('isDraftStalled', () => {
  it('limits: drafting 20 min (a section is never quiet for more than ~12), validating 45 (batch polls up to 30), pending 20', () => {
    expect(STALLED_DRAFT_MINUTES).toEqual({ pending: 20, drafting: 20, validating: 45 })
  })

  it('stalled only past the limit of its state', () => {
    expect(isDraftStalled('drafting', minsAgo(19), NOW)).toBe(false)
    expect(isDraftStalled('drafting', minsAgo(21), NOW)).toBe(true)
    expect(isDraftStalled('validating', minsAgo(40), NOW)).toBe(false)
    expect(isDraftStalled('validating', minsAgo(46), NOW)).toBe(true)
    expect(isDraftStalled('pending', minsAgo(21), NOW)).toBe(true)
  })

  it('never for a draft that is not running', () => {
    for (const state of ['complete', 'failed', 'cancelled', 'paused', 'blocked', 'not_configured', null]) {
      expect(isDraftStalled(state, minsAgo(600), NOW)).toBe(false)
    }
  })
})

describe('failStalledDraft', () => {
  it('the 2026-12-07 case: drafting, last step 41 minutes ago → failed, with the reason the editor shows', async () => {
    const f = fakePrisma({ state: 'drafting', lastStepAt: minsAgo(41) })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'drafting', updatedAt: minsAgo(62) }, NOW)).toBe('failed')
    expect(f.doc.aiDraftState).toBe('failed')
    expect(f.steps).toEqual([expect.objectContaining({
      kind: 'warning',
      message: 'Stopped — the drafting worker showed no progress for 20 minutes (it may have been restarted or shut down). Start the draft again to carry on; sections already written are kept.',
      details: expect.objectContaining({ reason: 'draft_stalled', stalledState: 'drafting', minutes: 20 }),
    })])
  })

  it('a draft making progress is left alone, and nothing is written', async () => {
    const f = fakePrisma({ state: 'drafting', lastStepAt: minsAgo(1) })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'drafting', updatedAt: minsAgo(30) }, NOW)).toBe('drafting')
    expect(f.prisma.document.updateMany).not.toHaveBeenCalled()
    expect(f.steps).toEqual([])
  })

  it('a draft just started again is not judged by the steps of its earlier run', async () => {
    const f = fakePrisma({ state: 'pending', lastStepAt: minsAgo(300) })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'pending', updatedAt: minsAgo(1) }, NOW)).toBe('pending')
    expect(f.steps).toEqual([])
  })

  it('queued but never picked up (no worker running) → failed, saying so', async () => {
    const f = fakePrisma({ state: 'pending' })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'pending', updatedAt: minsAgo(25) }, NOW)).toBe('failed')
    expect(f.steps[0]!.message).toBe(stalledMessage('pending', 20))
    expect(f.steps[0]!.message).toContain('no drafting worker picked the draft up in 20 minutes')
  })

  it('validation is given 45 minutes (the batch validator is quiet while it polls)', async () => {
    const quiet = fakePrisma({ state: 'validating', lastStepAt: minsAgo(35) })
    expect(await failStalledDraft(quiet.prisma as never, { id: 'doc-1', aiDraftState: 'validating', updatedAt: minsAgo(90) }, NOW)).toBe('validating')
    const gone = fakePrisma({ state: 'validating', lastStepAt: minsAgo(50) })
    expect(await failStalledDraft(gone.prisma as never, { id: 'doc-1', aiDraftState: 'validating', updatedAt: minsAgo(90) }, NOW)).toBe('failed')
  })

  it('a worker that moved the state on just now wins: its state is shown, nothing is written', async () => {
    const f = fakePrisma({ state: 'drafting', lastStepAt: minsAgo(30), movedOnTo: 'validating' })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'drafting', updatedAt: minsAgo(60) }, NOW)).toBe('validating')
    expect(f.steps).toEqual([])
  })

  it('settled drafts are not even looked at; a database error shows the state unchanged', async () => {
    const f = fakePrisma({ state: 'complete' })
    expect(await failStalledDraft(f.prisma as never, { id: 'doc-1', aiDraftState: 'complete', updatedAt: minsAgo(600) }, NOW)).toBe('complete')
    expect(f.prisma.aiDraftStep.findFirst).not.toHaveBeenCalled()
    const broken = { aiDraftStep: { findFirst: async () => { throw new Error('db down') } }, document: {} }
    expect(await failStalledDraft(broken as never, { id: 'doc-1', aiDraftState: 'drafting', updatedAt: minsAgo(600) }, NOW)).toBe('drafting')
  })
})
