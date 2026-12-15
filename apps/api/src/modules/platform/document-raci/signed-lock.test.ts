// A signed document's RACI is view-only: assigning, removing (yourself included) and changing signature settings
// are refused with 409 document_signed, before anything is written.

import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentRaciRoutes } from './routes.js'

const AUTHOR: AuthenticatedUser = { id: 'u-author', email: 'a@x.ai', role: 'contributor', capabilities: ['can-author'], modules: ['A'], tenantId: 't' }

let app: FastifyInstance | null = null
afterEach(async () => { await app?.close(); app = null })

describe('RACI changes on a signed document', () => {
  it('refuses assigning, removing and changing signature settings', async () => {
    const write = vi.fn()
    app = Fastify()
    app.decorate('prisma', {
      document: { findUnique: vi.fn(async () => ({ id: 'doc-1', status: 'signed' })) },
      documentRaci: { create: write, update: write },
    } as never)
    app.decorate('audit', { append: write } as never)
    app.decorateRequest('user', null)
    app.addHook('onRequest', async (request) => { (request as unknown as { user: AuthenticatedUser }).user = AUTHOR })
    await app.register(documentRaciRoutes, { prefix: '/documents' })

    const calls = [
      { method: 'POST' as const, url: '/documents/doc-1/raci', payload: { userId: 'u-new', letter: 'C' } },
      { method: 'DELETE' as const, url: '/documents/doc-1/raci/raci-1' },
      { method: 'PATCH' as const, url: '/documents/doc-1/raci/raci-1/signature', payload: { signatureRequired: true, signatureMeaning: 'QC release' } },
    ]
    for (const call of calls) {
      const res = await app.inject(call)
      expect(res.statusCode, call.method).toBe(409)
      expect(res.json().error, call.method).toBe('document_signed')
    }
    expect(write).not.toHaveBeenCalled()
  })
})
