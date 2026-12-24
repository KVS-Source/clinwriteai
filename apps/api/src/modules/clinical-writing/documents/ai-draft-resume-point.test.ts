// Resume picks a paused draft up where it paused. A draft paused at its AI cost limit during validation was resumed
// with a full draft, which re-queued validation pass 1 under the first run's job id; the queue dropped it as a
// duplicate and the document showed "Validating" with nothing running.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { resumePointFrom } from './ai-draft-resume-point.js'

vi.mock('../../projects/visibility.js', async (original) => ({ ...(await original<object>()), canSeeDocument: async () => true }))
vi.mock('./ai-draft-preflight.js', () => ({ computeDraftPreflight: async () => ({ ok: true, issues: [] }) }))

describe('resumePointFrom', () => {
  it('reads the point the worker recorded on the pause', () => {
    expect(resumePointFrom({ reason: 'cost_limit', resume: { iteration: 2 } })).toEqual({ kind: 'validation', iteration: 2 })
    expect(resumePointFrom({ resume: { targetSectionIds: ['a', 'b'], nextIteration: 3 } })).toEqual({ kind: 'redraft', targetSectionIds: ['a', 'b'], nextIteration: 3 })
    expect(resumePointFrom({ resume: { targetSectionIds: [], nextIteration: 3 } })).toEqual({ kind: 'validation', iteration: 3 })
    expect(resumePointFrom({ resume: { fillEmptyOnly: true } })).toEqual({ kind: 'draft', fillEmptyOnly: true })
    expect(resumePointFrom({ resume: { iteration: 4, checkOnly: true, sectionIds: ['s7', 9] } })).toEqual({ kind: 'validation', iteration: 4, checkOnly: true, sectionIds: ['s7'] })
    expect(resumePointFrom({ resume: { fillEmptyOnly: 'yes' } })).toEqual({ kind: 'draft' })
  })
  it('a pause in the full draft, or one with no record, drafts again', () => {
    for (const d of [{ resume: null }, { drafted: 4 }, null, 'x', { resume: { iteration: 0 } }]) expect(resumePointFrom(d)).toEqual({ kind: 'draft' })
  })
})

type Step = { id: bigint; kind: string; details: unknown }

async function build(steps: Step[]) {
  const enqueue = vi.fn(async () => ({ jobId: 'j' }))
  const updates: Array<Record<string, unknown>> = []
  const app = Fastify()
  app.decorate('prisma', {
    document: {
      findUnique: vi.fn(async () => ({
        id: 'd', type: 'protocol', projectId: 'p', assigneeId: 'u', currentVersionId: 'v', deletedAt: null, aiDraftState: 'paused', aiCostLimit: null,
      })),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { updates.push(data); return {} }),
    },
    documentSource: { findMany: async () => [{ uploadId: 'u1' }] },
    aiDraftStep: {
      findFirst: vi.fn(async ({ where }: { where: { kind: string | { in: string[] }; id?: { gt: bigint } } }) => {
        const kinds = typeof where.kind === 'string' ? [where.kind] : where.kind.in
        const hits = steps.filter(s => kinds.includes(s.kind) && (!where.id || s.id > where.id.gt))
        return hits.sort((a, b) => (a.id < b.id ? 1 : -1))[0] ?? null
      }),
    },
  } as never)
  app.decorate('audit', { append: vi.fn(async () => undefined) } as never)
  app.decorate('queue', { enqueue } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { user: AuthenticatedUser }).user = { id: 'pm-1', email: 'pm@x.io', role: 'pm', modules: ['A'], tenantId: null }
  })
  const { documentsRoutes } = await import('./routes.js')
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  const resume = () => app.inject({ method: 'POST', url: '/documents/d/ai-draft/resume' })
  return { resume, enqueue, updates }
}

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A,B,C,D,E' })

describe('POST /ai-draft/resume', () => {
  it('paused at the cost limit in validation pass 2: runs pass 2 again, under a new job id', async () => {
    const { resume, enqueue, updates } = await build([
      { id: 1n, kind: 'job_started', details: {} },
      { id: 2n, kind: 'validation_pass_start', details: {} },
      { id: 3n, kind: 'job_paused', details: { reason: 'cost_limit', resume: { iteration: 2 } } },
    ])
    const res = await resume()
    expect(res.json()).toEqual({ state: 'validating', resumed: true })
    expect(updates).toContainEqual({ aiDraftState: 'validating' })
    const [name, data, opts] = enqueue.mock.calls[0] as unknown as [string, Record<string, unknown>, { jobId: string }]
    expect(name).toBe('clinical.ai_validation_pass')
    expect(data).toMatchObject({ documentId: 'd', versionId: 'v', iteration: 2, run: expect.any(String) })
    expect(opts.jobId).toBe(`ai-validation-d-${data.run}-2`)
  })

  it('paused in a validation re-draft: re-drafts the sections not yet written, then the next pass', async () => {
    const { resume, enqueue } = await build([
      { id: 1n, kind: 'job_started', details: {} },
      { id: 2n, kind: 'job_paused', details: { resume: { targetSectionIds: ['s4', 's9'], nextIteration: 3 } } },
    ])
    await resume()
    expect(enqueue).toHaveBeenCalledWith('clinical.ai_initial_draft',
      expect.objectContaining({ targetSectionIds: ['s4', 's9'], nextIteration: 3, run: expect.any(String) }),
      { jobId: expect.stringMatching(/^ai-redraft-d-\d+-2$/) })
  })

  it('paused in the full draft, or a run started after the pause: the drafter runs again', async () => {
    for (const steps of [
      [{ id: 1n, kind: 'job_paused', details: { drafted: 3, resume: null } }],
      [{ id: 1n, kind: 'job_paused', details: { resume: { iteration: 2 } } }, { id: 2n, kind: 'job_started', details: {} }],
    ]) {
      const { resume, enqueue, updates } = await build(steps)
      expect((await resume()).json()).toEqual({ state: 'pending', resumed: true })
      expect(updates).toContainEqual({ aiDraftState: 'pending' })
      expect(enqueue).toHaveBeenCalledWith('clinical.ai_initial_draft', expect.not.objectContaining({ targetSectionIds: expect.anything() }), { jobId: expect.stringMatching(/^ai-initial-draft-d-resume-\d+$/) })
    }
  })

  it('paused at the cost limit in the check after "Draft the empty sections": the same check again, never a re-draft loop', async () => {
    const { resume, enqueue } = await build([
      { id: 1n, kind: 'job_started', details: { fillEmptyOnly: true } },
      { id: 2n, kind: 'job_paused', details: { reason: 'cost_limit', resume: { iteration: 4, checkOnly: true, sectionIds: ['s7', 's8'] } } },
    ])
    await resume()
    const [name, data] = enqueue.mock.calls[0] as unknown as [string, Record<string, unknown>]
    expect(name).toBe('clinical.ai_validation_pass')
    expect(data).toMatchObject({ iteration: 4, checkOnly: true, priorRedraftSectionIds: ['s7', 's8'] })
  })

  it('paused in a "Draft the empty sections" run: resumes as fill-only, so the checking pass still does not run', async () => {
    const { resume, enqueue } = await build([
      { id: 1n, kind: 'job_started', details: { fillEmptyOnly: true } },
      { id: 2n, kind: 'job_paused', details: { resume: { fillEmptyOnly: true } } },
    ])
    expect((await resume()).json()).toEqual({ state: 'pending', resumed: true })
    expect(enqueue).toHaveBeenCalledWith('clinical.ai_initial_draft', expect.objectContaining({ fillEmptyOnly: true }), { jobId: expect.stringMatching(/^ai-initial-draft-d-resume-\d+$/) })
  })
})
