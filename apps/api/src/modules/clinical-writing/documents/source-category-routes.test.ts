// Source-document categories: who may add one, whose list it joins, and the checks on the name.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { sourceCategoryRoutes } from './source-category-routes.js'

type Row = { id: string; tenantId: string | null; createdBy: string | null; key: string; label: string }
type Match = { tenantId: string | null; createdBy?: null }

async function build(user: Partial<AuthenticatedUser> = {}) {
  const rows: Row[] = [
    { id: 'b', tenantId: null, createdBy: null, key: 'protocol', label: 'Protocol' },
    { id: 't2', tenantId: 't-2', createdBy: 'u9', key: 'theirs_1', label: 'Their own' },
  ]
  const append = vi.fn(async () => undefined)
  const app = Fastify()
  app.decorate('prisma', {
    sourceCategory: {
      findMany: vi.fn(async ({ where }: { where: Match | { OR: Match[] } }) => {
        const any = 'OR' in where ? where.OR : [where]
        return rows.filter(r => any.some(m => m.tenantId === r.tenantId && (m.createdBy === undefined || m.createdBy === r.createdBy)))
      }),
      create: vi.fn(async ({ data }: { data: Omit<Row, 'id'> }) => { const row = { id: `c${rows.length}`, ...data }; rows.push(row); return row }),
    },
  } as never)
  app.decorate('audit', { append } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { user: AuthenticatedUser }).user = { id: 'u1', email: 'a@b.c', role: 'pm', modules: ['A'], tenantId: 't-1', ...user }
  })
  await app.register(sourceCategoryRoutes, { prefix: '/source-categories' })
  await app.ready()
  const add = (label: unknown) => app.inject({ method: 'POST', url: '/source-categories', payload: { label } })
  const list = async () => (await app.inject({ method: 'GET', url: '/source-categories' })).json().items as Array<{ label: string; builtIn: boolean }>
  return { app, add, list, append, rows }
}

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A,B,C,D,E' })

describe('source categories', () => {
  it('a Project Manager adds one for their organisation, and it is audited', async () => {
    const t = await build()
    const res = await t.add('  Pharmacy   manual ')
    expect(res.statusCode).toBe(201)
    expect(res.json()).toMatchObject({ label: 'Pharmacy manual', builtIn: false, key: expect.stringMatching(/^pharmacy_manual_[0-9a-f]{6}$/) })
    expect(t.rows.at(-1)).toMatchObject({ tenantId: 't-1' })
    expect(await t.list()).toEqual([expect.objectContaining({ label: 'Protocol', builtIn: true }), expect.objectContaining({ label: 'Pharmacy manual', builtIn: false })])
    expect(t.append).toHaveBeenCalledWith(expect.objectContaining({ action: 'source_category_added', actorId: 'u1' }))
  })

  it('does not list another organisation\'s categories', async () => {
    const t = await build()
    expect((await t.list()).map(c => c.label)).toEqual(['Protocol'])
  })

  it.each(['contributor', 'auditor', 'tenant-admin'] as const)('refuses a %s', async (role) => {
    const t = await build({ role })
    expect((await t.add('Pharmacy manual')).statusCode).toBe(403)
    expect(t.append).not.toHaveBeenCalled()
  })

  it('a PM not linked to an organisation adds it for the unlinked accounts only', async () => {
    const t = await build({ tenantId: null })
    expect((await t.add('Pharmacy manual')).statusCode).toBe(201)
    expect(await t.list()).toEqual([expect.objectContaining({ label: 'Protocol', builtIn: true }), expect.objectContaining({ label: 'Pharmacy manual', builtIn: false })])
    // An organisation's account does not see it.
    const row = t.rows.at(-1)!
    const org = await build()
    org.rows.push(row)
    expect((await org.list()).map(c => c.label)).toEqual(['Protocol'])
  })

  it.each(['protocol', 'Other'])('refuses a name already taken: %s', async (name) => {
    const t = await build()
    expect((await t.add(name)).statusCode).toBe(409)
  })

  it.each(['', '   ', 'x'.repeat(81)])('refuses an empty or over-long name', async (name) => {
    const t = await build()
    expect((await t.add(name)).statusCode).toBe(400)
  })
})
