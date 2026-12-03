// Unified AI-prompt admin — one CRUD + draft/approve/retire surface
// for every module's AI-prompt catalogue (migration 126, 2026-12-04).
// Reads/writes the shared `ai_prompts` table.
//
// Mount prefix: /platform/ai-prompts (the legacy CW route at /ai-prompts
// stays mounted one release). The unified admin UI (follow-up) talks to
// this prefix for all five modules.
//
// Gates: reads open to authenticated users; writes PM-only. Writes gate
// on AI readiness because an un-reachable AI engine makes the prompt
// pointless — same posture as the per-module routes.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { resolveAiEngineSettings } from '../config/ai-engine-settings.js'
import { resolveAnthropicKey } from '../ai-gateway/resolve-anthropic-key.js'
import { extractSectionRulesWithClaude, buildStubSectionRules } from '../document-type-policy/ai-extract-section-rules.js'
import { AiPromptService, AiPromptServiceError, type ModuleKey } from './service.js'

const MODULE_KEY_RE = /^[A-E]$/

const AI_NOT_CONFIGURED = {
  error:     'ai_not_configured',
  message:   'Set up an AI engine (API key) before editing prompts — prompts never reach a model until AI is configured.',
  setupPath: '/admin',
} as const

const sectionRuleSchema = z.object({
  severity: z.enum(['must', 'should', 'nice']),
  text:     z.string().min(1).max(2_000),
})
const sectionRulesSchema = z.record(
  z.string().regex(/^[a-zA-Z0-9_.\-§]+$/),
  z.array(sectionRuleSchema),
)
const crossCuttingRulesSchema = z.array(sectionRuleSchema).max(30)

const createSchema = z.object({
  moduleKey:         z.string().regex(MODULE_KEY_RE),
  docType:           z.string().min(1).max(80),
  smePrompt:         z.string().min(1).max(100_000),
  sectionRules:      sectionRulesSchema.optional(),
  crossCuttingRules: crossCuttingRulesSchema.optional(),
})

const patchSchema = z.object({
  smePrompt:         z.string().min(1).max(100_000).optional(),
  sectionRules:      sectionRulesSchema.optional(),
  crossCuttingRules: crossCuttingRulesSchema.optional(),
})

const retireSchema = z.object({ reason: z.string().min(1).max(500) })

function shapeAiPrompt(row: {
  id: string; moduleKey: string; docType: string; version: number; status: string
  smePrompt: string; sectionRules: unknown; crossCuttingRules: unknown
  supersededBy: string | null; effectiveDate: Date | null
  retiredAt: Date | null; retireReason: string | null
  approvedBy: string | null; approvedAt: Date | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:                row.id,
    moduleKey:         row.moduleKey,
    docType:           row.docType,
    version:           row.version,
    status:            row.status,
    smePrompt:         row.smePrompt,
    sectionRules:      row.sectionRules,
    crossCuttingRules: row.crossCuttingRules,
    supersededBy:      row.supersededBy,
    effectiveDate:     row.effectiveDate?.toISOString() ?? null,
    retiredAt:         row.retiredAt?.toISOString() ?? null,
    retireReason:      row.retireReason,
    approvedBy:        row.approvedBy,
    approvedAt:        row.approvedAt?.toISOString() ?? null,
    createdBy:         row.createdBy,
    updatedBy:         row.updatedBy,
    createdAt:         row.createdAt.toISOString(),
    updatedAt:         row.updatedAt.toISOString(),
  }
}

function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
  if (!(err instanceof AiPromptServiceError)) return null
  switch (err.code) {
    case 'not_found':       return { code: 404, body: { error: 'not_found',       message: err.message } }
    case 'draft_exists':    return { code: 409, body: { error: 'draft_exists',    message: err.message } }
    case 'not_a_draft':     return { code: 409, body: { error: 'not_a_draft',     message: err.message } }
    case 'already_retired': return { code: 409, body: { error: 'already_retired', message: err.message } }
  }
}

export const unifiedAiPromptsRoutes: FastifyPluginAsync = async (app) => {
  const svc = new AiPromptService(app.prisma)
  const readGate  = requireAuth({})
  const writeGate = requireAuth({ roles: ['pm'] })

  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  // GET /platform/ai-prompts — list approved. ?moduleKey=X filter.
  app.get('/', { preHandler: readGate }, async (request) => {
    const q = request.query as { moduleKey?: string }
    const moduleKey = q.moduleKey && MODULE_KEY_RE.test(q.moduleKey) ? q.moduleKey as ModuleKey : undefined
    const rows = await svc.listAllApproved(moduleKey)
    return { prompts: rows.map(r => shapeAiPrompt(r as Parameters<typeof shapeAiPrompt>[0])) }
  })

  // GET /platform/ai-prompts/:moduleKey/:docType — current approved.
  app.get('/:moduleKey/:docType', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const row = await svc.getApproved(moduleKey as ModuleKey, docType)
    if (!row) return reply.code(404).send({ error: 'no_approved_prompt' })
    return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
  })

  // GET /platform/ai-prompts/:moduleKey/:docType/versions — full history.
  app.get('/:moduleKey/:docType/versions', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, docType } = request.params as { moduleKey: string; docType: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const rows = await svc.listVersions(moduleKey as ModuleKey, docType)
    return { versions: rows.map(r => shapeAiPrompt(r as Parameters<typeof shapeAiPrompt>[0])) }
  })

  // POST /platform/ai-prompts — create draft.
  app.post('/', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.createDraft({ ...parsed.data, moduleKey: parsed.data.moduleKey as ModuleKey }, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_prompt.draft_created',
        entityType: 'ai_prompt',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, promptChars: row.smePrompt.length },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // PATCH /platform/ai-prompts/:id — update a draft.
  app.patch('/:id', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.updateDraft(id, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_prompt.draft_updated',
        entityType: 'ai_prompt',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, changedKeys: Object.keys(parsed.data) },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /platform/ai-prompts/:id/approve — promote draft → approved.
  app.post('/:id/approve', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }
    try {
      const row = await svc.approve(id, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_prompt.approved',
        entityType: 'ai_prompt',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /platform/ai-prompts/:id/retire — mark retired.
  app.post('/:id/retire', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.retire(id, parsed.data.reason, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_prompt.retired',
        entityType: 'ai_prompt',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /platform/ai-prompts/:id/extract-section-rules — same AI inference
  // step the per-module routes exposed, keyed off the AiPrompt row's
  // smePrompt. Returns the parsed JSON for admin review; admin saves via
  // PATCH to persist. 422 when the row isn't a draft (approved rows are
  // immutable snapshots) or carries no SME text.
  app.post('/:id/extract-section-rules', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }
    const row = await svc.findById(id)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    if (row.status !== 'draft') {
      return reply.code(422).send({ error: 'not_a_draft', message: 'Only drafts can be re-extracted. Start a new draft first.' })
    }
    if (!row.smePrompt.trim()) {
      return reply.code(422).send({ error: 'empty_sme_prompt', message: 'Nothing to extract from — this prompt row has no SME text.' })
    }
    const engine = await resolveAiEngineSettings(app.prisma)
    const apiKey = await resolveAnthropicKey(app.prisma)
    const stubAllowed = process.env.AI_ALLOW_STUB === '1'
    let rules: Awaited<ReturnType<typeof extractSectionRulesWithClaude>>
    try {
      rules = apiKey
        ? await extractSectionRulesWithClaude({
            prisma:    app.prisma,
            docType:   row.docType,
            smePrompt: row.smePrompt,
            model:     engine.default,
            apiKey,
          })
        : stubAllowed
          ? buildStubSectionRules()
          : (() => { throw new Error('ai_not_configured') })()
    } catch (err) {
      app.log.warn({ err, id, moduleKey: row.moduleKey, docType: row.docType }, 'ai-prompt section-rules extract: Claude call failed')
      return reply.code(502).send({
        error:   'ai_call_failed',
        message: err instanceof Error ? err.message : 'AI extraction failed',
      })
    }
    const sectionCount      = Object.keys(rules.sectionRules).length
    const ruleCount         = Object.values(rules.sectionRules).reduce((n, arr) => n + arr.length, 0)
    const crossCuttingCount = rules.crossCuttingRules.length
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_prompt.section_rules_extracted',
      entityType: 'ai_prompt',
      entityId:   row.id,
      details:    {
        moduleKey: row.moduleKey, docType: row.docType, version: row.version,
        sectionCount, ruleCount, crossCuttingCount,
        engine: apiKey ? engine.default : 'stub',
      },
      ipAddress:  request.ip ?? null,
    })
    return {
      crossCuttingRules: rules.crossCuttingRules,
      sectionRules:      rules.sectionRules,
      crossCuttingCount, sectionCount, ruleCount,
    }
  })
}
