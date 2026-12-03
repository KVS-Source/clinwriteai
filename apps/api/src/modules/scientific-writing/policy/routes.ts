// /publication-type-policies + /publication-ai-prompts +
// /publication-best-practice-records admin routes — Module B analogue of
// Module A's three policy-admin route plugins.
//
// Reads: any authenticated user. Writes: PM-only (content-admin pattern).
// AI readiness gated on bump + extract-section-rules + prompt writes.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { resolveAiEngineSettings } from '../../platform/config/ai-engine-settings.js'
import { resolveAnthropicKey } from '../../platform/ai-gateway/resolve-anthropic-key.js'
import { buildStubSectionRules, extractSectionRulesWithClaude } from '../../platform/document-type-policy/ai-extract-section-rules.js'
import { PublicationAiPromptService, PublicationAiPromptServiceError } from './ai-prompt-service.js'
import { PublicationBestPracticeService, PublicationBpServiceError } from './best-practice-service.js'
import { PublicationTypePolicyService, PublicationTypePolicyServiceError } from './type-policy-service.js'
import { policyRequirementsSchema, requirementsOf } from '../../platform/policy-requirements.js'

const readGate  = requireAuth({ modules: ['B'] })
const writeGate = requireAuth({ modules: ['B'], roles: ['pm'] })

const AI_NOT_CONFIGURED = {
  error:     'ai_not_configured',
  message:   'Set up an AI engine (API key) before editing publication prompts — prompts never reach a model until AI is configured.',
  setupPath: '/admin',
} as const

// -------- shared Zod shapes ----------------------------------------------
const sectionRuleSchema = z.object({
  severity: z.enum(['must', 'should', 'nice']),
  text:     z.string().min(1).max(2_000),
})
const sectionRulesSchema = z.record(
  z.string().regex(/^[a-zA-Z0-9_.\-§]+$/),
  z.array(sectionRuleSchema),
)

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
})

const retireSchema = z.object({ reason: z.string().min(1).max(500) })

// -------- shape helpers --------------------------------------------------
function shapeAiPrompt(row: {
  id: string; docType: string; version: number; status: string
  smePrompt: string; sectionRules: unknown
  supersededBy: string | null; effectiveDate: Date | null
  retiredAt: Date | null; retireReason: string | null
  approvedBy: string | null; approvedAt: Date | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:            row.id,
    docType:       row.docType,
    version:       row.version,
    status:        row.status,
    smePrompt:     row.smePrompt,
    sectionRules:  row.sectionRules,
    supersededBy:  row.supersededBy,
    effectiveDate: row.effectiveDate?.toISOString() ?? null,
    retiredAt:     row.retiredAt?.toISOString() ?? null,
    retireReason:  row.retireReason,
    approvedBy:    row.approvedBy,
    approvedAt:    row.approvedAt?.toISOString() ?? null,
    createdBy:     row.createdBy,
    updatedBy:     row.updatedBy,
    createdAt:     row.createdAt.toISOString(),
    updatedAt:     row.updatedAt.toISOString(),
  }
}

function shapeBp(row: {
  id: string; docType: string; version: number; status: string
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

function shapePolicy(row: {
  id: string; docType: string; version: number; isCurrent: boolean
  templateId: string | null; checklistTemplateId: string | null; guidelineKey: string | null
  // Parity fields (migration 122) — optional in the row type so downstream
  // mocks (tests, legacy rows) can omit them and the shape still renders.
  guidelineKeys?: string[]
  buildPlan?: unknown; buildPlanSource?: unknown
  referenceStyle?: string | null
  costEstimateEnabled?: boolean; costLimitEnabled?: boolean
  smePrompt: string; bestPracticeDigest: unknown; sectionRules: unknown
  requirements: unknown
  effectiveDate: Date; retiredAt: Date | null; retiredBy: string | null
  retireReason: string | null; supersededBy: string | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:                  row.id,
    docType:             row.docType,
    version:             row.version,
    isCurrent:           row.isCurrent,
    templateId:          row.templateId,
    checklistTemplateId: row.checklistTemplateId,
    guidelineKey:        row.guidelineKey,
    guidelineKeys:       row.guidelineKeys ?? [],
    smePrompt:           row.smePrompt,
    bestPracticeDigest:  row.bestPracticeDigest,
    sectionRules:        row.sectionRules,
    requirements:        requirementsOf(row),
    // Read-only here: set by importing a signed policy package.
    buildPlan:           row.buildPlan       ?? null,
    buildPlanSource:     row.buildPlanSource ?? null,
    referenceStyle:      row.referenceStyle  ?? 'numbered',
    costEstimateEnabled: row.costEstimateEnabled ?? false,
    costLimitEnabled:    row.costLimitEnabled    ?? false,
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

// -------- Publication TypePolicy routes ----------------------------------
export const publicationTypePolicyRoutes: FastifyPluginAsync = async (app) => {
  const svc = new PublicationTypePolicyService(app.prisma)

  // Admin AI-touching writes (bump, extract-section-rules) refuse early
  // when the platform has no AI configured — mirrors Module A's
  // /document-type-policies gate so the UI can render a dedicated banner.
  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  // Migration 122 — structural parity with DocumentTypePolicy.
  const parityFieldsSchema = {
    guidelineKeys:       z.array(z.string().min(1).max(80)).optional(),
    buildPlan:           z.unknown().nullable().optional(),
    buildPlanSource:     z.unknown().nullable().optional(),
    referenceStyle:      z.enum(['numbered', 'author_year']).optional(),
    costEstimateEnabled: z.boolean().optional(),
    costLimitEnabled:    z.boolean().optional(),
  }

  const createSchema = z.object({
    docType:             z.string().min(1).max(80),
    smePrompt:           z.string().min(1).max(100_000),
    bestPracticeDigest:  z.unknown().optional(),
    sectionRules:        sectionRulesSchema.optional(),
    templateId:          z.string().nullable().optional(),
    checklistTemplateId: z.string().nullable().optional(),
    guidelineKey:        z.string().nullable().optional(),
    requirements:        policyRequirementsSchema.optional(),
    ...parityFieldsSchema,
  })

  const patchSchema = z.object({
    smePrompt:           z.string().min(1).max(100_000).optional(),
    bestPracticeDigest:  z.unknown().optional(),
    sectionRules:        sectionRulesSchema.optional(),
    templateId:          z.string().nullable().optional(),
    checklistTemplateId: z.string().nullable().optional(),
    guidelineKey:        z.string().nullable().optional(),
    requirements:        policyRequirementsSchema.optional(),
    ...parityFieldsSchema,
  })

  // Bump re-posts the whole policy body (smePrompt required) + a change
  // reason captured in the audit chain. Mirror of Module A's
  // bumpVersionSchema — a new version is a conscious re-author, not a
  // single-field edit (that's what PATCH is for, when the version is unused).
  const bumpSchema = z.object({
    smePrompt:           z.string().min(1).max(100_000),
    changeReason:        z.string().min(1).max(500),
    bestPracticeDigest:  z.unknown().optional(),
    sectionRules:        sectionRulesSchema.optional(),
    templateId:          z.string().nullable().optional(),
    checklistTemplateId: z.string().nullable().optional(),
    guidelineKey:        z.string().nullable().optional(),
    requirements:        policyRequirementsSchema.optional(),
    ...parityFieldsSchema,
  })

  function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
    if (!(err instanceof PublicationTypePolicyServiceError)) return null
    switch (err.code) {
      case 'not_found': return { code: 404, body: { error: 'not_found', message: err.message } }
      case 'duplicate': return { code: 409, body: { error: 'duplicate', message: err.message } }
    }
  }

  app.get('/', { preHandler: readGate }, async () => {
    const rows = await svc.listAll()
    return { policies: rows.map(r => shapePolicy(r as Parameters<typeof shapePolicy>[0])) }
  })

  app.get('/:docType', { preHandler: readGate }, async (request, reply) => {
    const { docType } = request.params as { docType: string }
    const row = await svc.getCurrent(docType.replace(/-/g, '_'))
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapePolicy(row as Parameters<typeof shapePolicy>[0])
  })

  // GET /publication-type-policies/:docType/versions — full history
  app.get('/:docType/versions', { preHandler: readGate }, async (request) => {
    const { docType } = request.params as { docType: string }
    const rows = await svc.listVersions(docType)
    return { versions: rows.map(r => shapePolicy(r as Parameters<typeof shapePolicy>[0])) }
  })

  // GET /publication-type-policies/:docType/versions/:version — specific pin
  app.get('/:docType/versions/:version', { preHandler: readGate }, async (request, reply) => {
    const { docType, version } = request.params as { docType: string; version: string }
    const v = Number(version)
    if (!Number.isInteger(v) || v < 1) {
      return reply.code(400).send({ error: 'validation', message: 'version must be a positive integer' })
    }
    const row = await svc.getByVersion(docType, v)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapePolicy(row as Parameters<typeof shapePolicy>[0])
  })

  app.post('/', { preHandler: writeGate }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.create(parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_type_policy.created',
        entityType: 'publication_type_policy',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapePolicy(row as Parameters<typeof shapePolicy>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  app.patch('/:docType', { preHandler: writeGate }, async (request, reply) => {
    const { docType } = request.params as { docType: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.update(docType, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_type_policy.updated',
        entityType: 'publication_type_policy',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, changedKeys: Object.keys(parsed.data) },
        ipAddress:  request.ip ?? null,
      })
      return shapePolicy(row as Parameters<typeof shapePolicy>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /publication-type-policies/:docType/bump — new version
  app.post('/:docType/bump', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { docType } = request.params as { docType: string }
    const parsed = bumpSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.bumpVersion(docType, parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_type_policy.bumped',
        entityType: 'publication_type_policy',
        entityId:   row.id,
        details:    { docType: row.docType, newVersion: row.version, changeReason: parsed.data.changeReason },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapePolicy(row as Parameters<typeof shapePolicy>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /publication-type-policies/:docType/extract-section-rules —
  // run the SME prompt through Claude and get back a sectionRules JSON
  // object. Does NOT write to the policy — returns the extracted shape
  // so the admin reviews, edits, then clicks Save. Mirror of Module A's
  // /document-type-policies/:docType/extract-section-rules.
  app.post('/:docType/extract-section-rules', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { docType } = request.params as { docType: string }

    const policy = await svc.getCurrent(docType.replace(/-/g, '_'))
    if (!policy) return reply.code(404).send({ error: 'no_current_policy' })
    if (!policy.smePrompt.trim()) {
      return reply.code(422).send({
        error:   'empty_sme_prompt',
        message: 'Nothing to extract from — this policy has no SME prompt yet. Save a prompt first, then try again.',
      })
    }

    const engine = await resolveAiEngineSettings(app.prisma)
    const apiKey = await resolveAnthropicKey(app.prisma)
    const stubAllowed = process.env.AI_ALLOW_STUB === '1'

    let rules: Awaited<ReturnType<typeof extractSectionRulesWithClaude>>
    try {
      rules = apiKey
        ? await extractSectionRulesWithClaude({
            prisma:    app.prisma,
            docType:   policy.docType,
            smePrompt: policy.smePrompt,
            model:     engine.default,
            apiKey,
          })
        : stubAllowed
          ? buildStubSectionRules()
          : (() => { throw new Error('ai_not_configured') })()
    } catch (err) {
      app.log.warn({ err, docType }, 'publication section-rules extract: Claude call failed')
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
      action:     'publication_type_policy.section_rules_extracted',
      entityType: 'publication_type_policy',
      entityId:   policy.id,
      details:    {
        docType, version: policy.version, sectionCount, ruleCount, crossCuttingCount,
        extractionEngine: apiKey ? engine.default : 'stub',
      },
      ipAddress:  request.ip ?? null,
    })

    return {
      crossCuttingRules: rules.crossCuttingRules,
      sectionRules:      rules.sectionRules,
      crossCuttingCount, sectionCount, ruleCount,
    }
  })

  app.post('/:docType/retire', { preHandler: writeGate }, async (request, reply) => {
    const { docType } = request.params as { docType: string }
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.retire(docType, parsed.data.reason, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_type_policy.retired',
        entityType: 'publication_type_policy',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapePolicy(row as Parameters<typeof shapePolicy>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  // POST /publication-type-policies/:docType/distill-best-practice-file —
  // RETIRED (M-F.1). BP is author guidance now, not AI steering.
  // Formatting hints that used to flow through BP are now modelled as
  // Section Templates (migration 90).
  app.post('/:docType/distill-best-practice-file', { preHandler: writeGate }, async (_request, reply) =>
    reply.code(410).send({
      error:   'bp_distill_retired',
      message: 'Publication BP distillation is retired. BP is now author guidance only; use Section Templates for AI-visible formatting rules.',
    }),
  )
}

// -------- Publication AI Prompt routes -----------------------------------
export const publicationAiPromptRoutes: FastifyPluginAsync = async (app) => {
  const svc = new PublicationAiPromptService(app.prisma)

  const createSchema = z.object({
    docType:      z.string().min(1).max(80),
    smePrompt:    z.string().min(1).max(100_000),
    sectionRules: sectionRulesSchema.optional(),
  })
  const patchSchema = z.object({
    smePrompt:    z.string().min(1).max(100_000).optional(),
    sectionRules: sectionRulesSchema.optional(),
  })

  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
    if (!(err instanceof PublicationAiPromptServiceError)) return null
    switch (err.code) {
      case 'not_found':       return { code: 404, body: { error: 'not_found',       message: err.message } }
      case 'draft_exists':    return { code: 409, body: { error: 'draft_exists',    message: err.message } }
      case 'not_a_draft':     return { code: 409, body: { error: 'not_a_draft',     message: err.message } }
      case 'already_retired': return { code: 409, body: { error: 'already_retired', message: err.message } }
    }
  }

  app.get('/', { preHandler: readGate }, async () => {
    const rows = await svc.listAllApproved()
    return { prompts: rows.map(r => shapeAiPrompt(r as Parameters<typeof shapeAiPrompt>[0])) }
  })

  app.get('/:docType', { preHandler: readGate }, async (request, reply) => {
    const { docType } = request.params as { docType: string }
    const row = await svc.getApproved(docType.replace(/-/g, '_'))
    if (!row) return reply.code(404).send({ error: 'no_approved_prompt' })
    return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
  })

  app.get('/:docType/versions', { preHandler: readGate }, async (request) => {
    const { docType } = request.params as { docType: string }
    const rows = await svc.listVersions(docType.replace(/-/g, '_'))
    return { versions: rows.map(r => shapeAiPrompt(r as Parameters<typeof shapeAiPrompt>[0])) }
  })

  app.post('/', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.createDraft(parsed.data, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_ai_prompt.draft_created',
        entityType: 'publication_ai_prompt_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, promptChars: row.smePrompt.length },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(201).send(shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0]))
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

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
        action:     'publication_ai_prompt.draft_updated',
        entityType: 'publication_ai_prompt_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, changedKeys: Object.keys(parsed.data) },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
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
        action:     'publication_ai_prompt.approved',
        entityType: 'publication_ai_prompt_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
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
        action:     'publication_ai_prompt.retired',
        entityType: 'publication_ai_prompt_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapeAiPrompt(row as Parameters<typeof shapeAiPrompt>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })
}

// -------- Publication Best-Practice routes -------------------------------
export const publicationBestPracticeRoutes: FastifyPluginAsync = async (app) => {
  const svc = new PublicationBestPracticeService(app.prisma)

  const patchSchema  = z.object({ digest: digestSchema.optional() })

  function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
    if (!(err instanceof PublicationBpServiceError)) return null
    switch (err.code) {
      case 'not_found':       return { code: 404, body: { error: 'not_found',       message: err.message } }
      case 'not_a_draft':     return { code: 409, body: { error: 'not_a_draft',     message: err.message } }
      case 'already_retired': return { code: 409, body: { error: 'already_retired', message: err.message } }
    }
  }

  app.get('/', { preHandler: readGate }, async () => {
    const rows = await svc.listAllApproved()
    return { records: rows.map(r => shapeBp(r as Parameters<typeof shapeBp>[0])) }
  })

  app.get('/:docType', { preHandler: readGate }, async (request, reply) => {
    const { docType } = request.params as { docType: string }
    const row = await svc.getApproved(docType.replace(/-/g, '_'))
    if (!row) return reply.code(404).send({ error: 'no_approved_record' })
    return shapeBp(row as Parameters<typeof shapeBp>[0])
  })

  app.get('/:docType/versions', { preHandler: readGate }, async (request) => {
    const { docType } = request.params as { docType: string }
    const rows = await svc.listVersions(docType.replace(/-/g, '_'))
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
        action:     'publication_best_practice.draft_updated',
        entityType: 'publication_best_practice_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, principleCount: parsed.data.digest?.principles?.length ?? null },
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
    const { id } = request.params as { id: string }
    try {
      const row = await svc.approve(id, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publication_best_practice.approved',
        entityType: 'publication_best_practice_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version },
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
        action:     'publication_best_practice.retired',
        entityType: 'publication_best_practice_record',
        entityId:   row.id,
        details:    { docType: row.docType, version: row.version, reason: parsed.data.reason },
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
