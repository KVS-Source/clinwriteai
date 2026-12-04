// Unified best-practice admin — one CRUD + draft/approve/retire surface
// for every module's BP-digest catalogue (migration 126, 2026-12-04).
// Reads/writes the shared `best_practices` table.
//
// Mount prefix: /platform/best-practices. The five per-module BP routes
// (/best-practice-records, /publication-best-practice-records, etc.)
// stay mounted one release.
//
// Gates: reads open to authenticated users; writes PM-only. Approve
// gates on AI readiness (the drafter needs it to be useful).

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { resolveAiEngineSettings } from '../config/ai-engine-settings.js'
import { BestPracticeService, BestPracticeServiceError, type ModuleKey } from './service.js'

const MODULE_KEY_RE = /^[A-E]$/

const AI_NOT_CONFIGURED = {
  error:     'ai_not_configured',
  message:   'Set up an AI engine (API key) before approving BP digests — the drafter needs AI to use them.',
  setupPath: '/admin',
} as const

const principleSchema = z.object({
  scope:    z.string().min(1).max(200),
  severity: z.enum(['must', 'should', 'nice']),
  text:     z.string().min(1).max(2_000),
})
const digestSchema = z.object({
  principles:     z.array(principleSchema).max(200),
  sourcePdfId:    z.string().optional(),
  distilledAt:    z.string().optional(),
  distilledModel: z.string().optional(),
}).strict()

const patchSchema = z.object({ digest: digestSchema.optional() })
const retireSchema = z.object({ reason: z.string().min(1).max(500) })

function shapeBp(row: {
  id: string; moduleKey: string; docType: string; version: number; status: string
  digest: unknown
  sourcePdfId: string | null; distilledAt: Date | null; distilledModel: string | null
  supersededBy: string | null; effectiveDate: Date | null
  retiredAt: Date | null; retireReason: string | null
  approvedBy: string | null; approvedAt: Date | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:             row.id,
    moduleKey:      row.moduleKey,
    docType:        row.docType,
    version:        row.version,
    status:         row.status,
    digest:         row.digest,
    sourcePdfId:    row.sourcePdfId,
    distilledAt:    row.distilledAt?.toISOString() ?? null,
    distilledModel: row.distilledModel,
    supersededBy:   row.supersededBy,
    effectiveDate:  row.effectiveDate?.toISOString() ?? null,
    retiredAt:      row.retiredAt?.toISOString() ?? null,
    retireReason:   row.retireReason,
    approvedBy:     row.approvedBy,
    approvedAt:     row.approvedAt?.toISOString() ?? null,
    createdBy:      row.createdBy,
    updatedBy:      row.updatedBy,
    createdAt:      row.createdAt.toISOString(),
    updatedAt:      row.updatedAt.toISOString(),
  }
}

function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
  if (!(err instanceof BestPracticeServiceError)) return null
  switch (err.code) {
    case 'not_found':       return { code: 404, body: { error: 'not_found',       message: err.message } }
    case 'not_a_draft':     return { code: 409, body: { error: 'not_a_draft',     message: err.message } }
    case 'already_retired': return { code: 409, body: { error: 'already_retired', message: err.message } }
  }
}

export const unifiedBestPracticesRoutes: FastifyPluginAsync = async (app) => {
  const svc = new BestPracticeService(app.prisma)
  const readGate  = requireAuth({})
  const writeGate = requireAuth({ roles: ['pm'] })

  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  app.get('/', { preHandler: readGate }, async (request) => {
    const q = request.query as { moduleKey?: string }
    const moduleKey = q.moduleKey && MODULE_KEY_RE.test(q.moduleKey) ? q.moduleKey as ModuleKey : undefined
    const rows = await svc.listAllApproved(moduleKey)
    return { records: rows.map(r => shapeBp(r as Parameters<typeof shapeBp>[0])) }
  })

  app.get('/:moduleKey/:docType', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const row = await svc.getApproved(moduleKey as ModuleKey, docType)
    if (!row) return reply.code(404).send({ error: 'no_approved_record' })
    return shapeBp(row as Parameters<typeof shapeBp>[0])
  })

  app.get('/:moduleKey/:docType/versions', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const rows = await svc.listVersions(moduleKey as ModuleKey, docType)
    return { versions: rows.map(r => shapeBp(r as Parameters<typeof shapeBp>[0])) }
  })

  app.patch('/:id', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.updateDraft(id, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'best_practice.draft_updated',
        entityType: 'best_practice',
        entityId:   row.id,
        details:    {
          moduleKey: row.moduleKey, docType: row.docType, version: row.version,
          principleCount: parsed.data.digest?.principles?.length ?? null,
        },
        ipAddress:  request.ip ?? null,
      })
      return shapeBp(row as Parameters<typeof shapeBp>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  app.post('/:id/approve', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }
    try {
      const row = await svc.approve(id, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'best_practice.approved',
        entityType: 'best_practice',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version },
        ipAddress:  request.ip ?? null,
      })
      return shapeBp(row as Parameters<typeof shapeBp>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  app.post('/:id/retire', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.retire(id, parsed.data.reason, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'best_practice.retired',
        entityType: 'best_practice',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapeBp(row as Parameters<typeof shapeBp>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })
}
