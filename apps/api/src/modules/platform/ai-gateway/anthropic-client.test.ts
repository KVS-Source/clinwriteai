// Cache-control plumbing (cost-optimisation Commit D). Confirms that when
// the caller opts into `cacheable`, the final content block carries a
// cache_control marker, and that `cacheTtl` '1h' surfaces as ttl on the
// marker while '5m' / omitted leave it off (Anthropic treats "no ttl" as
// 5m, keeping requests compact).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnthropicLlmClient } from './anthropic-client.js'

interface CreateCall {
  model:    string
  messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>
}

function stubSdk() {
  const create = vi.fn(async () => ({
    content: [{ type: 'text', text: 'ok' }],
    usage:   { input_tokens: 10, output_tokens: 20 },
  }))
  vi.doMock('@anthropic-ai/sdk', () => ({
    default: class {
      messages = { create }
    },
  }))
  return create
}

describe('AnthropicLlmClient — cache_control plumbing', () => {
  beforeEach(() => vi.resetModules())
  afterEach(() => vi.doUnmock('@anthropic-ai/sdk'))

  it('omits cache_control when cacheable is false (default)', async () => {
    const create = stubSdk()
    const { AnthropicLlmClient: Client } = await import('./anthropic-client.js') as { AnthropicLlmClient: typeof AnthropicLlmClient }
    const client = new Client('fake-key')
    await client.send({ model: 'claude-sonnet-4-6', prompt: 'hello' })
    const call = create.mock.calls[0]![0] as CreateCall
    // Text-only + no caching → fast-path single-string content.
    expect(call.messages[0]!.content).toBe('hello')
  })

  it('wraps text-only prompt in a block with cache_control (no ttl) when cacheable=true', async () => {
    const create = stubSdk()
    const { AnthropicLlmClient: Client } = await import('./anthropic-client.js') as { AnthropicLlmClient: typeof AnthropicLlmClient }
    const client = new Client('fake-key')
    await client.send({ model: 'claude-sonnet-4-6', prompt: 'hello', cacheable: true })
    const call = create.mock.calls[0]![0] as CreateCall
    expect(call.messages[0]!.content).toEqual([
      { type: 'text', text: 'hello', cache_control: { type: 'ephemeral' } },
    ])
  })

  it("adds ttl='1h' to the cache marker when cacheTtl='1h'", async () => {
    const create = stubSdk()
    const { AnthropicLlmClient: Client } = await import('./anthropic-client.js') as { AnthropicLlmClient: typeof AnthropicLlmClient }
    const client = new Client('fake-key')
    await client.send({ model: 'claude-sonnet-4-6', prompt: 'hello', cacheable: true, cacheTtl: '1h' })
    const call = create.mock.calls[0]![0] as CreateCall
    expect(call.messages[0]!.content).toEqual([
      { type: 'text', text: 'hello', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ])
  })

  it("keeps ttl off when cacheTtl='5m' (Anthropic default)", async () => {
    const create = stubSdk()
    const { AnthropicLlmClient: Client } = await import('./anthropic-client.js') as { AnthropicLlmClient: typeof AnthropicLlmClient }
    const client = new Client('fake-key')
    await client.send({ model: 'claude-sonnet-4-6', prompt: 'hello', cacheable: true, cacheTtl: '5m' })
    const call = create.mock.calls[0]![0] as CreateCall
    expect((call.messages[0]!.content as Array<{ cache_control: unknown }>)[0]!.cache_control).toEqual({ type: 'ephemeral' })
  })

  it('attaches cache_control to the LAST content block when attachments are present', async () => {
    const create = stubSdk()
    const { AnthropicLlmClient: Client } = await import('./anthropic-client.js') as { AnthropicLlmClient: typeof AnthropicLlmClient }
    const client = new Client('fake-key')
    const pdfBytes = Buffer.from('%PDF-1.4 x')
    await client.send({
      model: 'claude-sonnet-4-6',
      prompt: 'hello',
      documents: [{ mediaType: 'application/pdf', data: pdfBytes }],
      cacheable: true,
      cacheTtl: '1h',
    })
    const content = (create.mock.calls[0]![0] as CreateCall).messages[0]!.content as Array<Record<string, unknown>>
    expect(content).toHaveLength(2)                                               // 1 doc + 1 text
    expect(content[0]!.type).toBe('document')
    expect(content[0]!.cache_control).toBeUndefined()
    expect(content[1]).toMatchObject({ type: 'text', cache_control: { type: 'ephemeral', ttl: '1h' } })
  })
})
