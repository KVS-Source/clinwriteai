// Source-document categories: the "Category" list on Upload source document.
//
//   GET  /source-categories    built-ins + the caller's organisation's own
//   POST /source-categories    a Project Manager adds one, for the whole organisation
//
// Categories are only added: files and templates refer to them by key.

import { randomUUID } from 'node:crypto'
import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { listSourceCategories, SOURCE_CATEGORY_LABEL } from './source-categories.js'

const createSchema = z.object({
  // One line, single spaces: the name also goes into the AI classifier's category list.
  label: z.string().transform(v => v.replace(/\s+/g, ' ').trim()).pipe(z.string().min(1).max(80)),
})

const duplicate = (label: string) => ({ error: 'category_exists', message: `“${label}” is already in the list.` })

/** A readable, unique key; the random tail also covers names with no latin letters. */
function categoryKey(label: string): string {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40)
  return `${slug || 'category'}_${randomUUID().slice(0, 6)}`
}

export const sourceCategoryRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: requireAuth({ modules: ['A'] }) }, async (request) => ({
    items: await listSourceCategories(app.prisma, request.user!.tenantId),
  }))

  app.post('/', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const { label } = parsed.data
    const tenantId = request.user!.tenantId
    const existing = await listSourceCategories(app.prisma, tenantId)
    const taken = [...existing.map(c => c.label), SOURCE_CATEGORY_LABEL.other]
    if (taken.some(l => l.toLowerCase() === label.toLowerCase())) return reply.code(409).send(duplicate(label))

    let row
    try {
      row = await app.prisma.sourceCategory.create({ data: { tenantId, key: categoryKey(label), label, createdBy: request.user!.id } })
    } catch (err) {
      // Added by someone else between the check and the insert.
      if ((err as { code?: string }).code === 'P2002') return reply.code(409).send(duplicate(label))
      throw err
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'source_category_added',
      entityType: 'source_category',
      entityId: row.id,
      details: { tenantId, key: row.key, label: row.label },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send({ key: row.key, label: row.label, builtIn: false })
  })
}
