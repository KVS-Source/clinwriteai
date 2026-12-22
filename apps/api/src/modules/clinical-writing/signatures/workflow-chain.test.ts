// Signing as each person's work finishes (the 'as_work_finishes' chain, SME decision 2026-12-01): Authors sign at
// Submit for review, Reviewers at Mark review done, Approvers last with Approve & E-sign once every Author and
// Reviewer has signed; the last signature makes the document signed; no separate cancel. Fastify inject() over an
// in-memory Prisma double — no database needed.

import bcrypt from 'bcryptjs'
import Fastify from 'fastify'
import { describe, expect, it, vi, afterAll, beforeAll } from 'vitest'

vi.mock('../../platform/library/auto-push.js', () => ({ autoPushSignedDocument: vi.fn(async () => ({ state: 'pushed' })) }))
vi.mock('../checklist/auto-complete.js', () => ({ fireAutoComplete: vi.fn(async () => ({ completedCount: 0 })) }))
// The return itself (snapshot, new round, notifications) is covered by reject-route.test.ts; here only that it happens.
const bounce = vi.hoisted(() => vi.fn(async () => ({ row: {}, snap: { version: { id: 'v', versionNumber: 'v0.3' } } })))
vi.mock('../../platform/document-raci/return-to-authoring.js', async (original) => ({
  ...(await original<object>()), bounceToAuthoring: bounce,
}))

import { signatureRoutes } from './routes.js'
import { recordWorkflowSignature, workflowSigningState, WORKFLOW_CHAIN_TYPE } from './workflow-chain.js'

// These tests cover the sign-at-each-step flow (Authors sign at Submit, Reviewers at Mark review done). It is off by
// default since 2026-12-18 (authorReviewerEsignEnabled); the off flow is in esign-approver-only.test.ts.
beforeAll(() => { process.env.AUTHOR_REVIEWER_ESIGN_ENABLED = 'true' })
afterAll(() => { delete process.env.AUTHOR_REVIEWER_ESIGN_ENABLED })


// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose in-memory Prisma double
type Row = Record<string, any>
const PASSWORD = 'Correct-Horse-1!'
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4)
const DOC = 'DOC-1'

const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k])
  if (v && typeof v === 'object' && 'not' in v) return (row[k] ?? null) !== v.not
  return (row[k] ?? null) === v
})

function world(opts: { status?: string; raci: Row[]; signed?: Array<{ signerId: string; meaning: string }>; openMeeting?: boolean; openComments?: number }) {
  const document: Row = { id: DOC, projectId: 'P-1', title: 'Protocol', status: opts.status ?? 'pending_signature', assigneeId: 'u-author', currentVersionId: 'v-1', watermarked: true, signedAt: null }
  const raci: Row[] = opts.raci.map((r, i) => ({ id: `raci-${i}`, documentId: DOC, sectionId: null, removedAt: null, rejectedAt: null, documentApprovedAt: null, ...r }))
  const chains: Row[] = []
  const records: Row[] = []
  if (opts.signed) {
    chains.push({ id: 'chain-1', documentId: DOC, chainType: WORKFLOW_CHAIN_TYPE, status: 'in_progress', initiatedBy: 'u-author', initiatedAt: new Date() })
    opts.signed.forEach((s, i) => records.push({ id: `SIG-0007-A${i}`, chainId: 'chain-1', step: i + 1, status: 'signed', signerName: s.signerId, ...s }))
  }
  const audit: Row[] = []
  const users: Row[] = ['u-author', 'u-rev', 'u-app', 'u-app2'].map(id => ({ id, name: `Name ${id}`, passwordHash: PASSWORD_HASH, role: 'contributor', additionalRoles: [] }))
  const withRecords = (c: Row | undefined) => c && { ...c, records: records.filter(r => r.chainId === c.id).sort((a, b) => a.step - b.step) }

  const prisma: Row = {
    project: { findUnique: async () => ({ status: 'ongoing' }) },
    document: {
      findUnique: async () => ({ ...document, currentVersion: { id: 'v-1', versionNumber: 'v0.2', sections: [{ sectionId: 's1', contentHtml: '<p>x</p>' }] } }),
      updateMany: async ({ where, data }: Row) => (matches(document, where) ? (Object.assign(document, data), { count: 1 }) : { count: 0 }),
    },
    documentRaci: {
      findFirst: async ({ where }: Row) => raci.find(r => matches(r, where)) ?? null,
      findMany:  async ({ where }: Row) => raci.filter(r => matches(r, where)),
      updateMany: async ({ where, data }: Row) => { const hit = raci.filter(r => matches(r, where)); hit.forEach(r => Object.assign(r, data)); return { count: hit.length } },
    },
    signatureChain: {
      findFirst: async ({ where }: Row) => withRecords(chains.find(c => matches(c, where))) ?? null,
      findMany:  async ({ where }: Row) => chains.filter(c => matches(c, where)).map(withRecords),
      create:    async ({ data }: Row) => { const c = { id: `chain-${chains.length + 1}`, initiatedAt: new Date(), ...data }; chains.push(c); return c },
      updateMany: async ({ where, data }: Row) => { const hit = chains.filter(c => matches(c, where)); hit.forEach(c => Object.assign(c, data)); return { count: hit.length } },
      findUnique: async ({ where }: Row) => chains.find(c => c.id === where.id) ?? null,
    },
    signatureRecord: { create: async ({ data }: Row) => { records.push({ ...data }); return { ...data } } },
    user: {
      findUnique: async ({ where }: Row) => users.find(u => u.id === where.id) ?? null,
      findMany:   async ({ where }: Row) => users.filter(u => where.id.in.includes(u.id)),
    },
    crmMeeting: { findFirst: async () => (opts.openMeeting ? { id: 'm-1', meetingRef: 'CRM-001', status: 'scheduled' } : null) },
    comment: { findMany: async () => [], create: async ({ data }: Row) => data, count: async () => opts.openComments ?? 0 },
    documentVersion: { findFirst: async () => ({ id: 'v-final' }) },
    $executeRawUnsafe: async () => 0,
    $queryRawUnsafe:   async () => [{ id: 'SIG-0006-B1' }],
  }
  prisma.$transaction = async (fn: (tx: Row) => unknown) => fn(prisma)

  let actor = 'u-app'
  const app = Fastify()
  app.decorate('prisma', prisma as never)
  app.decorate('audit', { append: async (e: Row) => { audit.push(e); return { id: audit.length } }, pageForEntity: async () => ({ rows: [] }) } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => { (req as unknown as { user: Row }).user = { id: actor, email: `${actor}@x`, role: 'contributor', modules: ['A'], tenantId: null } })
  app.register(signatureRoutes)
  return { app, document, raci, chains, records, audit, prisma, as: (id: string) => { actor = id } }
}

const approve = (w: ReturnType<typeof world>, password = PASSWORD) =>
  w.app.inject({ method: 'POST', url: `/documents/${DOC}/approve-and-sign`, payload: { password, localTime: '10:00 IST' } })

const RACI = [
  { userId: 'u-author', letter: 'R' },
  { userId: 'u-rev',    letter: 'C' },
  { userId: 'u-app',    letter: 'A' },
]

describe('who still has to sign', () => {
  it('lists everyone on the RACI who has not signed with their meaning; Approvers alone left = ready for them', async () => {
    const w = world({ raci: RACI, signed: [{ signerId: 'u-author', meaning: 'authored' }] })
    const state = await workflowSigningState(w.prisma as never, { id: DOC, projectId: 'P-1' }, w.records as never)
    expect(state.pending.map(p => `${p.userId}:${p.meaning}`).sort()).toEqual(['u-app:approved', 'u-rev:reviewed'])
    expect(state.authorsAndReviewersDone).toBe(false)
    const after = await workflowSigningState(w.prisma as never, { id: DOC, projectId: 'P-1' }, [...w.records, { signerId: 'u-rev', meaning: 'reviewed', status: 'signed' }] as never)
    expect(after.authorsAndReviewersDone).toBe(true)
    expect(after.complete).toBe(false)
  })
})

describe('recording a signature', () => {
  it('the first signature opens the chain; later ones join it with the same SIG number', async () => {
    const w = world({ status: 'in_authoring', raci: RACI })
    const first = await recordWorkflowSignature(w.app as never, { documentId: DOC, actorId: 'u-author', meaning: 'authored', passwordHash: PASSWORD_HASH, input: { password: PASSWORD, localTime: '09:00' }, ipAddress: null })
    expect(w.chains).toHaveLength(1)
    expect(w.chains[0]).toMatchObject({ chainType: WORKFLOW_CHAIN_TYPE, status: 'in_progress' })
    expect(first.record).toMatchObject({ id: 'SIG-0007-A0', status: 'signed', meaning: 'authored', versionAtSigning: 'v0.2' })
    expect(first.record.documentHash).toMatch(/^[0-9a-f]{64}$/)
    const second = await recordWorkflowSignature(w.app as never, { documentId: DOC, actorId: 'u-rev', meaning: 'reviewed', passwordHash: PASSWORD_HASH, input: { password: PASSWORD, localTime: '09:30' }, ipAddress: null })
    expect(w.chains).toHaveLength(1)
    expect(second.record).toMatchObject({ id: 'SIG-0007-A1', step: 2, chainId: first.record.chainId })
    expect(w.audit.filter(a => a.action === 'signature_initiated')).toHaveLength(1)
  })
})

describe('Approve & E-sign', () => {
  it('waits until every Author and Reviewer has signed', async () => {
    // The Reviewer marked their review done (the document awaits signature) but their signature is not on the chain.
    const w = world({
      raci: [{ userId: 'u-author', letter: 'R', submittedAt: new Date() }, { userId: 'u-rev', letter: 'C', reviewedAt: new Date() }, { userId: 'u-app', letter: 'A' }],
      signed: [{ signerId: 'u-author', meaning: 'authored' }],
    })
    const res = await approve(w)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'signatures_pending' })
    expect(res.json().message).toContain('Name u-rev')
    expect(w.records).toHaveLength(1)
  })

  it('waits while a CRM meeting is scheduled or under way', async () => {
    const w = world({ raci: RACI, openMeeting: true, signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w)
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('crm_open')
  })

  it('waits while any comment is open: the Approver resolves it first or rejects the document (2026-12-22)', async () => {
    const w = world({ raci: RACI, openComments: 1, signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'comments_unresolved', unresolvedCount: 1 })
    expect(w.records).toHaveLength(2)
    expect(w.document.status).toBe('pending_signature')
  })

  it('a wrong password signs nothing', async () => {
    const w = world({ raci: RACI, signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w, 'nope')
    expect(res.statusCode).toBe(422)
    expect(w.records).toHaveLength(2)
    expect(w.document.status).toBe('pending_signature')
  })

  it('the last Approver signs: the chain completes and the document is signed', async () => {
    const w = world({ raci: RACI, signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ meaning: 'approved', documentSigned: true })
    expect(w.chains[0].status).toBe('complete')
    expect(w.document).toMatchObject({ status: 'signed', watermarked: false })
    expect(w.raci.find(r => r.letter === 'A')!.documentApprovedAt).toBeInstanceOf(Date)
    expect(w.audit.some(a => a.action === 'document_signed')).toBe(true)
  })

  it('with two Approvers the first signature leaves the document awaiting the second', async () => {
    const w = world({ raci: [...RACI, { userId: 'u-app2', letter: 'A' }], signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w)
    expect(res.json()).toMatchObject({ documentSigned: false })
    expect(res.json().pendingSigners).toEqual([expect.objectContaining({ userId: 'u-app2', meaning: 'approved' })])
    expect(w.document.status).toBe('pending_signature')
    w.as('u-app2')
    expect((await approve(w)).json()).toMatchObject({ documentSigned: true })
    expect(w.document.status).toBe('signed')
  })

  it('another Approver returned it: the last Approver to sign sends it back to authoring instead of signing it (2026-12-03)', async () => {
    bounce.mockClear()
    const w = world({ raci: [...RACI, { userId: 'u-app2', letter: 'A', rejectedAt: new Date(), rejectionNote: 'Wrong dose table.' }], signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    const res = await approve(w)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ meaning: 'approved', documentSigned: false, returnedToAuthoring: true, pendingSigners: [] })
    expect(bounce).toHaveBeenCalledTimes(1)
    expect((bounce.mock.calls[0] as unknown[])[2]).toMatchObject({
      documentId: DOC, from: 'pending_signature',
      returnedBy: { raciId: 'raci-3', userId: 'u-app2', letter: 'A' }, note: 'Wrong dose table.',
    })
    expect(w.chains[0].status).toBe('in_progress')   // cancelled by the return itself (mocked here)
  })

  it('another Approver returned it but a third has not decided: the signature counts and the document keeps waiting', async () => {
    bounce.mockClear()
    const w = world({
      raci: [...RACI, { userId: 'u-app2', letter: 'A', rejectedAt: new Date(), rejectionNote: 'No.' }, { userId: 'u-rev', letter: 'A' }],
      signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }],
    })
    const res = await approve(w)
    expect(res.json()).toMatchObject({ documentSigned: false })
    expect(res.json().returnedToAuthoring).toBeUndefined()
    expect(bounce).not.toHaveBeenCalled()
    expect(w.document.status).toBe('pending_signature')
  })

  it('someone added after their step passed takes part from the next round: not waited for now (2026-12-03)', async () => {
    // A Reviewer added once the document awaits signature, and an Author added once it went to review: neither has
    // finished their step, and neither holds up the Approvers.
    const w = world({
      raci: [
        { userId: 'u-author', letter: 'R', submittedAt: new Date() }, { userId: 'u-rev', letter: 'C', reviewedAt: new Date() },
        { userId: 'u-app2', letter: 'C' }, { userId: 'u-rev', letter: 'R' }, { userId: 'u-app', letter: 'A' },
      ],
      signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }],
    })
    const res = await approve(w)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ documentSigned: true, pendingSigners: [] })
    expect(w.document.status).toBe('signed')
  })

  it('while the document is in authoring nobody counts as added late: every Author is waited for', async () => {
    const state = await workflowSigningState(
      world({ raci: [{ userId: 'u-author', letter: 'R' }, { userId: 'u-app', letter: 'A' }] }).prisma as never,
      { id: DOC, projectId: 'P-1', status: 'in_authoring' }, [],
    )
    expect(state.pending.map(p => p.meaning)).toEqual(['authored', 'approved'])
  })

  it('someone who is not an Approver on the document cannot use it', async () => {
    const w = world({ raci: RACI, signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }] })
    w.as('u-rev')
    expect((await approve(w)).statusCode).toBe(403)
  })
})

describe('who still has to sign, as the E-Signature page shows it', () => {
  it('an Approver who returned the document is marked returned, with their reason, not still to sign', async () => {
    const returnedAt = new Date('2026-12-03T09:00:00Z')
    const w = world({
      raci: [...RACI, { userId: 'u-app2', letter: 'A', rejectedAt: returnedAt, rejectionNote: 'Wrong dose table.' }],
      signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }],
    })
    w.as('u-author')
    const res = await w.app.inject({ method: 'GET', url: `/documents/${DOC}/signature-chains` })
    expect(res.statusCode).toBe(200)
    const pending = res.json()[0].pendingSigners as Array<Record<string, unknown>>
    expect(pending).toEqual([
      { userId: 'u-app', name: 'Name u-app', meaning: 'approved' },
      { userId: 'u-app2', name: 'Name u-app2', meaning: 'approved', returnedAt: returnedAt.toISOString(), returnNote: 'Wrong dose table.' },
    ])
  })
})

describe('people added after their step (2026-12-04)', () => {
  it('are listed as taking part from the next round, not as still to sign', async () => {
    // Awaiting signature: a Reviewer added now has not reviewed; they sign from the next round.
    const w = world({
      raci: [{ userId: 'u-author', letter: 'R', submittedAt: new Date() }, { userId: 'u-rev', letter: 'C', reviewedAt: new Date() }, { userId: 'u-app2', letter: 'C' }, { userId: 'u-app', letter: 'A' }],
      signed: [{ signerId: 'u-author', meaning: 'authored' }, { signerId: 'u-rev', meaning: 'reviewed' }],
    })
    w.as('u-author')
    const chain = (await w.app.inject({ method: 'GET', url: `/documents/${DOC}/signature-chains` })).json()[0]
    expect(chain.nextRoundSigners).toEqual([{ userId: 'u-app2', name: 'Name u-app2', meaning: 'reviewed' }])
    expect(chain.pendingSigners.map((p: { userId: string }) => p.userId)).toEqual(['u-app'])
  })
})

describe('no separate cancel', () => {
  it('a chain signed as work finishes cannot be cancelled; it ends with the last signature or a return', async () => {
    const w = world({ status: 'in_review', raci: RACI, signed: [{ signerId: 'u-author', meaning: 'authored' }] })
    w.as('u-author')
    const res = await w.app.inject({ method: 'POST', url: '/signature-chains/chain-1/cancel', payload: { cancelReason: 'x' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('cancel_not_available')
    expect(w.chains[0].status).toBe('in_progress')
  })
})
