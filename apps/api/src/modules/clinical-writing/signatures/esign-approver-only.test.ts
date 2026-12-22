// Only Approvers e-sign (2026-12-18): Authors submit and Reviewers mark their review done with no password and no
// signature (authorReviewerEsignEnabled() is off by default — the sign-at-each-step flow is in workflow-chain.test.ts).
// The Approvers' gate is then "every Author has submitted and every Reviewer has finished", and an Approver may also be
// an Author or a Reviewer on the document; their signature says so. Fastify inject() over an in-memory Prisma double.

import bcrypt from 'bcryptjs'
import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../platform/library/auto-push.js', () => ({ autoPushSignedDocument: vi.fn(async () => ({ state: 'pushed' })) }))
vi.mock('../checklist/auto-complete.js', () => ({ fireAutoComplete: vi.fn(async () => ({ completedCount: 0 })) }))

import { signatureRoutes } from './routes.js'
import { authorReviewerEsignEnabled, openWorkflowChain, workflowSigningState, WORKFLOW_CHAIN_TYPE } from './workflow-chain.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose in-memory Prisma double
type Row = Record<string, any>
const PASSWORD = 'Correct-Horse-1!'
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4)
const DOC = 'DOC-1'
const done = new Date('2026-12-18T05:00:00Z')

const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k])
  if (v && typeof v === 'object' && 'not' in v) return (row[k] ?? null) !== v.not
  return (row[k] ?? null) === v
})

function world(opts: { status?: string; raci: Row[] }) {
  const document: Row = { id: DOC, projectId: 'P-1', title: 'Protocol', status: opts.status ?? 'pending_signature', assigneeId: 'u-author', currentVersionId: 'v-1', watermarked: true, signedAt: null }
  const raci: Row[] = opts.raci.map((r, i) => ({ id: `raci-${i}`, documentId: DOC, sectionId: null, removedAt: null, rejectedAt: null, documentApprovedAt: null, ...r }))
  const chains: Row[] = []
  const records: Row[] = []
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
    crmMeeting: { findFirst: async () => null },
    comment: { findMany: async () => [], create: async ({ data }: Row) => data, count: async () => 0 },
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

const ALL_DONE = [
  { userId: 'u-author', letter: 'R', submittedAt: done },
  { userId: 'u-rev',    letter: 'C', reviewedAt: done },
  { userId: 'u-app',    letter: 'A' },
]

describe('Author and Reviewer signing is off by default', () => {
  it('is off unless AUTHOR_REVIEWER_ESIGN_ENABLED=true', () => {
    expect(authorReviewerEsignEnabled()).toBe(false)
  })

  it('only Approvers are waited for as signers; the gate is every Author submitted and every Reviewer finished', async () => {
    const waiting = world({ raci: [{ userId: 'u-author', letter: 'R', submittedAt: done }, { userId: 'u-rev', letter: 'C' }, { userId: 'u-app', letter: 'A' }] })
    const before = await workflowSigningState(waiting.prisma as never, { id: DOC, projectId: 'P-1' }, [])
    expect(before.pending.map(p => `${p.userId}:${p.meaning}`)).toEqual(['u-app:approved'])
    expect(before.authorsAndReviewersDone).toBe(false)      // the Reviewer has not marked their review done

    const ready = world({ raci: ALL_DONE })
    const after = await workflowSigningState(ready.prisma as never, { id: DOC, projectId: 'P-1' }, [])
    expect(after.pending.map(p => `${p.userId}:${p.meaning}`)).toEqual(['u-app:approved'])
    expect(after.authorsAndReviewersDone).toBe(true)
  })

  it('an Author who has not submitted holds the gate while the round is open; someone added late (after their step) does not', async () => {
    const raci = [{ userId: 'u-author', letter: 'R' }, { userId: 'u-rev', letter: 'C', reviewedAt: done }, { userId: 'u-app', letter: 'A' }]
    const open = await workflowSigningState(world({ raci }).prisma as never, { id: DOC, projectId: 'P-1', status: 'in_authoring' }, [])
    expect(open.authorsAndReviewersDone).toBe(false)
    // At pending_signature an Author who never submitted was added after their step: next round, not waited for.
    const late = await workflowSigningState(world({ raci }).prisma as never, { id: DOC, projectId: 'P-1', status: 'pending_signature' }, [])
    expect(late.authorsAndReviewersDone).toBe(true)
  })
})

describe('Approve & E-sign with no Author / Reviewer signatures', () => {
  it('opens the chain itself when nobody has signed yet, and the only Approver signing makes the document signed', async () => {
    const w = world({ raci: ALL_DONE })
    expect(w.chains).toHaveLength(0)
    const res = await approve(w)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ meaning: 'approved', documentSigned: true })
    expect(w.chains).toHaveLength(1)
    expect(w.chains[0]).toMatchObject({ chainType: WORKFLOW_CHAIN_TYPE, status: 'complete' })
    expect(w.records.map(r => r.meaning)).toEqual(['approved'])
    expect(w.document.status).toBe('signed')
    expect(w.audit.filter(a => a.action === 'signature_initiated')).toHaveLength(1)
  })

  it('a wrong password signs nothing', async () => {
    const w = world({ raci: ALL_DONE })
    const res = await approve(w, 'nope')
    expect(res.statusCode).toBe(422)
    expect(w.records).toHaveLength(0)
    expect(w.document.status).toBe('pending_signature')
  })

  it('an Author who is also the Approver signs once, as Approver', async () => {
    const w = world({ raci: [{ userId: 'u-author', letter: 'R', submittedAt: done }, { userId: 'u-author', letter: 'A' }, { userId: 'u-rev', letter: 'C', reviewedAt: done }] })
    w.as('u-author')
    const res = await approve(w)
    expect(res.statusCode).toBe(200)
    expect(w.records).toHaveLength(1)
    expect(w.records[0]).toMatchObject({ signerId: 'u-author', meaning: 'approved' })
    expect(w.document.status).toBe('signed')
  })
})

describe('opening the chain with no signature in it', () => {
  it('opens one running chain and audits it; a second call changes nothing', async () => {
    const w = world({ raci: ALL_DONE })
    const first = await openWorkflowChain(w.app as never, { documentId: DOC, actorId: 'u-rev', ipAddress: null })
    expect(first).toMatchObject({ chainType: WORKFLOW_CHAIN_TYPE, status: 'in_progress' })
    expect(await openWorkflowChain(w.app as never, { documentId: DOC, actorId: 'u-rev', ipAddress: null })).toBeNull()
    expect(w.chains).toHaveLength(1)
    expect(w.audit.filter(a => a.action === 'signature_initiated')).toHaveLength(1)
  })
})
