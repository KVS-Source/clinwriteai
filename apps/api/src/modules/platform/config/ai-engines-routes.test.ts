// Admin Panel -> AI engine, per engine: key status, Test connection under each key, and the model list. Fastify
// inject() against a fake Prisma; the engines themselves are faked (no network).

import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser, Role } from '../../../auth/rbac.js'

const engine = vi.hoisted(() => ({
  sent: [] as Array<{ provider: string; key: string; model: string }>,
  fail: null as string | null,
  live: null as Array<{ id: string; label: string }> | null,
  liveError: null as string | null,
}))
vi.mock('./ai-providers.js', async (original) => {
  const fakeClient = (provider: string, key: string) => ({
    send: async ({ model }: { model: string }) => {
      engine.sent.push({ provider, key, model })
      if (engine.fail) throw new Error(engine.fail)
      return { responseText: 'ok', inputTokens: 1, outputTokens: 1 }
    },
  })
  const fakeList = async () => {
    if (engine.liveError) throw new Error(engine.liveError)
    return engine.live ?? []
  }
  return {
    ...(await original<object>()),
    llmClientFor: fakeClient,
    // Added engines are filed under their id; built-in ones under their engine.
    llmClientForEngine: (e: { id: string; key: string }) => fakeClient(e.id, e.key),
    listProviderModels: fakeList,
    listEngineModels: fakeList,
  }
})
// Names resolve without a network: a name with 'inside' points into a private network, every other name is public.
vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) => [{ address: host.includes('inside') ? '10.0.0.9' : '104.18.2.3', family: 4 }],
}))
const { aiEnginesRoutes } = await import('./ai-engines-routes.js')

type Row = { apiId: string; tenantId: string | null; apiKey: string | null; updatedAt: Date; username?: string | null; baseUrl?: string | null; notes?: string | null; createdAt?: Date }

async function build(opts: { role?: Role; tenantId?: string | null; creds?: Row[]; saved?: Record<string, unknown> | null; tests?: Array<{ provider: string; details: Record<string, unknown>; at?: string }>; records?: Array<{ model: string; errorCode: string | null; createdAt: Date }> } = {}) {
  const append = vi.fn(async () => ({}))
  const creds = [...(opts.creds ?? [])]
  const app = Fastify()
  app.decorate('prisma', {
    // ai_engine_config_saved: (sql, action, tenantId); ai_connection_tested: (sql, action, provider, tenantId).
    $queryRaw: vi.fn(async (_sql: unknown, action: string, a: string | null, b?: string | null) => {
      if (action === 'ai_engine_config_saved') return opts.saved && a === null ? [{ details: opts.saved }] : []
      // Deleted built-in engines: (sql, 'ai_engine_added', 'ai_engine_removed', tenantId) — the latest audited of each.
      if (action === 'ai_engine_added') {
        const latest = new Map<string, string>()
        for (const [e] of append.mock.calls as unknown as Array<[{ action: string; details: Record<string, unknown> }]>) {
          if (e.details.builtIn === true && (e.details.tenantId ?? null) === (b ?? null)) latest.set(String(e.details.engine), e.action)
        }
        return [...latest].map(([engine, act]) => ({ engine, action: act }))
      }
      const t = (opts.tests ?? []).find(x => x.provider === a)
      return t ? [{ timestamp: new Date(t.at ?? '2026-12-02T05:00:00Z'), details: t.details }] : []
    }),
    // The company's AI calls, newest first (the "last AI call failed" notice).
    aiCallRecord: { findMany: vi.fn(async () => [...(opts.records ?? [])].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) },
    externalApiCredential: {
      findFirst: vi.fn(async ({ where }: { where: { apiId: string; tenantId: string | null } }) =>
        creds.find(c => c.apiId === where.apiId && c.tenantId === where.tenantId) ?? null),
      // listAddedEngines: rows whose apiId starts with 'ai-', for the company and the platform.
      findMany: vi.fn(async ({ where }: { where: { apiId: { startsWith: string }; OR: Array<{ tenantId: string | null }> } }) =>
        creds.filter(c => c.apiId.startsWith(where.apiId.startsWith) && where.OR.some(o => o.tenantId === c.tenantId))),
      create: vi.fn(async ({ data }: { data: Row }) => { creds.push({ ...data, updatedAt: new Date() }); return { id: `cred-${creds.length}` } }),
      delete: vi.fn(async ({ where }: { where: { id: string } }) => { const i = creds.findIndex(c => (c as Row & { id?: string }).id === where.id); if (i >= 0) creds.splice(i, 1); return {} }),
    },
  } as never)
  app.decorate('audit', { append } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (r) => {
    const user: AuthenticatedUser = { id: 'it-1', email: 'it@x', role: opts.role ?? 'admin', modules: [], tenantId: opts.tenantId ?? null }
    Object.assign(r, { user })
  })
  await app.register(aiEnginesRoutes)
  await app.ready()
  return { app, append, creds }
}

let current: FastifyInstance | null = null
const setup = async (o: Parameters<typeof build>[0] = {}) => { const b = await build(o); current = b.app; return b }
afterEach(async () => {
  await current?.close(); current = null
  engine.sent.length = 0; engine.fail = null; engine.live = null; engine.liveError = null
})

const PLATFORM_CLAUDE: Row = { apiId: 'anthropic', tenantId: null, apiKey: 'sk-ant-PLATFORM-1234', updatedAt: new Date('2026-11-20T05:39:00Z') }
const ACME_OPENAI: Row = { apiId: 'openai', tenantId: 't-acme', apiKey: 'sk-ACME-OPENAI-9876', updatedAt: new Date('2026-12-01T10:00:00Z') }

describe('the AI engine settings belong to the IT admin', () => {
  it.each([
    ['GET', '/admin/ai-engines'], ['POST', '/admin/ai-engines/openai/test'], ['GET', '/admin/ai-engines/openai/models'],
  ] as const)('anyone else is refused %s %s', async (method, url) => {
    const { app } = await setup({ role: 'pm' })
    expect((await app.inject({ method, url, payload: method === 'POST' ? {} : undefined })).statusCode).toBe(403)
  })

  it('an engine the platform does not know is a 404', async () => {
    const { app } = await setup()
    expect((await app.inject({ method: 'POST', url: '/admin/ai-engines/mistral/test', payload: {} })).statusCode).toBe(404)
    expect((await app.inject({ method: 'GET', url: '/admin/ai-engines/mistral/models' })).statusCode).toBe(404)
  })
})

describe('GET /admin/ai-engines', () => {
  it('lists Claude, GPT and Gemini with key status (masked), each engine\'s model, the default engine and the last test', async () => {
    const { app } = await setup({
      tenantId: 't-acme', creds: [PLATFORM_CLAUDE, ACME_OPENAI],
      tests: [{ provider: 'openai', details: { status: 'connected', model: 'gpt-4.1', latencyMs: 640, message: null } }],
    })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(body.scope).toBe('company')
    expect(body.engines.map((e: { id: string }) => e.id)).toEqual(['anthropic', 'openai', 'gemini'])
    const [claude, gpt, gemini] = body.engines
    expect(claude.key).toMatchObject({ hasKey: true, masked: '••••', source: 'platform' })     // the company has none of its own; no platform-key characters shown
    expect(gpt.key).toMatchObject({ hasKey: true, masked: '••••9876', source: 'company' })
    expect(gemini.key).toMatchObject({ hasKey: false, masked: null, source: null })
    expect(JSON.stringify(body)).not.toContain('PLATFORM')
    expect(JSON.stringify(body)).not.toContain('ACME-OPENAI')
    expect(claude).toMatchObject({ isDefault: true, defaultModel: 'claude-sonnet-4-6' })
    expect(gpt).toMatchObject({ isDefault: false, defaultModel: 'gpt-4.1', lastTest: { status: 'connected', model: 'gpt-4.1', latency: 640 } })
    expect(gpt.models.length).toBeGreaterThan(3)
    expect(body.draftingModel).toBe('claude-sonnet-4-6')
  })

  it('the platform’s own IT admin sees the last 4 characters of the platform key', async () => {
    const { app } = await setup({ creds: [PLATFORM_CLAUDE] })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(body.scope).toBe('platform')
    expect(body.engines[0].key).toMatchObject({ masked: '••••1234', source: 'platform' })
  })

  it('each engine lists its enabled models: the IT admin’s choice (with its default), else just the default', async () => {
    const { app } = await setup({ saved: {
      default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true,
      enabledModels: { anthropic: ['claude-sonnet-4-6', 'claude-sonnet-5-5'] },
    } })
    const engines = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json().engines
    expect(engines.map((e: { id: string; enabledModels: string[] }) => [e.id, e.enabledModels])).toEqual([
      ['anthropic', ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5']],
      ['openai', ['gpt-4.1']],
      ['gemini', ['gemini-2.5-flash']],
    ])
  })

  it('with GPT as the default, documents are drafted with GPT (the default model, on any engine)', async () => {
    const { app } = await setup({ saved: { default: 'gpt-4.1', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-5-5' } } })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(body.engines.find((e: { id: string }) => e.id === 'openai').isDefault).toBe(true)
    expect(body.draftingModel).toBe('gpt-4.1')
  })
})

describe('POST /admin/ai-engines/:engine/test — the result shown under that engine\'s key', () => {
  it('with no key: "not configured" naming the engine (never a fake success), and audited', async () => {
    const { app, append } = await setup()
    const res = (await app.inject({ method: 'POST', url: '/admin/ai-engines/gemini/test', payload: {} })).json()
    expect(res).toMatchObject({ provider: 'gemini', status: 'not-configured', model: 'gemini-2.5-flash', keyTested: 'none' })
    expect(res.message).toContain('Google (Gemini)')
    expect(engine.sent).toEqual([])
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_connection_tested', entityType: 'ai_engine', actorId: 'it-1',
      details: expect.objectContaining({ provider: 'gemini', status: 'not-configured', keyTested: 'none' }),
    }))
  })

  it('tests the company\'s saved key with the engine\'s model and reports the latency', async () => {
    const { app, append } = await setup({ tenantId: 't-acme', creds: [ACME_OPENAI] })
    const res = (await app.inject({ method: 'POST', url: '/admin/ai-engines/openai/test', payload: {} })).json()
    expect(res).toMatchObject({ provider: 'openai', status: 'connected', model: 'gpt-4.1', keyTested: 'saved' })
    expect(typeof res.latency).toBe('number')
    expect(engine.sent).toEqual([{ provider: 'openai', key: 'sk-ACME-OPENAI-9876', model: 'gpt-4.1' }])
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ provider: 'openai', tenantId: 't-acme', status: 'connected' }) }))
  })

  it('tests a key typed but not saved yet, with a chosen model, and never echoes the key on failure', async () => {
    engine.fail = '401 invalid x-api-key sk-TYPED-SECRET'
    const { app, append } = await setup({ creds: [PLATFORM_CLAUDE] })
    const res = (await app.inject({ method: 'POST', url: '/admin/ai-engines/anthropic/test', payload: { apiKey: 'sk-TYPED-SECRET', model: 'claude-haiku-5-5' } })).json()
    expect(engine.sent).toEqual([{ provider: 'anthropic', key: 'sk-TYPED-SECRET', model: 'claude-haiku-5-5' }])
    expect(res).toMatchObject({ status: 'failed', keyTested: 'typed' })
    expect(JSON.stringify(res)).not.toContain('TYPED-SECRET')
    expect(JSON.stringify((append.mock.calls as unknown[][])[0])).not.toContain('TYPED-SECRET')
  })

  it('refuses a model of another engine', async () => {
    const { app, append } = await setup()
    const res = await app.inject({ method: 'POST', url: '/admin/ai-engines/openai/test', payload: { model: 'claude-sonnet-4-6' } })
    expect(res.statusCode).toBe(400)
    expect(append).not.toHaveBeenCalled()
  })
})

describe('GET /admin/ai-engines/:engine/models — options for the IT admin', () => {
  it('no key yet: the built-in options, and why there are no more', async () => {
    const { app } = await setup()
    const res = (await app.inject({ method: 'GET', url: '/admin/ai-engines/gemini/models' })).json()
    expect(res.source).toBe('catalog')
    expect(res.models.map((m: { id: string }) => m.id)).toContain('gemini-2.5-pro')
    expect(res.message).toMatch(/Save a key/)
  })

  it('with a key: every model the engine lists for it', async () => {
    engine.live = [{ id: 'gpt-4.1', label: 'GPT-4.1' }, { id: 'gpt-6-preview', label: 'gpt-6-preview' }]
    const { app } = await setup({ tenantId: 't-acme', creds: [ACME_OPENAI] })
    expect((await app.inject({ method: 'GET', url: '/admin/ai-engines/openai/models' })).json())
      .toEqual({ source: 'live', models: engine.live, message: null })
  })

  it('the engine can\'t be reached: the built-in options, with the reason (key scrubbed)', async () => {
    engine.liveError = 'Unauthorized: sk-ant-PLATFORM-1234 is not valid'
    const { app } = await setup({ creds: [PLATFORM_CLAUDE] })
    const res = (await app.inject({ method: 'GET', url: '/admin/ai-engines/anthropic/models' })).json()
    expect(res.source).toBe('catalog')
    expect(res.message).toMatch(/Could not load the model list/)
    expect(res.message).not.toContain('PLATFORM-1234')
  })
})

// ---------------------------------------------------------------------------------------------------------------
// Add engine: engines beyond Claude, GPT and Gemini (one ExternalApiCredential row each, apiId 'ai-<name>').
// ---------------------------------------------------------------------------------------------------------------

const ACME_MISTRAL: Row = {
  apiId: 'ai-mistral-ai', tenantId: 't-acme', apiKey: 'mistral-ACME-KEY-5678', username: 'Mistral AI',
  baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: new Date('2026-12-03T09:00:00Z'),
}
const PLATFORM_OLLAMA: Row = {
  apiId: 'ai-our-llama', tenantId: null, apiKey: null, username: 'Our Llama', baseUrl: 'http://10.0.0.20:11434/v1',
  notes: 'preset:self-hosted', updatedAt: new Date('2026-12-03T08:00:00Z'),
}
const OTHER_CO_DEEPSEEK: Row = {
  apiId: 'ai-deepseek', tenantId: 't-other', apiKey: 'sk-OTHER', username: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
  notes: 'preset:deepseek', updatedAt: new Date('2026-12-03T08:00:00Z'),
}
const byId = (body: { engines: Array<{ id: string }> }, id: string) => body.engines.find(e => e.id === id) as Record<string, any>

describe('GET /admin/ai-engines — added engines', () => {
  it('lists the company’s own and the platform’s engines after Claude, GPT and Gemini (never another company’s), with the presets', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [PLATFORM_CLAUDE, ACME_MISTRAL, PLATFORM_OLLAMA, OTHER_CO_DEEPSEEK] })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(body.engines.map((e: { id: string }) => e.id)).toEqual(['anthropic', 'openai', 'gemini', 'ai-mistral-ai', 'ai-our-llama'])

    expect(byId(body, 'ai-mistral-ai')).toMatchObject({
      label: 'Mistral AI', configured: true, readsPdf: false,
      key: { hasKey: true, masked: '••••5678', source: 'company' },
      defaultModel: 'ai-mistral-ai::mistral-large-latest',
      enabledModels: ['ai-mistral-ai::mistral-large-latest'],
      added: { preset: 'mistral', baseUrl: 'https://api.mistral.ai/v1', addedBy: 'company', removable: true },
    })
    expect(byId(body, 'ai-mistral-ai').models[0]).toEqual({ id: 'ai-mistral-ai::mistral-large-latest', label: 'Mistral Large' })
    // The platform's self-hosted engine needs no key; a company can use it but not remove it.
    expect(byId(body, 'ai-our-llama')).toMatchObject({ configured: true, key: { hasKey: false }, added: { addedBy: 'platform', keyOptional: true, removable: false } })
    expect(byId(body, 'anthropic')).toMatchObject({ readsPdf: true, added: null })

    expect(body.presets.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(['mistral', 'deepseek', 'xai', 'groq', 'together', 'fireworks', 'openrouter', 'self-hosted', 'custom']))
  })

  it('an added engine can be the default: it drafts the documents', async () => {
    const { app } = await setup({
      tenantId: 't-acme', creds: [ACME_MISTRAL],
      saved: { default: 'ai-mistral-ai::mistral-small-latest', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true },
    })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(byId(body, 'ai-mistral-ai')).toMatchObject({ isDefault: true, defaultModel: 'ai-mistral-ai::mistral-small-latest' })
    expect(body.draftingModel).toBe('ai-mistral-ai::mistral-small-latest')
  })
})

describe('POST /admin/ai-engines — add an engine', () => {
  it('adds a preset for the company: its own address, the key kept server-side, audited without the key', async () => {
    const { app, append, creds } = await setup({ tenantId: 't-acme' })
    const res = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'mistral', apiKey: 'mistral-NEW-KEY-0001', baseUrl: 'https://evil.example/v1' } })
    expect(res.statusCode).toBe(201)
    expect(res.json()).toEqual({ id: 'ai-mistral-ai', label: 'Mistral AI' })
    // A preset's address is fixed: an address sent with it is ignored.
    expect(creds.at(-1)).toMatchObject({ tenantId: 't-acme', apiId: 'ai-mistral-ai', apiKey: 'mistral-NEW-KEY-0001', username: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral' })
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_engine_added', entityId: 'ai-mistral-ai',
      details: expect.objectContaining({ engine: 'ai-mistral-ai', preset: 'mistral', tenantId: 't-acme', hasApiKey: true, baseUrl: 'https://api.mistral.ai/v1' }),
    }))
    expect(JSON.stringify(append.mock.calls)).not.toContain('mistral-NEW-KEY-0001')
  })

  it('a custom engine: named by the IT admin, at the address they give, its id made from the name', async () => {
    const { app, creds } = await setup({ tenantId: 't-acme', creds: [ACME_MISTRAL] })
    const res = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'custom', label: 'Azure OpenAI EU', baseUrl: 'https://acme-eu.openai.azure.com/openai/v1/', apiKey: 'az-key' } })
    expect(res.statusCode).toBe(201)
    expect(res.json().id).toBe('ai-azure-openai-eu')
    expect(creds.at(-1)).toMatchObject({ apiId: 'ai-azure-openai-eu', baseUrl: 'https://acme-eu.openai.azure.com/openai/v1', notes: 'preset:custom' })
  })

  it('refuses a company’s engine on this server’s network or over http — the server would send it documents', async () => {
    const { app, creds } = await setup({ tenantId: 't-acme' })
    for (const baseUrl of ['http://localhost:11434/v1', 'https://10.0.0.5/v1', 'https://llm.inside.example/v1', 'http://llm.example.com/v1']) {
      const res = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'self-hosted', label: `Llama ${baseUrl.length}`, baseUrl } })
      expect(res.statusCode, baseUrl).toBe(400)
      expect(res.json().message, baseUrl).toMatch(/public internet|https/)
    }
    expect(creds).toHaveLength(0)
  })

  it('the platform’s IT admin may add a self-hosted engine on the platform’s own network, with no key', async () => {
    const { app, creds } = await setup({ tenantId: null })
    const res = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'self-hosted', label: 'Our Llama', baseUrl: 'http://10.0.0.20:11434/v1' } })
    expect(res.statusCode).toBe(201)
    expect(creds.at(-1)).toMatchObject({ tenantId: null, apiId: 'ai-our-llama', apiKey: null, baseUrl: 'http://10.0.0.20:11434/v1' })
  })

  it('refuses an unknown preset, a missing key or name or address, a name already used, and anyone but the IT admin', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [ACME_MISTRAL] })
    const post = (payload: object) => app.inject({ method: 'POST', url: '/admin/ai-engines', payload })
    expect((await post({ preset: 'skynet', apiKey: 'k' })).statusCode).toBe(400)
    expect((await post({ preset: 'deepseek' })).json().message).toMatch(/Paste the DeepSeek API key/)
    expect((await post({ preset: 'custom', baseUrl: 'https://llm.example.com/v1' })).json().message).toMatch(/name/)
    expect((await post({ preset: 'custom', label: 'X' })).json().message).toMatch(/address/)
    const dup = await post({ preset: 'mistral', apiKey: 'k' })
    expect(dup.statusCode).toBe(409)
    expect(dup.json().message).toMatch(/already added/)
    const { app: pm } = await setup({ role: 'pm', tenantId: 't-acme' })
    expect((await pm.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'mistral', apiKey: 'k' } })).statusCode).toBe(403)
  })

  it('the new engine’s id never takes one the company already sees', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [{ ...PLATFORM_OLLAMA, apiId: 'ai-mistral-eu', username: 'Platform Mistral' }] })
    const res = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'custom', label: 'Mistral EU', baseUrl: 'https://llm.example.com/v1', apiKey: 'k' } })
    expect(res.json().id).toBe('ai-mistral-eu-2')
  })
})

describe('DELETE /admin/ai-engines/:engine — remove an added engine', () => {
  it('removes the company’s own engine, audited', async () => {
    const { app, append, creds } = await setup({ tenantId: 't-acme', creds: [{ ...ACME_MISTRAL, id: 'cred-m' } as Row] })
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/ai-mistral-ai' })).statusCode).toBe(204)
    expect(creds).toHaveLength(0)
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ action: 'ai_engine_removed', entityId: 'ai-mistral-ai', details: expect.objectContaining({ tenantId: 't-acme' }) }))
  })

  it('not while it holds the default model; not the platform’s from a company — the old fallback no longer blocks it', async () => {
    const { app } = await setup({
      tenantId: 't-acme', creds: [ACME_MISTRAL, PLATFORM_OLLAMA],
      saved: { default: 'claude-sonnet-4-6', fallback: 'ai-mistral-ai::mistral-small-latest', perModuleOverrideEnabled: true },
    })
    // A fallback saved before there was failover does not hold an engine.
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/ai-mistral-ai' })).statusCode).toBe(204)
    // Claude holds the default: make another engine the default first.
    const def = await app.inject({ method: 'DELETE', url: '/admin/ai-engines/anthropic' })
    expect(def.statusCode).toBe(409)
    expect(def.json().message).toMatch(/default model\. Make another engine the default/)
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/ai-our-llama' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/mistral' })).statusCode).toBe(404)
  })
})

describe('Delete Claude, GPT or Gemini — and bring it back with Add engine', () => {
  const ACME_GPT: Row & { id: string } = { ...ACME_OPENAI, id: 'cred-acme-gpt' }
  const PLATFORM_GPT: Row & { id: string } = { apiId: 'openai', tenantId: null, apiKey: 'sk-PLATFORM-GPT-1111', updatedAt: new Date('2026-11-01T00:00:00Z'), id: 'cred-platform-gpt' }

  it('a company deletes GPT: off its list, its own key erased (never the platform’s), audited; Add engine brings it back', async () => {
    const { app, append, creds } = await setup({ tenantId: 't-acme', creds: [PLATFORM_GPT, ACME_GPT] })
    const before = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(before.engines.find((e: { id: string }) => e.id === 'openai')).toMatchObject({ removable: true })
    expect(before.deletedEngines).toEqual([])

    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/openai' })).statusCode).toBe(204)
    expect(creds.map(c => (c as { id?: string }).id)).toEqual(['cred-platform-gpt'])
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_engine_removed', entityId: 'openai',
      details: { engine: 'openai', label: 'OpenAI (GPT)', builtIn: true, keyErased: true, tenantId: 't-acme' },
    }))
    const after = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(after.engines.map((e: { id: string }) => e.id)).toEqual(['anthropic', 'gemini'])
    expect(after.deletedEngines).toEqual([{ id: 'openai', label: 'OpenAI (GPT)' }])
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/openai' })).statusCode).toBe(404)

    const back = await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'openai' } })
    expect(back.statusCode).toBe(201)
    expect(back.json()).toEqual({ id: 'openai', label: 'OpenAI (GPT)' })
    expect(append).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'ai_engine_added', details: expect.objectContaining({ engine: 'openai', builtIn: true, tenantId: 't-acme' }) }))
    const restored = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(restored.engines.map((e: { id: string }) => e.id)).toEqual(['anthropic', 'openai', 'gemini'])
    expect(restored.deletedEngines).toEqual([])
    // Back without a key of its own: the platform key is used again.
    expect(restored.engines[1].key).toMatchObject({ hasKey: true, source: 'platform' })
    // Already on the list: nothing to bring back.
    expect((await app.inject({ method: 'POST', url: '/admin/ai-engines', payload: { preset: 'openai' } })).statusCode).toBe(409)
  })

  it('another company’s deletion and the platform’s do not touch this company’s list', async () => {
    const { app } = await setup({ tenantId: null, creds: [PLATFORM_GPT] })
    expect((await app.inject({ method: 'DELETE', url: '/admin/ai-engines/gemini' })).statusCode).toBe(204)
    expect((await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json().deletedEngines).toEqual([{ id: 'gemini', label: 'Google (Gemini)' }])
    // The fake's audit log is per app, so check the query is scoped: a company sees only its own deletions.
    const { deletedBuiltInEngines } = await import('./ai-engines-routes.js')
    const prisma = { $queryRaw: vi.fn(async () => [{ engine: 'gemini', action: 'ai_engine_removed' }, { engine: 'openai', action: 'ai_engine_added' }, { engine: 'nope', action: 'ai_engine_removed' }]) }
    expect([...await deletedBuiltInEngines(prisma as never, 't-acme')]).toEqual(['gemini'])
    expect(prisma.$queryRaw.mock.calls[0]).toContain('t-acme')
    expect([...await deletedBuiltInEngines({ $queryRaw: async () => { throw new Error('boom') } } as never, null)]).toEqual([])
  })
})

describe('Test connection and models for an added engine', () => {
  it('tests with the engine’s saved key and its model (sent to that engine)', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [ACME_MISTRAL] })
    const res = (await app.inject({ method: 'POST', url: '/admin/ai-engines/ai-mistral-ai/test', payload: {} })).json()
    expect(res).toMatchObject({ provider: 'ai-mistral-ai', status: 'connected', model: 'ai-mistral-ai::mistral-large-latest', keyTested: 'saved' })
    expect(engine.sent).toEqual([{ provider: 'ai-mistral-ai', key: 'mistral-ACME-KEY-5678', model: 'ai-mistral-ai::mistral-large-latest' }])
  })

  it('a company engine whose name now points inside is refused before any call', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [{ ...ACME_MISTRAL, baseUrl: 'https://llm.inside.example/v1', notes: 'preset:custom' }] })
    const res = (await app.inject({ method: 'POST', url: '/admin/ai-engines/ai-mistral-ai/test', payload: { model: 'ai-mistral-ai::m' } })).json()
    expect(res).toMatchObject({ status: 'failed', message: expect.stringMatching(/public internet/) })
    expect(engine.sent).toEqual([])
  })

  it('a model of another engine, an engine the company can’t see, and a custom engine with no model yet are refused', async () => {
    const { app } = await setup({ tenantId: 't-acme', creds: [{ ...ACME_MISTRAL, notes: 'preset:custom' }, OTHER_CO_DEEPSEEK] })
    expect((await app.inject({ method: 'POST', url: '/admin/ai-engines/ai-mistral-ai/test', payload: { model: 'gpt-4.1' } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'POST', url: '/admin/ai-engines/ai-deepseek/test', payload: {} })).statusCode).toBe(404)
    const noModel = await app.inject({ method: 'POST', url: '/admin/ai-engines/ai-mistral-ai/test', payload: {} })
    expect(noModel.statusCode).toBe(400)
    expect(noModel.json().message).toMatch(/Add a model/)
  })

  it('lists the models the engine has for the key', async () => {
    engine.live = [{ id: 'ai-mistral-ai::mistral-large-latest', label: 'Mistral Large' }, { id: 'ai-mistral-ai::codestral-latest', label: 'codestral-latest' }]
    const { app } = await setup({ tenantId: 't-acme', creds: [ACME_MISTRAL] })
    expect((await app.inject({ method: 'GET', url: '/admin/ai-engines/ai-mistral-ai/models' })).json()).toEqual({ source: 'live', models: engine.live, message: null })
  })
})

describe('an old key’s test result and failed calls are not shown once the key is changed', () => {
  const engineOf = async (o: Parameters<typeof build>[0], id: string) =>
    ((await (await setup(o)).app.inject({ method: 'GET', url: '/admin/ai-engines' })).json().engines as Array<{ id: string; lastTest: unknown; lastFailedAt: string | null }>).find(e => e.id === id)!

  it('a failed test from before the key was saved is dropped; one after it is shown', async () => {
    const failed = { status: 'failed', model: 'gpt-4.1', latencyMs: null, message: '401 Incorrect API key' }
    // ACME_OPENAI's key was saved 2026-12-01 10:00.
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], tests: [{ provider: 'openai', details: failed, at: '2026-12-01T09:00:00Z' }] }, 'openai')).lastTest).toBeNull()
    await current?.close()
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], tests: [{ provider: 'openai', details: failed, at: '2026-12-01T11:00:00Z' }] }, 'openai')).lastTest).toMatchObject({ status: 'failed' })
  })

  it('"last AI call failed": not for a failure before the key changed, nor once a test has connected since', async () => {
    const before = { model: 'gpt-4.1', errorCode: 'provider_err', createdAt: new Date('2026-12-01T09:00:00Z') }
    const after = { ...before, createdAt: new Date('2026-12-01T12:00:00Z') }
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], records: [before] }, 'openai')).lastFailedAt).toBeNull()
    await current?.close()
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], records: [after] }, 'openai')).lastFailedAt).toBe('2026-12-01T12:00:00.000Z')
    await current?.close()
    const connected = { status: 'connected', model: 'gpt-4.1', latencyMs: 400, message: null }
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], records: [after], tests: [{ provider: 'openai', details: connected, at: '2026-12-01T13:00:00Z' }] }, 'openai')).lastFailedAt).toBeNull()
    await current?.close()
    // A later answer from the engine clears it too.
    expect((await engineOf({ tenantId: 't-acme', creds: [ACME_OPENAI], records: [after, { ...after, errorCode: null, createdAt: new Date('2026-12-01T14:00:00Z') }] }, 'openai')).lastFailedAt).toBeNull()
  })
})
