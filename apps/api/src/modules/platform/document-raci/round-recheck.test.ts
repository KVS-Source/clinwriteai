// After any RACI change the current round is checked again (SME decision, 2026-12-03): removing the last person still
// to act moves the document on, at every stage. The steps it takes (into review, on to the Approvers, signed, back to
// authoring) are the same ones the normal actions use, so they are stubbed here; only the decision is tested.

import { describe, expect, it, vi, beforeEach, afterAll, beforeAll } from 'vitest'

const m = vi.hoisted(() => ({
  moveToReview:       vi.fn(async () => ({})),
  bounceToAuthoring:  vi.fn(async () => ({ row: {}, snap: { version: { id: 'v', versionNumber: 'v0.3' } } })),
  notifyApproversReady: vi.fn(async () => undefined),
  startChainWhenReviewDone: vi.fn(async () => undefined),
  activeWorkflowChain: vi.fn(async (): Promise<unknown> => null),
  workflowSigningState: vi.fn(async () => ({ pending: [], authorsAndReviewersDone: true, complete: false, hasApprover: true })),
  completeWorkflowChain: vi.fn(async () => true),
  afterWorkflowSigned: vi.fn(async () => ({ finalVersionNumber: 'v1.0', finalSnapshotFailed: false, autoCompletedCount: 0 })),
  publishWorkflowSigned: vi.fn(async () => undefined),
  openWorkflowChain:  vi.fn(async () => ({ id: 'chain-new' })),
}))
vi.mock('../../clinical-writing/documents/move-to-review.js', () => ({ moveToReview: m.moveToReview }))
vi.mock('../../clinical-writing/signatures/auto-start.js', () => ({ startChainWhenReviewDone: m.startChainWhenReviewDone }))
vi.mock('../../clinical-writing/signatures/workflow-chain.js', () => ({
  activeWorkflowChain: m.activeWorkflowChain, notifyApproversReady: m.notifyApproversReady, workflowSigningState: m.workflowSigningState,
  openWorkflowChain: m.openWorkflowChain, authorReviewerEsignEnabled: () => process.env.AUTHOR_REVIEWER_ESIGN_ENABLED === 'true',
}))
vi.mock('../../clinical-writing/signatures/finish-workflow.js', () => ({
  completeWorkflowChain: m.completeWorkflowChain, afterWorkflowSigned: m.afterWorkflowSigned, publishWorkflowSigned: m.publishWorkflowSigned,
}))
vi.mock('./return-to-authoring.js', async (original) => ({ ...(await original<object>()), bounceToAuthoring: m.bounceToAuthoring }))
vi.mock('../../projects/auto-status.js', () => ({ noteAuthoringStarted: vi.fn(async () => undefined) }))
vi.mock('./qc-notify.js', () => ({ notifyQcReleased: vi.fn(async () => undefined) }))

import { recheckRoundAfterRaciChange } from './round-recheck.js'

// These tests cover the sign-at-each-step flow (Authors sign at Submit, Reviewers at Mark review done). It is off by
// default since 2026-12-18 (authorReviewerEsignEnabled); the off flow is in esign-approver-only.test.ts.
beforeAll(() => { process.env.AUTHOR_REVIEWER_ESIGN_ENABLED = 'true' })
afterAll(() => { delete process.env.AUTHOR_REVIEWER_ESIGN_ENABLED })


// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose in-memory Prisma double
type Row = Record<string, any>
const base = { removedAt: null, submittedAt: null, reviewedAt: null, approvedAt: null, documentApprovedAt: null, rejectedAt: null, rejectionNote: null, signatureRequired: false, signatureId: null, sectionId: null, approvalOrder: null }

function world(status: string, raci: Row[]) {
  const doc: Row = { id: 'DOC-1', status, title: 'Protocol', projectId: 'P-1', assigneeId: 'u-a' }
  const rows = raci.map((r, i) => ({ id: `raci-${i}`, documentId: 'DOC-1', assignedAt: new Date(2026, 0, i + 1), ...base, ...r }))
  const audit: Row[] = []
  const pick = (where: Row = {}) => rows.filter(r =>
    (where.letter === undefined || (typeof where.letter === 'object' ? where.letter.in.includes(r.letter) : r.letter === where.letter))
    && (!('removedAt' in where) || r.removedAt === where.removedAt))
  const prisma = {
    document: {
      findUnique: async () => doc,
      update: async ({ data }: Row) => Object.assign(doc, data),
    },
    documentRaci: { findMany: async ({ where }: Row) => pick(where) },
  }
  const app = {
    prisma, log: { warn: vi.fn(), error: vi.fn() },
    audit: { append: async (e: Row) => { audit.push(e); return { id: audit.length } } },
  }
  const run = () => recheckRoundAfterRaciChange(app as never, {} as never, { documentId: 'DOC-1', actorId: 'u-a', ip: null })
  return { doc, rows, audit, run, app }
}

const done = new Date('2026-12-03T10:00:00Z')
beforeEach(() => { for (const f of Object.values(m)) f.mockClear(); m.activeWorkflowChain.mockResolvedValue(null) })

describe('authoring: the last Author still to submit removed', () => {
  it('every remaining Author has submitted: into review, keeping the Reviewer order the Authors set', async () => {
    const w = world('in_authoring', [
      { userId: 'u-a', letter: 'R', submittedAt: done },
      { userId: 'u-c2', letter: 'C', approvalOrder: 2 }, { userId: 'u-c1', letter: 'C', approvalOrder: 1 },
    ])
    expect(await w.run()).toEqual({ movedTo: 'in_review' })
    expect(m.moveToReview).toHaveBeenCalledWith(w.app, {}, expect.objectContaining({
      from: 'in_authoring', trigger: 'raci_change', reviewDueAt: null,
      reviewAssignment: { reviewType: 'sequential', reviewers: [{ userId: 'u-c1' }, { userId: 'u-c2' }] },
    }))
  })

  it('a parallel review stays parallel', async () => {
    const w = world('in_authoring', [{ userId: 'u-a', letter: 'R', submittedAt: done }, { userId: 'u-c', letter: 'C' }])
    await w.run()
    expect(m.moveToReview).toHaveBeenCalledWith(w.app, {}, expect.objectContaining({ reviewAssignment: { reviewType: 'parallel', reviewers: [] } }))
  })

  it('another Author still to submit: nothing moves', async () => {
    const w = world('in_authoring', [{ userId: 'u-a', letter: 'R', submittedAt: done }, { userId: 'u-b', letter: 'R' }])
    expect(await w.run()).toEqual({ movedTo: null })
    expect(m.moveToReview).not.toHaveBeenCalled()
  })
})

describe('review: the last Reviewer still to finish removed', () => {
  it('every remaining Reviewer is done: stays in review for the lead author to send to QC', async () => {
    m.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [] })
    m.notifyApproversReady.mockClear()
    const w = world('in_review', [{ userId: 'u-c', letter: 'C', reviewedAt: done }, { userId: 'u-x', letter: 'A' }])
    expect(await w.run()).toEqual({ movedTo: null })
    expect(w.doc.status).toBe('in_review')
    expect(m.notifyApproversReady).not.toHaveBeenCalled()
  })

  it('in QC, the last QC still to release removed: QC released', async () => {
    const w = world('in_qc', [{ userId: 'u-q', letter: 'Q', reviewedAt: done }, { userId: 'u-x', letter: 'A' }])
    expect(await w.run()).toEqual({ movedTo: 'qc_released' })
    expect(w.doc.status).toBe('qc_released')
    expect(w.audit[0]).toMatchObject({ action: 'document_status.auto_transition', details: { trigger: 'raci_change', to: 'qc_released' } })
  })

  it('every remaining Reviewer has finished and one returned it: back to authoring', async () => {
    const w = world('in_review', [{ userId: 'u-c', letter: 'C', reviewedAt: done }, { userId: 'u-d', letter: 'C', rejectedAt: done, rejectionNote: 'Fix 6.4' }])
    expect(await w.run()).toEqual({ movedTo: 'in_authoring' })
    expect(m.bounceToAuthoring).toHaveBeenCalledWith(w.app, {}, expect.objectContaining({ from: 'in_review', note: 'Fix 6.4' }))
  })

  it('a Reviewer still to finish: nothing moves', async () => {
    const w = world('in_review', [{ userId: 'u-c', letter: 'C', reviewedAt: done }, { userId: 'u-d', letter: 'C' }])
    expect(await w.run()).toEqual({ movedTo: null })
    expect(w.doc.status).toBe('in_review')
  })

  it('the last Reviewer removed: nobody on the stage, so it does not move (an Author adds someone)', async () => {
    const w = world('in_review', [{ userId: 'u-a', letter: 'R', submittedAt: done }])
    expect(await w.run()).toEqual({ movedTo: null })
  })
})

describe('awaiting signature: the last Approver still to sign removed', () => {
  it('nobody left to sign: the document is signed, gets v1.0, and goes to the Master Library', async () => {
    m.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [{ id: 'SIG-0007-A2' }] })
    m.workflowSigningState.mockResolvedValueOnce({ pending: [], authorsAndReviewersDone: true, complete: true, hasApprover: true })
    const w = world('pending_signature', [{ userId: 'u-x', letter: 'A', documentApprovedAt: done }])
    expect(await w.run()).toEqual({ movedTo: 'signed' })
    expect(m.completeWorkflowChain).toHaveBeenCalled()
    expect(m.afterWorkflowSigned).toHaveBeenCalled()
    expect(m.publishWorkflowSigned).toHaveBeenCalled()
    expect(w.audit[0]).toMatchObject({ action: 'document_signed', details: { chainId: 'chain-1', trigger: 'raci_change' } })
  })

  it('every remaining Approver has acted and one returned it: back to authoring', async () => {
    m.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [] })
    const w = world('pending_signature', [{ userId: 'u-x', letter: 'A', documentApprovedAt: done }, { userId: 'u-y', letter: 'A', rejectedAt: done, rejectionNote: 'Wrong dose' }])
    expect(await w.run()).toEqual({ movedTo: 'in_authoring' })
    expect(m.bounceToAuthoring).toHaveBeenCalledWith(w.app, {}, expect.objectContaining({ from: 'pending_signature', note: 'Wrong dose' }))
    expect(m.completeWorkflowChain).not.toHaveBeenCalled()
  })

  it('someone still to sign: nothing moves', async () => {
    m.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [] })
    const w = world('pending_signature', [{ userId: 'u-x', letter: 'A', documentApprovedAt: done }, { userId: 'u-y', letter: 'A' }])
    expect(await w.run()).toEqual({ movedTo: null })
    expect(m.completeWorkflowChain).not.toHaveBeenCalled()
  })

  it('a document on the older signing flow finishes on its own rules', async () => {
    const w = world('pending_signature', [{ userId: 'u-x', letter: 'A' }])
    expect(await w.run()).toEqual({ movedTo: null })
    expect(m.workflowSigningState).not.toHaveBeenCalled()
  })
})

it('never throws: a failure leaves the document where it was', async () => {
  const w = world('in_authoring', [])
  w.app.prisma.document.findUnique = async () => { throw new Error('database unavailable') }
  expect(await w.run()).toEqual({ movedTo: null })
  expect(w.app.log.warn).toHaveBeenCalled()
})
