// With no real AI provider the gateway must refuse — never answer with placeholder text, never write a
// record. The stub is available only behind the explicit AI_ALLOW_STUB=1 dev/CI flag.
//
// Every engine's key is DB-backed (ExternalApiCredential, apiId = 'anthropic' | 'openai' | 'gemini', the company's
// row first, then the platform's). The sync isConfigured() optimistically returns true for any known engine; the
// authoritative check lives at send() time, which raises AiNotConfiguredError when no key exists.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiGatewayService, AiNotConfiguredError, stubAllowed } from './service.js'

const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'AI_ALLOW_STUB']
const clearEnv = () => KEYS.forEach(k => vi.stubEnv(k, ''))

// Returns a Prisma stub that answers the DB key lookup with `apiKey`
// (null = "no row" — not configured). The findFirst call shape matches
// what resolveAnthropicKey issues; anything else throws so the test fails
// loudly if the gateway tries to touch an unmocked collection.
const prismaWithKey = (apiKey: string | null) => ({
  externalApiCredential: {
    findFirst: async () => apiKey === null ? null : { apiKey },
  },
}) as never

const call = (model: string) => ({
  tenantId: null, actorId: 'u1', module: 'A' as const, intent: 'edit', model, prompt: 'Rewrite this section.',
})

afterEach(() => vi.unstubAllEnvs())

describe('AI not configured', () => {
  it('refuses with "AI is not configured" when the DB has no Anthropic row (no quota lookup, no record)', async () => {
    clearEnv()
    const svc = new AiGatewayService(prismaWithKey(null))
    await expect(svc.chat(call('claude-opus-4-7'))).rejects.toBeInstanceOf(AiNotConfiguredError)
    await expect(svc.chat(call('claude-opus-4-7'))).rejects.toMatchObject({ message: 'AI is not configured', statusCode: 503, code: 'ai_not_configured' })
  })

  it('sync isConfigured is permissive for every known engine (authoritative check is at send time)', () => {
    clearEnv()
    const svc = new AiGatewayService(prismaWithKey(null))
    // Every engine's key now lives in the DB (Admin Panel -> AI engine), so the sync gate can't know; the real
    // "not configured" raises when send() finds no key for the company or the platform.
    expect(svc.isConfigured('claude-opus-4-7')).toBe(true)
    expect(svc.isConfigured('gpt-4o')).toBe(true)
    expect(svc.isConfigured('gemini-2.5-pro')).toBe(true)
    expect(svc.isConfigured('some-unknown-model')).toBe(false)
  })

  it('GPT / Gemini with no key in the DB (and none in the environment) are refused, like Claude', async () => {
    clearEnv()
    const svc = new AiGatewayService(prismaWithKey(null))
    await expect(svc.chat(call('gpt-4.1'))).rejects.toBeInstanceOf(AiNotConfiguredError)
    await expect(svc.chat(call('gemini-2.5-flash'))).rejects.toBeInstanceOf(AiNotConfiguredError)
  })

  it('looks up the key of the engine the model belongs to: the company\'s own first, then the platform\'s', async () => {
    clearEnv()
    const lookups: Array<{ apiId: string; tenantId: string | null }> = []
    const prisma = {
      externalApiCredential: {
        findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => { lookups.push(where); return null },
      },
    } as never
    const svc = new AiGatewayService(prisma)
    await expect(svc.chat({ ...call('gpt-4.1'), tenantId: 't-acme' })).rejects.toBeInstanceOf(AiNotConfiguredError)
    expect(lookups.slice(0, 2)).toEqual([{ apiId: 'openai', tenantId: 't-acme' }, { apiId: 'openai', tenantId: null }])
  })

  it('a GPT / Gemini key in the server environment is IGNORED — the AI engine page is the only source of truth (2026-12-07)', async () => {
    clearEnv()
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai')
    const svc = new AiGatewayService(prismaWithKey(null))
    expect(await (svc as unknown as { llm: { isConfiguredAsync(m: string): Promise<boolean> } }).llm.isConfiguredAsync('gpt-4o')).toBe(false)
    expect(await (svc as unknown as { llm: { isConfiguredAsync(m: string): Promise<boolean> } }).llm.isConfiguredAsync('gemini-2.5-pro')).toBe(false)
  })

  it('AI_ALLOW_STUB=1 (dev/CI only) is the only way the placeholder client is used', () => {
    clearEnv()
    expect(stubAllowed()).toBe(false)
    vi.stubEnv('AI_ALLOW_STUB', '1')
    expect(stubAllowed()).toBe(true)
    expect(new AiGatewayService(prismaWithKey(null)).isConfigured('claude-opus-4-7')).toBe(true)
  })

  it('"true" or "yes" is not the flag — only the exact value 1', () => {
    clearEnv()
    vi.stubEnv('AI_ALLOW_STUB', 'true')
    expect(stubAllowed()).toBe(false)
  })
})
