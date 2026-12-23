// The QC step (decision, 2026-12-21): in_review → Send to QC (lead author) → in_qc → every QC releases → qc_released
// → Send to approval (lead author) → pending_signature. Any QC can send it back to authoring, with at least one open
// comment of their own. Fastify inject() over the document-RACI routes with a stateful in-memory stub. The signing
// step after approval is stubbed (its own tests live in signatures/).

import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'

const snapshot = vi.hoisted(() => vi.fn(async () => ({ version: { id: 'ver-new', versionNumber: 'v0.4' } })))
const signing = vi.hoisted(() => ({ notifyApproversReady: vi.fn(async () => {}), openWorkflowChain: vi.fn(async () => null), startChainWhenReviewDone: vi.fn(async () => ({ chainStarted: true })) }))
vi.mock('../../clinical-writing/documents/service.js', () => ({
  DocumentService: class { createVersionSnapshot = snapshot },
}))
vi.mock('../../clinical-writing/signatures/workflow-chain.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Reviewer e-sign off, so marking a review done asks for no password here (signing has its own tests).
  authorReviewerEsignEnabled: () => false,
  activeWorkflowChain: vi.fn(async () => ({ id: 'ch-1', records: [] })),
  notifyApproversReady: signing.notifyApproversReady,
  openWorkflowChain: signing.openWorkflowChain,
}))
vi.mock('../../clinical-writing/signatures/auto-start.js', () => ({ startChainWhenReviewDone: signing.startChainWhenReviewDone }))
const { documentRaciRoutes } = await import('./routes.js')

type Row = Record<string, unknown>
const DOC = 'DOC-1'
const done = new Date('2026-12-01T00:00:00Z')
const raci = (id: string, userId: string, letter: string, extra: Row = {}): Row => ({
  id, documentId: DOC, userId, letter, sectionId: null, approvalOrder: null, signatureRequired: false,
  submittedAt: null, reviewedAt: null, approvedAt: null, documentApprovedAt: null, signatureId: null,
  rejectedAt: null, rejectionNote: null, removedAt: null, assignedAt: done, ...extra,
})

const matches = (r: Row, where: Row) => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && !(v instanceof Date) && 'in' in (v as Row)) return ((v as { in: unknown[] }).in).includes(r[k])
  return r[k] === v
})

async function build(status: string, opts: { qc?: number; reviewersDone?: boolean; openComments?: Row[] } = {}) {
  snapshot.mockClear()
  signing.notifyApproversReady.mockClear()
  const doc: Row = { id: DOC, status, title: 'Protocol v2', projectId: 'PROJ-1', assigneeId: 'u-lead' }
  const rows: Row[] = [
    raci('r-1', 'u-lead', 'R', { submittedAt: done }),
    raci('r-2', 'u-coauthor', 'R', { submittedAt: done }),
    raci('c-1', 'u-rev', 'C', { reviewedAt: opts.reviewersDone === false ? null : done }),
    raci('a-1', 'u-app', 'A'),
  ]
  for (let i = 1; i <= (opts.qc ?? 2); i++) rows.push(raci(`q-${i}`, `u-qc${i}`, 'Q'))
  const comments: Row[] = opts.openComments ?? []
  const audit: Array<{ action: string; details: Row }> = []
  const app = Fastify()
  app.decorate('prisma', {
    document: {
      findUnique: vi.fn(async () => ({ ...doc })),
      update:     vi.fn(async ({ data }: { data: Row }) => Object.assign(doc, data)),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        if (where.status !== undefined && doc.status !== where.status) return { count: 0 }
        Object.assign(doc, data)
        return { count: 1 }
      }),
    },
    documentRaci: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => rows.find(r => r.id === where.id) ?? null),
      findMany:   vi.fn(async ({ where }: { where: Row }) => rows.filter(r => matches(r, where))),
      findFirst:  vi.fn(async ({ where }: { where: Row }) => rows.find(r => matches(r, where)) ?? null),
      count:      vi.fn(async ({ where }: { where: Row }) => rows.filter(r => matches(r, where)).length),
      update:     vi.fn(async ({ where, data }: { where: { id: string }; data: Row }) => Object.assign(rows.find(r => r.id === where.id)!, data)),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter(r => matches(r, where))
        hit.forEach(r => Object.assign(r, data))
        return { count: hit.length }
      }),
    },
    signatureChain: {
      findMany:   vi.fn(async () => []),
      findFirst:  vi.fn(async () => null),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    project: { findUnique: vi.fn(async () => ({ status: 'ongoing' })) },
    comment: {
      count: vi.fn(async ({ where }: { where: Row }) => comments.filter(c => c.status === 'open' && (where.reviewerId === undefined || c.reviewerId === where.reviewerId)).length),
    },
    user: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map(id => ({ id, name: `Name ${id}` }))),
    },
  } as never)
  app.decorate('audit', { append: vi.fn(async (e: { action: string; details: Row }) => { audit.push(e); return {} }) } as never)
  const notify = vi.fn(async (_n: Row) => ({}))
  app.decorate('notifications', { send: notify } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const id = (req.headers['x-user'] as string | undefined) ?? 'u-lead'
    const role = (req.headers['x-role'] as string | undefined) ?? 'contributor'
    const user: AuthenticatedUser = { id, email: `${id}@x`, role, modules: ['A'], tenantId: null } as AuthenticatedUser
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentRaciRoutes, { prefix: '/documents' })
  await app.ready()
  const post = (path: string, as?: string, payload: unknown = {}, role?: string) =>
    app.inject({ method: 'POST', url: `/documents/${DOC}${path}`, payload: payload as never, headers: { ...(as ? { 'x-user': as } : {}), ...(role ? { 'x-role': role } : {}) } })
  return { doc, rows, comments, audit, notify, post }
}

const sentKinds = (notify: ReturnType<typeof vi.fn>) => notify.mock.calls.map(([n]) => [(n as Row).recipientId, (n as Row).kind])

describe('Send to QC (lead author, in review)', () => {
  it('every Reviewer done: moves to in_qc, clears any earlier QC "done", tells each QC and audits', async () => {
    const t = await build('in_review')
    t.rows.find(r => r.id === 'q-1')!.reviewedAt = done   // marked during review, before the QC step
    const res = await t.post('/send-to-qc')
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ document: { id: DOC, status: 'in_qc' } })
    expect(t.doc.status).toBe('in_qc')
    expect(t.rows.find(r => r.id === 'q-1')!.reviewedAt).toBeNull()
    expect(sentKinds(t.notify)).toEqual([['u-qc1', 'document.sent_to_qc'], ['u-qc2', 'document.sent_to_qc']])
    expect(t.audit).toContainEqual(expect.objectContaining({ action: 'document_status_changed', details: expect.objectContaining({ from: 'in_review', to: 'in_qc', trigger: 'send_to_qc' }) }))
  })

  it('only the lead author: a co-author gets 403', async () => {
    const t = await build('in_review')
    const res = await t.post('/send-to-qc', 'u-coauthor')
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('lead_author_only')
    expect(t.doc.status).toBe('in_review')
  })

  it('no QC on the RACI: refused with no_qc_assigned', async () => {
    const t = await build('in_review', { qc: 0 })
    const res = await t.post('/send-to-qc')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('no_qc_assigned')
    expect(t.doc.status).toBe('in_review')
  })

  it('a Reviewer still reviewing: refused, naming them', async () => {
    const t = await build('in_review', { reviewersDone: false })
    const res = await t.post('/send-to-qc')
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'review_not_finished', waitingFor: [{ userId: 'u-rev', name: 'Name u-rev' }] })
  })

  it('an open comment: refused until it is resolved', async () => {
    const t = await build('in_review', { openComments: [{ reviewerId: 'u-rev', status: 'open' }] })
    const res = await t.post('/send-to-qc')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('comments_unresolved')
  })

  it('not in review: refused', async () => {
    const t = await build('in_authoring')
    expect((await t.post('/send-to-qc')).json().error).toBe('not_in_review')
  })

  it('working as Project Manager: refused', async () => {
    const t = await build('in_review')
    expect((await t.post('/send-to-qc', 'u-lead', {}, 'pm')).statusCode).toBe(403)
  })
})

describe('the last Reviewer marking review done', () => {
  it('leaves the document in review and tells the lead author to send it to QC', async () => {
    const t = await build('in_review', { reviewersDone: false })
    const res = await t.post('/raci/c-1/complete', 'u-rev')
    expect(res.statusCode).toBe(200)
    expect(res.json().transitioned).toBe(false)
    expect(t.doc.status).toBe('in_review')
    expect(sentKinds(t.notify)).toContainEqual(['u-lead', 'document.review_finished'])
    expect(signing.notifyApproversReady).not.toHaveBeenCalled()
  })
})

describe('QC releases (their row\'s complete)', () => {
  it('not while the document is in review', async () => {
    const t = await build('in_review')
    const res = await t.post('/raci/q-1/complete', 'u-qc1')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('not_in_qc')
  })

  it('one of two QCs released: stays in QC', async () => {
    const t = await build('in_qc')
    const res = await t.post('/raci/q-1/complete', 'u-qc1')
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_qc')
  })

  it('every QC released: qc_released, the lead author is told, nothing goes to the Approvers yet', async () => {
    const t = await build('in_qc')
    await t.post('/raci/q-1/complete', 'u-qc1')
    const res = await t.post('/raci/q-2/complete', 'u-qc2')
    expect(res.json().transitioned).toBe(true)
    expect(t.doc.status).toBe('qc_released')
    expect(sentKinds(t.notify)).toContainEqual(['u-lead', 'document.qc_released'])
    expect(signing.notifyApproversReady).not.toHaveBeenCalled()
    expect(t.audit).toContainEqual(expect.objectContaining({ action: 'document_status.auto_transition', details: expect.objectContaining({ from: 'in_qc', to: 'qc_released', trigger: 'qc_released' }) }))
  })
})

describe('QC sends it back (their row\'s reject)', () => {
  it('the only QC, with an open comment of their own: back to authoring as a new version, a new round', async () => {
    const t = await build('in_qc', { qc: 1, openComments: [{ reviewerId: 'u-qc1', status: 'open' }] })
    const res = await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_authoring')
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ reason: 'qc_bounce' }))
    expect(t.rows.find(r => r.id === 'c-1')!.reviewedAt).toBeNull()   // Reviewers review the new version again
    expect(sentKinds(t.notify)).toContainEqual(['u-lead', 'document.returned_to_authoring'])
  })

  describe('with two QC (a return is held, like a Reviewer\'s)', () => {
    const open = [{ reviewerId: 'u-qc1', status: 'open' }]

    it('the first QC\'s return is recorded and the document stays in QC for the other', async () => {
      const t = await build('in_qc', { openComments: open })
      const res = await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
      expect(res.statusCode).toBe(200)
      expect(res.json().deferred).toBe(true)
      expect(res.json().waitingFor).toEqual([{ userId: 'u-qc2', name: expect.any(String) }])
      expect(t.doc.status).toBe('in_qc')
      expect(t.rows.find(r => r.id === 'q-1')!.rejectedAt).toBeTruthy()
      expect(snapshot).not.toHaveBeenCalled()
    })

    it('the other QC then releases it: the document goes back to authoring with the first QC\'s return', async () => {
      const t = await build('in_qc', { openComments: open })
      await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
      // A comment is still open, but the document is going back to the author, so it doesn't hold the other QC up.
      const res = await t.post('/raci/q-2/complete', 'u-qc2')
      expect(res.statusCode).toBe(200)
      expect(res.json().returnedToAuthoring).toBe(true)
      expect(t.doc.status).toBe('in_authoring')
      expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ reason: 'qc_bounce' }))
      expect(t.rows.find(r => r.id === 'c-1')!.reviewedAt).toBeNull()   // a new round
    })

    it('the other QC returns it too: back to authoring', async () => {
      const t = await build('in_qc', { openComments: [{ reviewerId: 'u-qc1', status: 'open' }, { reviewerId: 'u-qc2', status: 'open' }] })
      await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
      const res = await t.post('/raci/q-2/reject', 'u-qc2', { note: 'Add the dose table.' })
      expect(res.statusCode).toBe(200)
      expect(res.json().deferred).toBeUndefined()
      expect(t.doc.status).toBe('in_authoring')
    })

    it('a QC who returned it cannot also release it', async () => {
      const t = await build('in_qc', { openComments: open })
      await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
      expect((await t.post('/raci/q-1/complete', 'u-qc1')).json().error).toBe('row_rejected')
    })

    it('one QC releases it, the other returns it: back to authoring once both have acted', async () => {
      const t = await build('in_qc')
      expect((await t.post('/raci/q-1/complete', 'u-qc1')).statusCode).toBe(200)
      expect(t.doc.status).toBe('in_qc')              // still waiting for the other QC
      t.comments.push({ reviewerId: 'u-qc2', status: 'open' })
      const res = await t.post('/raci/q-2/reject', 'u-qc2', { note: 'Add the dose table.' })
      expect(res.statusCode).toBe(200)
      expect(t.doc.status).toBe('in_authoring')
    })
  })

  it('no comment of their own and no note: refused', async () => {
    const t = await build('in_qc', { openComments: [{ reviewerId: 'u-rev', status: 'open' }] })
    const res = await t.post('/raci/q-1/reject', 'u-qc1', { note: '' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('qc_note_required')
    expect(t.doc.status).toBe('in_qc')
  })

  it('no comment of their own but a note: allowed (the note says what to fix)', async () => {
    const t = await build('in_qc', { qc: 1, openComments: [] })
    const res = await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Table 3 totals are off.' })
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_authoring')
  })

  it('a comment of their own and no note: allowed, the note defaults to "see the QC comments"', async () => {
    const t = await build('in_qc', { qc: 1, openComments: [{ reviewerId: 'u-qc1', status: 'open' }] })
    const res = await t.post('/raci/q-1/reject', 'u-qc1', { note: '' })
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_authoring')
    expect(t.rows.find(r => r.id === 'q-1')!.rejectionNote).toBe('Returned by QC. See the QC comments for what to fix.')
  })

  it('other roles still need a note: a Reviewer\'s return without one is refused', async () => {
    const t = await build('in_review', { qc: 1 })
    const res = await t.post('/raci/c-1/reject', 'u-rev', { note: '' })
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toBe('validation')
  })

  it('not during review', async () => {
    const t = await build('in_review', { openComments: [{ reviewerId: 'u-qc1', status: 'open' }] })
    expect((await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Fix it.' })).json().error).toBe('not_in_qc')
  })

  it('a QC who already released it can no longer send it back', async () => {
    const t = await build('in_qc')
    expect((await t.post('/raci/q-1/complete', 'u-qc1')).statusCode).toBe(200)
    t.comments.push({ reviewerId: 'u-qc1', status: 'open' })
    expect((await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Fix it.' })).json().error).toBe('qc_already_released')
  })

  it('QC cannot release while a comment is open, so the document never locks with it unanswered', async () => {
    const t = await build('in_qc', { openComments: [{ reviewerId: 'u-qc1', status: 'open' }] })
    const res = await t.post('/raci/q-1/complete', 'u-qc1')
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('comments_unresolved')
    expect(t.rows.find(r => r.id === 'q-1')!.reviewedAt ?? null).toBeNull()
    // Sending it back is still open to them.
    expect((await t.post('/raci/q-1/reject', 'u-qc1', { note: 'Add the docs.' })).statusCode).toBe(200)
  })

  it('a Reviewer cannot send it back while it is in QC', async () => {
    const t = await build('in_qc', { reviewersDone: false })
    expect((await t.post('/raci/c-1/reject', 'u-rev', { note: 'Fix it.' })).json().error).toBe('only_qc_in_qc')
  })
})

describe('Send to approval (lead author, QC released)', () => {
  it('moves to pending_signature and opens the Approvers\' signing step', async () => {
    const t = await build('qc_released')
    const res = await t.post('/send-to-approval')
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('pending_signature')
    expect(signing.notifyApproversReady).toHaveBeenCalledOnce()
    expect(t.audit).toContainEqual(expect.objectContaining({ details: expect.objectContaining({ from: 'qc_released', to: 'pending_signature', trigger: 'send_to_approval' }) }))
  })

  it('only the lead author', async () => {
    const t = await build('qc_released')
    expect((await t.post('/send-to-approval', 'u-coauthor')).statusCode).toBe(403)
  })

  it('an open comment (a QC note left for the author): refused until resolved', async () => {
    const t = await build('qc_released', { openComments: [{ reviewerId: 'u-qc1', status: 'open' }] })
    expect((await t.post('/send-to-approval')).json().error).toBe('comments_unresolved')
  })

  it('not before every QC has released it', async () => {
    const t = await build('in_qc')
    expect((await t.post('/send-to-approval')).json().error).toBe('not_qc_released')
  })
})
