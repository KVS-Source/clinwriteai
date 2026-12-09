// Source distillation routes — migration 114, X-9.
//
// Serves the Author review queue + the New Document wizard's preflight gate
// + the admin Re-distill button. Read endpoints are open to any
// authenticated user; approve/reject/re-distill writes gate to pm +
// contributor.
//
// Routes (prefix /source-distillations):
//
//   GET  /                         — list, filtered by status / reviewer / hash
//   GET  /:id                      — single distillation detail
//   POST /:id/approve              — move awaiting_review → approved
//   POST /:id/reject               — move awaiting_review → rejected (terminal)
//   POST /:id/re-distill           — superseded the current row + re-enqueue
//                                     the distiller for the owning upload
//   GET  /preflight                — list of held/distilling example sources
//                                     for ?projectId= (the wizard uses this)
//
// Every write audits via app.audit.append.

import type { FastifyPluginAsync, preHandlerHookHandler } from 'fastify'
import type { Prisma } from '@prisma/client'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'

// Feature flag read directly from process.env so the per-request state is
// live (tests can flip it; config/env is cached at first load). Default OFF.
function sourceDistillationEnabled(): boolean {
  const v = (process.env.FEATURE_SOURCE_DISTILLATION ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

const requireFeatureOn: preHandlerHookHandler = async (_req, reply) => {
  if (!sourceDistillationEnabled()) {
    reply.code(503).send({
      error:   'feature_off',
      message: 'Source distillation is not enabled on this deployment (FEATURE_SOURCE_DISTILLATION=0).',
    })
  }
}

// Chain: requireAuth first so auditor_read_only + role / module gates fire
// before the feature-flag check. Keeps the auditor-read-only sweep valid
// regardless of whether the flag is on in a given environment.
const readPreHandler  = [requireAuth({ modules: ['A'] }),                                       requireFeatureOn]
const writePreHandler = [requireAuth({ roles: ['pm', 'contributor'], modules: ['A'] }),         requireFeatureOn]

const LIST_STATUSES = ['distilling', 'awaiting_review', 'approved', 'rejected', 'superseded'] as const
const listQuerySchema = z.object({
  status:       z.enum(LIST_STATUSES).optional(),
  reviewerId:   z.string().min(1).optional(),
  contentHash:  z.string().min(1).max(128).optional(),
  // Simple offset-based paging; most review queues are small.
  limit:        z.coerce.number().int().min(1).max(200).default(50),
  offset:       z.coerce.number().int().min(0).default(0),
})

const rejectSchema = z.object({
  reason: z.string().min(1).max(500),
})

const approveSchema = z.object({
  note: z.string().max(500).optional(),
})

const preflightQuerySchema = z.object({
  projectId: z.string().min(1),
})

// -----------------------------------------------------------------------
// Row → wire shape
// -----------------------------------------------------------------------

interface DistillationRow {
  id:                  string
  sourceContentHash:   string
  originalFileName:    string
  originalPageCount:   number | null
  status:              string
  distilledJson:       unknown
  classifierDecision:  unknown
  layerAResults:       unknown
  layerBResults:       unknown
  layerCResults:       unknown
  distilledWith:       string | null
  supersededById:      string | null
  supersededAt:        Date | null
  reviewedById:        string | null
  reviewedAt:          Date | null
  reviewerNote:        string | null
  rejectionReason:     string | null
  createdBy:           string
  createdAt:           Date
  updatedAt:           Date
}

function toApiShape(row: DistillationRow) {
  return {
    id:                  row.id,
    sourceContentHash:   row.sourceContentHash,
    originalFileName:    row.originalFileName,
    originalPageCount:   row.originalPageCount,
    status:              row.status,
    distilledJson:       row.distilledJson ?? null,
    classifierDecision:  row.classifierDecision ?? null,
    layerAResults:       row.layerAResults ?? null,
    layerBResults:       row.layerBResults ?? null,
    layerCResults:       row.layerCResults ?? null,
    distilledWith:       row.distilledWith,
    supersededById:      row.supersededById,
    supersededAt:        row.supersededAt?.toISOString() ?? null,
    reviewedById:        row.reviewedById,
    reviewedAt:          row.reviewedAt?.toISOString() ?? null,
    reviewerNote:        row.reviewerNote,
    rejectionReason:     row.rejectionReason,
    createdBy:           row.createdBy,
    createdAt:           row.createdAt.toISOString(),
    updatedAt:           row.updatedAt.toISOString(),
  }
}

// Returned by GET / preflight — only the fields the wizard needs to render the
// warning dialog + "Request urgent review" links. Includes the uploader so the
// wizard can show which source file we're talking about across projects.
function toPreflightShape(row: DistillationRow, uploads: Array<{ id: string; projectId: string | null; title: string | null; fileName: string }>) {
  return {
    id:                  row.id,
    status:              row.status,
    originalFileName:    row.originalFileName,
    reviewerId:          row.reviewedById,
    reviewedAt:          row.reviewedAt?.toISOString() ?? null,
    uploads:             uploads.map(u => ({
      id:        u.id,
      projectId: u.projectId,
      title:     u.title ?? u.fileName,
    })),
  }
}

// -----------------------------------------------------------------------
// Routes
// -----------------------------------------------------------------------

export const sourceDistillationRoutes: FastifyPluginAsync = async (app) => {
  // Plugin always registers; feature flag is checked per-request (via the
  // requireFeatureOn preHandler, chained AFTER requireAuth). That ordering
  // keeps the auditor_read_only sweep intact across deployments regardless
  // of whether FEATURE_SOURCE_DISTILLATION is on.

  // GET / — list with filters. Read-only; any authenticated caller may read.
  app.get('/', { preHandler: readPreHandler }, async (request, reply) => {
    const q = listQuerySchema.safeParse(request.query)
    if (!q.success) return reply.code(400).send({ error: 'validation', issues: q.error.issues })

    const where: Prisma.SourceDistillationWhereInput = {
      ...(q.data.status      ? { status:            q.data.status } : {}),
      ...(q.data.reviewerId  ? { reviewedById:      q.data.reviewerId } : {}),
      ...(q.data.contentHash ? { sourceContentHash: q.data.contentHash } : {}),
    }
    const [rows, total] = await Promise.all([
      app.prisma.sourceDistillation.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }],
        take:    q.data.limit,
        skip:    q.data.offset,
      }),
      app.prisma.sourceDistillation.count({ where }),
    ])
    return {
      total,
      limit:  q.data.limit,
      offset: q.data.offset,
      rows:   rows.map(r => toApiShape(r as DistillationRow)),
    }
  })

  // GET /:id — single row (including every layer report + the distilled JSON).
  app.get('/:id', { preHandler: readPreHandler }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.sourceDistillation.findUnique({ where: { id } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return toApiShape(row as DistillationRow)
  })

  // POST /:id/approve — Author action. awaiting_review → approved.
  app.post('/:id/approve', { preHandler: writePreHandler }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = approveSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.sourceDistillation.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (existing.status !== 'awaiting_review') {
      return reply.code(409).send({
        error:          'wrong_status',
        currentStatus:  existing.status,
        message:        `Only distillations in 'awaiting_review' may be approved (currently '${existing.status}').`,
      })
    }

    const updated = await app.prisma.sourceDistillation.update({
      where: { id },
      data:  {
        status:       'approved',
        reviewedById: request.user!.id,
        reviewerNote: parsed.data.note ?? null,
        reviewedAt:   new Date(),
      },
    })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'source_distillation.approved',
      entityType: 'example_distillation',
      entityId:   updated.id,
      details:    { contentHash: updated.sourceContentHash, fileName: updated.originalFileName, note: parsed.data.note ?? null },
      ipAddress:  request.ip ?? null,
    })
    return toApiShape(updated as DistillationRow)
  })

  // POST /:id/reject — Author action. awaiting_review → rejected (terminal).
  app.post('/:id/reject', { preHandler: writePreHandler }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = rejectSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.sourceDistillation.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (existing.status !== 'awaiting_review') {
      return reply.code(409).send({
        error:         'wrong_status',
        currentStatus: existing.status,
        message:       `Only distillations in 'awaiting_review' may be rejected (currently '${existing.status}').`,
      })
    }

    const updated = await app.prisma.sourceDistillation.update({
      where: { id },
      data:  {
        status:          'rejected',
        reviewedById:    request.user!.id,
        rejectionReason: parsed.data.reason,
        reviewedAt:      new Date(),
      },
    })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'source_distillation.rejected',
      entityType: 'example_distillation',
      entityId:   updated.id,
      details:    { contentHash: updated.sourceContentHash, fileName: updated.originalFileName, reason: parsed.data.reason },
      ipAddress:  request.ip ?? null,
    })
    return toApiShape(updated as DistillationRow)
  })

  // POST /:id/re-distill — admin / pm / contributor action. Finds one upload
  // tagged with this contentHash, sets the current row's status to superseded,
  // and enqueues clinical.distill_source for that upload so a fresh row opens.
  // No-op if no upload carries this hash anymore (the source was deleted).
  app.post('/:id/re-distill', { preHandler: writePreHandler }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const existing = await app.prisma.sourceDistillation.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })

    const upload = await app.prisma.documentUpload.findFirst({
      where:   { contentHash: existing.sourceContentHash, sourceKind: existing.kind },
      orderBy: { createdAt: 'desc' },
    })
    if (!upload) {
      return reply.code(409).send({ error: 'no_source_upload', message: `No ${existing.kind} upload carries this content hash anymore. Upload the file again to re-distill.` })
    }

    // Supersede the current row so the unique index lets the worker open a
    // fresh distilling row for the same (hash, kind).
    await app.prisma.sourceDistillation.update({
      where: { id },
      data:  { status: 'superseded', supersededAt: new Date() },
    })

    const kind = existing.kind as 'evidence' | 'example'
    const { jobId } = await app.queue.enqueue('clinical.distill_source', { uploadId: upload.id, kind }, {
      jobId: `distill-source-${upload.id}-${Date.now()}`,
    })

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'source_distillation.re_distill_enqueued',
      entityType: 'example_distillation',
      entityId:   existing.id,
      details:    { contentHash: existing.sourceContentHash, uploadId: upload.id, jobId },
      ipAddress:  request.ip ?? null,
    })
    return reply.code(202).send({ jobId, uploadId: upload.id, supersededId: existing.id })
  })

  // POST /sources/:uploadId/reparse — admin / pm / contributor action
  // (Commit 2c, 2026-12-10). Full re-parse pipeline for a specific upload:
  // clears parsedContent on the row + supersedes the active distillation (if
  // any) + enqueues extract-upload-text + distill-source. Used by the Distillations
  // UI's "Retry parse" button and by the GSK backfill admin flow.
  app.post('/sources/:uploadId/reparse', { preHandler: writePreHandler }, async (request, reply) => {
    const { uploadId } = request.params as { uploadId: string }
    const upload = await app.prisma.documentUpload.findUnique({
      where:  { id: uploadId },
      select: { id: true, fileName: true, sourceKind: true, contentHash: true, contentType: true },
    })
    if (!upload) return reply.code(404).send({ error: 'not_found' })
    if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
      return reply.code(409).send({ error: 'not_pdf', message: 'Only PDF uploads can be re-parsed via this endpoint.' })
    }

    // Clear parsedContent so extract-upload-text re-parses (its short-circuit
    // check is `parsedContent !== null`). Keep extractedText nulled too for
    // the same reason the old flat cache gets a fresh pass.
    const { Prisma: P } = await import('@prisma/client')
    await app.prisma.documentUpload.update({
      where: { id: uploadId },
      data:  { parsedContent: P.JsonNull, extractedText: null, extractedTextChars: null },
    })

    // Supersede any active distillation for this (hash, kind) so a fresh
    // distilling row can open. Increments retryCount so the Distillations UI
    // can show how many times this source has been re-parsed.
    const kind = (upload.sourceKind === 'evidence' || upload.sourceKind === 'example')
      ? upload.sourceKind
      : null
    if (upload.contentHash && kind) {
      await app.prisma.sourceDistillation.updateMany({
        where: {
          sourceContentHash: upload.contentHash,
          kind,
          status: { in: ['distilling', 'awaiting_review', 'approved', 'failed'] },
        },
        data: {
          status:       'superseded',
          supersededAt: new Date(),
          retryCount:   { increment: 1 },
        },
      })
    }

    // Enqueue both: extract-upload-text produces the new parsedContent;
    // distill-source runs on top (will only fire if sourceKind is set).
    const extractJob = await app.queue.enqueue(
      'clinical.extract_upload_text',
      { uploadId: upload.id },
      { jobId: `extract-upload-text-${upload.id}-${Date.now()}` },
    )
    const distillJob = kind
      ? await app.queue.enqueue(
          'clinical.distill_source',
          { uploadId: upload.id, kind },
          { jobId: `distill-source-${upload.id}-${Date.now()}` },
        )
      : null

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'source_distillation.reparse_enqueued',
      entityType: 'document_upload',
      entityId:   upload.id,
      details:    {
        fileName:       upload.fileName,
        contentHash:    upload.contentHash,
        kind,
        extractJobId:   extractJob.jobId,
        distillJobId:   distillJob?.jobId ?? null,
      },
      ipAddress:  request.ip ?? null,
    })

    return reply.code(202).send({
      uploadId:     upload.id,
      extractJobId: extractJob.jobId,
      distillJobId: distillJob?.jobId ?? null,
      kind,
    })
  })

  // GET /preflight?projectId= — the New Document wizard's gate check. Returns
  // every example source on the project whose distillation is not yet
  // approved. Empty result = drafter clear-to-fire. Non-empty = wizard shows
  // the warning dialog.
  app.get('/preflight', { preHandler: readPreHandler }, async (request, reply) => {
    const q = preflightQuerySchema.safeParse(request.query)
    if (!q.success) return reply.code(400).send({ error: 'validation', issues: q.error.issues })

    const examples = await app.prisma.documentUpload.findMany({
      where: { projectId: q.data.projectId, sourceKind: 'example', status: 'confirmed' },
      select: { id: true, projectId: true, title: true, fileName: true, contentHash: true },
    })
    const hashes = Array.from(new Set(examples.map(u => u.contentHash).filter((h): h is string => !!h)))
    if (hashes.length === 0) {
      return { projectId: q.data.projectId, held: [], okToDraft: true }
    }

    // Pull ALL distillations for these hashes so we can tell "no row at all"
    // (never distilled) from "row exists but is approved" (fine). Querying
    // broadly first + filtering in code keeps the two cases distinguishable.
    const allRowsForHashes = await app.prisma.sourceDistillation.findMany({
      where:   { sourceContentHash: { in: hashes } },
      orderBy: [{ updatedAt: 'desc' }],
    })
    // The held set: anything in distilling / awaiting_review / rejected.
    // Approved and superseded rows don't block drafting.
    const rows = allRowsForHashes.filter(r => ['distilling', 'awaiting_review', 'rejected'].includes(r.status))
    // Hashes with ANY distillation row (of any status) have been seen; the
    // rest are genuinely never-distilled and need a backfill or re-distill.
    const seenHashes = new Set(allRowsForHashes.map(r => r.sourceContentHash))
    const missingDistillation = hashes.filter(h => !seenHashes.has(h))

    const byHash = new Map<string, typeof examples>()
    for (const u of examples) {
      if (!u.contentHash) continue
      const list = byHash.get(u.contentHash) ?? []
      list.push(u)
      byHash.set(u.contentHash, list)
    }

    const held = [
      ...rows.map(r => toPreflightShape(r as DistillationRow, byHash.get(r.sourceContentHash) ?? [])),
      ...missingDistillation.map(h => ({
        id:               null,
        status:           'not_distilled',
        originalFileName: (byHash.get(h) ?? [])[0]?.fileName ?? '(unknown)',
        reviewerId:       null,
        reviewedAt:       null,
        uploads:          (byHash.get(h) ?? []).map(u => ({ id: u.id, projectId: u.projectId, title: u.title ?? u.fileName })),
      })),
    ]

    return {
      projectId:  q.data.projectId,
      held,
      okToDraft:  held.length === 0,
    }
  })
}
