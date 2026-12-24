// PATCH /documents/:documentId/ai-instructions — lets a document's "Instructions for the AI drafter"
// (document.smePrompt) be added or changed after the Create wizard, so the "Document purpose is missing"
// drafting blocker can be cleared from the editor. Stubbed Prisma, Fastify.inject(), no DB.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentsRoutes } from './routes.js'

const DOC = 'DOC-1'

interface Row {
  id: string; projectId: string; status: string; assigneeId: string; createdBy: string
  smePrompt: string | null; aiDraftState: string | null; deletedAt: null
}

async function build(opts: {
  row?: Partial<Row>
  callerId?: string
  callerRole?: AuthenticatedUser['role']
  raci?: Array<{ userId: string; letter: string }>
  projectStatus?: string
} = {}) {
  const state: { row: Row } = {
    row: {
      id: DOC, projectId: 'proj-1', status: 'in_authoring', assigneeId: 'u-assignee', createdBy: 'u-creator',
      smePrompt: null, aiDraftState: 'complete', deletedAt: null, ...opts.row,
    },
  }
  const audit = vi.fn(async (_e: Record<string, unknown>) => undefined)
  const update = vi.fn(async ({ data }: { data: Partial<Row> }) => { state.row = { ...state.row, ...data }; return state.row })
  const app = Fastify()
  app.decorate('prisma', {
    crmAttendee: { findMany: async () => [] },
    document: { findUnique: vi.fn(async () => state.row), count: vi.fn(async () => 1), findFirst: vi.fn(async () => state.row), update },
    project: { findUnique: vi.fn(async () => ({ status: opts.projectStatus ?? 'ongoing' })) },
    // A PM sees the projects they manage (visibility.ts).
    projectMember: { findMany: vi.fn(async () => [{ projectId: 'proj-1' }]) },
    documentRaci: {
      findFirst: vi.fn(async (q: { where: { userId: string; letter: { in: string[] } } }) =>
        (opts.raci ?? []).some(r => r.userId === q.where.userId && q.where.letter.in.includes(r.letter)) ? { id: 'raci-1' } : null),
      findMany: vi.fn(async () => (opts.raci ?? []).filter(r => r.userId === (opts.callerId ?? 'u-assignee')).map(r => ({ letter: r.letter }))),
      count: vi.fn(async () => 0),
    },
    user: { findMany: vi.fn(async () => []) },
  } as never)
  app.decorate('audit', { append: audit } as never)
  app.decorate('aiGateway', { chat: vi.fn() } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { user: AuthenticatedUser }).user = {
      id: opts.callerId ?? 'u-assignee', email: 'u@x.io', role: opts.callerRole ?? 'contributor', modules: ['A'], tenantId: null,
    }
  })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  const patch = (body: unknown) => app.inject({ method: 'PATCH', url: `/documents/${DOC}/ai-instructions`, payload: body as Record<string, unknown> })
  return { patch, state, audit, update }
}

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A' })

describe('PATCH /documents/:documentId/ai-instructions', () => {
  it('saves the instructions, trimmed, and records the change on the audit trail', async () => {
    const { patch, state, audit } = await build()
    const res = await patch({ instructions: '  Full CSR for GSK 204663; summarise the IRT results.  ' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ smePrompt: 'Full CSR for GSK 204663; summarise the IRT results.' })
    expect(state.row.smePrompt).toBe('Full CSR for GSK 204663; summarise the IRT results.')
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit.mock.calls[0][0]).toMatchObject({
      action: 'document_ai_instructions_changed',
      entityType: 'document',
      entityId: DOC,
      actorId: 'u-assignee',
      details: { from: null, to: 'Full CSR for GSK 204663; summarise the IRT results.' },
    })
  })

  it('lets a PM who is not on the RACI fix the instructions (PMs start drafts for their writers)', async () => {
    const { patch, state } = await build({ callerId: 'u-pm', callerRole: 'pm' })
    expect((await patch({ instructions: 'Purpose' })).statusCode).toBe(200)
    expect(state.row.smePrompt).toBe('Purpose')
  })

  it('lets an R/A/Q on the document edit them', async () => {
    const { patch } = await build({ callerId: 'u-r', raci: [{ userId: 'u-r', letter: 'R' }] })
    expect((await patch({ instructions: 'Purpose' })).statusCode).toBe(200)
  })

  it('refuses someone who is only a reviewer (C)', async () => {
    const { patch, update, audit } = await build({ callerId: 'u-c', raci: [{ userId: 'u-c', letter: 'C' }] })
    const res = await patch({ instructions: 'Purpose' })
    expect(res.statusCode).toBe(403)
    expect(update).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('refuses a signed document and a closed project', async () => {
    expect((await (await build({ row: { status: 'signed' } })).patch({ instructions: 'x' })).statusCode).toBe(409)
    expect((await (await build({ projectStatus: 'closed' })).patch({ instructions: 'x' })).statusCode).toBe(409)
  })

  it('refuses while a draft is running', async () => {
    const { patch, update } = await build({ row: { aiDraftState: 'drafting' } })
    const res = await patch({ instructions: 'x' })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'draft_in_flight' })
    expect(update).not.toHaveBeenCalled()
  })

  it('saves nothing and audits nothing when the text is unchanged', async () => {
    const { patch, update, audit } = await build({ row: { smePrompt: 'Same' } })
    const res = await patch({ instructions: ' Same ' })
    expect(res.statusCode).toBe(200)
    expect(update).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })

  it('clears them when sent empty', async () => {
    const { patch, state, audit } = await build({ row: { smePrompt: 'Old' } })
    expect((await patch({ instructions: '   ' })).statusCode).toBe(200)
    expect(state.row.smePrompt).toBeNull()
    expect(audit.mock.calls[0][0]).toMatchObject({ details: { from: 'Old', to: null } })
  })

  it('rejects text over the Create wizard limit of 2,000 characters', async () => {
    const { patch } = await build()
    expect((await patch({ instructions: 'x'.repeat(2001) })).statusCode).toBe(400)
    expect((await patch({})).statusCode).toBe(400)
  })
})
