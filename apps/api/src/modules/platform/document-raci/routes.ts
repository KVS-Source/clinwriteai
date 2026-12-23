// DocumentRaci routes — the authoritative per-document ACL.
//
// Prefix: '/documents'. Routes:
//   GET    /:documentId/raci                     list rows (active + removed)
//   POST   /:documentId/raci                     add a RACI row
//   DELETE /:documentId/raci/:raciId             soft-remove a row (sets removedAt)
//
// Enforcement lives in service.ts (validateRaciInsert). The route layer
// handles HTTP shape, audit emission, and the `admin.self_grant` event
// when a tenant-admin assigns themselves — see
// docs/roles-and-permissions.md §4.2.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth, hasAnyRole, onlyRolesIn } from '../../../auth/rbac.js'
import { validateRaciInsert, VALID_LETTERS, type RaciLetter } from './service.js'
import { notifyRaciAssigned } from './notify-assigned.js'
import { startChainWhenReviewDone } from '../../clinical-writing/signatures/auto-start.js'
import { activeWorkflowChain, authorReviewerEsignEnabled, checkSignerCredential, hasSigned, notifyApproversReady, openWorkflowChain, recordWorkflowSignature, signatureAuditEntry } from '../../clinical-writing/signatures/workflow-chain.js'
import { PASSWORD_MAX_LENGTH } from '../../../auth/password.js'
import { approvalRoundState, bounceToAuthoring, qcRoundState, reviewRoundState } from './return-to-authoring.js'
import { advanceReviewStage, recheckRoundAfterRaciChange } from './round-recheck.js'
import { canTransitionDocument, type DocumentStatus } from '../../clinical-writing/document-status.js'
import { actorCanAddAuthors, actorCanEditRaciAssignments, actorIsDocumentAuthor, commentsUnresolved, countUnresolvedComments, NUDGE_FORBIDDEN, RACI_LOCKED_ROLES, RACI_CHAIN_ACTIVE, signatureChainActive, actorTakesPartNextRound, TAKES_PART_NEXT_ROUND, documentIsSigned, RACI_DOCUMENT_SIGNED } from './access.js'
import { DocumentService } from '../../clinical-writing/documents/service.js'
import { listPendingCohort, nudgePendingCohort } from './nudge.js'
import { PROJECT_CLOSED, documentProjectIsClosed } from '../../projects/closed.js'
import { canSeeDocument } from '../../projects/visibility.js'
import { isSequentialReview, reviewersAhead, reviewersWhoseTurnItIs } from './review-order.js'
import { sendToApproval, sendToQc } from './qc-step.js'
import { notifyReviewFinished } from './qc-notify.js'

const nudgeSchema = z.object({
  targetUserIds: z.array(z.string().min(1)).max(50).optional(),
  channels:      z.array(z.enum(['in_app', 'email'])).optional(),
  message:       z.string().max(500).optional(),
})

const completeSchema = z.object({
  signatureId: z.string().min(1).nullable().optional(),
  // Marking a review done signs the document as its Reviewer (signatures/workflow-chain.ts).
  password:   z.string().max(PASSWORD_MAX_LENGTH).optional(),
  localTime:  z.string().trim().min(1).max(100).optional(),
  deviceInfo: z.string().max(500).optional(),
})

// The note may be empty here: it is required for everyone but QC, and for QC when they have no comment of their own
// (checked below, once the row's letter is known).
const rejectSchema = z.object({
  note: z.string().trim().max(2000),
})

/** What a QC's return says when they gave no note: their own comments already say what to fix. */
const QC_COMMENTS_NOTE = 'Returned by QC. See the QC comments for what to fix.'

// A document can be returned to authoring from any review stage (QC only while it is in QC).
const REJECTABLE_STATUSES: ReadonlySet<string> = new Set(['in_review', 'in_qc', 'crm_in_progress', 'pending_signature'])

const signatureSchema = z.object({
  signatureRequired: z.boolean(),
  signatureMeaning:  z.string().min(1).nullable().optional(),
})

const insertSchema = z.object({
  userId: z.string().min(1),
  letter: z.enum(VALID_LETTERS as readonly ['R', 'A', 'C', 'I', 'Q']),
  sectionId: z.string().min(1).nullable().optional(),
  approvalOrder: z.number().int().min(1).nullable().optional(),
  signatureRequired: z.boolean().optional(),
  signatureMeaning: z.string().min(1).nullable().optional(),
  // Required only when the assignment is a tenant-admin self-grant.
  // Captured on the admin.self_grant audit event. Rejected (400) when
  // the branch triggers but reason is missing.
  selfGrantReason: z.string().min(1).optional(),
})

type RaciAuditSnapshot = {
  documentId: string
  userId: string
  letter: RaciLetter
  sectionId: string | null
  approvalOrder: number | null
  signatureRequired: boolean
  signatureMeaning: string | null
  assignedBy: string
}

export const documentRaciRoutes: FastifyPluginAsync = async (app) => {
  const svc = new DocumentService(app.prisma)
  // A fixed chain: see signatureChainActive (access.ts). A person can still remove their own assignment.
  const activeChainBlocks = (documentId: string) => signatureChainActive(app.prisma, documentId)

  // The Reviewer line of a document (see review-order.ts) and the tell-the-next-reviewer notification.
  const reviewOrderRows = (documentId: string) => app.prisma.documentRaci.findMany({
    where:  { documentId, letter: 'C' },
    select: { userId: true, letter: true, approvalOrder: true, reviewedAt: true, removedAt: true },
  })
  const userNamesById = async (ids: string[]) => {
    const users = ids.length ? await app.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []
    return new Map(users.map(u => [u.id, u.name]))
  }
  const notifyReviewTurn = async (args: { documentId: string; title: string; projectId: string; userIds: string[]; sequential: boolean }) => {
    for (const recipientId of args.userIds) {
      try {
        await app.notifications.send({
          recipientId,
          kind:     'review_requested',
          title:    args.sequential ? `It's your turn to review "${args.title}"` : `Your review is needed on "${args.title}"`,
          body:     args.sequential ? 'The reviewers before you have finished. Open Reviewer View to review.' : 'Open Reviewer View to review.',
          linkPath: `/projects/${args.projectId}/clinical-writing/documents/${args.documentId}/review`,
          payload:  { documentId: args.documentId, projectId: args.projectId, sequential: args.sequential },
        })
      } catch (err) {
        app.log.warn({ err, documentId: args.documentId, recipientId }, 'review_requested notification failed')
      }
    }
  }
  const CHAIN_ACTIVE = RACI_CHAIN_ACTIVE

  app.get('/:documentId/raci', { preHandler: requireAuth() }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const document = await app.prisma.document.findUnique({ where: { id: documentId }, select: { id: true } })
    if (!document) return reply.code(404).send({ error: 'document_not_found' })

    const rows = await app.prisma.documentRaci.findMany({
      where: { documentId },
      orderBy: [{ letter: 'asc' }, { assignedAt: 'asc' }],
    })
    // Carry each assignee's name: the client's only other source is the admin-only,
    // tenant-scoped /admin/users, so contributors (and admins of another tenant)
    // otherwise see raw user ids.
    const users = await app.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map(r => r.userId))] } },
      select: { id: true, name: true },
    })
    const nameById = new Map(users.map(u => [u.id, u.name]))
    return rows.map(r => ({ ...r, userName: nameById.get(r.userId) ?? null }))
  })

  // Whether the caller may change this document's RACI — lets the panel render
  // read-only up front instead of failing every click with a 403.
  app.get('/:documentId/raci/can-edit', { preHandler: requireAuth() }, async (request) => {
    const { documentId } = request.params as { documentId: string }
    // chainActive: a signature chain is in progress, so assignments are fixed for now (the panel says why).
    // canAddAuthors: may add authors (R) even without canEdit — a PM (actorCanAddAuthors).
    const [canEdit, canAddAuthors, chainActive] = await Promise.all([
      actorCanEditRaciAssignments(app.prisma, request.user!, documentId),
      actorCanAddAuthors(app.prisma, request.user!, documentId),
      signatureChainActive(app.prisma, documentId),
    ])
    return { canEdit, canAddAuthors, chainActive }
  })

  app.post('/:documentId/raci', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    if (await documentIsSigned(app.prisma, documentId)) return reply.code(409).send(RACI_DOCUMENT_SIGNED)
    const parsed = insertSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    }

    const actor = request.user!
    const isActorTenantAdmin = hasAnyRole(actor, 'tenant-admin', 'admin')

    // §5a: only R-on-this-doc can edit RACI on the doc (never admins). A PM may add authors (R) only.
    const mayAssign = parsed.data.letter === 'R'
      ? await actorCanAddAuthors(app.prisma, actor, documentId)
      : await actorCanEditRaciAssignments(app.prisma, actor, documentId)
    if (!mayAssign) {
      return reply.code(403).send({
        error: 'raci_edit_forbidden',
        message: hasAnyRole(actor, 'pm')
          ? 'Only the Project Manager listed on this project can add authors (R), and only an author on this document can assign the other roles.'
          : 'Only an author (R) on this document can assign RACI. Ask the lead writer.',
      })
    }
    if (await activeChainBlocks(documentId)) return reply.code(409).send(CHAIN_ACTIVE)
    const sectionId = parsed.data.sectionId ?? null
    const approvalOrder = parsed.data.approvalOrder ?? null
    // Default signature_required: true for A (per §3.2), false otherwise.
    // Q defaults false but QC-release gates commonly turn it on in the UI.
    const signatureRequired = parsed.data.signatureRequired ?? (parsed.data.letter === 'A')
    // The defaulted A signature needs a meaning too, or the insert fails its own
    // validation — 'Medical approval' matches the RACI panel's default for A.
    const signatureMeaning = parsed.data.signatureMeaning
      ?? (signatureRequired && parsed.data.signatureRequired === undefined ? 'Medical approval' : null)

    const validation = await validateRaciInsert(app.prisma, {
      documentId,
      userId: parsed.data.userId,
      letter: parsed.data.letter,
      sectionId,
      approvalOrder,
      signatureRequired,
      signatureMeaning,
      assignedBy: actor.id,
      isActorTenantAdmin,
      autoGrantCapability: true,
    })

    if (!validation.ok) {
      // Map every failure kind to an HTTP shape. Keeps the route-level
      // branching here rather than spreading HTTP concerns into the service.
      const failure = validation.failure
      switch (failure.kind) {
        case 'invalid_letter':
          return reply.code(400).send({ error: 'invalid_letter', letter: failure.letter })
        case 'user_not_found':
          return reply.code(400).send({ error: 'user_not_found', userId: failure.userId })
        case 'document_not_found':
          return reply.code(404).send({ error: 'document_not_found' })
        case 'missing_capability':
          return reply.code(422).send({
            error: 'missing_capability',
            message: `Letter ${failure.letter} requires capability ${failure.required}`,
            required: failure.required,
          })
        case 'self_grant_denied':
          return reply.code(422).send({ error: 'self_grant_denied', message: failure.reason })
        case 'role_cannot_author':
          return reply.code(422).send({
            error: 'role_cannot_author',
            message: 'An admin cannot be assigned as an author (R) of a document.',
          })
        case 'pm_not_contributor':
          return reply.code(422).send({
            error: 'pm_not_contributor',
            message: 'A project manager can be assigned in the RACI only if they are also a Contributor.',
          })
        case 'duplicate_letter_on_section':
          return reply.code(409).send({
            error: 'duplicate_letter_on_section',
            message: `User already holds letter ${failure.existingLetter} on this section`,
            existingLetter: failure.existingLetter,
          })
        case 'whole_doc_vs_section_conflict':
          return reply.code(409).send({
            error: 'whole_doc_vs_section_conflict',
            message: 'User cannot hold a whole-document letter alongside a per-section letter on the same document',
          })
        case 'approval_order_requires_a_letter':
          return reply.code(400).send({
            error: 'approval_order_requires_a_letter',
            message: 'approvalOrder is only valid when letter = A',
          })
        case 'signature_meaning_required':
          return reply.code(400).send({
            error: 'signature_meaning_required',
            message: 'signatureMeaning is required when signatureRequired = true',
          })
      }
    }

    // --- Self-grant branch audit (per §4.2) --------------------------
    const isSelfGrant = parsed.data.userId === actor.id
    const isAdminSelfGrant = isSelfGrant && isActorTenantAdmin
    if (isAdminSelfGrant && !parsed.data.selfGrantReason) {
      return reply.code(400).send({
        error: 'self_grant_reason_required',
        message: 'A tenant-admin granting themselves a RACI letter must supply selfGrantReason',
      })
    }

    // Assignee lacked the letter's capability: the picker offers every non-admin,
    // so assigning grants it (audited as its own event, like a User Management change).
    if (validation.grant) {
      const grant = validation.grant
      const target = await app.prisma.user.update({
        where: { id: parsed.data.userId },
        data: { capabilities: { push: grant } },
        select: { capabilities: true },
      })
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'user.capability_granted',
        entityType: 'user',
        entityId: parsed.data.userId,
        details: { capability: grant, capabilities: target.capabilities, reason: 'raci_assignment', documentId, letter: parsed.data.letter },
        ipAddress: request.ip ?? null,
      })
    }

    // Re-assigning someone who was removed from this letter: the soft-removed row
    // still holds the (document, user, letter, section) unique key, so a plain
    // create would fail. Revive that row as a fresh assignment instead.
    const [removed] = await app.prisma.documentRaci.findMany({
      where: { documentId, userId: parsed.data.userId, letter: parsed.data.letter, sectionId, removedAt: { not: null } },
      select: { id: true },
      take: 1,
    })
    const fields = { approvalOrder, signatureRequired, signatureMeaning, assignedBy: actor.id }
    const created = removed
      ? await app.prisma.documentRaci.update({
          where: { id: removed.id },
          data: {
            ...fields,
            assignedAt: new Date(), removedAt: null,
            submittedAt: null, reviewedAt: null, approvedAt: null, signatureId: null, rejectedAt: null, rejectionNote: null,
          },
        })
      : await app.prisma.documentRaci.create({
          data: { documentId, userId: parsed.data.userId, letter: parsed.data.letter, sectionId, ...fields },
        })

    const after: RaciAuditSnapshot = {
      documentId,
      userId: parsed.data.userId,
      letter: parsed.data.letter,
      sectionId,
      approvalOrder,
      signatureRequired,
      signatureMeaning,
      assignedBy: actor.id,
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'document_raci.assigned',
      entityType: 'document_raci',
      entityId: created.id,
      details: { ...after, raciId: created.id },
      ipAddress: request.ip ?? null,
    })

    // Tell the person they were put on the document (not when assigning yourself).
    await notifyRaciAssigned(app, {
      recipientId: parsed.data.userId, actorId: actor.id, documentId, letter: parsed.data.letter, sectionId,
    })

    // The document may already be waiting for signature with no chain because it had no Approver when the last
    // Reviewer finished. Adding the first Approver retries the automatic start (a no-op in any other status,
    // or when a chain is already running). Never fails the assignment.
    if (parsed.data.letter === 'A') {
      try {
        if (authorReviewerEsignEnabled()) {
          await startChainWhenReviewDone(app, { documentId, actorId: actor.id, ipAddress: request.ip ?? null })
        } else {
          // Author / Reviewer signing is off: the running chain is opened empty (no older "Approvers first" chain).
          const waiting = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true } })
          if (waiting?.status === 'pending_signature') {
            const opened = await openWorkflowChain(app, { documentId, actorId: actor.id, ipAddress: request.ip ?? null })
            if (opened) await notifyApproversReady(app, documentId, actor.id)
          }
        }
      } catch (err) {
        app.log.warn({ err, documentId }, 'automatic signature chain start failed')
      }
    }

    // Adding someone can't finish a round by itself, but checking keeps every RACI change on the same rule
    // (round-recheck.ts). Someone added after their own step has passed takes part from the next round.
    await recheckRoundAfterRaciChange(app, svc, { documentId, actorId: actor.id, ip: request.ip ?? null })

    if (isAdminSelfGrant) {
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'admin.self_grant',
        entityType: 'document_raci',
        entityId: created.id,
        details: {
          documentId,
          letter: parsed.data.letter,
          sectionId,
          reason: parsed.data.selfGrantReason!,
          raciId: created.id,
        },
        ipAddress: request.ip ?? null,
      })
    }

    return reply.code(201).send(created)
  })

  app.delete('/:documentId/raci/:raciId', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId, raciId } = request.params as { documentId: string; raciId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    if (await documentIsSigned(app.prisma, documentId)) return reply.code(409).send(RACI_DOCUMENT_SIGNED)
    const existing = await app.prisma.documentRaci.findUnique({ where: { id: raciId } })
    if (!existing || existing.documentId !== documentId) {
      return reply.code(404).send({ error: 'not_found' })
    }
    if (existing.removedAt) {
      return reply.code(409).send({ error: 'already_removed' })
    }

    const actor = request.user!

    // §5a: only R-on-this-doc can remove RACI rows (never admins / PMs). Exception:
    // a user can always remove their own row (self-opt-out) — otherwise a
    // reviewer couldn't excuse themselves from a doc.
    const isSelfRow = existing.userId === actor.id
    if (!isSelfRow && !(await actorCanEditRaciAssignments(app.prisma, actor, documentId))) {
      return reply.code(403).send({
        error: 'raci_edit_forbidden',
        message: 'Only an author (R) on this document can remove other users\' RACI assignments.',
      })
    }
    if (!isSelfRow && (await activeChainBlocks(documentId))) return reply.code(409).send(CHAIN_ACTIVE)

    // Removing an author. A document must keep someone able to edit it, and since the assignee can
    // edit whether or not they hold an R row, removing the assignee hands the document to the next
    // author; otherwise they would keep editing after being "removed".
    let newAssignee: string | null = null
    let previousAssignee: string | null = null
    if (existing.letter === 'R') {
      const [doc, otherRows] = await Promise.all([
        app.prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
        app.prisma.documentRaci.findMany({
          where: { documentId, letter: 'R', removedAt: null, id: { not: raciId } },
          orderBy: { assignedAt: 'asc' },
          select: { userId: true },
        }),
      ])
      const assigneeId = doc?.assigneeId ?? null
      const ids = [...new Set([existing.userId, ...otherRows.map(r => r.userId), ...(assigneeId ? [assigneeId] : [])])]
      const users = await app.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, role: true } })
      const canAuthor = (id: string) => !RACI_LOCKED_ROLES.has(users.find(u => u.id === id)?.role ?? '')
      const authors = [...new Set(otherRows.map(r => r.userId))].filter(canAuthor)
      const assigneeRemains = !!assigneeId && assigneeId !== existing.userId && canAuthor(assigneeId)
      if (canAuthor(existing.userId) && authors.length === 0 && !assigneeRemains) {
        return reply.code(409).send({
          error: 'last_author',
          message: 'This is the only author on the document, and someone must be able to edit it. Add another author first.',
        })
      }
      if (assigneeId === existing.userId && !authors.includes(existing.userId) && authors[0]) {
        previousAssignee = assigneeId
        newAssignee = authors[0]
        await app.prisma.document.update({ where: { id: documentId }, data: { assigneeId: newAssignee } })
      }
    }

    // In a sequential review, whose turn it was before the removal (to tell whoever's turn it is after).
    // Only for the notification: never fails the removal.
    const turnBefore = existing.letter === 'C'
      ? await reviewOrderRows(documentId).then(rows => new Set(reviewersWhoseTurnItIs(rows))).catch(() => null)
      : null

    const removed = await app.prisma.documentRaci.update({
      where: { id: raciId },
      data: { removedAt: new Date() },
    })

    if (newAssignee) {
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'document.assignee_changed',
        entityType: 'document',
        entityId: documentId,
        details: { from: previousAssignee, to: newAssignee, reason: 'assignee_removed_from_raci' },
        ipAddress: request.ip ?? null,
      })
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'document_raci.removed',
      entityType: 'document_raci',
      entityId: raciId,
      details: {
        documentId,
        userId: existing.userId,
        letter: existing.letter,
        sectionId: existing.sectionId,
        removedAt: removed.removedAt?.toISOString() ?? null,
      },
      ipAddress: request.ip ?? null,
    })

    // Self-removal by a tenant-admin flagged with the same event as self-grant
    // per §4.2: "The same event fires if an admin self-removes a RACI row."
    const isSelfRemoval = existing.userId === actor.id
    const isActorTenantAdmin = hasAnyRole(actor, 'tenant-admin', 'admin')
    if (isSelfRemoval && isActorTenantAdmin) {
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'admin.self_grant',
        entityType: 'document_raci',
        entityId: raciId,
        details: {
          documentId,
          letter: existing.letter,
          sectionId: existing.sectionId,
          direction: 'self_remove',
          raciId,
        },
        ipAddress: request.ip ?? null,
      })
    }

    // Removing the last person still to act moves the document on, at any stage (SME decision, 2026-12-03).
    const recheck = await recheckRoundAfterRaciChange(app, svc, { documentId, actorId: actor.id, ip: request.ip ?? null })
    // A Reviewer removed from a sequential review: whoever's turn it now is hears so. Never fails the removal.
    if (turnBefore && !recheck.movedTo) {
      try {
        const rows = await reviewOrderRows(documentId)
        const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true, title: true, projectId: true } })
        if (doc && (doc.status === 'in_review' || doc.status === 'crm_in_progress') && isSequentialReview(rows)) {
          const turnAfter = reviewersWhoseTurnItIs(rows).filter(id => !turnBefore.has(id))
          await notifyReviewTurn({ documentId, title: doc.title, projectId: doc.projectId, userIds: turnAfter, sequential: true })
        }
      } catch (err) {
        app.log.warn({ err, documentId }, 'could not tell the next reviewer after a removal')
      }
    }

    return reply.code(204).send()
  })

  // --- Change a row's signature requirement -------------------------------
  // Updated in place (before/after in the audit trail). Remove + re-assign
  // used to do this from the client: a failed re-assign (e.g. the user
  // lacks the letter's capability) left the assignment deleted, and the
  // unique index blocks re-adding a per-section row whose removed copy is
  // still kept. Refused once the row's part is done — the signature
  // terms it was completed under must not change afterwards.
  app.patch('/:documentId/raci/:raciId/signature', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId, raciId } = request.params as { documentId: string; raciId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    if (await documentIsSigned(app.prisma, documentId)) return reply.code(409).send(RACI_DOCUMENT_SIGNED)
    const parsed = signatureSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const { signatureRequired } = parsed.data
    const signatureMeaning = signatureRequired ? (parsed.data.signatureMeaning ?? null) : null
    if (signatureRequired && !signatureMeaning) {
      return reply.code(400).send({ error: 'signature_meaning_required', message: 'signatureMeaning is required when signatureRequired = true' })
    }

    const existing = await app.prisma.documentRaci.findUnique({ where: { id: raciId } })
    if (!existing || existing.documentId !== documentId) return reply.code(404).send({ error: 'not_found' })
    if (existing.removedAt) return reply.code(409).send({ error: 'row_removed', message: 'This assignment was removed.' })
    if (existing.submittedAt || existing.reviewedAt || existing.approvedAt || existing.rejectedAt || existing.signatureId) {
      return reply.code(409).send({ error: 'row_completed', message: 'This person has already completed their part, so the signature requirement can no longer change.' })
    }

    const actor = request.user!
    if (!(await actorCanEditRaciAssignments(app.prisma, actor, documentId))) {
      return reply.code(403).send({
        error: 'raci_edit_forbidden',
        message: 'Only an author (R) on this document can change RACI assignments.',
      })
    }
    if (await activeChainBlocks(documentId)) return reply.code(409).send(CHAIN_ACTIVE)

    const updated = await app.prisma.documentRaci.update({
      where: { id: raciId },
      data:  { signatureRequired, signatureMeaning },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'document_raci.signature_changed',
      entityType: 'document_raci',
      entityId: raciId,
      details: {
        documentId,
        userId: existing.userId,
        letter: existing.letter,
        sectionId: existing.sectionId,
        before: { signatureRequired: existing.signatureRequired, signatureMeaning: existing.signatureMeaning },
        after:  { signatureRequired, signatureMeaning },
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // --- Complete my part ---------------------------------------------------
  // The person holding the letter clicks "Submit my part" / "I'm done
  // reviewing" / "Approve" — sets the appropriate timestamp. For rows with
  // signature_required=true, a signatureId MUST be supplied (the DB CHECK
  // would reject anyway; we return a cleaner 400 up here).
  //
  // After the write, we evaluate the stage transition. The engine's
  // decision is reported in the response for the client to react to; the
  // actual Document.status transition still goes through the existing
  // document state machine (see document-status.ts), so this endpoint
  // doesn't yet mutate Document.status itself. That lands when the
  // stage-auto-transition is wired in Chunk 2.
  app.post('/:documentId/raci/:raciId/complete', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId, raciId } = request.params as { documentId: string; raciId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = completeSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    }

    const row = await app.prisma.documentRaci.findUnique({ where: { id: raciId } })
    if (!row || row.documentId !== documentId) return reply.code(404).send({ error: 'not_found' })
    if (row.removedAt) return reply.code(409).send({ error: 'row_removed' })
    if (row.rejectedAt) return reply.code(409).send({ error: 'row_rejected' })

    const actor = request.user!
    if (row.userId !== actor.id) {
      return reply.code(403).send({ error: 'only_assignee_can_complete' })
    }
    // Not while working only as Project Manager (the role switcher narrows a two-role user to one role):
    // a PM who is also a Reviewer or QC marks it done after switching to Contributor.
    if ((row.letter === 'C' || row.letter === 'Q') && onlyRolesIn(actor, ['pm'])) {
      return reply.code(403).send({
        error:   'pm_cannot_complete_review',
        message: 'Switch to Contributor to mark your review done. It cannot be done while working as Project Manager.',
      })
    }

    // An author's part is submitted through submit-for-review, which applies
    // the mandatory-checklist gate and moves the document to review once every
    // R has submitted. One path, so neither can be skipped.
    if (row.letter === 'R') {
      return reply.code(409).send({
        error:   'use_submit_for_review',
        message: 'Authors (R) submit their part with Submit for review.',
      })
    }

    // Already-done check — the per-letter timestamp fields are the source
    // of truth. C and Q share reviewedAt (the row's letter column
    // distinguishes them in the audit trail).
    const alreadyDone =
      (row.letter === 'R' && row.submittedAt !== null) ||
      (row.letter === 'C' && row.reviewedAt !== null) ||
      (row.letter === 'Q' && row.reviewedAt !== null) ||
      (row.letter === 'A' && row.approvedAt !== null) ||
      row.letter === 'I'
    if (alreadyDone) return reply.code(409).send({ error: 'already_complete' })

    // Review is only finished during review. A mark made earlier would count for a
    // round that hasn't started; one made later has nothing left to affect.
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { status: true, title: true, projectId: true, assigneeId: true },
    })
    if (row.letter === 'C' && doc?.status === 'pending_signature' && await actorTakesPartNextRound(app.prisma, actor.id, documentId)) {
      return reply.code(409).send(TAKES_PART_NEXT_ROUND)
    }
    if (row.letter === 'C' && doc?.status !== 'in_review' && doc?.status !== 'crm_in_progress') {
      return reply.code(409).send({
        error: 'not_in_review',
        message: 'Review can only be marked done while the document is in review.',
      })
    }
    // QC releases the document only while it is in QC (the lead author sends it there once every Reviewer is done).
    if (row.letter === 'Q' && doc?.status !== 'in_qc') {
      return reply.code(409).send({
        error: 'not_in_qc',
        message: 'QC can mark the document as passed only while it is in QC. The lead author sends it to QC once every Reviewer has finished.',
      })
    }

    // Sequential review (FR-A-042): a Reviewer marks their review done only after everyone ahead of them has.
    const reviewRowsBefore = row.letter === 'C' ? await reviewOrderRows(documentId) : []
    const sequentialReview = isSequentialReview(reviewRowsBefore)
    const turnBefore = new Set(reviewersWhoseTurnItIs(reviewRowsBefore))
    if (row.letter === 'C') {
      const ahead = reviewersAhead(reviewRowsBefore, actor.id)
      if (ahead.length > 0) {
        const names = await userNamesById(ahead)
        return reply.code(409).send({
          error: 'review_not_your_turn',
          message: `Reviews are in order. ${ahead.map(id => names.get(id) ?? id).join(', ')} must finish first.`,
          waitingFor: ahead.map(id => ({ userId: id, name: names.get(id) ?? id })),
        })
      }
    }

    if (row.signatureRequired && !parsed.data.signatureId) {
      return reply.code(400).send({
        error: 'signature_required',
        message: 'This row requires an e-signature; provide signatureId pointing to a completed SignatureRecord',
      })
    }

    // No Reviewer marks their review done while any comment is open (SME decision, 2026-11-25). Nothing is
    // marked, so they finish once the comments are resolved. Once a Reviewer has returned the document it is
    // going back to the author, who resolves the comments there, so the others aren't held up.
    if (row.letter === 'C') {
      const round = await reviewRoundState(app.prisma, documentId)
      if (round.rejected.length === 0) {
        const unresolved = await countUnresolvedComments(app.prisma, documentId)
        if (unresolved > 0) return reply.code(409).send(commentsUnresolved(unresolved, 'you mark your review done'))
      }
    }
    // QC releases only with every comment resolved (2026-12-21): once released the document is locked, so a comment
    // still open could no longer be acted on. When the author must change the text, QC sends it back instead.
    // Once a QC has returned the document it is going back to the author, who resolves the comments there, so
    // the other QC aren't held up (as with Reviewers).
    if (row.letter === 'Q' && (await qcRoundState(app.prisma, documentId)).rejected.length === 0) {
      const unresolved = await countUnresolvedComments(app.prisma, documentId)
      if (unresolved > 0) {
        return reply.code(409).send({
          ...commentsUnresolved(unresolved, 'you mark QC as passed'),
          message: `${unresolved} comment${unresolved === 1 ? ' is' : 's are'} still open. Resolve every comment before you mark QC as passed, or use Send back to author if the text must change.`,
        })
      }
    }

    // Signed as work finishes: a Reviewer marking their review done signs the document (Reviewed), bound to the
    // content under review. Only on a document whose chain opened at submit; one submitted before this flow
    // carries on as before and signs Approvers first once review is over.
    // (Not while Reviewer signing is off: authorReviewerEsignEnabled(), workflow-chain.ts. The review is still
    // recorded as done, with no password and no signature.)
    const runningChain = row.letter === 'C' && authorReviewerEsignEnabled() ? await activeWorkflowChain(app.prisma, documentId) : null
    let reviewerSignature: Awaited<ReturnType<typeof recordWorkflowSignature>> | null = null
    if (runningChain && !hasSigned(runningChain.records, actor.id, 'reviewed')) {
      const credential = await checkSignerCredential(app, { actor, documentId, password: parsed.data.password, ipAddress: request.ip ?? null })
      if (!credential.ok) return reply.code(credential.status).send(credential.body)
      reviewerSignature = await recordWorkflowSignature(app, {
        documentId, actorId: actor.id, meaning: 'reviewed', passwordHash: credential.passwordHash,
        input: { password: parsed.data.password!, localTime: parsed.data.localTime ?? new Date().toISOString(), deviceInfo: parsed.data.deviceInfo },
        ipAddress: request.ip ?? null,
      })
      await app.audit.append(signatureAuditEntry({
        documentId, actorId: actor.id, ipAddress: request.ip ?? null, complete: false, record: reviewerSignature.record,
        documentHash: reviewerSignature.documentHash, versionAtSigning: reviewerSignature.versionAtSigning, extra: { trigger: 'review_done', raciId },
      }))
    }

    const now = new Date()
    const data: Record<string, unknown> = { signatureId: parsed.data.signatureId ?? row.signatureId ?? reviewerSignature?.record.id ?? null }
    if (row.letter === 'R') data.submittedAt = now
    if (row.letter === 'C') data.reviewedAt = now
    if (row.letter === 'Q') data.reviewedAt = now  // shares reviewedAt with C; letter column disambiguates
    if (row.letter === 'A') data.approvedAt = now

    const updated = await app.prisma.documentRaci.update({ where: { id: raciId }, data })

    await app.audit.append({
      timestamp: now.toISOString(),
      actorId: actor.id,
      action: 'document_raci.completed',
      entityType: 'document_raci',
      entityId: raciId,
      details: {
        documentId,
        letter: row.letter,
        sectionId: row.sectionId,
        signatureId: updated.signatureId,
      },
      ipAddress: request.ip ?? null,
    })

    // In a sequential review, tell whoever's turn it now is.
    if (row.letter === 'C' && sequentialReview) {
      const after = reviewersWhoseTurnItIs(await reviewOrderRows(documentId))
      await notifyReviewTurn({ documentId, title: doc?.title ?? 'a document', projectId: doc?.projectId ?? '', userIds: after.filter(id => !turnBefore.has(id)), sequential: true })
    }

    // Review over? Back to authoring when every Reviewer has finished and one returned it (round-recheck.ts, shared
    // with a RACI change). Every Reviewer done in review: the document waits for the lead author's Send to QC, and
    // they are told. In QC: on to qc_released once every QC has released it.
    const result = await advanceReviewStage(app, svc, {
      documentId, doc: doc ?? null, actorId: actor.id, ip: request.ip ?? null, checkReturns: row.letter === 'C' || row.letter === 'Q', raciId,
      ...(row.letter === 'Q' ? { trigger: 'qc_released' } : {}),
    })
    if (result.kind === 'evaluated' && row.letter === 'C' && doc?.status === 'in_review' && result.evaluation.cohortComplete) {
      await notifyReviewFinished(app, { documentId, doc, actorId: actor.id })
    }
    if (result.kind === 'returned') {
      return reply.send({
        row: updated, transitioned: false, returnedToAuthoring: true,
        document: { id: documentId, status: 'in_authoring' },
        version:  { id: result.snap.version.id, versionNumber: result.snap.version.versionNumber },
      })
    }
    return reply.send({ row: updated, transition: result.evaluation, transitioned: result.transitioned })
  })

  // --- Reject (return the document to authoring) -------------------------
  // A Reviewer (C), QC (Q) or Approver (A) returns the document, with a required
  // note, while it is in review, in a CRM or awaiting signature — per
  // docs/roles-and-permissions.md §3.2 "Rejection at any gate…". In one go:
  //   - the document goes back to in_authoring (the state machine's bounce edge);
  //   - any open signature chain is cancelled (it was signing the old version);
  //   - a new version snapshot is taken (review / CRM / signature bounce), so the
  //     returned state is preserved and the authors edit a fresh version;
  //   - a new round starts (resetRaciRound): authors submit again, C / Q / A
  //     review and approve again. The note stays on the row as the reason given.
  app.post('/:documentId/raci/:raciId/reject', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId, raciId } = request.params as { documentId: string; raciId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = rejectSchema.safeParse(request.body)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation', message: 'A note explaining why the document is returned is required.', issues: parsed.error.issues })
    }
    let note = parsed.data.note

    const row = await app.prisma.documentRaci.findUnique({ where: { id: raciId } })
    if (!row || row.documentId !== documentId) return reply.code(404).send({ error: 'not_found' })
    if (row.removedAt) return reply.code(409).send({ error: 'row_removed' })
    if (row.rejectedAt) return reply.code(409).send({ error: 'already_rejected' })

    const actor = request.user!
    if (row.userId !== actor.id) {
      return reply.code(403).send({ error: 'only_assignee_can_reject' })
    }

    if (row.letter !== 'C' && row.letter !== 'A' && row.letter !== 'Q') {
      return reply.code(422).send({ error: 'only_reviewer_or_approver_or_qc_can_reject' })
    }
    // Reviewers and Approvers always give a note. (QC: below, a note or a comment of their own.)
    if (row.letter !== 'Q' && note.length === 0) {
      return reply.code(400).send({ error: 'validation', message: 'A note explaining why the document is returned is required.', issues: [] })
    }

    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true, title: true, projectId: true, assigneeId: true } })
    const from = (doc?.status ?? 'not_started') as DocumentStatus
    if (!REJECTABLE_STATUSES.has(from) || !canTransitionDocument(from, 'in_authoring')) {
      return reply.code(409).send({
        error:   'not_returnable',
        status:  from,
        message: 'Only a document in review, in a CRM or awaiting signature can be returned to authoring.',
      })
    }

    // QC sends the document back only while it is in QC, and only with at least one open comment of their own saying
    // what to fix. Reviewers and Approvers don't return it while it is in QC.
    if (from === 'in_qc' && row.letter !== 'Q') {
      return reply.code(409).send({
        error:   'only_qc_in_qc',
        message: 'While the document is in QC, only QC can send it back to the author.',
      })
    }
    if (row.letter === 'Q') {
      if (from !== 'in_qc') {
        return reply.code(409).send({
          error:   'not_in_qc',
          message: 'QC can send the document back only while it is in QC. Add a comment during review instead.',
        })
      }
      if (row.reviewedAt) {
        return reply.code(409).send({
          error:   'qc_already_released',
          message: 'You marked QC as passed, so you can no longer send it back in this round.',
        })
      }
      // A QC says what to fix with comments (the note is then optional) or, with none, in the note (2026-12-23).
      const ownComments = await app.prisma.comment.count({ where: { documentId, reviewerId: actor.id, status: 'open' } })
      if (ownComments === 0 && note.length === 0) {
        return reply.code(409).send({
          error:   'qc_note_required',
          message: 'Add a note saying what the author should fix, or add a comment first, before sending the document back.',
        })
      }
      if (note.length === 0) note = QC_COMMENTS_NOTE
    }

    // A Reviewer who has marked their review done has given (and signed) their verdict for this round: they can't also
    // return it, in review or once it awaits signature, where the Approvers decide.
    if (row.letter === 'C' && row.reviewedAt && (from === 'in_review' || from === 'crm_in_progress' || from === 'pending_signature')) {
      return reply.code(409).send({
        error:   'review_already_done',
        message: 'You marked your review done, so you can no longer return the document in this review round.',
      })
    }

    // A Reviewer added once the document awaits signature has not reviewed it: they take part from the next round
    // and can only read it now.
    if (row.letter === 'C' && from === 'pending_signature' && await actorTakesPartNextRound(app.prisma, actor.id, documentId)) {
      return reply.code(409).send(TAKES_PART_NEXT_ROUND)
    }

    // An Approver can read the document from the day they are assigned, but decides only once it awaits signature.
    if (row.letter === 'A' && from !== 'pending_signature') {
      return reply.code(409).send({
        error:   'approver_not_yet',
        message: 'An Approver can return the document only while it awaits signature. Add a comment during review.',
      })
    }

    // A Reviewer (C) returning the document during review, or an Approver (A) while it awaits signature, is one voice
    // among their group. It is recorded now, and the document goes back to authoring only once everyone in the group
    // has finished: Reviewers by marking their review done or returning it, Approvers by approving (signing) or
    // returning it. One return among otherwise-approving people still sends it back, after everyone is done.
    const reviewerHold = row.letter === 'C' && (from === 'in_review' || from === 'crm_in_progress')
    // The same whether the document signs Approvers first or as work finishes (decision, 2026-12-03): an Approver's
    // return waits for every other Approver to sign or return it; then the document goes back and the chain is cancelled.
    const approverHold = row.letter === 'A' && from === 'pending_signature'
    // QC (2026-12-23): held like a Reviewer. The return is recorded; the document goes back once every QC has released
    // it or returned it (round-recheck.ts), so the other QC still get their say.
    const qcHold = row.letter === 'Q' && from === 'in_qc'
    if (reviewerHold || approverHold || qcHold) {
      const recorded = await app.prisma.documentRaci.update({ where: { id: raciId }, data: { rejectedAt: new Date(), rejectionNote: note } })
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'document_raci.rejection_recorded',
        entityType: 'document_raci',
        entityId: raciId,
        details: { documentId, letter: row.letter, sectionId: row.sectionId, note },
        ipAddress: request.ip ?? null,
      })
      const state = reviewerHold ? await reviewRoundState(app.prisma, documentId) : qcHold ? await qcRoundState(app.prisma, documentId) : await approvalRoundState(app.prisma, documentId)
      if (!state.allIn) {
        const names = await userNamesById([...new Set(state.waiting.map(r => r.userId))])
        return reply.send({
          row:       recorded,
          document:  { id: documentId, status: from },
          deferred:  true,
          waitingFor: state.waiting.map(r => ({ userId: r.userId, name: names.get(r.userId) ?? r.userId })),
        })
      }
    }

    const { row: updated, snap } = await bounceToAuthoring(app, svc, {
      documentId, from, actorId: actor.id, ip: request.ip ?? null,
      returnedBy: { raciId, userId: actor.id, letter: row.letter, sectionId: row.sectionId },
      note, doc,
    })

    return reply.send({
      row:      updated,
      document: { id: documentId, status: 'in_authoring' },
      version:  { id: snap.version.id, versionNumber: snap.version.versionNumber },
    })
  })

  // --- QC step (qc-step.ts) ---------------------------------------------
  // The lead author sends the document to QC once every Reviewer is done, and to approval once every QC has
  // released it. QC releases with their row's /complete and sends it back with their row's /reject.
  app.post('/:documentId/send-to-qc', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const answer = await sendToQc(app, { documentId, actor: request.user!, ip: request.ip ?? null })
    return reply.code(answer.code).send(answer.body)
  })

  app.post('/:documentId/send-to-approval', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const answer = await sendToApproval(app, { documentId, actor: request.user!, ip: request.ip ?? null })
    return reply.code(answer.code).send(answer.body)
  })

  // ---------------------------------------------------------------------
  // POST /:documentId/nudge — notify pending users in the gating cohort.
  //
  // Authors only: the caller must be an author (R) on the document — an
  // active R row, or the assignee on a document with no R rows yet (see
  // actorIsDocumentAuthor). C, Q, A, I, auditors, admins and PMs without R
  // get 403. The nudge function then decides who can be nudged — users who
  // aren't in the current gate come back as not_in_cohort / already_done.
  //
  // 24h throttle per (documentId, actorId, targetUserId). Returns a
  // per-target decision + the current gating letters so the UI can
  // render "3 nudged, 1 throttled, 1 not in cohort".
  // ---------------------------------------------------------------------
  // GET /:documentId/pending — who the document is waiting on, and who was reminded in the last 24 hours.
  // For the same people who may send the reminder (authors), so the button and its list agree.
  app.get('/:documentId/pending', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await actorIsDocumentAuthor(app.prisma, request.user!, documentId))) return reply.code(403).send(NUDGE_FORBIDDEN)
    return listPendingCohort(app.prisma, documentId, new Date(), request.user!.id)   // not the caller: nobody reminds themselves
  })

  app.post('/:documentId/nudge', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = nudgeSchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    }

    const actor = request.user!
    if (!(await actorIsDocumentAuthor(app.prisma, actor, documentId))) return reply.code(403).send(NUDGE_FORBIDDEN)
    const result = await nudgePendingCohort(app.prisma, {
      documentId,
      actor,
      targetUserIds: parsed.data.targetUserIds,
      channels: parsed.data.channels,
      message: parsed.data.message,
    })

    // One audit event per actual nudge — throttled / not-in-cohort are
    // not auditable (no state change).
    const nudged = result.decisions.filter(d => d.status === 'nudged')
    for (const d of nudged) {
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'document_raci.nudged',
        entityType: 'document',
        entityId: documentId,
        details: {
          targetUserId: d.targetUserId,
          gatingLetters: result.gatingLetters,
          messagePresent: !!parsed.data.message,
        },
        ipAddress: request.ip ?? null,
      })
    }

    return reply.send(result)
  })
}
