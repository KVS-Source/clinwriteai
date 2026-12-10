// The checking pass looks for TBDs the sources answer (not only invented facts), and a section it flags is
// re-drafted with the reasons, so the re-draft can fix them instead of repeating the same prompt.
// (The worker has no test runner of its own.)

import { describe, expect, it, vi } from 'vitest'

const REASON = '[TBD: name and title of Principal Investigator] - Study Concept and Project Brief names Dr. H. V. Ramprakash'
const state = vi.hoisted(() => ({ systems: [] as string[] }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async (body: { system: string }) => {
        state.systems.push(body.system)
        return { content: [{ type: 'text', text: JSON.stringify([{ sectionId: 's1', reason: REASON }]) }], usage: { input_tokens: 2000, output_tokens: 300 } }
      },
    }
  },
}))
vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => 'k' }))
vi.mock('../../../../../worker/src/ai-engine-settings.js', () => ({ resolveDraftModel: async () => 'claude-sonnet-4-6', projectTenantId: async () => 'T1' }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

function harness() {
  const enqueued: Array<{ name: string; data: Record<string, unknown> }> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const text = `<p>${'Drafted section text. '.repeat(40)}</p>`
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => [
      { id: 'r1', sectionId: 's1', sectionNumber: 'ii', contentHtml: text, aiSpanCount: 1 },
      { id: 'r2', sectionId: 's2', sectionNumber: '2.3', contentHtml: text, aiSpanCount: 1 },
    ]) },
    document: {
      findUnique: vi.fn(async () => ({ aiDraftState: 'validating', policyVersionAtCreate: null, aiInstructions: null, factSheet: null, aiCostLimit: null })),
      update:     vi.fn(async () => ({})),
    },
    project: { findUnique: vi.fn(async () => ({ tenantId: 'T1' })) },
    documentUpload: { findMany: vi.fn(async () => []) },
    documentSource: { findMany: vi.fn(async () => []) },
    rateCardVersion: { findFirst: vi.fn(async () => null) },
    aiCallRecord: { create: vi.fn(async () => ({})) },
    aiDraftingPass: { upsert: vi.fn(async () => ({})) },
    aiDraftStep: { create: vi.fn(async () => ({})) },
    aiSectionDraftTrace: { groupBy: vi.fn(async () => []) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[]))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const enqueue = vi.fn(async (name: string, data: Record<string, unknown>) => { enqueued.push({ name, data }) })
  const job = { data: { documentId: 'D1', versionId: 'V1', projectId: 'P1', type: 'protocol', sourceUploadIds: [], assigneeId: 'u1', actorId: 'u1', iteration: 1, run: 'R1' } }
  return { enqueued, run: () => handleAiValidationPass(job as never, { prisma, log, enqueue } as never) }
}

describe('checking pass: TBDs the sources answer', () => {
  it('asks the reviewer to flag a TBD or a "none" that an evidence source answers', async () => {
    state.systems.length = 0
    await harness().run()
    expect(state.systems[0]).toContain('7. Answerable gaps: a [TBD: ...] marker')
  })

  it('re-drafts a flagged section with the reason, and only the flagged one', async () => {
    const h = harness()
    await h.run()
    const redraft = h.enqueued.find(e => e.name === 'clinical.ai_initial_draft')
    expect(redraft?.data).toEqual(expect.objectContaining({
      targetSectionIds: ['s1'],
      redraftReasons:   { s1: [REASON] },
      nextIteration:    2,
    }))
  })
})
