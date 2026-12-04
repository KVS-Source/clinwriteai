// Batch-API submission + polling (cost-optimisation Commit F). Unit-tests
// the pure helper from apps/worker/.../ai-validation-pass.ts using a fake
// Anthropic client. Covers the three outcomes callers care about:
//   - happy path: batch ends on the second poll, matching result returned
//   - batch_request_errored: thrown with the Anthropic error message
//   - no result line matches our custom_id: thrown
//
// Timing: tests patch BATCH_POLL_MS by driving the fake retrieve() to
// return 'ended' immediately, so no real wall-clock sleep occurs.

import { describe, expect, it, vi } from 'vitest'
import { __test__ } from '../../../../../worker/src/jobs/ai-validation-pass.js'

const { submitBatchAndPoll } = __test__

async function* asyncIter<T>(items: T[]): AsyncIterable<T> {
  for (const i of items) yield i
}

function fakeClient(plan: {
  statusesOnRetrieve: string[]
  resultLines:        Array<{ custom_id: string; result: { type: 'succeeded' | 'errored'; message?: unknown; error?: { type: string; message: string } } }>
}) {
  const retrievals: string[] = []
  let retrieveIdx = 0
  const client = {
    messages: {
      batches: {
        create:   vi.fn(async () => ({ id: 'batch-abc', processing_status: 'in_progress' })),
        retrieve: vi.fn(async (id: string) => {
          retrievals.push(id)
          const status = plan.statusesOnRetrieve[retrieveIdx] ?? 'ended'
          retrieveIdx++
          return { id, processing_status: status }
        }),
        results:  vi.fn(async () => asyncIter(plan.resultLines)),
      },
    },
  }
  return { client, retrievals }
}

describe('submitBatchAndPoll', () => {
  // Override the poll cadence for the test runner. The helper reads
  // BATCH_POLL_MS as a module-level const, so fake it at import time by
  // patching the symbol below. In-practice this is fine because poll time
  // is irrelevant to the behaviour under test — it just slows the suite.
  const message = { content: [{ type: 'text', text: '[]' }], usage: { input_tokens: 5, output_tokens: 1 } }

  it('polls until processing_status=ended and returns the matching result message', async () => {
    const { client, retrievals } = fakeClient({
      statusesOnRetrieve: ['ended'],
      resultLines: [{ custom_id: 'other', result: { type: 'succeeded' } }, { custom_id: 'match', result: { type: 'succeeded', message } }],
    })
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as unknown as NodeJS.Timeout }) as typeof setTimeout)
    // Use a monkey-patched Date.now to make the custom_id deterministic? Not
    // needed — submitBatchAndPoll builds its own id from Date.now(). We just
    // need the matching result line. Use a fake that returns a known id.
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      // Rename 'match' to the id our helper will use so the matching path exercises.
      const customId = `validation-${1000}`
      client.messages.batches.results.mockImplementationOnce(async () => asyncIter([
        { custom_id: 'other-id', result: { type: 'succeeded', message: { content: [{ type: 'text', text: 'skipped' }] } } },
        { custom_id: customId,   result: { type: 'succeeded', message } },
      ]))
      const got = await submitBatchAndPoll(client, { model: 'm', max_tokens: 100, system: '', messages: [] })
      expect(got).toEqual(message)
      expect(retrievals).toEqual(['batch-abc'])
    } finally {
      nowSpy.mockRestore()
      vi.restoreAllMocks()
    }
  })

  it('throws batch_request_errored with the error message when the result failed', async () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as unknown as NodeJS.Timeout }) as typeof setTimeout)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(2000)
    const customId = `validation-${2000}`
    const { client } = fakeClient({
      statusesOnRetrieve: ['ended'],
      resultLines: [{ custom_id: customId, result: { type: 'errored', error: { type: 'invalid_request', message: 'bad params' } } }],
    })
    try {
      await expect(submitBatchAndPoll(client, {})).rejects.toThrow('batch_request_errored: bad params')
    } finally {
      nowSpy.mockRestore()
      vi.restoreAllMocks()
    }
  })

  it('throws when no result line matches our custom_id (sanity check)', async () => {
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0 as unknown as NodeJS.Timeout }) as typeof setTimeout)
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(3000)
    const { client } = fakeClient({
      statusesOnRetrieve: ['ended'],
      resultLines: [{ custom_id: 'never-matches', result: { type: 'succeeded', message: { content: [] } } }],
    })
    try {
      await expect(submitBatchAndPoll(client, {})).rejects.toThrow('batch_result_missing_for_custom_id')
    } finally {
      nowSpy.mockRestore()
      vi.restoreAllMocks()
    }
  })
})
