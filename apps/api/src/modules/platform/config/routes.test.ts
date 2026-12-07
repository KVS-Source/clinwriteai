// Admin config routes via inject() with a fake Prisma: /admin/test-connection
// (auth, no-key result, audit entry) and what /admin/config reports as "last tested".

import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser, Role } from '../../../auth/rbac.js'
import { adminConfigRoutes } from './routes.js'

async function build(opts: { role?: Role | null; lastTest?: { timestamp: Date; details: Record<string, unknown> } | null; saved?: Record<string, unknown> | null; anthropicKey?: string | null; tenantId?: string | null; deleted?: string[] } = {}) {
  const append = vi.fn(async () => ({}))
  const app = Fastify()
  app.decorate('prisma', {
    // The route asks for the latest audit event of one action: connection test vs saved engine settings.
    $queryRaw: vi.fn(async (_sql: unknown, action: string, tenantId?: string | null) =>
      action === 'ai_engine_config_saved' ? (opts.saved ? [{ details: opts.saved }] : [])
      // Built-in engines deleted with Admin Panel -> AI engine -> Delete.
      : action === 'ai_engine_added' ? (opts.deleted ?? []).map(engine => ({ engine, action: 'ai_engine_removed' }))
      // A recorded test belongs to one company (details.tenantId; none = the platform).
      : (opts.lastTest && ((opts.lastTest.details.tenantId as string | undefined) ?? null) === (tenantId ?? null) ? [opts.lastTest] : [])),
    tenant: { findUnique: vi.fn(async () => null) },
    user: { count: vi.fn(async () => 3) },
    subscription: { findFirst: vi.fn(async () => null) },
    // Admin-pasted Anthropic key lookup (resolveAnthropicKey) — DB is the
    // only source of truth for Module A paths. null = no row exists.
    externalApiCredential: {
      findFirst: vi.fn(async () => opts.anthropicKey === undefined || opts.anthropicKey === null ? null : { apiKey: opts.anthropicKey }),
    },
  } as never)
  app.decorate('audit', { append } as never)
  app.decorateRequest('user', null)
  const role = opts.role === undefined ? 'admin' : opts.role
  app.addHook('onRequest', async (r) => {
    if (role === null) return
    const user: AuthenticatedUser = { id: 'u1', email: 'a@b.c', role, modules: [], tenantId: opts.tenantId ?? null }
    Object.assign(r, { user })
  })
  await app.register(adminConfigRoutes)
  await app.ready()
  return { app, append }
}

let current: FastifyInstance | null = null
// Env-var fallback for ANTHROPIC_API_KEY retired 2026-12-07 — "configured"
// is now driven solely by the seeded externalApiCredential row (opts.anthropicKey).
// ANTHROPIC_MODEL_SONNET is still read by ai-engine-settings.ts for the
// default-model id (not a secret), so it's reset around each test.
const savedModel = process.env.ANTHROPIC_MODEL_SONNET
beforeEach(() => { delete process.env.ANTHROPIC_MODEL_SONNET })
afterEach(async () => {
  await current?.close(); current = null
  if (savedModel === undefined) delete process.env.ANTHROPIC_MODEL_SONNET
  else process.env.ANTHROPIC_MODEL_SONNET = savedModel
})
const setup = async (o: Parameters<typeof build>[0] = {}) => { const b = await build(o); current = b.app; return b }

describe('POST /admin/test-connection', () => {
  it('requires a signed-in admin', async () => {
    expect((await (await setup({ role: null })).app.inject({ method: 'POST', url: '/admin/test-connection' })).statusCode).toBe(401)
    await current?.close()
    expect((await (await setup({ role: 'author' })).app.inject({ method: 'POST', url: '/admin/test-connection' })).statusCode).toBe(403)
  })

  it('with no key configured: answers "not-configured" (not a fake success) and audits it', async () => {
    const { app, append } = await setup()
    const res = await app.inject({ method: 'POST', url: '/admin/test-connection' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ status: 'not-configured', model: 'claude-sonnet-4-6', latency: null })
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_connection_tested', entityType: 'ai_engine', actorId: 'u1',
      details: expect.objectContaining({ status: 'not-configured', latencyMs: null }),
    }))
  })

  it('tests the configured default model', async () => {
    process.env.ANTHROPIC_MODEL_SONNET = 'claude-sonnet-9'
    const { app } = await setup()
    expect((await app.inject({ method: 'POST', url: '/admin/test-connection' })).json().model).toBe('claude-sonnet-9')
  })

  it('reports a failure (e.g. SDK missing / bad key) and never echoes the key', async () => {
    const { app, append } = await setup({ anthropicKey: 'sk-ant-TOPSECRET' })
    const res = (await app.inject({ method: 'POST', url: '/admin/test-connection' })).json()
    expect(res.status).toBe('failed')
    expect(JSON.stringify(res)).not.toContain('TOPSECRET')
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ status: 'failed' }) }))
  })
})

describe('GET /admin/config — AI engine "last tested"', () => {
  it('has never been tested: no fake timestamp, status reflects whether a key exists', async () => {
    const none = (await (await setup()).app.inject({ method: 'GET', url: '/admin/config' })).json().aiEngine
    expect(none).toMatchObject({ lastTested: null, lastTestedLatencyMs: null, lastTestedStatus: 'not-configured' })
    await current?.close()
    const withKey = (await (await setup({ anthropicKey: 'k' })).app.inject({ method: 'GET', url: '/admin/config' })).json().aiEngine
    expect(withKey).toMatchObject({ lastTested: null, lastTestedStatus: 'never-tested' })
  })

  it('never shows another company’s test', async () => {
    const when = new Date('2026-10-16T09:30:00Z')
    const { app } = await setup({ tenantId: 't-acme', anthropicKey: 'k', lastTest: { timestamp: when, details: { status: 'connected', latencyMs: 412, tenantId: 't-other' } } })
    expect((await app.inject({ method: 'GET', url: '/admin/config' })).json().aiEngine)
      .toMatchObject({ lastTested: null, lastTestedLatencyMs: null, lastTestedStatus: 'never-tested' })
  })

  it('reports the last recorded test', async () => {
    const when = new Date('2026-10-16T09:30:00Z')
    const { app } = await setup({ lastTest: { timestamp: when, details: { status: 'connected', latencyMs: 412 } } })
    expect((await app.inject({ method: 'GET', url: '/admin/config' })).json().aiEngine)
      .toMatchObject({ lastTested: '2026-10-16T09:30:00.000Z', lastTestedLatencyMs: 412, lastTestedStatus: 'connected' })
  })
})


describe('PUT /admin/config/ai-engine', () => {
  const put = (app: FastifyInstance, payload: object) => app.inject({ method: 'PUT', url: '/admin/config/ai-engine', payload })
  const valid = { default: 'claude-opus-4-7', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: false }

  it('requires an admin', async () => {
    expect((await put((await setup({ role: null })).app, valid)).statusCode).toBe(401)
    await current?.close()
    expect((await put((await setup({ role: 'author' })).app, valid)).statusCode).toBe(403)
  })

  it('refuses a default or fallback model on a deleted engine', async () => {
    const { app, append } = await setup({ deleted: ['anthropic'] })
    const res = await put(app, valid)
    expect(res.statusCode).toBe(400)
    expect(res.json().message).toMatch(/Anthropic \(Claude\) was deleted\. Bring it back with Add engine first/)
    expect(append).not.toHaveBeenCalled()
  })

  it('saves the choice to the audit trail together with the value it replaced', async () => {
    const { app, append } = await setup({ saved: { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true } })
    const res = await put(app, valid)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ...valid, fallback: valid.default })
    expect(res.json().availableEngines.find((e: { status: string }) => e.status === 'active').id).toBe('claude-opus-4-7')
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ai_engine_config_saved', entityType: 'ai_engine', actorId: 'u1',
      details: {
        // No separate fallback model: it is stored as the default for older readers.
        ...valid, fallback: 'claude-opus-4-7', engineModels: { anthropic: 'claude-opus-4-7' },
        enabledModels: {},
        previous: { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-4-6' }, enabledModels: {} },
      },
    }))
  })

  it('saves a GPT default with each engine’s model, for the IT admin’s company', async () => {
    const { app, append } = await setup({ tenantId: 't-acme' })
    const body = { default: 'gpt-4.1', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-5-5', gemini: 'gemini-2.5-pro' } }
    const res = await put(app, body)
    expect(res.statusCode).toBe(200)
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({
        default: 'gpt-4.1', tenantId: 't-acme',
        engineModels: { anthropic: 'claude-sonnet-5-5', gemini: 'gemini-2.5-pro', openai: 'gpt-4.1' },
      }),
    }))
  })

  it('saves each engine’s enabled models, adding the default if it was left out', async () => {
    const { app, append } = await setup()
    const body = {
      default: 'claude-sonnet-5-5', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true,
      enabledModels: { anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5'], openai: ['gpt-4.1', 'gpt-5'] },
    }
    expect((await put(app, body)).statusCode).toBe(200)
    expect(append).toHaveBeenCalledWith(expect.objectContaining({
      details: expect.objectContaining({ enabledModels: { anthropic: ['claude-sonnet-5-5', 'claude-opus-5-5'], openai: ['gpt-4.1', 'gpt-5'] } }),
    }))
    expect((await put(app, { ...body, enabledModels: { openai: ['claude-opus-5-5'] } })).statusCode).toBe(400)
  })

  it('rejects unknown engines and a malformed body — saving nothing', async () => {
    const { app, append } = await setup()
    expect((await put(app, { ...valid, default: 'llama-3' })).statusCode).toBe(400)
    expect((await put(app, { ...valid, engineModels: { openai: 'claude-opus-4-7' } })).statusCode).toBe(400)
    expect((await put(app, { default: 'x' })).statusCode).toBe(400)
    expect(append).not.toHaveBeenCalled()
  })

  it('saves without a fallback model (the next engine with a key takes over); one sent by an older client is ignored', async () => {
    const { app, append } = await setup()
    expect((await put(app, { default: 'claude-opus-4-7', perModuleOverrideEnabled: true })).statusCode).toBe(200)
    expect((await put(app, { ...valid, fallback: valid.default })).statusCode).toBe(200)
    for (const [call] of append.mock.calls as unknown as Array<[{ details: { fallback: string } }]>) expect(call.details.fallback).toBe('claude-opus-4-7')
  })
})

describe('GET /admin/config reflects the saved AI engine', () => {
  it('shows the saved default / fallback / override, with exactly that engine active', async () => {
    const { app } = await setup({ saved: { default: 'claude-opus-4-7', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: false } })
    const ai = (await app.inject({ method: 'GET', url: '/admin/config' })).json().aiEngine
    expect(ai).toMatchObject({ default: 'claude-opus-4-7', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: false })
    expect(ai.availableEngines.filter((e: { status: string }) => e.status === 'active').map((e: { id: string }) => e.id)).toEqual(['claude-opus-4-7'])
  })

  it('"Test connection" tests the saved default engine', async () => {
    const { app } = await setup({ saved: { default: 'claude-opus-4-7', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true } })
    expect((await app.inject({ method: 'POST', url: '/admin/test-connection' })).json().model).toBe('claude-opus-4-7')
  })
})
