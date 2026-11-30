// The dev/demo account switcher (AUTH_BYPASS_EMAIL + X-Demo-Persona): acts as any active real user without a
// password, so every audit row it causes is marked viaAccountSwitcher, and a production server refuses to start
// with it unless the demo install opts in.

import Fastify from 'fastify'
import fastifyCookie from '@fastify/cookie'
import fp from 'fastify-plugin'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const appended = vi.hoisted(() => [] as Array<{ action: string; actorId: string; details: Record<string, unknown> }>)
vi.mock('../audit/postgres-repository.js', () => ({
  PostgresAuditRepository: class {
    append = async (e: { action: string; actorId: string; details: Record<string, unknown> }) => { appended.push(e); return { id: String(appended.length), rowHash: 'h' } }
    listForEntity = async () => []
    pageForEntity = async () => ({ items: [] })
    verifyChain = async () => ({ ok: true })
  },
}))

const { default: auditPlugin } = await import('../audit/plugin.js')
const { default: authPlugin } = await import('./plugin.js')
const { requireAuth } = await import('./rbac.js')

const USERS: Record<string, object> = {
  'u-real': { id: 'u-real', email: 'real@x.io', role: 'pm', additionalRoles: [], capabilities: [], modules: ['A'], status: 'active', tenantId: null },
  'u-gone': { id: 'u-gone', email: 'gone@x.io', role: 'pm', additionalRoles: [], capabilities: [], modules: ['A'], status: 'deprovisioned', tenantId: null },
}

async function build() {
  const app = Fastify()
  await app.register(fastifyCookie)
  app.decorate('secrets', { getSecret: async () => 'x'.repeat(40) } as never)
  app.decorate('env', { JWT_EXPIRY: '1h', SSO_PROVIDER: 'mock', NODE_ENV: 'test', EMAIL_FROM: 'n@x', CORS_ORIGIN: 'http://x', SESSION_COOKIE_DOMAIN: '' } as never)
  await app.register(fp(async (a) => {
    a.decorate('prisma', { user: {
      findUnique: vi.fn(async ({ where }: { where: { id?: string; email?: string } }) => (where.id ? USERS[where.id] : null) ?? null),
      updateMany: vi.fn(async () => ({ count: 1 })),
    } } as never)
  }, { name: 'prisma' }))
  await app.register(fp(async (a) => { a.decorate('platformMetrics', { auditEventsTotal: { inc: () => undefined } } as never) }, { name: 'platform-metrics' }))
  await app.register(auditPlugin)
  await app.register(authPlugin)
  app.post('/named', { preHandler: requireAuth() }, async (request) => {
    await app.audit.append({ timestamp: new Date().toISOString(), actorId: request.user!.id, action: 'thing.done', entityType: 'thing', entityId: 't1', details: { a: 1 }, ipAddress: null })
    return { id: request.user!.id }
  })
  app.post('/plain', { preHandler: requireAuth() }, async (request) => ({ id: request.user!.id }))
  await app.ready()
  return app
}

const saved: Record<string, string | undefined> = {}
beforeEach(() => {
  for (const k of ['AUTH_BYPASS_EMAIL', 'NODE_ENV', 'ALLOW_AUTH_BYPASS_IN_PRODUCTION']) saved[k] = process.env[k]
  appended.length = 0
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
})

describe('the account switcher', () => {
  it('acts as the chosen active user and marks every audit row it causes', async () => {
    process.env.AUTH_BYPASS_EMAIL = 'fallback@x.io'
    const app = await build()
    const named = await app.inject({ method: 'POST', url: '/named', headers: { 'x-demo-persona': 'u-real' } })
    expect(named.json()).toEqual({ id: 'u-real' })
    expect(appended).toEqual([expect.objectContaining({ action: 'thing.done', actorId: 'u-real', details: expect.objectContaining({ a: 1, viaAccountSwitcher: true }) })])

    appended.length = 0
    await app.inject({ method: 'POST', url: '/plain', headers: { 'x-demo-persona': 'u-real' } })
    expect(appended).toEqual([expect.objectContaining({ action: 'http.post', actorId: 'u-real', details: expect.objectContaining({ viaAccountSwitcher: true }) })])
    await app.close()
  })

  it('an inactive account is not switched to, and nothing is marked', async () => {
    process.env.AUTH_BYPASS_EMAIL = 'fallback@x.io'
    const app = await build()
    const res = await app.inject({ method: 'POST', url: '/plain', headers: { 'x-demo-persona': 'u-gone' } })
    expect(res.statusCode).toBe(401)                                                       // fallback user doesn't exist here
    expect(appended.some(e => e.details.viaAccountSwitcher)).toBe(false)
    await app.close()
  })

  it('without AUTH_BYPASS_EMAIL the header is ignored', async () => {
    delete process.env.AUTH_BYPASS_EMAIL
    const app = await build()
    expect((await app.inject({ method: 'POST', url: '/plain', headers: { 'x-demo-persona': 'u-real' } })).statusCode).toBe(401)
    await app.close()
  })

  it('a production server refuses to start with it, unless the demo install opts in', async () => {
    process.env.AUTH_BYPASS_EMAIL = 'fallback@x.io'
    process.env.NODE_ENV = 'production'
    delete process.env.ALLOW_AUTH_BYPASS_IN_PRODUCTION
    await expect(build()).rejects.toThrow(/AUTH_BYPASS_EMAIL is set on a production server/)
    process.env.ALLOW_AUTH_BYPASS_IN_PRODUCTION = 'true'
    const app = await build()
    await app.close()
  })
})
