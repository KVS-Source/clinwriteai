// "Rebuild by code": who may ask, when, and that it queues the worker job with the current build plan.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'

const isAuthor = vi.fn(async () => false)
vi.mock('../../platform/document-raci/access.js', async (orig) => ({
  ...(await orig<typeof import('../../platform/document-raci/access.js')>()),
  actorIsDocumentAuthor: (...a: unknown[]) => isAuthor(...(a as [])),
}))

const { documentsRebuildByCodeRoutes } = await import('./rebuild-by-code.js')

const PLAN = {
  label: 'Protocol build plan v5',
  finishing: { references: true, abbreviations: true, crossReferences: true },
  builtByCode: [{ number: 'iii', title: 'Table of Contents', kind: 'toc' }, { number: 'v', title: 'Abbreviations and Definitions', kind: 'abbreviations' }],
}

async function build(opts: { userId?: string; doc?: Record<string, unknown>; plan?: unknown; projectStatus?: string } = {}) {
  const enqueue = vi.fn(async () => ({ jobId: 'j' }))
  const audit = vi.fn(async () => ({ id: '1', rowHash: 'h' }))
  const app = Fastify()
  app.decorate('prisma', {
    document: { findUnique: vi.fn(async () => ({
      id: 'D', type: 'protocol', status: 'in_progress', projectId: 'P', createdBy: 'creator', deletedAt: null,
      aiDraftState: 'complete', currentVersionId: 'v1', ...opts.doc,
    })) },
    documentTypePolicy: { findFirst: vi.fn(async () => (opts.plan === null ? null : { version: 7, buildPlan: opts.plan ?? PLAN })) },
    project: { findUnique: vi.fn(async () => ({ status: opts.projectStatus ?? 'ongoing' })) },
  } as never)
  app.decorate('queue', { enqueue } as never)
  app.decorate('audit', { append: audit } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: opts.userId ?? 'creator', email: 'u@x.io', role: 'clinical-writer', modules: ['A'], tenantId: 't1' }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentsRebuildByCodeRoutes, { prefix: '/documents' })
  await app.ready()
  return { app, enqueue, audit, post: () => app.inject({ method: 'POST', url: '/documents/D/rebuild-by-code' }) }
}

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A'; isAuthor.mockResolvedValue(false) })

describe('Rebuild by code', () => {
  it('the creator queues the rebuild, audited with the current plan', async () => {
    const { post, enqueue, audit } = await build()
    const res = await post()
    expect(res.statusCode).toBe(202)
    expect(enqueue).toHaveBeenCalledWith('clinical.finishing_rebuild', { documentId: 'D', actorId: 'creator' }, expect.objectContaining({ jobId: expect.stringContaining('finishing-rebuild-D-') }))
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'document.rebuild_by_code_requested', entityId: 'D',
      details: expect.objectContaining({ policyVersion: 7, builtByCode: ['iii', 'v'] }),
    }))
  })

  it('a document author may too; anyone else gets 403', async () => {
    isAuthor.mockResolvedValue(true)
    expect((await (await build({ userId: 'writer' })).post()).statusCode).toBe(202)
    isAuthor.mockResolvedValue(false)
    const other = await build({ userId: 'reviewer' })
    const res = await other.post()
    expect(res.statusCode).toBe(403)
    expect(other.enqueue).not.toHaveBeenCalled()
  })

  it('refused while a draft runs, on a locked document, or without a finishing plan', async () => {
    const running = await build({ doc: { aiDraftState: 'validating' } })
    expect((await running.post()).json().error).toBe('ai_draft_running')
    const closed = await build({ projectStatus: 'closed' })
    expect((await closed.post()).json().error).toBe('document_locked')
    const noPlan = await build({ plan: null })
    expect((await noPlan.post()).statusCode).toBe(422)
    for (const b of [running, closed, noPlan]) expect(b.enqueue).not.toHaveBeenCalled()
  })

  it('GET says what would be built and whether this user can ask', async () => {
    const { app } = await build({ userId: 'reviewer' })
    const res = (await app.inject({ url: '/documents/D/rebuild-by-code' })).json()
    expect(res).toMatchObject({ available: true, canAct: false, running: false, locked: null, plan: { policyVersion: 7, label: 'Protocol build plan v5' } })
    expect(res.plan.builtByCode.map((b: { kind: string }) => b.kind)).toEqual(['toc', 'abbreviations'])
  })
})
