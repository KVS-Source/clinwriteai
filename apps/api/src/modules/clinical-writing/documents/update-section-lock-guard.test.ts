// PATCH /documents/:docId/sections/:secId must reject (423) when another
// user holds a live SectionLock. Fastify inject() with a stubbed Prisma
// — focuses on the lock precondition, not the full update pipeline.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentsRoutes } from './routes.js'

// Who may edit is covered by documents/edit-gate.test.ts; this file tests what
// happens once an author is let through.
vi.mock('../../platform/document-raci/access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/document-raci/access.js')>()),
  actorCanEditDocumentContent: vi.fn(async () => true),
}))

const DOC = 'DOC-1'
const SEC = 'sec-a'

async function build(opts: { lock?: { userId: string; lastHeartbeatAt: Date }; callerId?: string; docStatus?: string; projectStatus?: string; crmHeldInAuthoring?: boolean; sectionEditedAt?: Date } = {}) {
  const updates: Array<Record<string, unknown>> = []
  const chat = vi.fn()
  const projectUpdateMany = vi.fn(async () => ({ count: 0 }))
  const app = Fastify()
  app.decorate('prisma', {
    project: { findUnique: vi.fn(async () => ({ status: opts.projectStatus ?? 'ongoing' })), updateMany: projectUpdateMany },
    // A CRM meeting under way: held during authoring (editable) or in review (locked).
    crmMeeting: { findFirst: vi.fn(async () => (opts.crmHeldInAuthoring ? { id: 'm-1' } : null)) },
    user: { findUnique: vi.fn(async () => ({ name: 'Raj' })) },
    document: {
      findUnique: vi.fn(async () => ({
        id: DOC, projectId: 'proj-1', type: 'dsur', status: opts.docStatus ?? 'in_authoring',
        currentVersion: { id: 'ver-1', versionNumber: 'v0.1', contentHash: 'h', sections: [
          { id: 'row-1', sectionId: SEC, sectionNumber: '§1', sectionTitle: 'S', contentHtml: '<p>old</p>', ichStatus: 'in_progress', wordCount: 1, lastEditedBy: opts.sectionEditedAt ? 'u9' : null, lastEditedAt: opts.sectionEditedAt ?? null, aiSpanCount: 0, humanSpanCount: 0 },
        ] },
      })),
      update: vi.fn(async () => ({})),
    },
    sectionLock: {
      findUnique: vi.fn(async () => {
        if (!opts.lock) return null
        return { id: 'L1', documentId: DOC, sectionId: SEC, userId: opts.lock.userId, acquiredAt: opts.lock.lastHeartbeatAt, lastHeartbeatAt: opts.lock.lastHeartbeatAt }
      }),
    },
    aiCallRecord: { updateMany: vi.fn(async () => ({ count: 0 })) },
    $executeRaw: vi.fn(async () => 1),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn({
      document: {
        findUnique: vi.fn(async () => ({
          id: DOC, projectId: 'proj-1', type: 'dsur', status: 'in_authoring',
          currentVersion: { id: 'ver-1', versionNumber: 'v0.1', contentHash: 'h', sections: [
            { id: 'row-1', sectionId: SEC, sectionNumber: '§1', sectionTitle: 'S', contentHtml: '<p>old</p>', ichStatus: 'in_progress', wordCount: 1, lastEditedBy: null, lastEditedAt: null, aiSpanCount: 0, humanSpanCount: 0 },
          ] },
        })),
        update: vi.fn(async () => ({})),
      },
      $executeRaw: vi.fn(async () => 1),
      documentVersion: {
        updateMany: vi.fn(async () => ({ count: 1 })),
        update:     vi.fn(async (args: { data: Record<string, unknown> }) => { updates.push(args.data); return { id: 'ver-1', ...args.data } }),
        findMany:   vi.fn(async () => [{ versionNumber: 'v0.1' }]),
        create:     vi.fn(async () => ({ id: 'ver-1', versionNumber: 'v0.1' })),
      },
      sectionContent: {
        update: vi.fn(async () => ({})),
        create: vi.fn(async () => ({})),
      },
      signatureRecord: { findFirst: vi.fn(async () => null) },
      provenanceRecord: { create: vi.fn(async () => ({})) },
      editHistory:      { create: vi.fn(async () => ({})) },
    }),
  } as never)
  const append = vi.fn(async (_event: { action: string; details: Record<string, unknown> }) => undefined)
  app.decorate('audit', { append } as never)
  app.decorate('aiGateway', { chat } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: opts.callerId ?? 'u1', email: 'u@x.io', role: 'clinical-writer', modules: ['A'], tenantId: null }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  return { app, updates, append, projectUpdateMany }
}

const patch = (app: Awaited<ReturnType<typeof build>>['app']) =>
  app.inject({
    method: 'PATCH',
    url: `/documents/${DOC}/sections/${SEC}`,
    payload: { contentHtml: '<p>new</p>' },
  })

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A' })

describe('PATCH /documents/:docId/sections/:secId — lock precondition', () => {
  it('422/200 passes when no lock exists (legacy / first-save-after-reconnect)', async () => {
    const { app } = await build()
    const res = await patch(app)
    expect(res.statusCode).toBeLessThan(400)
  })

  it('passes when the caller holds the live lock', async () => {
    const { app } = await build({ lock: { userId: 'u1', lastHeartbeatAt: new Date() } })
    const res = await patch(app)
    expect(res.statusCode).toBeLessThan(400)
  })

  it('423 Locked when a different user holds a live lock', async () => {
    const { app } = await build({
      callerId: 'u2',
      lock: { userId: 'u1', lastHeartbeatAt: new Date() },
    })
    const res = await patch(app)
    expect(res.statusCode).toBe(423)
    expect(res.json()).toMatchObject({ error: 'locked', holder: { userId: 'u1' }, staleSeconds: 90 })
  })

  it('passes when the foreign lock is stale (treated as unlocked)', async () => {
    const { app } = await build({
      callerId: 'u2',
      lock: { userId: 'u1', lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) },
    })
    const res = await patch(app)
    expect(res.statusCode).toBeLessThan(400)
  })
})

// Two writers, one section: the second must not overwrite the first with a copy loaded before
// the first one saved (QA, 2026-12-18: Abhishek's save wiped Raj's text).
describe('PATCH /documents/:docId/sections/:secId — section changed since it was loaded', () => {
  const savedAt = new Date('2026-12-18T05:23:42.000Z')
  const send = (app: Awaited<ReturnType<typeof build>>['app'], baseLastEditedAt: string | null | undefined) =>
    app.inject({
      method: 'PATCH',
      url: `/documents/${DOC}/sections/${SEC}`,
      payload: { contentHtml: '<p>new</p>', ...(baseLastEditedAt === undefined ? {} : { baseLastEditedAt }) },
    })

  it('409 section_changed when someone saved after the editor loaded its copy, and nothing is saved', async () => {
    const { app, append, updates } = await build({ sectionEditedAt: savedAt })
    const res = await send(app, null)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'section_changed', lastEditedAt: savedAt.toISOString(), lastEditedByName: 'Raj' })
    expect(append).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('409 when the editor loaded an older save than the current one', async () => {
    const { app } = await build({ sectionEditedAt: savedAt })
    const res = await send(app, new Date('2026-12-18T05:00:00.000Z').toISOString())
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'section_changed' })
  })

  it('saves when the editor loaded the current copy', async () => {
    const { app } = await build({ sectionEditedAt: savedAt })
    expect((await send(app, savedAt.toISOString())).statusCode).toBeLessThan(400)
  })

  it('saves a never-edited section when the editor also loaded it as never edited', async () => {
    const { app } = await build()
    expect((await send(app, null)).statusCode).toBeLessThan(400)
  })

  it('saves when no base is sent (live-collab server, voice notes, older clients)', async () => {
    const { app } = await build({ sectionEditedAt: savedAt })
    expect((await send(app, undefined)).statusCode).toBeLessThan(400)
  })

  it('a save that changes nothing is not refused for a stale base', async () => {
    const { app } = await build({ sectionEditedAt: savedAt })
    const res = await app.inject({ method: 'PATCH', url: `/documents/${DOC}/sections/${SEC}`, payload: { contentHtml: '<p>old</p>', baseLastEditedAt: null } })
    expect(res.statusCode).toBeLessThan(400)
  })
})

describe('PATCH /documents/:docId/sections/:secId — audit entry', () => {
  it('records the section text before and after the edit', async () => {
    const { app, append } = await build()
    const res = await patch(app)
    expect(res.statusCode).toBeLessThan(400)
    const edit = append.mock.calls.map(c => c[0]).find(e => e.action === 'section_edited')
    expect(edit?.details).toMatchObject({ sectionId: SEC, before: 'old', after: 'new', aiModel: null })
  })

  it('records the AI model and AI call id on an AI-drafted save (FR-A-021)', async () => {
    const { app, append } = await build()
    const res = await app.inject({
      method: 'PATCH',
      url: `/documents/${DOC}/sections/${SEC}`,
      payload: { contentHtml: '<p>new</p>', aiDrafted: true, aiModel: 'claude-sonnet-x', aiCallRecordId: 'rec-1' },
    })
    expect(res.statusCode).toBeLessThan(400)
    const draft = append.mock.calls.map(c => c[0]).find(e => e.action === 'ai_draft_accepted')
    expect(draft?.details).toMatchObject({ sectionId: SEC, aiModel: 'claude-sonnet-x', aiCallRecordId: 'rec-1', before: 'old', after: 'new' })
  })
})

describe('PATCH /documents/:docId/sections/:secId — document locked for authoring', () => {
  it.each(['in_review', 'pending_signature', 'signed'])('409 document_locked when the document is %s', async (docStatus) => {
    const { app, append } = await build({ docStatus })
    const res = await patch(app)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'document_locked', status: docStatus })
    expect(append).not.toHaveBeenCalled()
  })

  it.each(['not_started', 'in_authoring'])('saves when the document is %s', async (docStatus) => {
    const { app } = await build({ docStatus })
    expect((await patch(app)).statusCode).toBeLessThan(400)
  })

  it('saves during a CRM meeting held in authoring', async () => {
    const { app } = await build({ docStatus: 'crm_in_progress', crmHeldInAuthoring: true })
    expect((await patch(app)).statusCode).toBeLessThan(400)
  })

  it('409 document_locked during a CRM meeting held in review: the Reviewers have signed (2026-12-01)', async () => {
    const { app, append } = await build({ docStatus: 'crm_in_progress' })
    const res = await patch(app)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'document_locked', status: 'crm_in_progress' })
    expect(append).not.toHaveBeenCalled()
  })

  it('409 document_locked when the project is closed, whatever the document status', async () => {
    const { app } = await build({ projectStatus: 'closed' })
    const res = await patch(app)
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'document_locked', message: 'The project is closed and read-only.' })
  })
})

// What the move itself does is in projects/auto-status.test.ts; here, what sets it off.
describe('PATCH /documents/:docId/sections/:secId — authoring starts the project', () => {
  const moveFromInitiated = { where: { id: 'proj-1', status: 'initiated' }, data: { status: 'ongoing' } }

  it('a saved edit moves an Initiated project on', async () => {
    const { app, projectUpdateMany } = await build({ docStatus: 'not_started' })
    expect((await patch(app)).statusCode).toBeLessThan(400)
    expect(projectUpdateMany).toHaveBeenCalledWith(moveFromInitiated)
  })

  it('a save with nothing new (an autosave after only opening it) does not', async () => {
    const { app, projectUpdateMany } = await build({ docStatus: 'not_started' })
    const res = await app.inject({ method: 'PATCH', url: `/documents/${DOC}/sections/${SEC}`, payload: { contentHtml: '<p>old</p>' } })
    expect(res.statusCode).toBeLessThan(400)
    expect(projectUpdateMany).not.toHaveBeenCalled()
  })

  it('a refused save does not', async () => {
    const { app, projectUpdateMany } = await build({ callerId: 'u2', lock: { userId: 'u1', lastHeartbeatAt: new Date() } })
    expect((await patch(app)).statusCode).toBe(423)
    expect(projectUpdateMany).not.toHaveBeenCalled()
  })

  it('the save still succeeds when the status could not be moved', async () => {
    const { app, projectUpdateMany } = await build({ docStatus: 'not_started' })
    projectUpdateMany.mockRejectedValueOnce(new Error('db down'))
    expect((await patch(app)).statusCode).toBeLessThan(400)
    expect(projectUpdateMany).toHaveBeenCalled()
  })
})
