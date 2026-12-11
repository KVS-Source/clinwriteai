// Regression guard for the aiGateway plugin's instrumented wrapper.
//
// 2026-12-11: the wrapper re-exposes a curated subset of AiGatewayService
// methods to Fastify. `isConfiguredFor` was present on the service but
// omitted from the wrapper, so every GET /ai/status call hit
// "TypeError: app.aiGateway.isConfiguredFor is not a function" at
// routes.ts:35. A unit test on the service wouldn't have caught it —
// routes.ts calls through the wrapper, not the raw service.
//
// This test is minimal and surface-level on purpose: it asserts every
// method callers rely on is present as a function. Any future wrapper
// trim will fail here fast.

import Fastify from 'fastify'
import fp from 'fastify-plugin'
import { describe, expect, it, vi } from 'vitest'
import aiGatewayPlugin from './plugin.js'

async function buildApp(opts: { hasKey: boolean }) {
  const prisma = {
    externalApiCredential: {
      findFirst: vi.fn(async () => (opts.hasKey ? { apiKey: 'k', updatedAt: new Date() } : null)),
    },
  }
  const fakePrisma      = fp(async (app) => { app.decorate('prisma', prisma as never) },          { name: 'prisma' })
  const fakeMetrics     = fp(async (app) => { app.decorate('platformMetrics', { aiCallsTotal: { inc: vi.fn() }, aiCostUsdTotal: { inc: vi.fn() } } as never) }, { name: 'platform-metrics' })
  const fakeNotifications = fp(async (app) => { app.decorate('notifications', { send: vi.fn(async () => undefined) } as never) }, { name: 'notifications' })

  const app = Fastify()
  await app.register(fakePrisma)
  await app.register(fakeMetrics)
  await app.register(fakeNotifications)
  await app.register(aiGatewayPlugin)
  await app.ready()
  return app
}

describe('aiGateway plugin wrapper', () => {
  it('re-exposes every method callers rely on (isConfigured, isConfiguredFor, chat)', async () => {
    const app = await buildApp({ hasKey: false })
    expect(typeof app.aiGateway.isConfigured).toBe('function')
    expect(typeof app.aiGateway.isConfiguredFor).toBe('function')
    expect(typeof app.aiGateway.chat).toBe('function')
    await app.close()
  })

  it('isConfiguredFor delegates to the underlying service (returns boolean)', async () => {
    const app = await buildApp({ hasKey: true })
    const result = await app.aiGateway.isConfiguredFor('claude-sonnet-4-6', null)
    expect(typeof result).toBe('boolean')
    await app.close()
  })
})
