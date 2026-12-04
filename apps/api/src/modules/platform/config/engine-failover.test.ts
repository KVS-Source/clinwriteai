// When the default engine fails, the next engine with a key takes over (engine-failover.ts): in the order of the AI
// engine page — Claude, GPT, Gemini, then the added engines — each with its own default model. The saved default stays;
// there is no separate fallback model. Through the gateway, each engine that failed gets its own failed record and the
// answer is recorded (and priced) under the model that gave it.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Which engines fail, and every call made: (engine id, model sent).
const engines = vi.hoisted(() => ({ failing: new Set<string>(), sent: [] as Array<{ engine: string; model: string }> }))
vi.mock('./ai-providers.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ai-providers.js')>()
  return {
    ...real,
    llmClientForEngine: (e: { id: string }, model?: string) => ({
      send: async (args: { model: string }) => {
        engines.sent.push({ engine: e.id, model: args.model ?? model ?? '' })
        if (engines.failing.has(e.id)) throw new Error(`${e.id}: 529 overloaded`)
        return { responseText: `answer from ${e.id}`, inputTokens: 100, outputTokens: 20 }
      },
    }),
  }
})
// Added engines' names resolve without a network, to a public address.
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '104.18.2.3', family: 4 }] }))

const { failoverEngines } = await import('./engine-failover.js')
const { AiGatewayService, createLlmClient } = await import('../ai-gateway/service.js')

type Row = { id?: string; apiId: string; tenantId: string | null; apiKey: string | null; username?: string | null; baseUrl?: string | null; notes?: string | null; updatedAt: Date; createdAt?: Date }
const when = new Date('2026-12-03T09:00:00Z')

function fakePrisma(opts: { rows: Row[]; saved?: Record<string, unknown>; deleted?: string[] }) {
  const records: Array<Record<string, unknown>> = []
  return {
    records,
    prisma: {
      // ai_engine_config_saved → the saved settings; ai_engine_added/removed → deleted built-in engines.
      $queryRaw: vi.fn(async (_sql: unknown, action: string) => {
        if (action === 'ai_engine_config_saved') return opts.saved ? [{ details: opts.saved }] : []
        if (action === 'ai_engine_added') return (opts.deleted ?? []).map(engine => ({ engine, action: 'ai_engine_removed' }))
        return []
      }),
      externalApiCredential: {
        findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => opts.rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null,
        findMany: async ({ where }: { where: { apiId: { startsWith: string }; OR: Array<{ tenantId: string | null }> } }) =>
          opts.rows.filter(r => r.apiId.startsWith(where.apiId.startsWith) && where.OR.some(o => o.tenantId === r.tenantId)),
      },
      aiTenantQuota: { findUnique: async () => null },
      rateCardVersion: { findFirst: async () => null },
      aiCallRecord: { create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { records.push(data); return { id: `rec-${records.length}` } }) },
    },
  }
}

const CLAUDE: Row = { apiId: 'anthropic', tenantId: null, apiKey: 'sk-ant-platform', updatedAt: when }
const GPT: Row = { apiId: 'openai', tenantId: 't-acme', apiKey: 'sk-acme-gpt', updatedAt: when }
const GEMINI: Row = { apiId: 'gemini', tenantId: 't-acme', apiKey: 'AIza-acme', updatedAt: when }
const MISTRAL: Row = { apiId: 'ai-mistral-ai', tenantId: 't-acme', apiKey: 'mk-acme', username: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: when, createdAt: when }
const CUSTOM_NO_MODEL: Row = { apiId: 'ai-acme', tenantId: 't-acme', apiKey: 'k', username: 'Acme LLM', baseUrl: 'https://llm.acme.example/v1', notes: 'preset:custom', updatedAt: when, createdAt: when }
const SAVED = { default: 'claude-sonnet-4-6', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-4-6', openai: 'gpt-5' } }

beforeEach(() => { vi.stubEnv('AI_ALLOW_STUB', ''); ['OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY'].forEach(k => vi.stubEnv(k, '')) })
afterEach(() => { vi.unstubAllEnvs(); engines.failing.clear(); engines.sent.length = 0 })

describe('the engines that take over', () => {
  it('in the order of the AI engine page, each with its own default model; no key, no model or deleted: left out', async () => {
    const { prisma } = fakePrisma({ rows: [CLAUDE, GPT, MISTRAL, CUSTOM_NO_MODEL], saved: SAVED })
    const steps = await failoverEngines(prisma as never, 't-acme', new Set(['anthropic']))
    // GPT: the model picked for it; Gemini: no key; Mistral: its preset's default; the custom engine has no model yet.
    expect(steps.map(s => [s.engine.id, s.model])).toEqual([['openai', 'gpt-5'], ['ai-mistral-ai', 'ai-mistral-ai::mistral-large-latest']])

    const { prisma: p2 } = fakePrisma({ rows: [CLAUDE, GPT, GEMINI], saved: SAVED, deleted: ['openai'] })
    expect((await failoverEngines(p2 as never, 't-acme', new Set(['anthropic']))).map(s => s.engine.id)).toEqual(['gemini'])
  })

  it('never throws: an unreadable database is "no engine to take over"', async () => {
    const broken = { $queryRaw: async () => { throw new Error('db down') }, externalApiCredential: { findFirst: async () => { throw new Error('db down') }, findMany: async () => { throw new Error('db down') } } }
    expect(await failoverEngines(broken as never, 't-acme', new Set())).toEqual([])
  })
})

describe('the gateway: the default engine fails, the next one answers', () => {
  it('Claude fails → GPT answers with its own model; the saved default is untouched; both calls recorded', async () => {
    engines.failing.add('anthropic')
    const { prisma, records } = fakePrisma({ rows: [CLAUDE, GPT, GEMINI], saved: SAVED })
    const gateway = new AiGatewayService(prisma as never)
    const r = await gateway.chat({ tenantId: 't-acme', actorId: 'u1', module: 'A', intent: 'ai_suggest', model: 'claude-sonnet-4-6', prompt: 'Summarise.' })
    expect(r.responseText).toBe('answer from openai')
    expect(r.model).toBe('gpt-5')
    expect(engines.sent).toEqual([{ engine: 'anthropic', model: 'claude-sonnet-4-6' }, { engine: 'openai', model: 'gpt-5' }])
    // Claude's failure, then GPT's answer — priced and filed under the model that gave it.
    expect(records.map(x => [x.model, x.errorCode, x.inputTokens])).toEqual([['claude-sonnet-4-6', 'provider_err', 0], ['gpt-5', null, 100]])
    expect(records[0]!.promptMeta).toMatchObject({ failover: { error: expect.stringContaining('529 overloaded'), answeredBy: 'gpt-5' } })
    // Nothing was saved: the next call asks Claude first again.
    expect(prisma.$queryRaw.mock.calls.every(c => !String(c[0]).includes('INSERT'))).toBe(true)
    engines.failing.clear()
    engines.sent.length = 0
    expect((await gateway.chat({ tenantId: 't-acme', actorId: 'u1', module: 'A', intent: 'ai_suggest', model: 'claude-sonnet-4-6', prompt: 'Again.' })).model).toBe('claude-sonnet-4-6')
    expect(engines.sent).toEqual([{ engine: 'anthropic', model: 'claude-sonnet-4-6' }])
  })

  it('Claude and GPT fail → Gemini answers; every engine failing → the first error, every failure recorded', async () => {
    engines.failing.add('anthropic').add('openai')
    const { prisma, records } = fakePrisma({ rows: [CLAUDE, GPT, GEMINI], saved: SAVED })
    const gateway = new AiGatewayService(prisma as never)
    const r = await gateway.chat({ tenantId: 't-acme', actorId: 'u1', module: 'A', intent: 'ai_suggest', model: 'claude-sonnet-4-6', prompt: 'x' })
    expect(r).toMatchObject({ responseText: 'answer from gemini', model: 'gemini-2.5-flash' })
    expect(records.map(x => [x.model, x.errorCode])).toEqual([['claude-sonnet-4-6', 'provider_err'], ['gpt-5', 'provider_err'], ['gemini-2.5-flash', null]])

    engines.failing.add('gemini')
    await expect(createLlmClient(prisma as never).send({ model: 'claude-sonnet-4-6', prompt: 'x', tenantId: 't-acme' })).rejects.toThrow(/anthropic: 529/)
  })

  it('the default engine has no key: the next engine with one answers instead of "AI not configured"', async () => {
    const { prisma } = fakePrisma({ rows: [GPT], saved: SAVED })
    const llm = createLlmClient(prisma as never)
    const r = await llm.send({ model: 'claude-sonnet-4-6', prompt: 'x', tenantId: 't-acme' })
    expect(r).toMatchObject({ responseText: 'answer from openai', model: 'gpt-5', failures: [] })
    expect(engines.sent.map(s => s.engine)).toEqual(['openai'])
  })
})
