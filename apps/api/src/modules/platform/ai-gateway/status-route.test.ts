// GET /ai/status tells the editor whether to offer its AI prompt. It answers for the user's company: the engine the
// company uses and whether that engine has a key (the company's own, else the platform's). An engine made the
// default before its key was set is "not configured", not a prompt that then fails.

import Fastify from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { AiGatewayService } from './service.js'
import { aiGatewayRoutes } from './routes.js'

afterEach(() => vi.unstubAllEnvs())

async function build(opts: { saved: Record<string, unknown> | null; keys: Array<{ apiId: string; tenantId: string | null }>; tenantId: string | null }) {
  ;['OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'AI_ALLOW_STUB'].forEach(k => vi.stubEnv(k, ''))
  const prisma = {
    $queryRaw: vi.fn(async () => (opts.saved ? [{ details: opts.saved }] : [])),
    externalApiCredential: {
      findFirst: vi.fn(async ({ where }: { where: { apiId: string; tenantId: string | null } }) =>
        opts.keys.some(k => k.apiId === where.apiId && k.tenantId === where.tenantId) ? { apiKey: 'k', updatedAt: new Date() } : null),
    },
  }
  const app = Fastify()
  app.decorate('prisma', prisma as never)
  app.decorate('aiGateway', new AiGatewayService(prisma as never))
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (r) => {
    const user: AuthenticatedUser = { id: 'u1', email: 'w@x', role: 'author', modules: ['A'], tenantId: opts.tenantId }
    Object.assign(r, { user })
  })
  await app.register(aiGatewayRoutes, { prefix: '/ai' })
  await app.ready()
  return app
}

const GPT_DEFAULT = { default: 'gpt-4.1', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true }

describe('GET /ai/status', () => {
  it('GPT is the default but has no key: Claude, which has one, takes over — configured', async () => {
    const app = await build({ saved: GPT_DEFAULT, keys: [{ apiId: 'anthropic', tenantId: null }], tenantId: 't-acme' })
    expect((await app.inject({ method: 'GET', url: '/ai/status' })).json()).toEqual({ configured: true })
    await app.close()
  })

  it('GPT is the default and no engine has a key: not configured', async () => {
    const app = await build({ saved: GPT_DEFAULT, keys: [], tenantId: 't-acme' })
    expect((await app.inject({ method: 'GET', url: '/ai/status' })).json()).toEqual({ configured: false })
    await app.close()
  })

  it('the company\'s own GPT key, or the platform\'s, makes it configured', async () => {
    let app = await build({ saved: GPT_DEFAULT, keys: [{ apiId: 'openai', tenantId: 't-acme' }], tenantId: 't-acme' })
    expect((await app.inject({ method: 'GET', url: '/ai/status' })).json()).toEqual({ configured: true })
    await app.close()
    app = await build({ saved: GPT_DEFAULT, keys: [{ apiId: 'openai', tenantId: null }], tenantId: 't-acme' })
    expect((await app.inject({ method: 'GET', url: '/ai/status' })).json()).toEqual({ configured: true })
    await app.close()
  })

  it('another company\'s key does not count', async () => {
    const app = await build({ saved: GPT_DEFAULT, keys: [{ apiId: 'openai', tenantId: 't-other' }], tenantId: 't-acme' })
    expect((await app.inject({ method: 'GET', url: '/ai/status' })).json()).toEqual({ configured: false })
    await app.close()
  })
})
