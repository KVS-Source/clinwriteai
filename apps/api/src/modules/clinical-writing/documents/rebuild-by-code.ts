// POST /documents/:documentId/rebuild-by-code — "Rebuild by code" in AI Debug.
//
// Runs the build plan's code finishing again on a document that is already drafted, with the document type's
// CURRENT plan (worker finishing-rebuild.ts): the sections the plan builds by code (table of contents, abbreviations,
// references) are rewritten from the document as it is now, and cross-reference and reference markers are resolved.
// Nothing is redrafted by the AI. An older document gets what today's plan builds.
//
// Who: the document's authors (Responsible) and its creator — the same people who may redraft a section
// introduction. Not while an AI draft is running (that draft finishes by code itself when it ends), and not while
// the document is locked for authoring (submitted, signed, project closed…).

import type { FastifyPluginAsync } from 'fastify'
import { requireAuth } from '../../../auth/rbac.js'
import { actorIsDocumentAuthor } from '../../platform/document-raci/access.js'
import { authoringLockReason } from '../document-status.js'

export const REBUILD_FORBIDDEN = {
  error:   'rebuild_forbidden',
  message: 'Only the document’s authors and its creator can rebuild it by code.',
}

const RUNNING = new Set(['pending', 'queued', 'drafting', 'validating', 'running'])

/** The document type's current build plan, when it finishes by code; null otherwise. */
async function currentFinishingPlan(prisma: Parameters<FastifyPluginAsync>[0]['prisma'], docType: string) {
  const policy = await prisma.documentTypePolicy.findFirst({
    where:   { docType: docType.replace(/-/g, '_'), isCurrent: true },
    orderBy: { version: 'desc' },
    select:  { version: true, buildPlan: true },
  })
  const plan = policy?.buildPlan as { label?: unknown; finishing?: unknown; builtByCode?: unknown } | null | undefined
  if (!plan || !plan.finishing || typeof plan.finishing !== 'object') return null
  const builtByCode = Array.isArray(plan.builtByCode)
    ? plan.builtByCode.flatMap(b => (b && typeof (b as { number?: unknown }).number === 'string'
      ? [{ number: (b as { number: string }).number, title: String((b as { title?: unknown }).title ?? ''), kind: String((b as { kind?: unknown }).kind ?? '') }]
      : []))
    : []
  return { policyVersion: policy!.version, label: typeof plan.label === 'string' ? plan.label : null, builtByCode }
}

export const documentsRebuildByCodeRoutes: FastifyPluginAsync = async (app) => {
  const gate = requireAuth({ modules: ['A'] })

  // What a rebuild would build, and whether this user may ask for it now (for the AI Debug card).
  app.get('/:documentId/rebuild-by-code', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, type: true, status: true, projectId: true, createdBy: true, deletedAt: true, aiDraftState: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    const plan = await currentFinishingPlan(app.prisma, doc.type)
    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true } })
    const locked = authoringLockReason(doc.status, project?.status)
    const canAct = doc.createdBy === request.user!.id || (await actorIsDocumentAuthor(app.prisma, request.user!, doc.id))
    return {
      available: !!plan,
      plan,
      canAct,
      running: !!doc.aiDraftState && RUNNING.has(doc.aiDraftState),
      locked: locked ? locked.message : null,
    }
  })

  app.post('/:documentId/rebuild-by-code', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, type: true, status: true, projectId: true, createdBy: true, deletedAt: true, aiDraftState: true, currentVersionId: true },
    })
    if (!doc || doc.deletedAt || !doc.currentVersionId) return reply.code(404).send({ error: 'not_found' })
    const actor = request.user!
    if (!(doc.createdBy === actor.id || (await actorIsDocumentAuthor(app.prisma, actor, doc.id)))) {
      return reply.code(403).send(REBUILD_FORBIDDEN)
    }
    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true } })
    const locked = authoringLockReason(doc.status, project?.status)
    if (locked) return reply.code(409).send(locked)
    if (doc.aiDraftState && RUNNING.has(doc.aiDraftState)) {
      return reply.code(409).send({ error: 'ai_draft_running', message: 'An AI draft is running. It finishes by code itself when it ends.' })
    }
    const plan = await currentFinishingPlan(app.prisma, doc.type)
    if (!plan) {
      return reply.code(422).send({ error: 'no_build_plan', message: 'This document type has no build plan that finishes by code.' })
    }

    await app.queue.enqueue('clinical.finishing_rebuild', { documentId, actorId: actor.id }, { jobId: `finishing-rebuild-${documentId}-${Date.now()}` })
    await app.audit.append({
      timestamp: new Date().toISOString(), actorId: actor.id, action: 'document.rebuild_by_code_requested',
      entityType: 'document', entityId: documentId,
      details: { policyVersion: plan.policyVersion, plan: plan.label, builtByCode: plan.builtByCode.map(b => b.number) },
      ipAddress: request.ip ?? null,
    })
    return reply.code(202).send({ queued: true, requestedAt: new Date().toISOString(), plan })
  })
}
