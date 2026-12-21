// Reviewers (C) and QC (Q) finishing their part: POST /documents/:id/raci/:raciId/complete.
// Own row only: Reviewers during review, QC only while the document is in QC. In review, the last Reviewer
// finishing leaves the document there for the lead author's Send to QC (qc-step.test.ts). During a CRM meeting the
// last one finishing still sends it to the Approvers (signing starts), whether or not the meeting is still open.

import Fastify from 'fastify'
import { describe, expect, it, vi, afterAll, beforeAll } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentRaciRoutes } from './routes.js'
import { resetRaciRound } from './access.js'

// These tests cover the sign-at-each-step flow (Authors sign at Submit, Reviewers at Mark review done). It is off by
// default since 2026-12-18 (authorReviewerEsignEnabled); the off flow is in esign-approver-only.test.ts.
beforeAll(() => { process.env.AUTHOR_REVIEWER_ESIGN_ENABLED = 'true' })
afterAll(() => { delete process.env.AUTHOR_REVIEWER_ESIGN_ENABLED })


// Submitting / marking a review done also signs the document (signatures/workflow-chain.ts, tested in
// workflow-chain.test.ts). Here the signing step always succeeds and no new-flow chain is running yet.
const signing = vi.hoisted(() => ({
  activeWorkflowChain:     vi.fn(async () => null),
  hasSigned:               vi.fn(() => false),
  checkSignerCredential:   vi.fn(async () => ({ ok: true, passwordHash: 'hash' })),
  recordWorkflowSignature: vi.fn(async () => ({
    record: { id: 'SIG-0001-A0', chainId: 'chain-1', step: 1, meaning: 'authored' },
    documentHash: 'hash', versionAtSigning: 'v0.1', timestamp: new Date(),
  })),
  signatureAuditEntry:     vi.fn(() => ({ action: 'signature_recorded', entityType: 'document', entityId: 'x', details: {} })),
  notifyApproversReady:    vi.fn(async () => undefined),
  openWorkflowChain:       vi.fn(async () => ({ id: 'chain-new' })),
}))
vi.mock('../../clinical-writing/signatures/workflow-chain.js', async (importOriginal) => ({ ...(await importOriginal<object>()), ...signing }))

const startChain = vi.hoisted(() => vi.fn(async () => ({ chainStarted: true })))
vi.mock('../../clinical-writing/signatures/auto-start.js', () => ({ startChainWhenReviewDone: startChain }))

const DOC = 'doc-1'
type Row = Record<string, unknown> & { id: string; userId: string; letter: string }
const row = (id: string, userId: string, letter: string, over: Partial<Row> = {}): Row => ({
  id, documentId: DOC, userId, letter, sectionId: null, removedAt: null, rejectedAt: null, submittedAt: null,
  reviewedAt: null, approvedAt: null, signatureId: null, signatureRequired: false, ...over,
})

async function build(opts: { status: string; rows: Row[]; actor?: string; role?: AuthenticatedUser['role']; openMeetings?: number; openComments?: number }) {
  const { rows } = opts
  const document = { id: DOC, status: opts.status, title: 'CSR', projectId: 'P-1' }
  const docUpdate = vi.fn(async ({ data }: { data: { status: string } }) => Object.assign(document, data))
  const append = vi.fn(async () => ({}))
  const app = Fastify()
  app.decorate('prisma', {
    document: { findUnique: vi.fn(async () => ({ ...document })), update: docUpdate },
    documentRaci: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.find(r => r.id === where.id) ?? null),
      findMany: vi.fn(async () => rows),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => Object.assign(rows.find(r => r.id === where.id)!, data)),
    },
    project: { findUnique: vi.fn(async () => ({ status: 'ongoing' })) },
    user: { findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map(id => ({ id, name: `Name ${id}` }))) },
    crmMeeting: { count: vi.fn(async () => opts.openMeetings ?? 0) },
    comment: { count: vi.fn(async () => opts.openComments ?? 0) },
  } as never)
  const sent: Array<Record<string, unknown>> = []
  app.decorate('notifications', { send: vi.fn(async (n: Record<string, unknown>) => { sent.push(n); return n }) } as never)
  app.decorate('audit', { append } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: opts.actor ?? 'u-c', email: 'c@x', role: opts.role ?? 'contributor', modules: ['A'], tenantId: null }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentRaciRoutes, { prefix: '/documents' })
  await app.ready()
  const complete = (id: string) => app.inject({ method: 'POST', url: `/documents/${DOC}/raci/${id}/complete`, payload: {} })
  return { app, rows, document, docUpdate, append, complete, sent }
}

describe('completing a review', () => {
  it.each([['in_review'], ['crm_in_progress']])('a Reviewer finishes during %s, and it is audited', async (status) => {
    const t = await build({ status, rows: [row('r1', 'u-c', 'C'), row('r2', 'u-other', 'C')] })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(200)
    expect(t.rows[0]!.reviewedAt).not.toBeNull()
    expect(res.json().transition).toMatchObject({ cohortDone: 1, cohortTotal: 2, cohortComplete: false })
    expect(t.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'document_raci.completed' }))
    await t.app.close()
  })

  it.each(['not_started', 'in_authoring', 'signed'])('is refused while the document is %s', async (status) => {
    const t = await build({ status, rows: [row('r1', 'u-c', 'C')] })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('not_in_review')
    expect(t.rows[0]!.reviewedAt).toBeNull()
    await t.app.close()
  })

  it('refuses a Reviewer added once the document awaits signature: they take part from the next round', async () => {
    const t = await build({ status: 'pending_signature', rows: [row('r1', 'u-c', 'C')] })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('takes_part_next_round')
    expect(t.rows[0]!.reviewedAt).toBeNull()
    await t.app.close()
  })

  it("can't complete someone else's row, or the same one twice", async () => {
    const other = await build({ status: 'in_review', rows: [row('r1', 'u-other', 'C')] })
    expect((await other.complete('r1')).statusCode).toBe(403)
    await other.app.close()
    const done = await build({ status: 'in_review', rows: [row('r1', 'u-c', 'Q', { reviewedAt: new Date() })] })
    expect((await done.complete('r1')).statusCode).toBe(409)
    await done.app.close()
  })

  it.each(['C', 'Q'])('is refused for a holder of %s who is working as Project Manager', async (letter) => {
    const t = await build({ status: 'in_review', rows: [row('r1', 'u-c', letter)], role: 'pm' })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('pm_cannot_complete_review')
    expect(t.rows[0]!.reviewedAt).toBeNull()
    expect(t.docUpdate).not.toHaveBeenCalled()
    await t.app.close()
  })

  it('asks for the signature on a row that requires one', async () => {
    const t = await build({ status: 'in_review', rows: [row('r1', 'u-c', 'C', { signatureRequired: true })] })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('signature_required')
    expect(t.rows[0]!.reviewedAt).toBeNull()
    await t.app.close()
  })
})

describe('the last person finishing', () => {
  const lastOne = () => [row('r1', 'u-c', 'C'), row('r2', 'u-q', 'Q', { reviewedAt: new Date() })]

  it('in review: the document stays in review for the lead author to send to QC, and no chain starts', async () => {
    startChain.mockClear()
    const t = await build({ status: 'in_review', rows: lastOne() })
    const res = await t.complete('r1')
    expect(res.json()).toMatchObject({ transitioned: false, transition: { cohortComplete: true } })
    expect(t.document.status).toBe('in_review')
    expect(startChain).not.toHaveBeenCalled()
    await t.app.close()
  })

  it('signed as work finishes: marking the review done signs as Reviewer; the Approvers wait for QC', async () => {
    startChain.mockClear()
    signing.recordWorkflowSignature.mockClear()
    signing.notifyApproversReady.mockClear()
    signing.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [] } as never)
    try {
      const t = await build({ status: 'in_review', rows: lastOne() })
      const res = await t.complete('r1')
      expect(res.json()).toMatchObject({ transitioned: false })
      expect(signing.recordWorkflowSignature).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ meaning: 'reviewed', actorId: 'u-c' }))
      expect(signing.notifyApproversReady).not.toHaveBeenCalled()
      expect(startChain).not.toHaveBeenCalled()
      expect(t.document.status).toBe('in_review')
      await t.app.close()
    } finally {
      signing.activeWorkflowChain.mockResolvedValue(null)
    }
  })

  // Only Approvers e-sign (2026-12-18): marking a review done asks for no password and adds no Reviewer signature.
  it('with Reviewer e-sign off: marking the review done signs nothing and opens nothing yet (QC comes first)', async () => {
    delete process.env.AUTHOR_REVIEWER_ESIGN_ENABLED
    startChain.mockClear()
    signing.recordWorkflowSignature.mockClear()
    signing.checkSignerCredential.mockClear()
    signing.openWorkflowChain.mockClear()
    signing.notifyApproversReady.mockClear()
    signing.activeWorkflowChain.mockResolvedValue({ id: 'chain-new', records: [] } as never)
    try {
      const t = await build({ status: 'in_review', rows: lastOne() })
      const res = await t.complete('r1')
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ transitioned: false })
      expect(t.rows[0]!.reviewedAt).not.toBeNull()
      expect(signing.checkSignerCredential).not.toHaveBeenCalled()
      expect(signing.recordWorkflowSignature).not.toHaveBeenCalled()
      expect(signing.openWorkflowChain).not.toHaveBeenCalled()
      expect(signing.notifyApproversReady).not.toHaveBeenCalled()
      expect(startChain).not.toHaveBeenCalled()
      expect(t.document.status).toBe('in_review')
      await t.app.close()
    } finally {
      process.env.AUTHOR_REVIEWER_ESIGN_ENABLED = 'true'
      signing.activeWorkflowChain.mockResolvedValue(null)
    }
  })

  it('signed as work finishes: a wrong or missing password marks nothing done', async () => {
    signing.activeWorkflowChain.mockResolvedValue({ id: 'chain-1', records: [] } as never)
    signing.checkSignerCredential.mockResolvedValueOnce({ ok: false, status: 422, body: { error: 'wrong_password' } } as never)
    try {
      const t = await build({ status: 'in_review', rows: lastOne() })
      const res = await t.complete('r1')
      expect(res.statusCode).toBe(422)
      expect(t.document.status).toBe('in_review')
      await t.app.close()
    } finally {
      signing.activeWorkflowChain.mockResolvedValue(null)
    }
  })

  it('from CRM moves the document on', async () => {
    const t = await build({ status: 'crm_in_progress', rows: lastOne() })
    const res = await t.complete('r1')
    expect(res.json().transitioned).toBe(true)
    expect(t.document.status).toBe('pending_signature')
    await t.app.close()
  })

  it('does not wait for the CRM: moves on even while a meeting is still open', async () => {
    const t = await build({ status: 'crm_in_progress', rows: lastOne(), openMeetings: 1 })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(200)
    expect(res.json().transitioned).toBe(true)
    expect(t.document.status).toBe('pending_signature')
    await t.app.close()
  })

  it('is refused while a comment is unresolved; nothing is marked, and it works once they are resolved', async () => {
    startChain.mockClear()
    const opts = { status: 'in_review', rows: lastOne(), openComments: 2 }
    const t = await build(opts)
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'comments_unresolved', unresolvedCount: 2 })
    expect(t.rows[0]!.reviewedAt).toBeNull()
    expect(t.document.status).toBe('in_review')
    expect(startChain).not.toHaveBeenCalled()
    opts.openComments = 0
    expect((await t.complete('r1')).statusCode).toBe(200)
    expect(t.rows[0]!.reviewedAt).not.toBeNull()
    await t.app.close()
  })

  it('every Reviewer is refused while a comment is open, not only the last', async () => {
    const t = await build({ status: 'in_review', rows: [row('r1', 'u-c', 'C'), row('r2', 'u-d', 'C')], openComments: 1 })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(409)
    expect(res.json().message).toContain('before you mark your review done')
    expect(t.rows[0]!.reviewedAt).toBeNull()
    await t.app.close()
  })

  it('does not hold the others up once a Reviewer has returned the document', async () => {
    const t = await build({ status: 'in_review', rows: [row('r1', 'u-c', 'C'), row('r2', 'u-d', 'C', { rejectedAt: new Date() }), row('r3', 'u-e', 'C')], openComments: 1 })
    expect((await t.complete('r1')).statusCode).toBe(200)
    expect(t.rows[0]!.reviewedAt).not.toBeNull()
    await t.app.close()
  })

  it('a failed chain start does not fail the status move (during a CRM meeting)', async () => {
    startChain.mockRejectedValueOnce(new Error('down'))
    const t = await build({ status: 'crm_in_progress', rows: lastOne() })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(200)
    expect(t.document.status).toBe('pending_signature')
    await t.app.close()
  })

  it("doesn't move the document while someone else is still reviewing", async () => {
    const t = await build({ status: 'crm_in_progress', rows: [row('r1', 'u-c', 'C'), row('r2', 'u-d', 'C')] })
    expect((await t.complete('r1')).json().transitioned).toBe(false)
    expect(t.document.status).toBe('crm_in_progress')
    await t.app.close()
  })

  it('does not wait for QC (Q): only Reviewers (C) are counted', async () => {
    const t = await build({ status: 'crm_in_progress', rows: [row('r1', 'u-c', 'C'), row('r2', 'u-q', 'Q')] })
    const res = await t.complete('r1')
    expect(res.json()).toMatchObject({ transitioned: true, transition: { cohortDone: 1, cohortTotal: 1, cohortComplete: true } })
    expect(t.document.status).toBe('pending_signature')
    await t.app.close()
  })
})

describe('going back to authoring', () => {
  it('clears review marks as well as submissions, so the revised document is reviewed again', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }))
    await resetRaciRound({ documentRaci: { updateMany } } as never, DOC)
    // One reset over every active row: submissions, C / Q review marks and approvals all cleared.
    expect(updateMany).toHaveBeenCalledWith({
      where: { documentId: DOC, removedAt: null },
      data:  expect.objectContaining({ submittedAt: null, reviewedAt: null, approvedAt: null }),
    })
  })
})

describe('sequential review (FR-A-042)', () => {
  const line = () => [
    row('r1', 'u-first', 'C', { approvalOrder: 1 }), row('r2', 'u-c', 'C', { approvalOrder: 2 }), row('r3', 'u-last', 'C', { approvalOrder: 3 }),
  ]

  it("a Reviewer can't mark their review done while someone ahead of them hasn't", async () => {
    const t = await build({ status: 'in_review', rows: line(), actor: 'u-c' })
    const res = await t.complete('r2')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'review_not_your_turn', waitingFor: [{ userId: 'u-first', name: 'Name u-first' }] })
    expect(res.json().message).toContain('Name u-first must finish first')
    expect(t.rows[1]!.reviewedAt).toBeNull()
    expect(t.sent).toEqual([])
    await t.app.close()
  })

  it('the first in line can finish, and the next one is told it is their turn', async () => {
    const t = await build({ status: 'in_review', rows: line(), actor: 'u-first' })
    const res = await t.complete('r1')
    expect(res.statusCode).toBe(200)
    expect(t.sent).toHaveLength(1)
    expect(t.sent[0]).toMatchObject({ recipientId: 'u-c', kind: 'review_requested', linkPath: '/projects/P-1/clinical-writing/documents/doc-1/review', payload: { sequential: true } })
    await t.app.close()
  })

  it('then the next one can finish, and the last one is told', async () => {
    const rows = line(); rows[0]!.reviewedAt = new Date()
    const t = await build({ status: 'in_review', rows, actor: 'u-c' })
    expect((await t.complete('r2')).statusCode).toBe(200)
    expect(t.sent.map(n => n.recipientId)).toEqual(['u-last'])
    await t.app.close()
  })

  it('a parallel review (no places) lets anyone finish, and sends no "your turn" notices', async () => {
    const t = await build({ status: 'in_review', rows: [row('r1', 'u-first', 'C'), row('r2', 'u-c', 'C')], actor: 'u-c' })
    expect((await t.complete('r2')).statusCode).toBe(200)
    expect(t.sent).toEqual([])
    await t.app.close()
  })

  it("QC (Q) is not part of the line: it releases only once the document is in QC, whatever the Reviewers' places", async () => {
    const rows = () => [row('r1', 'u-first', 'C', { approvalOrder: 1 }), row('rq', 'u-qc', 'Q')]
    const inReview = await build({ status: 'in_review', rows: rows(), actor: 'u-qc' })
    const refused = await inReview.complete('rq')
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error).toBe('not_in_qc')
    await inReview.app.close()
    const inQc = await build({ status: 'in_qc', rows: rows(), actor: 'u-qc' })
    expect((await inQc.complete('rq')).statusCode).toBe(200)
    await inQc.app.close()
  })

  it('QC cannot release while any comment is open: the document would lock with it unanswered', async () => {
    const rows = () => [row('r1', 'u-first', 'C', { reviewedAt: new Date() }), row('rq', 'u-qc', 'Q')]
    const open = await build({ status: 'in_qc', rows: rows(), actor: 'u-qc', openComments: 1 })
    const refused = await open.complete('rq')
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error).toBe('comments_unresolved')
    expect(refused.json().message).toMatch(/Send back to author/)
    expect(open.rows.find(r => r.id === 'rq')!.reviewedAt).toBeNull()   // nothing released
    expect(open.docUpdate).not.toHaveBeenCalled()
    await open.app.close()
    const clear = await build({ status: 'in_qc', rows: rows(), actor: 'u-qc', openComments: 0 })
    expect((await clear.complete('rq')).statusCode).toBe(200)
    await clear.app.close()
  })
})
