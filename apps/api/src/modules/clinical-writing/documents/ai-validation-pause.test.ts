// A validation pass that ends while the draft is paused keeps it paused (it used to write "validating" over the
// pause and queue the re-draft anyway), and records where Resume picks up. A pass that carries on queues its
// re-draft under the run's id, so a resumed run is never dropped by the queue as a duplicate of an earlier run.
// No AI key: the completeness check alone flags the short section. (The worker has no test runner of its own.)

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => null }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

function harness(state: string) {
  const enqueued: Array<{ name: string; data: Record<string, unknown>; opts: unknown }> = []
  const docUpdates: Array<Record<string, unknown>> = []
  const stepRows: Array<{ kind: string; details: Record<string, unknown> }> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => [
      { id: 'r1', sectionId: 's1', sectionNumber: '1.1', contentHtml: '<p>short</p>' },
      { id: 'r2', sectionId: 's2', sectionNumber: '1.2', contentHtml: `<p>${'Long enough text. '.repeat(40)}</p>` },
    ]) },
    document: {
      findUnique: vi.fn(async () => ({ aiDraftState: state, policyVersionAtCreate: null })),
      update:     vi.fn(async (a: { data: Record<string, unknown> }) => { docUpdates.push(a.data); return {} }),
    },
    aiDraftingPass: { upsert: vi.fn(async () => ({})) },
    aiDraftStep: { create: vi.fn(async (a: { data: { kind: string; details: Record<string, unknown> } }) => { stepRows.push(a.data); return {} }) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[]))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const enqueue = vi.fn(async (name: string, d: Record<string, unknown>, opts: unknown) => { enqueued.push({ name, data: d, opts }) })
  const job = { data: { documentId: 'D1', versionId: 'V1', projectId: 'P1', type: 'protocol', sourceUploadIds: [], assigneeId: 'u1', actorId: 'u1', iteration: 1, run: 'R1' } }
  const run = () => handleAiValidationPass(job as never, { prisma, log, enqueue } as never)
  return { run, enqueued, docUpdates, stepRows }
}

describe('validation pass and Pause', () => {
  it('carries on: queues the re-draft of the flagged section under the run id', async () => {
    const h = harness('validating')
    await h.run()
    expect(h.enqueued).toEqual([{
      name: 'clinical.ai_initial_draft',
      data: expect.objectContaining({ targetSectionIds: ['s1'], nextIteration: 2, run: 'R1' }),
      opts: { delayMs: 1_000, jobId: 'ai-redraft-D1-R1-1' },
    }])
    expect(h.docUpdates).toContainEqual(expect.objectContaining({ aiDraftState: 'validating' }))
  })

  it('paused during the pass: stays paused, queues nothing, and records the re-draft to resume with', async () => {
    const h = harness('paused')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates.some(d => 'aiDraftState' in d)).toBe(false)
    expect(h.stepRows.find(s => s.kind === 'job_paused')?.details).toMatchObject({ resume: { targetSectionIds: ['s1'], nextIteration: 2 } })
  })
})
