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
vi.mock('./ai-providers.js', async (original) => ({
  ...(await original<object>()),
  llmClientFor: (provider: string, key: string) => ({
    send: async ({ model }: { model: string }) => {
      engine.sent.push({ provider, key, model })
      if (engine.fail) throw new Error(engine.fail)
      return { responseText: 'ok', inputTokens: 1, outputTokens: 1 }
    },
  }),
  listProviderModels: async () => {
    if (engine.liveError) throw new Error(engine.liveError)
    return engine.live ?? []
  },
}))
const { aiEnginesRoutes } = await import('./ai-engines-routes.js')

type Row = { apiId: string; tenantId: string | null; apiKey: string; updatedAt: Date }

async function build(opts: { role?: Role; tenantId?: string | null; creds?: Row[]; saved?: Record<string, unknown> | null; tests?: Array<{ provider: string; details: Record<string, unknown> }> } = {}) {
  const append = vi.fn(async () => ({}))
  const creds = opts.creds ?? []
  const app = Fastify()
  app.decorate('prisma', {
    // ai_engine_config_saved: (sql, action, tenantId); ai_connection_tested: (sql, action, provider, tenantId).
    $queryRaw: vi.fn(async (_sql: unknown, action: string, a: string | null) => {
      if (action === 'ai_engine_config_saved') return opts.saved && a === null ? [{ details: opts.saved }] : []
      const t = (opts.tests ?? []).find(x => x.provider === a)
      return t ? [{ timestamp: new Date('2026-12-02T05:00:00Z'), details: t.details }] : []
    }),
    externalApiCredential: {
      findFirst: vi.fn(async ({ where }: { where: { apiId: string; tenantId: string | null } }) =>
        creds.find(c => c.apiId === where.apiId && c.tenantId === where.tenantId) ?? null),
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
  return { app, append }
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

  it('with GPT as the default, drafting still names its Claude model', async () => {
    const { app } = await setup({ saved: { default: 'gpt-4.1', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-5-5' } } })
    const body = (await app.inject({ method: 'GET', url: '/admin/ai-engines' })).json()
    expect(body.engines.find((e: { id: string }) => e.id === 'openai').isDefault).toBe(true)
    expect(body.draftingModel).toBe('claude-sonnet-5-5')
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
