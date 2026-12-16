// The checking pass looks for TBDs the sources answer (not only invented facts), and a section it flags is
// re-drafted with the reasons, so the re-draft can fix them instead of repeating the same prompt.
// (The worker has no test runner of its own.)

import { describe, expect, it, vi } from 'vitest'

const REASON = '[TBD: name and title of Principal Investigator] - Study Concept and Project Brief names Dr. H. V. Ramprakash'
const state = vi.hoisted(() => ({ systems: [] as string[], extra: [] as unknown[] }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async (body: { system: string }) => {
        state.systems.push(body.system)
        return { content: [{ type: 'text', text: JSON.stringify([{ sectionId: 's1', reason: REASON }, ...state.extra]) }], usage: { input_tokens: 2000, output_tokens: 300 } }
      },
    }
  },
}))
vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => 'k' }))
vi.mock('../../../../../worker/src/ai-engine-settings.js', () => ({ resolveDraftModel: async () => 'claude-sonnet-4-6', projectTenantId: async () => 'T1' }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

type Report = Array<{ sectionId: string; flags: string[]; reasons: string[] }>
function harness(opts: { attempts?: Array<[string, number]>; priorReport?: Report; s2Flags?: string[]; job?: Record<string, unknown> } = {}) {
  const saved: Report[] = []
  const enqueued: Array<{ name: string; data: Record<string, unknown> }> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const text = `<p>${'Drafted section text. '.repeat(40)}</p>`
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => [
      { id: 'r1', sectionId: 's1', sectionNumber: 'ii', contentHtml: text, aiSpanCount: 1 },
      { id: 'r2', sectionId: 's2', sectionNumber: '2.3', contentHtml: text, aiSpanCount: 1, aiFlags: opts.s2Flags ?? [] },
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
    aiDraftingPass: {
      upsert:     vi.fn(async (a: { create: { flagsJson: unknown } }) => { saved.push(a.create.flagsJson as Report) ; return {} }),
      findUnique: vi.fn(async () => (opts.priorReport ? { flagsJson: opts.priorReport } : null)),
    },
    aiDraftStep: { create: vi.fn(async () => ({})) },
    aiSectionDraftTrace: { groupBy: vi.fn(async () => (opts.attempts ?? []).map(([sectionId, n]) => ({ sectionId, _count: { _all: n } }))) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[]))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const enqueue = vi.fn(async (name: string, data: Record<string, unknown>) => { enqueued.push({ name, data }) })
  const job = { data: { documentId: 'D1', versionId: 'V1', projectId: 'P1', type: 'protocol', sourceUploadIds: [], assigneeId: 'u1', actorId: 'u1', iteration: 1, run: 'R1', ...opts.job } }
  return { enqueued, saved, run: () => handleAiValidationPass(job as never, { prisma, log, enqueue } as never) }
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

  it('tells the reviewer today\'s date, and drops a flag that quotes words the section does not have', async () => {
    state.systems.length = 0
    state.extra = [{ sectionId: 's2', quote: 'Vital signs are measured at Visit 1 only', reason: 'wrong visits' }]
    const h = harness()
    await h.run()
    state.extra = []
    expect(state.systems[0]).toContain("Today's date is")
    expect(h.enqueued.find(e => e.name === 'clinical.ai_initial_draft')?.data.targetSectionIds).toEqual(['s1'])
  })

  it('keeps a flag that quotes the section, with its whole reason', async () => {
    const long = `The source gives another value. ${'More detail here. '.repeat(20)}`.trim()
    state.extra = [{ sectionId: 's2', quote: 'Drafted section text.', reason: long }]
    const h = harness()
    await h.run()
    state.extra = []
    const data = h.enqueued.find(e => e.name === 'clinical.ai_initial_draft')?.data
    expect(data?.targetSectionIds).toEqual(['s1', 's2'])
    expect((data?.redraftReasons as Record<string, string[]>).s2).toEqual([long])
  })

  it('a section at the re-write limit keeps one tag for it, in plain words, and an earlier one keeps its reason', async () => {
    const h = harness({
      attempts: [['s1', 3], ['s2', 3]], s2Flags: ['ai:self_critique', 'ai:regen_cap_reached'],
      priorReport: [{ sectionId: 's2', flags: ['ai:self_critique'], reasons: ['The table misses Visit 3.'] }],
      job: { iteration: 2, priorRedraftSectionIds: ['s1'] },
    })
    await h.run()
    const [s1, s2] = h.saved[0]!
    expect(s1!.reasons).toEqual([REASON, expect.stringContaining('Please correct it by hand')])
    expect(s2!.flags).toEqual(['ai:self_critique', 'ai:regen_cap_reached'])
    expect(s2!.reasons).toEqual(['The table misses Visit 3.', expect.stringContaining('Please correct it by hand')])
  })
})
