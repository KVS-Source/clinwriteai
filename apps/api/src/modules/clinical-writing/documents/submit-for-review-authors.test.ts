// Submit for review is for authors only: each R submits (and signs) their own part, the mandatory checklist
// no longer blocks it (2026-12-01), and the document goes to in_review only once every active R has submitted.
// The two side doors into review — /transition to in_review and completing an
// R row through the RACI routes — are closed. Fastify inject() with a stateful
// in-memory Prisma stub.

import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentsRoutes } from './routes.js'
import { documentRaciRoutes } from '../../platform/document-raci/routes.js'
import { resetRaciRound } from '../../platform/document-raci/access.js'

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
}))
vi.mock('../signatures/workflow-chain.js', async (importOriginal) => ({ ...(await importOriginal<object>()), ...signing }))

type Row = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- loose in-memory Prisma stub
const DOC = 'DOC-1'
const NAMES: Record<string, string> = { 'u-a': 'Ann Author', 'u-b': 'Ben Author', 'u-pm': 'Pat PM', 'u-rev': 'Rae Reviewer' }

const rRow = (id: string, userId: string, extra: Row = {}): Row =>
  ({ id, documentId: DOC, userId, letter: 'R', sectionId: null, submittedAt: null, rejectedAt: null, removedAt: null, signatureRequired: false, ...extra })

async function build(opts: { raci?: Row[]; status?: string; stage?: string; assignee?: string; blocking?: Row[]; openComments?: number } = {}) {
  const doc: Row = { id: DOC, projectId: 'p-1', status: opts.status ?? 'in_authoring', stage: opts.stage ?? 'legacy',
    assigneeId: opts.assignee ?? 'u-a', currentVersionId: 'v1', deletedAt: null }
  const raci: Row[] = opts.raci ?? []
  const audit: Row[] = []
  const projectUpdateMany = vi.fn(async () => ({ count: 1 }))
  let current: AuthenticatedUser = { id: 'u-a', email: 'a@x', role: 'contributor', modules: ['A'], tenantId: null }

  const raciWhere = (r: Row, where: Row) =>
    (where.id?.in ? where.id.in.includes(r.id) : true) &&
    (where.documentId === undefined || r.documentId === where.documentId) &&
    (where.letter === undefined || r.letter === where.letter) &&
    (where.removedAt === undefined || (r.removedAt ?? null) === where.removedAt) &&
    (where.submittedAt?.not !== null || r.submittedAt != null)

  const app = Fastify()
  app.decorate('prisma', {
    document: {
      findUnique: vi.fn(async () => ({ ...doc })),
      update:     vi.fn(async ({ data }: Row) => Object.assign(doc, data)),
    },
    documentRaci: {
      findMany:   vi.fn(async ({ where }: Row) => raci.filter(r => raciWhere(r, where))),
      findUnique: vi.fn(async ({ where }: Row) => raci.find(r => r.id === where.id) ?? null),
      updateMany: vi.fn(async ({ where, data }: Row) => { const hit = raci.filter(r => raciWhere(r, where)); hit.forEach(r => Object.assign(r, data)); return { count: hit.length } }),
    },
    checklistInstanceItem: { findMany: vi.fn(async () => opts.blocking ?? []) },
    comment: { count: vi.fn(async () => opts.openComments ?? 0) },
    project: { findUnique: vi.fn(async () => ({ id: 'p-1', status: 'initiated' })), updateMany: projectUpdateMany },
    user:    { findMany: vi.fn(async ({ where }: Row) => (where.id.in as string[]).map(id => ({ id, name: NAMES[id] ?? id }))) },
  } as never)
  app.decorate('audit', { append: vi.fn(async (e: Row) => { audit.push(e); return {} }) } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => { (req as unknown as { user: AuthenticatedUser }).user = current })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.register(documentRaciRoutes, { prefix: '/documents' })
  await app.ready()

  const as = (id: string, role: AuthenticatedUser['role'] = 'contributor') => { current = { ...current, id, role } }
  const submit = () => app.inject({ method: 'POST', url: `/documents/${DOC}/submit-for-review`, payload: { dueDate: '2099-11-20' } })
  return { app, doc, raci, audit, as, submit, projectUpdateMany }
}

process.env.FEATURE_MODULES_ENABLED = 'A,B,C,D,E'

describe('submit for review — authors (R) only', () => {
  it.each([
    ['a contributor who is not an author', 'u-rev', 'contributor'],
    ['a PM without an R row', 'u-pm', 'pm'],
    ['a tenant admin', 'u-admin', 'tenant-admin'],
    ['an auditor, even holding R', 'u-aud', 'auditor'],
  ] as const)('%s is refused (403) and nothing changes', async (_l, id, role) => {
    const t = await build({ raci: [rRow('r-a', 'u-a'), rRow('r-aud', 'u-aud')] })
    t.as(id, role)
    const res = await t.submit()
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe(role === 'auditor' ? 'auditor_read_only' : 'submit_forbidden')
    expect(t.doc.status).toBe('in_authoring')
    expect(t.raci.every(r => r.submittedAt === null)).toBe(true)
  })

  it('the only author submits → the document goes to review', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    const res = await t.submit()
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_review')
    expect(t.raci[0].submittedAt).toBeInstanceOf(Date)
    expect(t.audit.map(e => e.action)).toEqual(expect.arrayContaining(['document_part_submitted', 'document_submitted_for_review']))
  })

  it('each author submits their own part; the document waits for the last one', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a', { sectionId: 's1' }), rRow('r-b', 'u-b', { sectionId: 's2' })] })

    const first = await t.submit()                                   // Ann submits her part
    expect(first.statusCode).toBe(202)
    expect(first.json()).toMatchObject({ partSubmitted: true, status: 'in_authoring', pendingAuthors: [{ userId: 'u-b', name: 'Ben Author' }] })
    expect(t.doc.status).toBe('in_authoring')
    expect(t.raci.find(r => r.id === 'r-a')!.submittedAt).toBeInstanceOf(Date)
    expect(t.raci.find(r => r.id === 'r-b')!.submittedAt).toBeNull()  // only her own part

    const again = await t.submit()                                   // re-submitting changes nothing
    expect(again.statusCode).toBe(202)

    t.as('u-b')
    const last = await t.submit()                                    // Ben submits his → review
    expect(last.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_review')
  })

  it('an author holding several section R rows submits all of them as their part', async () => {
    const t = await build({ raci: [rRow('r-a1', 'u-a', { sectionId: 's1' }), rRow('r-a2', 'u-a', { sectionId: 's2' }), rRow('r-b', 'u-b')] })
    await t.submit()
    expect(t.raci.filter(r => r.userId === 'u-a').every(r => r.submittedAt instanceof Date)).toBe(true)
  })

  it('a PM holding R (to sign as author) can submit their part', async () => {
    const t = await build({ raci: [rRow('r-pm', 'u-pm')] })
    t.as('u-pm', 'pm')
    const res = await t.submit()
    expect(res.statusCode).toBe(200)
    expect(t.doc.status).toBe('in_review')
  })

  it('on a document with no R rows yet, its assignee submits alone; otherwise the assignee needs an R row', async () => {
    const solo = await build({ raci: [], assignee: 'u-a' })
    expect((await solo.submit()).statusCode).toBe(200)
    expect(solo.doc.status).toBe('in_review')

    const withAuthors = await build({ raci: [rRow('r-b', 'u-b')], assignee: 'u-a' })
    const res = await withAuthors.submit()                           // u-a is the assignee but holds no R
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('submit_forbidden')
  })

  it('can be submitted with no Reviewer and no Approver yet', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    expect((await t.submit()).statusCode).toBe(200)
    expect(t.doc.status).toBe('in_review')
  })

  it('cannot be submitted while comments are open; once they are resolved it goes to review', async () => {
    const opts = { raci: [rRow('r-a', 'u-a')], openComments: 2 }
    const t = await build(opts)
    const res = await t.submit()
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'comments_unresolved', unresolvedCount: 2 })
    expect(res.json().message).toContain('before you submit the document for review')
    expect(t.doc.status).toBe('in_authoring')
    expect(t.raci[0].submittedAt).toBeNull()
    opts.openComments = 0
    expect((await t.submit()).statusCode).toBe(200)
    expect(t.doc.status).toBe('in_review')
  })

  it('a pending mandatory checklist item no longer blocks it: submitting signs, and the checklist blocks no signature (2026-12-01)', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')], stage: 'study_start_up',
      blocking: [{ id: 'ci-1', text: 'ICF signed', framework: 'ICH', stage: 'study_start_up', ownerRaci: 'R' }] })
    const res = await t.submit()
    expect(res.statusCode).toBe(200)
    expect(t.raci[0].submittedAt).not.toBeNull()
    expect(t.doc.status).toBe('in_review')
  })
})

describe('no side doors into review', () => {
  it('/transition refuses in_review — even for the author', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    const res = await t.app.inject({ method: 'POST', url: `/documents/${DOC}/transition`, payload: { to: 'in_review' } })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('use_submit_for_review')
    expect(t.doc.status).toBe('in_authoring')
  })

  it('completing an R row through the RACI routes is refused — authors submit with Submit for review', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    const res = await t.app.inject({ method: 'POST', url: `/documents/${DOC}/raci/r-a/complete`, payload: {} })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('use_submit_for_review')
    expect(t.raci[0].submittedAt).toBeNull()
  })
})

describe('back to authoring starts a new round', () => {
  it("resetRaciRound clears every active row's completion and rejection; removed rows keep their history", async () => {
    const done = new Date()
    const rows: Row[] = [
      rRow('r-a', 'u-a', { submittedAt: done }),
      { ...rRow('c-1', 'u-rev'), letter: 'C', reviewedAt: done },
      { ...rRow('a-1', 'u-app'), letter: 'A', approvedAt: done, signatureId: 'sig-1' },
      { ...rRow('q-1', 'u-qc'), letter: 'Q', rejectedAt: done, rejectionNote: 'Tables mismatch' },
      rRow('r-old', 'u-b', { submittedAt: done, removedAt: done }),
    ]
    const updateMany = vi.fn(async ({ where, data }: Row) => {
      const hit = rows.filter(r => r.documentId === where.documentId && (r.removedAt ?? null) === where.removedAt)
      hit.forEach(r => Object.assign(r, data))
      return { count: hit.length }
    })
    await resetRaciRound({ documentRaci: { updateMany } } as never, DOC)
    for (const r of rows.slice(0, 4)) {
      expect(r).toMatchObject({ submittedAt: null, reviewedAt: null, approvedAt: null, signatureId: null, rejectedAt: null })
    }
    expect(rows[3].rejectionNote).toBe('Tables mismatch')      // the reason given is kept
    expect(rows[4].submittedAt).toBe(done)                     // a removed row keeps its history
  })
})

describe('submit for review — starting the project', () => {
  it('a document submitted with no earlier edit counts as authoring started', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')], status: 'not_started' })
    expect((await t.submit()).statusCode).toBe(200)
    expect(t.projectUpdateMany).toHaveBeenCalledWith({ where: { id: 'p-1', status: 'initiated' }, data: { status: 'ongoing' } })
    expect(t.audit.some(e => e.action === 'project.state_changed' && e.details.automatic === 'authoring_started')).toBe(true)
  })

  it('a document already in authoring does not set it off', async () => {
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    expect((await t.submit()).statusCode).toBe(200)
    expect(t.projectUpdateMany).not.toHaveBeenCalled()
  })
})

// Only Approvers e-sign (2026-12-18): submitting asks for no password and records no Author signature, but is still
// recorded as the author's part. AUTHOR_REVIEWER_ESIGN_ENABLED=true brings the signature back.
describe('submit for review — Author e-sign switch', () => {
  it('off (default): submitting signs nothing, and the part is still marked submitted and audited', async () => {
    signing.recordWorkflowSignature.mockClear()
    signing.checkSignerCredential.mockClear()
    const t = await build({ raci: [rRow('r-a', 'u-a')] })
    const res = await t.submit()
    expect(res.statusCode).toBe(200)
    expect(signing.recordWorkflowSignature).not.toHaveBeenCalled()
    expect(signing.checkSignerCredential).not.toHaveBeenCalled()
    expect(t.raci[0].submittedAt).toBeInstanceOf(Date)
    expect(t.audit.map(e => e.action)).toEqual(expect.arrayContaining(['document_part_submitted']))
    expect(t.audit.map(e => e.action)).not.toContain('signature_recorded')
  })

  it('on: submitting signs as Author', async () => {
    signing.recordWorkflowSignature.mockClear()
    process.env.AUTHOR_REVIEWER_ESIGN_ENABLED = 'true'
    try {
      const t = await build({ raci: [rRow('r-a', 'u-a')] })
      const res = await t.app.inject({ method: 'POST', url: `/documents/${DOC}/submit-for-review`, payload: { dueDate: '2099-11-20', password: 'x', localTime: '10:00' } })
      expect(res.statusCode).toBe(200)
      expect(signing.recordWorkflowSignature).toHaveBeenCalledTimes(1)
    } finally {
      delete process.env.AUTHOR_REVIEWER_ESIGN_ENABLED
    }
  })
})
