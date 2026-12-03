// Unified policies admin — one CRUD surface for every module's policy
// catalogue (migration 126, 2026-12-04). Reads/writes the shared
// `policies` table. The five legacy per-module policy route plugins
// (/document-type-policies, /publication-type-policies, etc.) stay
// mounted during the one-release deprecation window — this plugin is
// the canonical replacement the unified admin UI (C4) talks to.
//
// Gates: reads open to authenticated users (every module's wizard still
// reads policies); writes PM-only, same content-admin gate the per-
// module routes used.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { policyRequirementsSchema, requirementsOf } from '../policy-requirements.js'
import { PolicyService, PolicyServiceError, type ModuleKey } from './service.js'

// ---- validation shapes --------------------------------------------------

const MODULE_KEY_RE = /^[A-E]$/
const moduleKeySchema = z.string().regex(MODULE_KEY_RE, "moduleKey must be one of 'A'|'B'|'C'|'D'|'E'")

const sectionRuleSchema = z.object({
  severity: z.enum(['must', 'should', 'nice']),
  text:     z.string().min(1).max(2_000),
})
const sectionRulesSchema = z.record(
  z.string().regex(/^[a-zA-Z0-9_.\-§]+$/),
  z.array(sectionRuleSchema),
)

const MAX_MODULE_SPECIFIC_BYTES = 500_000
const moduleSpecificSchema = z.record(z.string(), z.unknown()).refine(
  v => JSON.stringify(v).length <= MAX_MODULE_SPECIFIC_BYTES,
  { message: `moduleSpecific must be at most ${MAX_MODULE_SPECIFIC_BYTES} bytes of JSON` },
)

const createSchema = z.object({
  moduleKey:           moduleKeySchema,
  docType:             z.string().min(1).max(80),
  smePrompt:           z.string().min(1).max(100_000),
  bestPracticeDigest:  z.unknown().optional(),
  sectionRules:        sectionRulesSchema.optional(),
  templateId:          z.string().nullable().optional(),
  checklistTemplateId: z.string().nullable().optional(),
  requirements:        policyRequirementsSchema.optional(),
  moduleSpecific:      moduleSpecificSchema.optional(),
})

const patchSchema = z.object({
  smePrompt:           z.string().min(1).max(100_000).optional(),
  bestPracticeDigest:  z.unknown().optional(),
  sectionRules:        sectionRulesSchema.optional(),
  templateId:          z.string().nullable().optional(),
  checklistTemplateId: z.string().nullable().optional(),
  requirements:        policyRequirementsSchema.optional(),
  moduleSpecific:      moduleSpecificSchema.optional(),
})

const bumpSchema = patchSchema.extend({
  smePrompt:    z.string().min(1).max(100_000),
  changeReason: z.string().min(1).max(500),
})

const retireSchema = z.object({ reason: z.string().min(1).max(500) })

// ---- shape helper --------------------------------------------------------

function shapePolicy(row: {
  id: string; moduleKey: string; docType: string; version: number; isCurrent: boolean
  templateId: string | null; checklistTemplateId: string | null
  smePrompt: string; bestPracticeDigest: unknown; sectionRules: unknown
  requirements: unknown; moduleSpecific: unknown
  effectiveDate: Date
  retiredAt: Date | null; retiredBy: string | null; retireReason: string | null
  supersededBy: string | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:                  row.id,
    moduleKey:           row.moduleKey,
    docType:             row.docType,
    version:             row.version,
    isCurrent:           row.isCurrent,
    templateId:          row.templateId,
    checklistTemplateId: row.checklistTemplateId,
    smePrompt:           row.smePrompt,
    bestPracticeDigest:  row.bestPracticeDigest,
    sectionRules:        row.sectionRules,
    requirements:        requirementsOf(row),
    moduleSpecific:      row.moduleSpecific ?? {},
    effectiveDate:       row.effectiveDate.toISOString(),
    retiredAt:           row.retiredAt?.toISOString() ?? null,
    retiredBy:           row.retiredBy,
    retireReason:        row.retireReason,
    supersededBy:        row.supersededBy,
    createdBy:           row.createdBy,
    updatedBy:           row.updatedBy,
    createdAt:           row.createdAt.toISOString(),
    updatedAt:           row.updatedAt.toISOString(),
  }
}

function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
  if (!(err instanceof PolicyServiceError)) return null
  switch (err.code) {
    case 'not_found':         return { code: 404, body: { error: 'not_found',         message: err.message } }
    case 'duplicate':         return { code: 409, body: { error: 'duplicate',         message: err.message } }
    case 'no_current_policy': return { code: 404, body: { error: 'no_current_policy', message: err.message } }
  }
}

// ---- plugin --------------------------------------------------------------

export const unifiedPoliciesRoutes: FastifyPluginAsync = async (app) => {
  const svc = new PolicyService(app.prisma)
  const readGate  = requireAuth({})
  const writeGate = requireAuth({ roles: ['pm'] })

  // GET /policies — list with ?moduleKey + ?docType + ?includeRetired filters.
  app.get('/', { preHandler: readGate }, async (request) => {
    const q = request.query as { moduleKey?: string; docType?: string; includeRetired?: string }
    const moduleKey = q.moduleKey && MODULE_KEY_RE.test(q.moduleKey) ? q.moduleKey as ModuleKey : undefined
    const rows = q.includeRetired === '1'
      ? await app.prisma.policy.findMany({
          where:   { ...(moduleKey ? { moduleKey } : {}), ...(q.docType ? { docType: q.docType } : {}) },
          orderBy: [{ moduleKey: 'asc' }, { docType: 'asc' }, { version: 'desc' }],
        })
      : q.docType
        ? await app.prisma.policy.findMany({
            where: { ...(moduleKey ? { moduleKey } : {}), docType: q.docType, isCurrent: true, retiredAt: null },
          })
        : await svc.listAllCurrent(moduleKey)
    return { policies: rows.map(r => shapePolicy(r as Parameters<typeof shapePolicy>[0])) }
  })

  // GET /policies/:id — single by id.
  app.get('/:id', { preHandler: readGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await svc.getById(id)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapePolicy(row as Parameters<typeof shapePolicy>[0])
  })

  // GET /policies/:moduleKey/:docType — convenience shorthand for current.
  app.get('/:moduleKey/:docType', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const row = await svc.getCurrent(moduleKey as ModuleKey, docType)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapePolicy(row as Parameters<typeof shapePolicy>[0])
  })

  // GET /policies/:moduleKey/:docType/versions — history.
  app.get('/:moduleKey/:docType/versions', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const rows = await svc.listVersions(moduleKey as ModuleKey, docType)
    return { versions: rows.map(r => shapePolicy(r as Parameters<typeof shapePolicy>[0])) }
  })

  // POST /policies — create first version.
  app.post('/', { preHandler: writeGate }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.create({ ...parsed.data, moduleKey: parsed.data.moduleKey as ModuleKey }, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'policy.created',
        entityType: 'policy',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapePolicy(row as Parameters<typeof shapePolicy>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // PATCH /policies/:moduleKey/:docType — in-place edit of the current version.
  app.patch('/:moduleKey/:docType', { preHandler: writeGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.update(moduleKey as ModuleKey, docType, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'policy.updated',
        entityType: 'policy',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, changedKeys: Object.keys(parsed.data) },
        ipAddress:  request.ip ?? null,
      })
      return shapePolicy(row as Parameters<typeof shapePolicy>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /policies/:moduleKey/:docType/bump — new version.
  app.post('/:moduleKey/:docType/bump', { preHandler: writeGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const parsed = bumpSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.bumpVersion(moduleKey as ModuleKey, docType, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'policy.bumped',
        entityType: 'policy',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, newVersion: row.version, changeReason: parsed.data.changeReason },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapePolicy(row as Parameters<typeof shapePolicy>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /policies/:moduleKey/:docType/retire — soft retire current.
  app.post('/:moduleKey/:docType/retire', { preHandler: writeGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.retire(moduleKey as ModuleKey, docType, parsed.data.reason, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'policy.retired',
        entityType: 'policy',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapePolicy(row as Parameters<typeof shapePolicy>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })
}
