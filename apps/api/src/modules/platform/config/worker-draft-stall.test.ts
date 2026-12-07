// Worker (apps/worker): a draft is never left showing as running after its AI call or its worker stops.
//   - every AI call has a time limit (a stalled GPT / Gemini / added-engine connection used to wait for good);
//   - a drafting job BullMQ gives up on (its worker died too often, or its last attempt threw) marks the draft failed.
// The worker has no test runner of its own; its code is tested from here. No network: fetch is stubbed.

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  aiCallTimeoutMs, CLAUDE_MAX_RETRIES, EngineCallError, messagesClientFor, withCallTimeout, type DraftEngine,
} from '../../../../../worker/src/jobs/engine-client.js'
import { DRAFT_MAX_STALLED, DRAFT_QUEUES, isFinalFailure, markDraftJobFailed } from '../../../../../worker/src/jobs/draft-job-failed.js'

afterEach(() => { vi.unstubAllGlobals(); delete process.env.AI_CALL_TIMEOUT_MS })

const GPT: DraftEngine = {
  id: 'openai', kind: 'openai', label: 'OpenAI (GPT)', key: 'sk-o', baseUrl: null, addedBy: null,
  model: 'gpt-4.1', configured: true, readsPdf: true, contextTokens: 1_000_000,
}
const ASK = { model: 'gpt-4.1', max_tokens: 100, messages: [{ role: 'user' as const, content: 'Draft §1.3' }] }

/** A connection that never answers: it only ends when its signal aborts. */
function hangingFetch() {
  vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    // Like fetch: an already-aborted signal rejects at once.
    if (init.signal?.aborted) return reject(init.signal.reason ?? new Error('aborted'))
    init.signal?.addEventListener('abort', () => reject(init.signal!.reason ?? new Error('aborted')))
  })))
}

describe('AI call time limit', () => {
  it('defaults to 6 minutes; AI_CALL_TIMEOUT_MS sets it; Claude retries once (not 3 tries of 10 minutes)', () => {
    expect(aiCallTimeoutMs()).toBe(360_000)
    process.env.AI_CALL_TIMEOUT_MS = '90000'
    expect(aiCallTimeoutMs()).toBe(90_000)
    process.env.AI_CALL_TIMEOUT_MS = 'abc'
    expect(aiCallTimeoutMs()).toBe(360_000)
    expect(CLAUDE_MAX_RETRIES).toBe(1)
  })

  it('an engine that never answers is given up after the limit, with a plain reason (504, so the next engine takes over)', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '50'
    hangingFetch()
    const client = await messagesClientFor(GPT, '')
    const err = await client.messages.create(ASK).catch(e => e)
    expect(err).toBeInstanceOf(EngineCallError)
    expect(err.status).toBe(504)
    expect(err.message).toBe('OpenAI (GPT) did not answer within 0 minutes')
  })

  it('the same for Gemini', async () => {
    process.env.AI_CALL_TIMEOUT_MS = '50'
    hangingFetch()
    const client = await messagesClientFor({ ...GPT, id: 'gemini', kind: 'gemini', label: 'Google (Gemini)', model: 'gemini-2.5-pro' }, '')
    const err = await client.messages.create({ ...ASK, model: 'gemini-2.5-pro' }).catch(e => e)
    expect(err).toMatchObject({ status: 504, message: expect.stringContaining('Google (Gemini) did not answer') })
  })

  it("the writer's Stop still aborts at once, and is not reported as a timeout", async () => {
    hangingFetch()
    const stop = new AbortController()
    const client = await messagesClientFor(GPT, '')
    const pending = client.messages.create(ASK, { signal: stop.signal }).catch(e => e)
    stop.abort()
    const err = await pending
    expect(err).not.toBeInstanceOf(EngineCallError)
  })

  it('withCallTimeout: aborts on whichever comes first', async () => {
    const stop = new AbortController()
    const both = withCallTimeout(stop.signal, 60_000)
    expect(both.aborted).toBe(false)
    stop.abort()
    expect(both.aborted).toBe(true)
    const alone = withCallTimeout(undefined, 10)
    await new Promise(r => setTimeout(r, 30))
    expect(alone.aborted).toBe(true)
  })
})

describe('a drafting job BullMQ gives up on marks the draft failed', () => {
  function fakePrisma(state: string | null) {
    const doc = { aiDraftState: state }
    const steps: Array<{ kind: string; message: string; details: Record<string, unknown> }> = []
    return {
      doc, steps,
      prisma: {
        document: {
          updateMany: vi.fn(async ({ where, data }: { where: { aiDraftState: { in: string[] } }; data: { aiDraftState: string } }) => {
            if (!where.aiDraftState.in.includes(doc.aiDraftState ?? '')) return { count: 0 }
            doc.aiDraftState = data.aiDraftState
            return { count: 1 }
          }),
        },
        aiDraftStep: { create: vi.fn(async ({ data }: { data: (typeof steps)[number] }) => { steps.push(data); return data }) },
      },
    }
  }

  it('drafting jobs are picked up again up to 5 times after their worker dies (BullMQ default: once)', () => {
    expect(DRAFT_MAX_STALLED).toBe(5)
    expect([...DRAFT_QUEUES]).toEqual(['clinical.ai_initial_draft', 'clinical.ai_validation_pass', 'clinical.ai_validation_pass_batch'])
  })

  it('final: stalled out, or the last attempt failed; not an attempt BullMQ will run again', () => {
    expect(isFinalFailure({ attemptsMade: 1, opts: { attempts: 3 } }, new Error('job stalled more than allowable limit'))).toBe(true)
    expect(isFinalFailure({ attemptsMade: 3, opts: { attempts: 3 } }, new Error('500 overloaded'))).toBe(true)
    expect(isFinalFailure({ attemptsMade: 1, opts: { attempts: 3 } }, new Error('500 overloaded'))).toBe(false)
  })

  it('a stalled-out draft is marked failed, with the reason the editor shows', async () => {
    const f = fakePrisma('drafting')
    expect(await markDraftJobFailed(f.prisma as never, 'doc-1', new Error('job stalled more than allowable limit'))).toBe(true)
    expect(f.doc.aiDraftState).toBe('failed')
    expect(f.steps).toEqual([expect.objectContaining({
      kind: 'warning',
      message: expect.stringContaining('the drafting worker stopped several times'),
      details: expect.objectContaining({ reason: 'worker_stalled' }),
    })])
  })

  it('a validation pass whose last attempt threw: failed, with the error', async () => {
    const f = fakePrisma('validating')
    await markDraftJobFailed(f.prisma as never, 'doc-1', new Error('Cannot read properties of undefined'))
    expect(f.doc.aiDraftState).toBe('failed')
    expect(f.steps[0]!.message).toContain('the drafting job failed: Cannot read properties of undefined')
  })

  it("a Stop, Pause or finished draft is kept as it is, and nothing is logged", async () => {
    for (const state of ['cancelled', 'paused', 'complete', 'failed']) {
      const f = fakePrisma(state)
      expect(await markDraftJobFailed(f.prisma as never, 'doc-1', new Error('job stalled more than allowable limit'))).toBe(false)
      expect(f.doc.aiDraftState).toBe(state)
      expect(f.steps).toEqual([])
    }
  })

  it('never throws (a database error is not a worker crash)', async () => {
    const broken = { document: { updateMany: async () => { throw new Error('db down') } }, aiDraftStep: { create: async () => ({}) } }
    expect(await markDraftJobFailed(broken as never, 'doc-1', undefined)).toBe(false)
  })
})
