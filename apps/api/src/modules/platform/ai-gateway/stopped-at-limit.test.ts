// Each engine says in its own words that an answer reached its length limit; the gateway needs one signal for all.

import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => { vi.resetModules(); vi.doUnmock('@anthropic-ai/sdk'); vi.doUnmock('openai'); vi.doUnmock('@google/generative-ai') })

const ENGINES = {
  async Claude(cut: boolean) {
    vi.doMock('@anthropic-ai/sdk', () => ({ default: class { messages = { create: async () => ({ content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: cut ? 'max_tokens' : 'end_turn' }) } } }))
    return new (await import('./anthropic-client.js')).AnthropicLlmClient('k')
  },
  async GPT(cut: boolean) {
    vi.doMock('openai', () => ({ default: class { chat = { completions: { create: async () => ({ choices: [{ message: { content: 'a' }, finish_reason: cut ? 'length' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } } }))
    return new (await import('./openai-client.js')).OpenAILlmClient('k', 'gpt-4.1')
  },
  async Gemini(cut: boolean) {
    vi.doMock('@google/generative-ai', () => ({ GoogleGenerativeAI: class { getGenerativeModel() { return { generateContent: async () => ({ response: { text: () => 'a', candidates: [{ finishReason: cut ? 'MAX_TOKENS' : 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } }) } } } }))
    return new (await import('./gemini-client.js')).GeminiLlmClient('k', 'gemini-2.5-pro')
  },
}

describe('an answer that reached its length limit', () => {
  it.each(Object.entries(ENGINES))('%s says so', async (_name, client) => {
    expect(await (await client(true)).send({ model: 'm', prompt: 'hi' })).toMatchObject({ responseText: 'a', stoppedAtLimit: true })
    vi.resetModules()
    expect(await (await client(false)).send({ model: 'm', prompt: 'hi' })).toMatchObject({ stoppedAtLimit: false })
  })
})
