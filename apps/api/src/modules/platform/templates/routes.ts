// Unified templates admin — one CRUD surface + one parse-file route for
// every module's template catalogue (migration 124, 2026-12-03).
//
// Reads the shared `templates` table and enqueues the unified parser
// worker (`templates.distill`, apps/worker/src/jobs/
// distill-unified-template.ts). The five legacy per-module template
// routes stay in place during the one-release deprecation window —
// this plugin is the canonical replacement the UI (C4) talks to.
//
// Reads: any authenticated user (New Document wizards in each module
// still need to read templates). Writes: PM + above, same content-admin
// gate the per-module template routes use.
//
// Writes gate on AI readiness because a template without AI is useless —
// matches the Clinical + per-module routes.

import type { FastifyPluginAsync } from 'fastify'
import type { MultipartFile } from '@fastify/multipart'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { generateBlobKey } from '../blob/local-storage.js'
import { resolveAiEngineSettings } from '../config/ai-engine-settings.js'

const MAX_TEMPLATE_PDF_BYTES = 50 * 1024 * 1024    // 50 MB

const AI_NOT_CONFIGURED = {
  error:     'ai_not_configured',
  message:   'Set up an AI engine (API key) before editing or parsing templates — a template without AI is useless.',
  setupPath: '/admin',
} as const

// ---- validation shapes --------------------------------------------------

const MODULE_KEY_RE = /^[A-E]$/

const optionalText = (max: number) => z.string().max(max).nullable().optional()
// Section shape — same leaf fields as the Clinical schema so the two
// stay interoperable until the Clinical route is sunsetted. passthrough()
// keeps unknown fields (hierarchy, tables, cross-refs) on PATCH.
const sectionSchema = z.object({
  id:      z.string().min(1).max(80).regex(/^[a-zA-Z0-9_.\-§]+$/, 'id must be a slug'),
  number:  z.string().min(1).max(30),
  title:   z.string().min(1).max(300),
  usOnly:  z.boolean().optional(),
  level:        z.number().int().min(1).max(6).optional(),
  parentId:     z.string().max(80).nullable().optional(),
  style:        optionalText(60),
  instructions: optionalText(2000),
  guidance:     optionalText(2000),
  formatRules:  optionalText(4000),
  templateText: optionalText(4000),
  placeholder:  optionalText(120),
  defaultContentHtml: optionalText(20000),
  hasSubsections: z.boolean().optional(),
}).passthrough()

const MAX_MODULE_SPECIFIC_BYTES = 500_000
const moduleSpecificSchema = z.record(z.string(), z.unknown()).refine(
  v => JSON.stringify(v).length <= MAX_MODULE_SPECIFIC_BYTES,
  { message: `moduleSpecific must be at most ${MAX_MODULE_SPECIFIC_BYTES} bytes of JSON` },
)

const createSchema = z.object({
  moduleKey:      z.string().regex(MODULE_KEY_RE, "moduleKey must be one of 'A'|'B'|'C'|'D'|'E'"),
  docType:        z.string().min(1).max(80),
  label:          z.string().min(1).max(200),
  description:    z.string().max(2000).optional(),
  sections:       z.array(sectionSchema).max(200).optional(),
  moduleSpecific: moduleSpecificSchema.optional(),
})

const patchSchema = z.object({
  label:          z.string().min(1).max(200).optional(),
  description:    z.string().max(2000).optional(),
  sections:       z.array(sectionSchema).max(200).optional(),
  moduleSpecific: moduleSpecificSchema.optional(),
})

const retireSchema = z.object({ reason: z.string().min(1).max(500) })

// ---- shape ---------------------------------------------------------------

function shapeTemplate(row: {
  id: string
  moduleKey: string
  docType: string
  label: string
  description: string
  sections: unknown
  version: number
  isCurrent: boolean
  supersededBy: string | null
  retiredAt: Date | null
  retiredBy: string | null
  moduleSpecific: unknown
  createdBy: string
  updatedBy: string
  createdAt: Date
  updatedAt: Date
}) {
  return {
    id:             row.id,
    moduleKey:      row.moduleKey,
    docType:        row.docType,
    label:          row.label,
    description:    row.description,
    sections:       row.sections,
    version:        row.version,
    isCurrent:      row.isCurrent,
    supersededBy:   row.supersededBy,
    retiredAt:      row.retiredAt?.toISOString() ?? null,
    retiredBy:      row.retiredBy,
    moduleSpecific: row.moduleSpecific ?? {},
    createdBy:      row.createdBy,
    updatedBy:      row.updatedBy,
    createdAt:      row.createdAt.toISOString(),
    updatedAt:      row.updatedAt.toISOString(),
  }
}

// ---- plugin --------------------------------------------------------------

export const unifiedTemplatesRoutes: FastifyPluginAsync = async (app) => {
  const readGate  = requireAuth({})
  const writeGate = requireAuth({ roles: ['pm'] })

  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  // GET /templates — list, filtered by moduleKey / docType / isCurrent.
  // Current-only is the default; `?includeRetired=1` flips it off so the
  // admin version-history panel can see every row.
  app.get('/', { preHandler: readGate }, async (request) => {
    const q = request.query as { moduleKey?: string; docType?: string; includeRetired?: string }
    const where: Prisma.TemplateWhereInput = {}
    if (q.moduleKey && MODULE_KEY_RE.test(q.moduleKey)) where.moduleKey = q.moduleKey
    if (q.docType)   where.docType = q.docType
    if (q.includeRetired !== '1') {
      where.isCurrent = true
      where.retiredAt = null
    }
    const rows = await app.prisma.template.findMany({
      where,
      orderBy: [{ moduleKey: 'asc' }, { docType: 'asc' }, { version: 'desc' }],
    })
    return { templates: rows.map(r => shapeTemplate(r as Parameters<typeof shapeTemplate>[0])) }
  })

  // GET /templates/:id — single row.
  app.get('/:id', { preHandler: readGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.template.findUnique({ where: { id } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapeTemplate(row as Parameters<typeof shapeTemplate>[0])
  })

  // POST /templates — create.
  app.post('/', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    // Reject a duplicate current row per (moduleKey, docType) — the
    // admin must retire the old one or bump a new version explicitly.
    const dup = await app.prisma.template.findFirst({
      where: { moduleKey: parsed.data.moduleKey, docType: parsed.data.docType, isCurrent: true, retiredAt: null },
      select: { id: true, version: true },
    })
    if (dup) {
      return reply.code(409).send({
        error:   'duplicate',
        message: `A current template already exists for module ${parsed.data.moduleKey} + docType '${parsed.data.docType}' (v${dup.version}). Retire it or bump a new version.`,
      })
    }

    const row = await app.prisma.template.create({
      data: {
        moduleKey:      parsed.data.moduleKey,
        docType:        parsed.data.docType,
        label:          parsed.data.label,
        description:    parsed.data.description ?? '',
        sections:       (parsed.data.sections ?? []) as unknown as Prisma.InputJsonValue,
        moduleSpecific: (parsed.data.moduleSpecific ?? {}) as unknown as Prisma.InputJsonValue,
        createdBy:      request.user!.id,
        updatedBy:      request.user!.id,
      },
    })

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'template.created',
      entityType: 'template',
      entityId:   row.id,
      details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version },
      ipAddress:  request.ip ?? null,
    })

    return reply.code(201).send(shapeTemplate(row as Parameters<typeof shapeTemplate>[0]))
  })

  // PATCH /templates/:id — edit in place (label / description / sections /
  // moduleSpecific). Mirrors the per-module PATCH semantics the legacy
  // routes offered. Caller passes only the fields that change.
  app.patch('/:id', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.template.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })

    const data: Prisma.TemplateUpdateInput = { updatedBy: request.user!.id }
    if (parsed.data.label !== undefined)          data.label = parsed.data.label
    if (parsed.data.description !== undefined)    data.description = parsed.data.description
    if (parsed.data.sections !== undefined)       data.sections = parsed.data.sections as unknown as Prisma.InputJsonValue
    if (parsed.data.moduleSpecific !== undefined) data.moduleSpecific = parsed.data.moduleSpecific as unknown as Prisma.InputJsonValue

    const row = await app.prisma.template.update({ where: { id }, data })

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'template.updated',
      entityType: 'template',
      entityId:   row.id,
      details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, changedKeys: Object.keys(parsed.data) },
      ipAddress:  request.ip ?? null,
    })

    return shapeTemplate(row as Parameters<typeof shapeTemplate>[0])
  })

  // POST /templates/:id/retire — soft-retire (isCurrent=false + retiredAt/By).
  app.post('/:id/retire', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.template.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (!existing.isCurrent || existing.retiredAt) {
      return reply.code(409).send({ error: 'already_retired', message: 'Template is already retired.' })
    }

    const row = await app.prisma.template.update({
      where: { id },
      data: {
        isCurrent: false,
        retiredAt: new Date(),
        retiredBy: request.user!.id,
        updatedBy: request.user!.id,
      },
    })

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'template.retired',
      entityType: 'template',
      entityId:   row.id,
      details:    { moduleKey: row.moduleKey, docType: row.docType, version: row.version, reason: parsed.data.reason },
      ipAddress:  request.ip ?? null,
    })

    return shapeTemplate(row as Parameters<typeof shapeTemplate>[0])
  })

  // POST /templates/:id/parse-file — multipart PDF upload → DocumentUpload
  // row → enqueue the unified `templates.distill` worker, which runs the
  // three-phase distillation and writes back to this template's sections.
  // Returns 202 Accepted + jobId.
  app.post('/:id/parse-file', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const { id } = request.params as { id: string }

    const template = await app.prisma.template.findUnique({ where: { id } })
    if (!template) return reply.code(404).send({ error: 'template_not_found' })

    const file: MultipartFile | undefined = await request.file().catch(() => undefined)
    if (!file) return reply.code(400).send({ error: 'no_file', message: 'multipart file part is required' })

    const buf = await file.toBuffer()
    if (buf.length > MAX_TEMPLATE_PDF_BYTES) {
      return reply.code(413).send({ error: 'too_large', message: `File > ${MAX_TEMPLATE_PDF_BYTES / 1024 / 1024}MB` })
    }
    if ((file.mimetype ?? '').toLowerCase() !== 'application/pdf') {
      return reply.code(400).send({ error: 'not_pdf', mimetype: file.mimetype, message: 'Template parser only accepts application/pdf.' })
    }

    const blobKey = generateBlobKey(`templates/${template.moduleKey}/${template.id}`, 'pdf')
    try {
      await app.blob.put({
        bucket: 'documents',
        key:    blobKey,
        body:   buf,
        contentType: file.mimetype,
        metadata: {
          originalFilename: file.filename,
          templateId:       template.id,
          moduleKey:        template.moduleKey,
          docType:          template.docType,
          uploadedBy:       request.user!.id,
          kind:             'template',
        },
      })
    } catch (err) {
      app.log.warn({ err, templateId: template.id, moduleKey: template.moduleKey }, 'template parse: blob put failed')
      return reply.code(503).send({ error: 'storage_failed', message: 'Could not store the PDF. Try again.' })
    }

    const upload = await app.prisma.documentUpload.create({
      data: {
        projectId:       null,
        uploadedBy:      request.user!.id,
        blobKey,
        fileName:        file.filename,
        fileSizeBytes:   buf.length,
        contentType:     file.mimetype,
        virusScanStatus: 'passed',
        sourceCategory:  'template',
        status:          'confirmed',
        title:           file.filename,
      },
    })

    const jobId = `template-parse-${template.id}-${upload.id}`
    try {
      await app.queue.enqueue('templates.distill', {
        moduleKey:  template.moduleKey,
        templateId: template.id,
        uploadId:   upload.id,
        actorId:    request.user!.id,
      }, { jobId })
    } catch (err) {
      app.log.warn({ err, templateId: template.id, moduleKey: template.moduleKey }, 'template parse enqueue failed')
      return reply.code(503).send({ error: 'enqueue_failed', message: 'PDF stored but could not enqueue parser. Try again.' })
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'template.parse_enqueued',
      entityType: 'template',
      entityId:   template.id,
      details:    {
        moduleKey:  template.moduleKey,
        docType:    template.docType,
        uploadId:   upload.id,
        jobId,
        fileName:   file.filename,
        fileSizeBytes: buf.length,
      },
      ipAddress:  request.ip ?? null,
    })

    return reply.code(202).send({
      jobId,
      templateId: template.id,
      uploadId:   upload.id,
      moduleKey:  template.moduleKey,
      docType:    template.docType,
      fileName:   file.filename,
      sizeBytes:  buf.length,
    })
  })
}
