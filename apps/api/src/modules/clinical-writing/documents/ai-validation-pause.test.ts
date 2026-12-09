// A validation pass that ends while the draft is paused keeps it paused (it used to write "validating" over the
// pause and queue the re-draft anyway), and records where Resume picks up. A pass that carries on queues its
// re-draft under the run's id, so a resumed run is never dropped by the queue as a duplicate of an earlier run.
// No AI key: the completeness check alone flags the short section. (The worker has no test runner of its own.)

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => null }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

// `states`: what each read of the document's state returns, in turn (the last one repeats).
function harness(...states: string[]) {
  let reads = 0
  const enqueued: Array<{ name: string; data: Record<string, unknown>; opts: unknown }> = []
  const docUpdates: Array<Record<string, unknown>> = []
  const stepRows: Array<{ kind: string; details: Record<string, unknown> }> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => [
      { id: 'r1', sectionId: 's1', sectionNumber: '1.1', contentHtml: '<p>short</p>', aiSpanCount: 1 },
      { id: 'r2', sectionId: 's2', sectionNumber: '1.2', contentHtml: `<p>${'Long enough text. '.repeat(40)}</p>`, aiSpanCount: 1 },
    ]) },
    document: {
      findUnique: vi.fn(async () => ({ aiDraftState: states[Math.min(reads++, states.length - 1)], policyVersionAtCreate: null })),
      update:     vi.fn(async (a: { data: Record<string, unknown> }) => { docUpdates.push(a.data); return {} }),
    },
    aiDraftingPass: { upsert: vi.fn(async () => ({})) },
    aiDraftStep: { create: vi.fn(async (a: { data: { kind: string; details: Record<string, unknown> } }) => { stepRows.push(a.data); return {} }) },
    aiSectionDraftTrace: { groupBy: vi.fn(async () => []) },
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
    const h = harness('validating', 'paused')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates.some(d => 'aiDraftState' in d)).toBe(false)
    expect(h.stepRows.find(s => s.kind === 'job_paused')?.details).toMatchObject({ resume: { targetSectionIds: ['s1'], nextIteration: 2 } })
  })

  it('stopped before the pass started: does not run it, keeps "cancelled", queues nothing', async () => {
    const h = harness('cancelled')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates).toEqual([])
    expect(h.stepRows.map(s => s.kind)).toEqual(['validation_pass_start', 'job_cancelled'])
  })

  it('paused before the pass started: does not run it, and leaves the recorded resume point alone', async () => {
    const h = harness('paused')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates).toEqual([])
    expect(h.stepRows.map(s => s.kind)).toEqual(['validation_pass_start'])
  })
})
