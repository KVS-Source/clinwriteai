// The validation pass's critique call goes straight to Anthropic (not through the AI gateway), so the worker writes
// its own ai_call_records row for it: the cost tracker (claude-tracked.ts) for an answered call — one row, not two —
// and ai-call-record.ts for a refused one, recorded as failed with no tokens. (The worker has no test runner of its own.)

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ refuse: false }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async () => {
        if (state.refuse) throw Object.assign(new Error('400 Your credit balance is too low to access the Anthropic API.'), { status: 400 })
        return { content: [{ type: 'text', text: '[]' }], usage: { input_tokens: 2000, output_tokens: 300 } }
      },
    }
  },
}))
vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => 'k' }))
vi.mock('../../../../../worker/src/ai-engine-settings.js', () => ({ resolveDraftModel: async () => 'claude-sonnet-4-6', projectTenantId: async () => 'T1' }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')
const { __resetRateCardCache } = await import('../../../../../worker/src/jobs/claude-tracked.js')

function harness() {
  const aiCalls: Array<Record<string, unknown>> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => [
      { id: 'r1', sectionId: 's1', sectionNumber: '1.1', contentHtml: `<p>${'Drafted section text. '.repeat(40)}</p>`, aiSpanCount: 1 },
    ]) },
    document: {
      findUnique: vi.fn(async () => ({ aiDraftState: 'validating', policyVersionAtCreate: null, aiInstructions: null, factSheet: null, aiCostLimit: null })),
      update:     vi.fn(async () => ({})),
    },
    project: { findUnique: vi.fn(async () => ({ tenantId: 'T1' })) },
    documentUpload: { findMany: vi.fn(async () => []) },
    documentSource: { findMany: vi.fn(async () => []) },
    rateCardVersion: { findFirst: vi.fn(async () => ({ id: 'rc', entries: [{ model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 }] })) },
    aiCallRecord: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { aiCalls.push(data); return {} }) },
    aiDraftingPass: { upsert: vi.fn(async () => ({})) },
    aiDraftStep: { create: vi.fn(async () => ({})) },
    aiSectionDraftTrace: { groupBy: vi.fn(async () => []) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[]))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const job = { data: { documentId: 'D1', versionId: 'V1', projectId: 'P1', type: 'protocol', sourceUploadIds: [], assigneeId: 'u1', actorId: 'u1', iteration: 1, run: 'R1' } }
  return { aiCalls, run: () => handleAiValidationPass(job as never, { prisma, log, enqueue: vi.fn(async () => undefined) } as never) }
}

describe('validation critique in ai_call_records', () => {
  beforeEach(() => { state.refuse = false; __resetRateCardCache() })

  it('records the critique call with its tokens and cost, for the project and the person who started the draft', async () => {
    const h = harness()
    await h.run()
    expect(h.aiCalls).toEqual([expect.objectContaining({
      tenantId: 'T1', projectId: 'P1', actorId: 'u1', module: 'A', intent: 'validation_pass', model: 'claude-sonnet-4-6',
      documentId: 'D1', inputTokens: 2000, outputTokens: 300, errorCode: null, rateCardVersionId: 'rc',
    })])
    expect(Number(h.aiCalls[0]!.costUsd)).toBe(0.0105)   // 2,000 in / 300 out at $3 / $15 per 1M
  })

  it('a refused critique call is recorded as failed, with no tokens or cost', async () => {
    state.refuse = true
    const h = harness()
    await h.run()
    expect(h.aiCalls).toEqual([expect.objectContaining({ intent: 'validation_pass', errorCode: 'provider_err', inputTokens: 0, outputTokens: 0, costUsd: 0 })])
  })
})
