// Checklist routes — Module A (API contract §4).
//
// Workflow:
//   - A ChecklistInstance is materialised at document creation time via
//     DocumentService.create (see ../documents/service.ts). This GET is a
//     pure read for freshly-created documents; the fallback-create below
//     is kept to handle legacy documents that pre-date eager materialisation.
//   - Framework Mandatory items (ICH E3, 21 CFR Part 11, …) require a
//     waiver_reason when waived. Non-mandatory items can be waived freely.
//   - User-added items (isUserAdded = true) have no templateItemId.
//
// Deliverable type normalisation: historically the frontend sent hyphenated
// keys ('csr-full') while the seed stored underscored ('csr_full'), producing
// duplicate ChecklistTemplate rows. All template lookups + writes now go
// through ensureChecklistInstance which normalises to the underscored form.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { hasAnyRole, requireAuth, type AuthenticatedUser } from '../../../auth/rbac.js'
import { actorCanEditChecklist, actorCanEditDocumentRaci, actorCanViewChecklist, CHECKLIST_CHAIN_ACTIVE, CHECKLIST_VIEW_FORBIDDEN, signatureChainActive } from '../../platform/document-raci/access.js'
import { buildComplianceSummary } from './compliance-summary.js'
import { actorCanReadFinalDocument, FINAL_DOCUMENT_FORBIDDEN } from '../signatures/access.js'
import {
  computeProjectChecklistSummary,
  ensureChecklistInstance,
  normalizeDeliverableType,
} from './service.js'
import { PROJECT_CLOSED, documentProjectIsClosed } from '../../projects/closed.js'
import { autoCompleteTagError, normaliseAutoCompleteTag } from './auto-complete-tag.js'
import { SIGNATURE_BOUND_STATUSES } from '../documents/template-sections.js'
import { checklistProjectMap, projectsUsingChecklist } from './project-links.js'
import { ACCEPTED_CHECKLIST_STAGES, normalizeChecklistStage } from './stage.js'
import {
  findChecklistTemplateUpdate,
  notifyChecklistTemplateUpdate,
  TEMPLATE_ADOPT_FORBIDDEN,
  TEMPLATE_SELF_APPROVAL,
  templateDraftAuthors,
} from './template-update.js'

const waiveSchema = z.object({
  reason: z.string().min(3, 'A waiver reason is required (21 CFR Part 11)'),
})

const removeSchema = z.object({
  reason: z.string().min(3, 'A removal reason is required (21 CFR Part 11)'),
})

// The stage names accepted from a client: the five stages every document goes through, and the old six (read as the
// stage they map to). Whatever is saved is saved under the new name (stage.ts).
const stageField = z.enum(ACCEPTED_CHECKLIST_STAGES).transform(normalizeChecklistStage)

const addCustomSchema = z.object({
  text: z.string().min(1),
  framework: z.string().min(1).default('Custom'),
  // A user may flag the item as Framework Mandatory (it is then counted and shown as mandatory; waiving or
  // removing it is disclosed in the Compliance Summary) and choose its stage.
  frameworkMandatory: z.boolean().default(false),
  stage: stageField.default('authoring'),
})

// Undo a completion or a waiver. A reason is optional for un-ticking a
// completed item; un-waiving needs one (the waiver was itself a reasoned,
// audited decision, so reversing it is too).
const reopenSchema = z.object({
  reason: z.string().min(3, 'A reason is required to un-waive an item').optional(),
})

export const checklistRoutes: FastifyPluginAsync = async (app) => {
  // Whether the caller may see the checklist — lets the screens hide its button instead of failing the panel —
  // and whether they may change it. The panel needs canEdit even while the list is empty or still loading,
  // so a read-only user never sees "Add checklist item" (CW-079).
  app.get('/:documentId/checklist/access', { preHandler: requireAuth({ modules: ['A'] }) }, async (request) => {
    const { documentId } = request.params as { documentId: string }
    const [canView, mayEdit, chainActive] = await Promise.all([
      actorCanViewChecklist(app.prisma, request.user!, documentId),
      actorCanEditChecklist(app.prisma, request.user!, documentId),
      signatureChainActive(app.prisma, documentId),
    ])
    return { canView, canEdit: canView && mayEdit && !chainActive, chainActive }
  })

  app.get('/:documentId/checklist', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }

    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanViewChecklist(app.prisma, request.user!, documentId))) return reply.code(403).send(CHECKLIST_VIEW_FORBIDDEN)

    // ensureChecklistInstance is idempotent — it short-circuits when the
    // instance already exists (the common case now that create() materialises
    // eagerly). Fallback-creates for pre-existing documents.
    const instance = await ensureChecklistInstance(app.prisma, {
      documentId,
      deliverableType: doc.type,
      actorId: request.user!.id,
    })

    // Resolve user ids to display names (batched) and tell the panel whether
    // this caller may edit, so it can hide buttons the API would refuse.
    const ids = [...new Set(instance.items.flatMap(i => [i.completedBy, i.waivedBy]).filter((v): v is string => !!v))]
    const users = ids.length
      ? await app.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
      : []
    const nameOf = (id: string | null) => (id ? users.find(u => u.id === id)?.name ?? id : null)
    // While a signature chain is in progress the checklist is fixed (see signatureChainActive), so
    // nobody may edit it; chainActive tells the panel why.
    const [mayEdit, chainActive] = await Promise.all([
      actorCanEditChecklist(app.prisma, request.user!, documentId),
      signatureChainActive(app.prisma, documentId),
    ])
    const canEdit = mayEdit && !chainActive

    return instance.items.map(i => {
      // A removed item keeps its actor / time / reason in the waiver columns.
      const removed = i.status === 'removed'
      return {
        ...i,
        completedBy: nameOf(i.completedBy),
        waivedBy:    removed ? null : nameOf(i.waivedBy),
        waivedAt:    removed ? null : i.waivedAt,
        waiverReason: removed ? null : i.waiverReason,
        ...(removed && { removal: { by: nameOf(i.waivedBy), at: i.waivedAt, reason: i.waiverReason } }),
        canEdit,
        chainActive,
      }
    })
  })

  // Compliance Summary appendix for the output document (FR-A-030, FR-A-001d,
  // AC-A-029, AC-A-013): the frameworks the document's checklist applies, the
  // rules (checklist items) applied under each with their outcome, the
  // frameworks' references, and every waived Framework Mandatory item with who
  // waived it, when and why. Read-only — never creates a checklist instance.
  app.get('/:documentId/compliance-summary', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { id: true, type: true, projectId: true, assigneeId: true } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    // Part of the Final Document — readable by the same people (see actorCanReadFinalDocument).
    if (!(await actorCanReadFinalDocument(app.prisma, request.user!, doc))) return reply.code(403).send(FINAL_DOCUMENT_FORBIDDEN)

    return buildComplianceSummary(app.prisma, doc)
  })

  // ---------------------------------------------------------------------
  // Newer checklist template (CW-028, FR-A-001c / AC-A-014).
  //
  // GET  /:documentId/checklist/template-update — anyone who may view the
  //      checklist: whether a newer approved template applies, and exactly what
  //      adopting it would add, change and remove. Never changes anything.
  // POST /:documentId/checklist/adopt-template  — the Author (R): applies it.
  //      Progress on items that stay is kept; new items arrive pending; items
  //      the new version dropped are marked removed with the reason (the record
  //      stays, as for any removal); hand-added items are untouched. Audited.
  // ---------------------------------------------------------------------
  const describeUpdate = (u: NonNullable<Awaited<ReturnType<typeof findChecklistTemplateUpdate>>>) => ({
    currentVersion: u.instance.templateVersion,
    available: {
      templateId:    u.available.id,
      version:       u.available.version,
      effectiveDate: u.available.effectiveDate.toISOString(),
      changeReason:  u.available.changeReason,
      scope:         u.available.projectId ? 'project' as const : 'platform' as const,
    },
    added:   u.diff.added.map(i => ({ text: i.text, framework: i.framework, stage: i.stage, frameworkMandatory: i.frameworkMandatory })),
    changed: u.diff.changed.map(c => ({ text: c.item.text, fields: c.fields })),
    removed: u.diff.removed.map(i => ({ text: i.text, framework: i.framework, stage: i.stage, status: i.status })),
    unchangedCount: u.diff.unchanged.length,
  })

  /** Why the caller can't adopt right now, or null when they can. */
  async function adoptRefusal(actor: AuthenticatedUser, documentId: string, status: string) {
    if (!(await actorCanEditDocumentRaci(app.prisma, actor, documentId))) return { code: 403, body: TEMPLATE_ADOPT_FORBIDDEN }
    if (await documentProjectIsClosed(app.prisma, documentId)) return { code: 423, body: PROJECT_CLOSED }
    if (SIGNATURE_BOUND_STATUSES.has(status) || await signatureChainActive(app.prisma, documentId)) return { code: 409, body: CHECKLIST_CHAIN_ACTIVE }
    return null
  }

  app.get('/:documentId/checklist/template-update', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await actorCanViewChecklist(app.prisma, request.user!, documentId))) return reply.code(403).send(CHECKLIST_VIEW_FORBIDDEN)
    const update = await findChecklistTemplateUpdate(app.prisma, documentId)
    if (!update) return { available: null }
    const refusal = await adoptRefusal(request.user!, documentId, update.instance.document.status)
    return { ...describeUpdate(update), canAdopt: refusal === null }
  })

  const adoptSchema = z.object({ templateId: z.string().min(1) })
  app.post('/:documentId/checklist/adopt-template', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = adoptSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const actor = request.user!

    const update = await findChecklistTemplateUpdate(app.prisma, documentId)
    if (!update) return reply.code(409).send({ error: 'no_template_update', message: "This document's checklist is already on the current template." })
    const refusal = await adoptRefusal(actor, documentId, update.instance.document.status)
    if (refusal) return reply.code(refusal.code).send(refusal.body)
    // The Author reviewed a specific version; if another was approved since, they review again.
    if (update.available.id !== parsed.data.templateId) {
      return reply.code(409).send({ error: 'template_update_changed', message: 'A different template version is now current. Review the changes again before adopting.' })
    }

    const { instance, available, diff } = update
    const now = new Date()
    const removalReason = `Not in checklist template v${available.version} (adopted from v${instance.templateVersion})`
    await app.prisma.$transaction(async (tx) => {
      for (const next of diff.added) {
        await tx.checklistInstanceItem.create({
          data: {
            instanceId: instance.id, templateItemId: next.id, text: next.text, framework: next.framework,
            frameworkMandatory: next.frameworkMandatory, ownerRaci: next.ownerRaci, stage: next.stage,
            autoCompleteOn: next.autoCompleteOn, groupLabel: next.groupLabel, itemNumber: next.itemNumber, sortOrder: next.sortOrder,
          },
        })
      }
      // Items that stay keep their status, who completed or waived them, and why.
      for (const { item, next } of [...diff.changed, ...diff.unchanged]) {
        await tx.checklistInstanceItem.update({
          where: { id: item.id },
          data: {
            templateItemId: next.id, frameworkMandatory: next.frameworkMandatory, ownerRaci: next.ownerRaci,
            stage: next.stage, autoCompleteOn: next.autoCompleteOn, groupLabel: next.groupLabel, itemNumber: next.itemNumber, sortOrder: next.sortOrder,
          },
        })
      }
      // Same columns as a manual removal (see the remove route): who, when, why.
      for (const item of diff.removed) {
        await tx.checklistInstanceItem.update({
          where: { id: item.id },
          data: { status: 'removed', waivedBy: actor.id, waivedAt: now, waiverReason: removalReason },
        })
      }
      await tx.checklistInstance.update({
        where: { id: instance.id },
        data: { templateId: available.id, templateVersion: available.version, notificationSentAt: null },
      })
    })

    await app.audit.append({
      timestamp: now.toISOString(),
      actorId: actor.id,
      action: 'checklist_template_adopted',
      entityType: 'document',
      entityId: documentId,
      details: {
        module: 'A',
        fromTemplateId: instance.templateId, fromVersion: instance.templateVersion,
        toTemplateId: available.id, toVersion: available.version,
        added:   diff.added.map(i => i.text),
        changed: diff.changed.map(c => ({ text: c.item.text, fields: c.fields })),
        removed: diff.removed.map(i => ({ text: i.text, status: i.status })),
      },
      ipAddress: request.ip ?? null,
    })

    return {
      templateVersion: available.version,
      added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length, unchanged: diff.unchanged.length,
    }
  })

  app.patch('/:documentId/checklist/:itemId/complete', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, itemId } = request.params as { documentId: string; itemId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    // §11.1: only an R on this doc (or an admin) can tick items.
    if (!(await actorCanEditChecklist(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({
        error: 'checklist_edit_forbidden',
        message: 'Only the Author (R) or QC (Q) on this document (or an admin) can mark checklist items complete.',
      })
    }
    if (await signatureChainActive(app.prisma, documentId)) return reply.code(409).send(CHECKLIST_CHAIN_ACTIVE)

    const item = await loadItem(app.prisma, documentId, itemId)
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (item.status === 'complete' || item.status === 'waived' || item.status === 'removed') {
      return reply.code(409).send({ error: 'conflict', message: `Item already ${item.status}` })
    }

    const updated = await app.prisma.checklistInstanceItem.update({
      where: { id: itemId },
      data: {
        status: 'complete',
        completedBy: request.user!.id,
        completedAt: new Date(),
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_item_completed',
      entityType: 'document',
      entityId: documentId,
      details: { itemId, framework: item.framework, text: item.text },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  app.patch('/:documentId/checklist/:itemId/waive', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, itemId } = request.params as { documentId: string; itemId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    // §11.1: only an R on this doc (or an admin) can waive items.
    if (!(await actorCanEditChecklist(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({
        error: 'checklist_edit_forbidden',
        message: 'Only the Author (R) or QC (Q) on this document (or an admin) can waive checklist items.',
      })
    }
    if (await signatureChainActive(app.prisma, documentId)) return reply.code(409).send(CHECKLIST_CHAIN_ACTIVE)

    const parsed = waiveSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await loadItem(app.prisma, documentId, itemId)
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (item.status === 'removed') {
      return reply.code(409).send({ error: 'conflict', message: 'Item already removed' })
    }

    const updated = await app.prisma.checklistInstanceItem.update({
      where: { id: itemId },
      data: {
        status: 'waived',
        waivedBy: request.user!.id,
        waivedAt: new Date(),
        waiverReason: parsed.data.reason,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_item_waived',
      entityType: 'document',
      entityId: documentId,
      details: {
        itemId,
        framework: item.framework,
        frameworkMandatory: item.frameworkMandatory,
        reason: parsed.data.reason,
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // Reopen an item (undo a completion or a waiver) — R-only, audited. The
  // item goes back to 'pending' and its completion / waiver details are
  // cleared (the audit trail keeps who did what before).
  app.post('/:documentId/checklist/:itemId/reopen', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, itemId } = request.params as { documentId: string; itemId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    if (!(await actorCanEditChecklist(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({
        error: 'checklist_edit_forbidden',
        message: 'Only the Author (R) or QC (Q) on this document (or an admin) can reopen checklist items.',
      })
    }
    if (await signatureChainActive(app.prisma, documentId)) return reply.code(409).send(CHECKLIST_CHAIN_ACTIVE)

    const parsed = reopenSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await loadItem(app.prisma, documentId, itemId)
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (item.status !== 'complete' && item.status !== 'waived') {
      return reply.code(409).send({ error: 'conflict', message: `Only a complete or waived item can be reopened (item is ${item.status})` })
    }
    if (item.status === 'waived' && !parsed.data.reason) {
      return reply.code(400).send({ error: 'validation', message: 'A reason is required to un-waive an item' })
    }

    const updated = await app.prisma.checklistInstanceItem.update({
      where: { id: itemId },
      data: {
        status: 'pending',
        completedBy: null, completedAt: null,
        waivedBy: null, waivedAt: null, waiverReason: null,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_item_reopened',
      entityType: 'document',
      entityId: documentId,
      details: {
        itemId,
        text: item.text,
        framework: item.framework,
        frameworkMandatory: item.frameworkMandatory,
        previousStatus: item.status,
        ...(item.status === 'waived' && { previousWaiverReason: item.waiverReason }),
        reason: parsed.data.reason ?? null,
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // Remove an item (PRD FR-A-001b): allowed for any item, mandatory included,
  // but it needs a reason and is audited. Kept as a 'removed' row — never
  // deleted — so it stays visible to the team and, for Framework Mandatory
  // items, is disclosed in the Compliance Summary (FR-A-001d). The actor,
  // time and reason reuse the waiver columns.
  app.post('/:documentId/checklist/:itemId/remove', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, itemId } = request.params as { documentId: string; itemId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    if (!(await actorCanEditChecklist(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({
        error: 'checklist_edit_forbidden',
        message: 'Only the Author (R) or QC (Q) on this document (or an admin) can remove checklist items.',
      })
    }
    if (await signatureChainActive(app.prisma, documentId)) return reply.code(409).send(CHECKLIST_CHAIN_ACTIVE)

    const parsed = removeSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await loadItem(app.prisma, documentId, itemId)
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (item.status === 'removed') {
      return reply.code(409).send({ error: 'conflict', message: 'Item already removed' })
    }

    const updated = await app.prisma.checklistInstanceItem.update({
      where: { id: itemId },
      data: {
        status: 'removed',
        waivedBy: request.user!.id,
        waivedAt: new Date(),
        waiverReason: parsed.data.reason,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_item_removed',
      entityType: 'document',
      entityId: documentId,
      details: {
        itemId,
        text: item.text,
        framework: item.framework,
        frameworkMandatory: item.frameworkMandatory,
        previousStatus: item.status,
        reason: parsed.data.reason,
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  app.post('/:documentId/checklist', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    // §11.1: only an R on this doc (or an admin) can add user items.
    if (!(await actorCanEditChecklist(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({
        error: 'checklist_edit_forbidden',
        message: 'Only the Author (R) or QC (Q) on this document (or an admin) can add checklist items.',
      })
    }
    if (await signatureChainActive(app.prisma, documentId)) return reply.code(409).send(CHECKLIST_CHAIN_ACTIVE)

    const parsed = addCustomSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const instance = await app.prisma.checklistInstance.findUnique({ where: { documentId } })
    if (!instance) {
      return reply.code(409).send({ error: 'conflict', message: 'Fetch /checklist first to materialise the instance' })
    }

    const maxSort = await app.prisma.checklistInstanceItem.aggregate({
      where: { instanceId: instance.id },
      _max: { sortOrder: true },
    })

    const created = await app.prisma.checklistInstanceItem.create({
      data: {
        instanceId: instance.id,
        text: parsed.data.text,
        framework: parsed.data.framework,
        frameworkMandatory: parsed.data.frameworkMandatory,
        stage: parsed.data.stage,
        isUserAdded: true,
        sortOrder: (maxSort._max.sortOrder ?? 0) + 10,
      },
    })

    return reply.code(201).send(created)
  })
}

// Project-scoped checklist route — one endpoint, mounted under /projects
// so the home page can read the rollup without triggering any writes.
export const projectChecklistRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:projectId/checklist-summary', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }

    const project = await app.prisma.project.findUnique({
      where: { id: projectId },
      select: { id: true },
    })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    return computeProjectChecklistSummary(app.prisma, projectId)
  })
}

// Admin-only template management — list + detail + approve/lock. Keeps
// the per-document checklist routes above untouched. UI arrives in Phase 4b.
//
// All endpoints require role='admin'. Tenant-vs-platform scope isn't enforced
// here yet (editing endpoints TBD); platform admins see every project, tenant
// admins see their tenant's projects (via the project query filter below).
export const checklistTemplateAdminRoutes: FastifyPluginAsync = async (app) => {
  // Writes locked to PM — Master Library content governance belongs
  // to the content admin (PM), not the IT Admin. modules: ['A'] keeps
  // the auditor-read-only sweep intact.
  const adminGate = requireAuth({ roles: ['pm'], modules: ['A'] })
  // Reading is open to every Module A user: the Master Library "Checklists" tab is shown to everyone (like Templates
  // and ICH Frameworks), and writers need to see what their documents inherit. Only PMs change templates.
  const readGate = requireAuth({ modules: ['A'] })

  // CW-089: documents look their template up under the underscored type ("csr_full"), so a template stored
  // under the hyphenated spelling ("csr-full") is never used by any document. Editing one would look like
  // changing the checklist and change nothing, so those rows are read-only: every change is refused and
  // points at the real template. (The screen shows them under their type with an "old spelling" mark.)
  const autoCompleteSchemaForCreate = z.string().trim().min(1).max(120)
    .superRefine((v, ctx) => { const why = autoCompleteTagError(v); if (why) ctx.addIssue({ code: 'custom', message: why }) })
    .transform(normaliseAutoCompleteTag)
  const isLegacyType = (type: string) => normalizeDeliverableType(type) !== type
  /** Both spellings of a type, for a lookup that must not miss a row filed under the other one. */
  const sameType = (type: string) => [...new Set([type, normalizeDeliverableType(type), normalizeDeliverableType(type).replace(/_/g, '-')])]
  const legacyTypeBody = (type: string) => ({
    error: 'template_type_legacy',
    message: `This template is filed under the old spelling "${type}". Documents use "${normalizeDeliverableType(type)}", so a change here would never reach them. Edit the "${normalizeDeliverableType(type)}" template instead.`,
    canonicalType: normalizeDeliverableType(type),
  })

  // GET /checklist-templates — list all templates. Platform admin (tenantId
  // null) sees every row; tenant admin only sees platform baselines +
  // overrides owned by projects in their tenant. Ordered: platform
  // baselines first, then project overrides, then by deliverable type and
  // version (desc so the latest is at the top).
  app.get('/', { preHandler: readGate }, async (request) => {
    const actor = request.user!
    // Resolve tenant-scoped visibility — platform admins see all projects.
    let allowedProjectIds: Set<string> | null = null
    if (actor.tenantId != null) {
      const projects = await app.prisma.project.findMany({
        where: { tenantId: actor.tenantId },
        select: { id: true },
      })
      allowedProjectIds = new Set(projects.map(p => p.id))
    }

    const rows = await app.prisma.checklistTemplate.findMany({
      where: allowedProjectIds
        ? { OR: [{ projectId: null }, { projectId: { in: Array.from(allowedProjectIds) } }] }
        : {},
      orderBy: [
        { projectId: 'asc' },           // null first (platform baselines)
        { deliverableType: 'asc' },
        { version: 'desc' },
      ],
      include: { _count: { select: { items: true, instances: true } } },
    })
    // The template library shows who drafted and who approved each version (CW-029).
    const nameOf = await userNames(app.prisma, rows.flatMap(r => [r.createdBy, r.approvedBy]))
    // Which projects use each project checklist (one template, many projects); the baseline serves the rest.
    const linked = await checklistProjectMap(app.prisma)
    const projectsOf = (r: { deliverableType: string; projectId: string | null }) => r.projectId == null ? []
      : (linked.get(`${normalizeDeliverableType(r.deliverableType)}|${r.projectId}`) ?? [r.projectId])
    const projectName = await projectNames(app.prisma, rows.flatMap(projectsOf))

    return rows.map(r => ({
      id: r.id,
      // One spelling on the wire: the screen groups by it. A row stored under the old spelling is marked.
      deliverableType: normalizeDeliverableType(r.deliverableType),
      legacySpelling: isLegacyType(r.deliverableType),
      storedType: r.deliverableType,
      projectId: r.projectId,
      version: r.version,
      effectiveDate: r.effectiveDate.toISOString(),
      changeReason: r.changeReason,
      isCurrent: r.isCurrent,
      templateStatus: r.templateStatus,                       // 'draft' | 'locked'
      approvedBy: r.approvedBy,
      approvedByName: r.approvedBy ? nameOf(r.approvedBy) : null,
      approvedAt: r.approvedAt ? r.approvedAt.toISOString() : null,
      createdBy: r.createdBy,
      createdByName: nameOf(r.createdBy),
      createdAt: r.createdAt.toISOString(),
      itemCount:     r._count.items,
      instanceCount: r._count.instances,
      projects: projectsOf(r).map(id => ({ id, name: projectName(id) })),
    }))
  })

  // GET /checklist-templates/:id — detail with items ordered by stage, then
  // by sortOrder. Any Module A user may read it; same tenant visibility rule. canEdit says whether the caller may
  // change it (PM only).
  app.get('/:templateId', { preHandler: readGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const actor = request.user!

    const template = await app.prisma.checklistTemplate.findUnique({
      where: { id: templateId },
      include: {
        items: { orderBy: [{ stage: 'asc' }, { sortOrder: 'asc' }] },
        _count: { select: { instances: true } },
      },
    })
    if (!template) return reply.code(404).send({ error: 'not_found' })

    // Tenant admins can't peek at other tenants' project overrides.
    if (actor.tenantId != null && template.projectId != null) {
      const project = await app.prisma.project.findUnique({
        where: { id: template.projectId },
        select: { tenantId: true },
      })
      if (!project || project.tenantId !== actor.tenantId) {
        return reply.code(404).send({ error: 'not_found' })
      }
    }

    // A draft's authors (creator + everyone who changed its items) may not approve it (CW-029).
    const authors = template.templateStatus === 'draft' ? [...await templateDraftAuthors(app.audit, template)] : []
    const nameOf = await userNames(app.prisma, [template.createdBy, template.approvedBy, ...authors])
    const usedBy = template.projectId == null ? [] : await projectsUsingChecklist(app.prisma, template.deliverableType, template.projectId)
    const projectName = await projectNames(app.prisma, usedBy)

    return {
      id: template.id,
      deliverableType: normalizeDeliverableType(template.deliverableType),
      legacySpelling: isLegacyType(template.deliverableType),
      storedType: template.deliverableType,
      projectId: template.projectId,
      version: template.version,
      effectiveDate: template.effectiveDate.toISOString(),
      changeReason: template.changeReason,
      isCurrent: template.isCurrent,
      templateStatus: template.templateStatus,
      approvedBy: template.approvedBy,
      approvedByName: template.approvedBy ? nameOf(template.approvedBy) : null,
      approvedAt: template.approvedAt ? template.approvedAt.toISOString() : null,
      createdBy: template.createdBy,
      createdByName: nameOf(template.createdBy),
      createdAt: template.createdAt.toISOString(),
      draftAuthors: authors.map(nameOf),
      canEdit: hasAnyRole(actor, 'pm'),
      canApprove: hasAnyRole(actor, 'pm') && template.templateStatus === 'draft' && !authors.includes(actor.id),
      instanceCount: template._count.instances,
      projects: usedBy.map(id => ({ id, name: projectName(id) })),
      items: template.items.map(it => ({
        id: it.id,
        text: it.text,
        framework: it.framework,
        frameworkMandatory: it.frameworkMandatory,
        ownerRaci: it.ownerRaci,
        stage: it.stage,
        autoCompleteOn: it.autoCompleteOn,
        groupLabel: it.groupLabel,
        itemNumber: it.itemNumber,
        sortOrder: it.sortOrder,
      })),
    }
  })

  // POST /checklist-templates/:id/clone-to-project — create a project-
  // scoped draft override by cloning the platform baseline (or any other
  // template) onto a chosen project. The new row is `(projectId, deliverableType,
  // version=1, templateStatus=draft)` with all items copied. Tenant admins
  // can only clone onto projects in their own tenant; platform admins can
  // target any tenant's project.
  //
  // Refuses when:
  //   - project does not exist                                        → 404
  //   - project belongs to a different tenant (for tenant admins)     → 403
  //   - an override already exists for (project, deliverableType)     → 409
  // Can these projects use the project checklist owned by `currentOwner` (null: a new one)? Each must exist, be in
  // the actor's tenant, and not already use another checklist for the type (a project uses one per type).
  const checkProjectsLinkable = async (actor: AuthenticatedUser, deliverableType: string, projectIds: string[], currentOwner: string | null)
    : Promise<{ status: number; body: Record<string, unknown> } | null> => {
    const projects = await app.prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, tenantId: true, name: true, shortTitle: true } })
    const missing = projectIds.filter(id => !projects.some(p => p.id === id))
    if (missing.length > 0) return { status: 404, body: { error: 'project_not_found', projectIds: missing } }
    if (actor.tenantId != null && projects.some(p => p.tenantId !== actor.tenantId)) {
      return { status: 403, body: { error: 'forbidden', message: 'Cannot link a project outside your tenant.' } }
    }
    const [links, owned] = await Promise.all([
      app.prisma.checklistTemplateProjectLink.findMany({ where: { deliverableType, projectId: { in: projectIds } }, select: { projectId: true, ownerProjectId: true } }),
      app.prisma.checklistTemplate.findMany({ where: { deliverableType: { in: sameType(deliverableType) }, projectId: { in: projectIds } }, select: { projectId: true } }),
    ])
    const taken = [...new Set([
      ...links.filter(l => l.ownerProjectId !== currentOwner).map(l => l.projectId),
      ...owned.map(o => o.projectId!).filter(id => id !== currentOwner),
    ])]
    if (taken.length === 0) return null
    const names = taken.map(id => { const p = projects.find(x => x.id === id); return p?.shortTitle ?? p?.name ?? id })
    return { status: 409, body: {
      error: 'project_has_checklist', projectIds: taken,
      message: `${names.join(', ')} already ${taken.length === 1 ? 'uses' : 'use'} another checklist for this document type. Remove ${taken.length === 1 ? 'it' : 'them'} from that checklist first.`,
    } }
  }

  // PUT /checklist-templates/:id/projects — choose the projects that use a project checklist (all its versions).
  // At least one; the platform baseline has no list (it serves every project without its own checklist). When the
  // owning project is removed, the next project in the list becomes the owner.
  const projectsSchema = z.object({ projectIds: z.array(z.string().min(1)).min(1).max(200) })
  app.put('/:templateId/projects', { preHandler: adminGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const parsed = projectsSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: 'Choose at least one project.', issues: parsed.error.issues })
    const actor = request.user!
    const template = await app.prisma.checklistTemplate.findUnique({ where: { id: templateId }, select: { id: true, deliverableType: true, projectId: true } })
    if (!template) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(template.deliverableType)) return reply.code(409).send(legacyTypeBody(template.deliverableType))
    if (template.projectId == null) {
      return reply.code(409).send({ error: 'baseline_has_no_projects', message: 'The platform baseline is used by every project without its own checklist. Create a new checklist template to choose projects.' })
    }
    const deliverableType = normalizeDeliverableType(template.deliverableType)
    const owner = template.projectId
    const ids = [...new Set(parsed.data.projectIds)]
    const refusal = await checkProjectsLinkable(actor, deliverableType, ids, owner)
    if (refusal) return reply.code(refusal.status).send(refusal.body)

    const before = await projectsUsingChecklist(app.prisma, deliverableType, owner)
    const newOwner = ids.includes(owner) ? owner : ids[0]!
    const ordered = [newOwner, ...ids.filter(id => id !== newOwner)]
    await app.prisma.$transaction(async (tx) => {
      if (newOwner !== owner) {
        await tx.checklistTemplate.updateMany({ where: { deliverableType: { in: sameType(deliverableType) }, projectId: owner }, data: { projectId: newOwner } })
      }
      await tx.checklistTemplateProjectLink.deleteMany({ where: { deliverableType, ownerProjectId: owner } })
      await tx.checklistTemplateProjectLink.createMany({
        data: ordered.map((projectId, i) => ({ deliverableType, projectId, ownerProjectId: newOwner, createdBy: actor.id, createdAt: new Date(Date.now() + i) })),
      })
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'checklist_template_projects_changed',
      entityType: 'checklist_template',
      entityId: template.id,
      details: {
        deliverableType,
        added: ordered.filter(id => !before.includes(id)),
        removed: before.filter(id => !ordered.includes(id)),
        ...(newOwner !== owner ? { ownerFrom: owner, ownerTo: newOwner } : {}),
      },
      ipAddress: request.ip ?? null,
    })

    const projectName = await projectNames(app.prisma, ordered)
    return { projects: ordered.map(id => ({ id, name: projectName(id) })) }
  })

  // POST /checklist-templates — start a new checklist template as a draft, optionally with items imported from a
  // file (the screen parses the CSV and sends rows). With no projects it is the next version of the platform
  // baseline for the type (v1 for a new type). With projects it is a project checklist those projects use (one
  // template, many projects); a project already using a checklist for the type is refused. Like any draft it goes
  // live only when another PM approves it. Refused while the baseline already has an unapproved draft.
  const createTemplateSchema = z.object({
    deliverableType: z.string().trim().regex(/^[a-z][a-z0-9_-]{1,59}$/, 'Use lower-case letters, digits and underscores.'),
    changeReason: z.string().trim().max(500).optional(),
    items: z.array(z.object({
      text: z.string().trim().min(1).max(500),
      framework: z.string().trim().min(1).max(100),
      frameworkMandatory: z.boolean().default(false),
      ownerRaci: z.enum(['R', 'A', 'C', 'Q', 'I']).default('R'),
      stage: stageField,
      autoCompleteOn: autoCompleteSchemaForCreate.nullable().optional(),
    })).max(500).default([]),
    projectIds: z.array(z.string().min(1)).max(200).default([]),
  })
  app.post('/', { preHandler: adminGate }, async (request, reply) => {
    const parsed = createTemplateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const actor = request.user!
    const deliverableType = normalizeDeliverableType(parsed.data.deliverableType)
    const projectIds = [...new Set(parsed.data.projectIds)]
    if (projectIds.length > 0) {
      const refusal = await checkProjectsLinkable(actor, deliverableType, projectIds, null)
      if (refusal) return reply.code(refusal.status).send(refusal.body)
    }
    const owner = projectIds[0] ?? null

    const rows = await app.prisma.checklistTemplate.findMany({
      where: { deliverableType: { in: sameType(deliverableType) }, projectId: owner },
      select: { id: true, version: true, templateStatus: true },
    })
    const draft = rows.find(r => r.templateStatus === 'draft')
    if (draft) {
      return reply.code(409).send({ error: 'draft_exists', draftId: draft.id, message: 'An unapproved draft already exists for this deliverable type — open it and add the items there.' })
    }
    const version = rows.reduce((m, r) => Math.max(m, r.version), 0) + 1
    const items = parsed.data.items

    const created = await app.prisma.$transaction(async (tx) => {
      const t = await tx.checklistTemplate.create({
        data: {
          deliverableType,
          projectId: owner,
          version,
          effectiveDate: new Date(),
          changeReason: parsed.data.changeReason || (items.length > 0
            ? `New template with ${items.length} imported item${items.length === 1 ? '' : 's'} on ${new Date().toISOString().slice(0, 10)}`
            : `New template on ${new Date().toISOString().slice(0, 10)}`),
          isCurrent: false,                                   // becomes current on approve
          templateStatus: 'draft',
          createdBy: actor.id,
        },
      })
      if (items.length > 0) {
        await tx.checklistTemplateItem.createMany({
          data: items.map((it, i) => ({
            templateId: t.id,
            text: it.text,
            framework: it.framework,
            frameworkMandatory: it.frameworkMandatory,
            ownerRaci: it.ownerRaci,
            stage: it.stage,
            autoCompleteOn: it.autoCompleteOn ?? null,
            sortOrder: (i + 1) * 10,
          })),
        })
      }
      if (projectIds.length > 0) {
        await tx.checklistTemplateProjectLink.createMany({
          data: projectIds.map(projectId => ({ deliverableType, projectId, ownerProjectId: owner!, createdBy: actor.id })),
        })
      }
      return t
    }).catch((err: unknown) => {
      if ((err as { code?: string })?.code === 'P2002') return null
      throw err
    })
    if (!created) {
      return reply.code(409).send({ error: 'draft_exists', message: 'Another checklist for this document type was just created — refresh the list.' })
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'checklist_template_created',
      entityType: 'checklist_template',
      entityId: created.id,
      details: { deliverableType, projectId: owner, projectIds, version, itemCount: items.length },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  const cloneSchema = z.object({ projectId: z.string().min(1) })
  app.post('/:templateId/clone-to-project', { preHandler: adminGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const parsed = cloneSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const actor = request.user!
    const source = await app.prisma.checklistTemplate.findUnique({
      where: { id: templateId },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    })
    if (!source) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(source.deliverableType)) return reply.code(409).send(legacyTypeBody(source.deliverableType))

    const project = await app.prisma.project.findUnique({
      where: { id: parsed.data.projectId },
      select: { id: true, tenantId: true, name: true, shortTitle: true },
    })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    // Tenant isolation: tenant-scoped admins can't clone onto other tenants.
    if (actor.tenantId != null && project.tenantId !== actor.tenantId) {
      return reply.code(403).send({ error: 'forbidden', message: 'Cannot clone into a project outside your tenant.' })
    }

    // Reject if an override (any version) already exists on this project.
    const existing = await app.prisma.checklistTemplate.findFirst({
      where: { deliverableType: { in: sameType(source.deliverableType) }, projectId: project.id },
      select: { id: true, version: true, templateStatus: true },
    })
    if (existing) {
      return reply.code(409).send({
        error: 'override_exists',
        existingTemplateId: existing.id,
        message: 'This project already has a checklist template for this deliverable type — edit that one instead.',
      })
    }
    const usesOther = await app.prisma.checklistTemplateProjectLink.findUnique({
      where: { deliverableType_projectId: { deliverableType: normalizeDeliverableType(source.deliverableType), projectId: project.id } },
      select: { ownerProjectId: true },
    })
    if (usesOther) {
      return reply.code(409).send({
        error: 'override_exists',
        message: 'This project already uses a project checklist for this document type — edit that one, or remove the project from it first.',
      })
    }

    // A project override starts at v1 of its own sequence (unique per deliverableType + projectId + version).
    // Two clicks racing past the check above meet the unique index: answer that like the check does, never with
    // the database's own message.
    const created = await app.prisma.$transaction(async (tx) => {
      const t = await tx.checklistTemplate.create({
        data: {
          deliverableType: normalizeDeliverableType(source.deliverableType),
          projectId: project.id,
          version: 1,
          effectiveDate: new Date(),
          changeReason: `Project override cloned from ${source.projectId == null ? 'platform baseline' : 'template'} v${source.version} on ${new Date().toISOString().slice(0, 10)}`,
          isCurrent: false,                                   // becomes current on approve
          templateStatus: 'draft',
          createdBy: actor.id,
        },
      })
      if (source.items.length > 0) {
        await tx.checklistTemplateItem.createMany({
          data: source.items.map(it => ({
            templateId: t.id,
            text: it.text,
            framework: it.framework,
            frameworkMandatory: it.frameworkMandatory,
            ownerRaci: it.ownerRaci,
            stage: it.stage,
            autoCompleteOn: it.autoCompleteOn,
            groupLabel: it.groupLabel,
            itemNumber: it.itemNumber,
            sortOrder: it.sortOrder,
          })),
        })
      }
      await tx.checklistTemplateProjectLink.create({
        data: { deliverableType: t.deliverableType, projectId: project.id, ownerProjectId: project.id, createdBy: actor.id },
      })
      return t
    }).catch((err: unknown) => {
      if ((err as { code?: string })?.code === 'P2002') return null
      throw err
    })
    if (!created) {
      return reply.code(409).send({
        error: 'override_exists',
        message: 'This project already has a checklist template for this deliverable type — edit that one instead.',
      })
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'checklist_template_project_override_created',
      entityType: 'checklist_template',
      entityId: created.id,
      details: {
        deliverableType: created.deliverableType,
        projectId: project.id,
        projectName: project.shortTitle ?? project.name,
        clonedFromId: source.id,
        clonedFromProjectId: source.projectId,
        clonedFromVersion: source.version,
        itemCount: source.items.length,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  // POST /checklist-templates/:id/bump-draft — clone a locked template
  // into a new draft version so an Admin can customise without touching
  // the live row. Fails if the source template is already a draft
  // (409 — finish the existing draft first).
  app.post('/:templateId/bump-draft', { preHandler: adminGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const source = await app.prisma.checklistTemplate.findUnique({
      where: { id: templateId },
      include: { items: { orderBy: { sortOrder: 'asc' } } },
    })
    if (!source) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(source.deliverableType)) return reply.code(409).send(legacyTypeBody(source.deliverableType))
    if (source.templateStatus === 'draft') {
      return reply.code(409).send({ error: 'already_draft', message: 'This template is already a draft.' })
    }
    // Also refuse if a sibling draft exists on the same (deliverableType, projectId)
    const sibling = await app.prisma.checklistTemplate.findFirst({
      where: {
        deliverableType: source.deliverableType,
        projectId: source.projectId,
        templateStatus: 'draft',
      },
    })
    if (sibling) {
      return reply.code(409).send({ error: 'draft_exists', draftId: sibling.id, message: 'An unapproved draft already exists for this type.' })
    }

    // Determine next version — max over the (deliverableType, projectId) set.
    const existing = await app.prisma.checklistTemplate.findMany({
      where: { deliverableType: source.deliverableType, projectId: source.projectId },
      select: { version: true },
    })
    const nextVersion = existing.reduce((m, r) => Math.max(m, r.version), 0) + 1

    const draft = await app.prisma.$transaction(async (tx) => {
      const t = await tx.checklistTemplate.create({
        data: {
          deliverableType: source.deliverableType,
          projectId: source.projectId,
          version: nextVersion,
          effectiveDate: new Date(),
          changeReason: `Draft branched from v${source.version} on ${new Date().toISOString().slice(0, 10)}`,
          isCurrent: false,
          templateStatus: 'draft',
          createdBy: request.user!.id,
        },
      })
      if (source.items.length > 0) {
        await tx.checklistTemplateItem.createMany({
          data: source.items.map(it => ({
            templateId: t.id,
            text: it.text,
            framework: it.framework,
            frameworkMandatory: it.frameworkMandatory,
            ownerRaci: it.ownerRaci,
            stage: it.stage,
            autoCompleteOn: it.autoCompleteOn,
            groupLabel: it.groupLabel,
            itemNumber: it.itemNumber,
            sortOrder: it.sortOrder,
          })),
        })
      }
      return t
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_draft_created',
      entityType: 'checklist_template',
      entityId: draft.id,
      details: {
        deliverableType: draft.deliverableType,
        projectId: draft.projectId,
        version: draft.version,
        clonedFromId: source.id,
        clonedFromVersion: source.version,
        itemCount: source.items.length,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(draft)
  })

  // POST /checklist-templates/:id/items — add a new item to a draft.
  // Fails if the template is locked (admins must bump a new draft first).
  // An auto-complete rule: one of the old triggers or a tagged strategy (auto-complete-tag.ts), stored normalised.
  const autoCompleteSchema = z.string().trim().min(1).max(120)
    .superRefine((v, ctx) => { const why = autoCompleteTagError(v); if (why) ctx.addIssue({ code: 'custom', message: why }) })
    .transform(normaliseAutoCompleteTag)
  const addItemSchema = z.object({
    text: z.string().min(1).max(500),
    framework: z.string().min(1).max(100),
    frameworkMandatory: z.boolean().default(false),
    ownerRaci: z.enum(['R', 'A', 'C', 'Q', 'I']).default('R'),
    stage: stageField,
    autoCompleteOn: autoCompleteSchema.nullable().optional(),
  })
  app.post('/:templateId/items', { preHandler: adminGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const parsed = addItemSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const template = await app.prisma.checklistTemplate.findUnique({ where: { id: templateId } })
    if (!template) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(template.deliverableType)) return reply.code(409).send(legacyTypeBody(template.deliverableType))
    if (template.templateStatus === 'locked') {
      return reply.code(409).send({ error: 'template_locked', message: 'Locked templates are immutable — bump a new draft first.' })
    }

    const maxSort = await app.prisma.checklistTemplateItem.aggregate({
      where: { templateId },
      _max: { sortOrder: true },
    })
    const sortOrder = (maxSort._max.sortOrder ?? 0) + 10

    const created = await app.prisma.checklistTemplateItem.create({
      data: {
        templateId,
        text: parsed.data.text,
        framework: parsed.data.framework,
        frameworkMandatory: parsed.data.frameworkMandatory,
        ownerRaci: parsed.data.ownerRaci,
        stage: parsed.data.stage,
        autoCompleteOn: parsed.data.autoCompleteOn ?? null,
        sortOrder,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_item_added',
      entityType: 'checklist_template',
      entityId: templateId,
      details: { itemId: created.id, text: created.text, stage: created.stage, ownerRaci: created.ownerRaci },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  // PATCH /checklist-template-items/:id — edit any editable field on a
  // draft item. Locked templates are rejected.
  const patchItemSchema = z.object({
    text: z.string().min(1).max(500).optional(),
    framework: z.string().min(1).max(100).optional(),
    frameworkMandatory: z.boolean().optional(),
    ownerRaci: z.enum(['R', 'A', 'C', 'Q', 'I']).optional(),
    stage: stageField.optional(),
    autoCompleteOn: autoCompleteSchema.nullable().optional(),
  })
  app.patch('/items/:itemId', { preHandler: adminGate }, async (request, reply) => {
    const { itemId } = request.params as { itemId: string }
    const parsed = patchItemSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await app.prisma.checklistTemplateItem.findUnique({
      where: { id: itemId },
      include: { template: true },
    })
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(item.template.deliverableType)) return reply.code(409).send(legacyTypeBody(item.template.deliverableType))
    if (item.template.templateStatus === 'locked') {
      return reply.code(409).send({ error: 'template_locked', message: 'Locked templates are immutable — bump a new draft first.' })
    }

    const data: Record<string, unknown> = {}
    if (parsed.data.text !== undefined)                data.text               = parsed.data.text
    if (parsed.data.framework !== undefined)           data.framework          = parsed.data.framework
    if (parsed.data.frameworkMandatory !== undefined)  data.frameworkMandatory = parsed.data.frameworkMandatory
    if (parsed.data.ownerRaci !== undefined)           data.ownerRaci          = parsed.data.ownerRaci
    if (parsed.data.stage !== undefined)               data.stage              = parsed.data.stage
    if (parsed.data.autoCompleteOn !== undefined)      data.autoCompleteOn     = parsed.data.autoCompleteOn

    const updated = await app.prisma.checklistTemplateItem.update({ where: { id: itemId }, data })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_item_updated',
      entityType: 'checklist_template',
      entityId: item.templateId,
      details: { itemId, changedFields: Object.keys(data) },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // DELETE /checklist-template-items/:id — remove an item from a draft.
  // Guard rails:
  //   - locked template → 409
  //   - framework-mandatory item → 409 (admins must waive on the instance,
  //     not delete from the template, so Part 11 reviewers can still see
  //     the item existed on prior document copies).
  app.delete('/items/:itemId', { preHandler: adminGate }, async (request, reply) => {
    const { itemId } = request.params as { itemId: string }
    const item = await app.prisma.checklistTemplateItem.findUnique({
      where: { id: itemId },
      include: { template: true },
    })
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(item.template.deliverableType)) return reply.code(409).send(legacyTypeBody(item.template.deliverableType))
    if (item.template.templateStatus === 'locked') {
      return reply.code(409).send({ error: 'template_locked', message: 'Locked templates are immutable — bump a new draft first.' })
    }
    if (item.frameworkMandatory) {
      return reply.code(409).send({ error: 'mandatory_item', message: 'Framework-mandatory items can\'t be deleted; waive on the instance instead.' })
    }

    await app.prisma.checklistTemplateItem.delete({ where: { id: itemId } })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_item_deleted',
      entityType: 'checklist_template',
      entityId: item.templateId,
      details: { itemId, text: item.text, stage: item.stage },
      ipAddress: request.ip ?? null,
    })

    return reply.code(204).send()
  })

  // POST /checklist-template-items/:id/move — move an item up or down
  // within its stage group. Swaps sortOrder with the neighbour. Only
  // moves within the same stage (changing stage goes through PATCH).
  const moveSchema = z.object({ direction: z.enum(['up', 'down']) })
  app.post('/items/:itemId/move', { preHandler: adminGate }, async (request, reply) => {
    const { itemId } = request.params as { itemId: string }
    const parsed = moveSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await app.prisma.checklistTemplateItem.findUnique({
      where: { id: itemId },
      include: { template: true },
    })
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(item.template.deliverableType)) return reply.code(409).send(legacyTypeBody(item.template.deliverableType))
    if (item.template.templateStatus === 'locked') {
      return reply.code(409).send({ error: 'template_locked', message: 'Locked templates are immutable — bump a new draft first.' })
    }

    // Find the neighbour in the same stage with the next/prev sortOrder.
    const neighbour = await app.prisma.checklistTemplateItem.findFirst({
      where: {
        templateId: item.templateId,
        stage: item.stage,
        id: { not: item.id },
        sortOrder: parsed.data.direction === 'up'
          ? { lt: item.sortOrder }
          : { gt: item.sortOrder },
      },
      orderBy: { sortOrder: parsed.data.direction === 'up' ? 'desc' : 'asc' },
    })
    if (!neighbour) {
      return reply.code(409).send({ error: 'at_boundary', message: `Item is already at the ${parsed.data.direction === 'up' ? 'top' : 'bottom'} of its stage.` })
    }

    // Atomic swap.
    await app.prisma.$transaction([
      app.prisma.checklistTemplateItem.update({ where: { id: item.id },      data: { sortOrder: neighbour.sortOrder } }),
      app.prisma.checklistTemplateItem.update({ where: { id: neighbour.id }, data: { sortOrder: item.sortOrder } }),
    ])

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_item_reordered',
      entityType: 'checklist_template',
      entityId: item.templateId,
      details: { itemId: item.id, direction: parsed.data.direction, swappedWithId: neighbour.id, stage: item.stage },
      ipAddress: request.ip ?? null,
    })

    return { ok: true }
  })

  // POST /checklist-templates/:id/approve — approve + lock a draft. The
  // 2026-10-27 Phase-1 shipped this before any UI existed so the gates
  // could rely on a locked template; the Phase-4b admin UI drives it now.
  // Side-effect on approve: the newly-locked template becomes the current
  // one for its (deliverableType, projectId) scope. Any previous current
  // row is demoted so new documents clone the fresh template.
  app.post('/:templateId/approve', { preHandler: adminGate }, async (request, reply) => {
    const { templateId } = request.params as { templateId: string }
    const template = await app.prisma.checklistTemplate.findUnique({
      where: { id: templateId },
    })
    if (!template) return reply.code(404).send({ error: 'not_found' })
    if (isLegacyType(template.deliverableType)) return reply.code(409).send(legacyTypeBody(template.deliverableType))
    if (template.templateStatus === 'locked') {
      return reply.code(409).send({ error: 'already_locked', message: 'This template is already locked.' })
    }
    // Approval cycle (CW-029): the approver must not be an author of the draft.
    if ((await templateDraftAuthors(app.audit, template)).has(request.user!.id)) {
      return reply.code(403).send(TEMPLATE_SELF_APPROVAL)
    }

    const approvedAt = new Date()
    const updated = await app.prisma.$transaction(async (tx) => {
      // Demote any sibling current template on the same (type, projectId)
      // so there's exactly one row with isCurrent=true at the end.
      await tx.checklistTemplate.updateMany({
        where: {
          deliverableType: template.deliverableType,
          projectId: template.projectId,
          isCurrent: true,
          id: { not: templateId },
        },
        data: { isCurrent: false },
      })
      return tx.checklistTemplate.update({
        where: { id: templateId },
        data: {
          templateStatus: 'locked',
          isCurrent: true,
          approvedBy: request.user!.id,
          approvedAt: approvedAt,
          // The version takes effect when it is approved: from now on new documents get it.
          effectiveDate: approvedAt,
        },
      })
    })

    // In-flight documents keep their checklist; their Authors and PMs are told a newer
    // version is available (FR-A-001c / AC-A-014). A notification failure never undoes the approval.
    let notifiedDocuments: string[] = []
    try {
      notifiedDocuments = await notifyChecklistTemplateUpdate(app.prisma, app.notifications, updated)
    } catch (err) {
      request.log.warn({ err, templateId: updated.id }, 'checklist template update notifications failed')
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'checklist_template_approved',
      entityType: 'checklist_template',
      entityId: updated.id,
      details: {
        deliverableType: updated.deliverableType,
        projectId: updated.projectId,
        version: updated.version,
        authoredBy: template.createdBy,
        inFlightDocumentsNotified: notifiedDocuments.length,
      },
      ipAddress: request.ip ?? null,
    })

    return { ...updated, inFlightDocumentsNotified: notifiedDocuments.length }
  })
}

/** Batched id → name lookup; an unknown id shows as itself. */
async function userNames(prisma: FastifyInstanceType, ids: Array<string | null | undefined>): Promise<(id: string) => string> {
  const unique = [...new Set(ids.filter((v): v is string => !!v))]
  const users = unique.length ? await prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } }) : []
  const byId = new Map(users.map(u => [u.id, u.name]))
  return (id: string) => byId.get(id) ?? id
}

/** Batched project id → short title (or name); an unknown id shows as itself. */
async function projectNames(prisma: FastifyInstanceType, ids: Array<string | null | undefined>): Promise<(id: string) => string> {
  const unique = [...new Set(ids.filter((v): v is string => !!v))]
  const rows = unique.length ? await prisma.project.findMany({ where: { id: { in: unique } }, select: { id: true, name: true, shortTitle: true } }) : []
  const byId = new Map(rows.map(p => [p.id, p.shortTitle ?? p.name]))
  return (id: string) => byId.get(id) ?? id
}

async function loadItem(prisma: FastifyInstanceType, documentId: string, itemId: string) {
  return prisma.checklistInstanceItem.findFirst({
    where: {
      id: itemId,
      instance: { documentId },
    },
  })
}

// Narrow Prisma type alias — avoids repeating the full PrismaClient type.
type FastifyInstanceType = import('@prisma/client').PrismaClient
