// The lead author's two QC-step actions (decision, 2026-12-21; document-status.ts):
//
//   Send to QC        in_review → in_qc              every Reviewer done, none returned it, no open comment,
//                                                    and at least one QC (Q) on the document
//   Send to approval  qc_released → pending_signature  no open comment; then the Approvers' signing step opens
//
// In between, each QC releases the document (their RACI row's "complete": in_qc → qc_released once every QC has)
// or sends it back with at least one comment of their own (their RACI row's "reject": back to authoring as a new
// version, a new round). Only the lead author (actorIsLeadAuthor) acts here, never while working as Project Manager.
// Each answer is { code, body } for the route to send.

import type { FastifyInstance } from 'fastify'
import { onlyRolesIn, type AuthenticatedUser } from '../../../auth/rbac.js'
import { documentProjectIsClosed, PROJECT_CLOSED } from '../../projects/closed.js'
import { actorIsLeadAuthor, commentsUnresolved, countUnresolvedComments } from './access.js'
import { reviewRoundState } from './return-to-authoring.js'
import { openSignatureStep } from './round-recheck.js'
import { notifySentToQc } from './qc-notify.js'

type Answer = { code: number; body: unknown }

export const LEAD_AUTHOR_ONLY = {
  error:   'lead_author_only',
  message: 'Only the lead author of this document can do this.',
} as const

export const NO_QC_ASSIGNED = {
  error:   'no_qc_assigned',
  message: 'No QC is assigned to this document. Add a QC person on the RACI page, then send it to QC.',
} as const

/** The lead author, working as Contributor (a PM-only session can't act on a document's workflow). */
async function leadAuthorCheck(app: FastifyInstance, actor: AuthenticatedUser, documentId: string): Promise<Answer | null> {
  if (onlyRolesIn(actor, ['pm'])) {
    return { code: 403, body: { error: 'pm_cannot_act', message: 'Switch to Contributor to do this. It cannot be done while working as Project Manager.' } }
  }
  if (!(await actorIsLeadAuthor(app.prisma, actor, documentId))) return { code: 403, body: LEAD_AUTHOR_ONLY }
  return null
}

export async function sendToQc(app: FastifyInstance, a: { documentId: string; actor: AuthenticatedUser; ip: string | null }): Promise<Answer> {
  const { documentId, actor } = a
  const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true, title: true, projectId: true } })
  if (!doc) return { code: 404, body: { error: 'not_found' } }
  if (await documentProjectIsClosed(app.prisma, documentId)) return { code: 423, body: PROJECT_CLOSED }
  const denied = await leadAuthorCheck(app, actor, documentId)
  if (denied) return denied
  if (doc.status !== 'in_review') {
    return { code: 409, body: { error: 'not_in_review', status: doc.status, message: 'Only a document in review can be sent to QC.' } }
  }

  // Every Reviewer has marked their review done, and none returned it (a return sends it back once all are in).
  const round = await reviewRoundState(app.prisma, documentId)
  if (round.rejected.length > 0) {
    return { code: 409, body: { error: 'review_returned', message: 'A Reviewer returned the document, so it goes back to authoring once every Reviewer has finished.' } }
  }
  if (!round.allIn) {
    const ids = [...new Set(round.waiting.map(r => r.userId))]
    const users = ids.length ? await app.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []
    const names = new Map(users.map(u => [u.id, u.name]))
    return {
      code: 409,
      body: {
        error:      'review_not_finished',
        message:    ids.length ? 'Every Reviewer must mark their review done before the document goes to QC.' : 'The document has no Reviewer. Add one on the RACI page.',
        waitingFor: ids.map(id => ({ userId: id, name: names.get(id) ?? id })),
      },
    }
  }
  const unresolved = await countUnresolvedComments(app.prisma, documentId)
  if (unresolved > 0) return { code: 409, body: commentsUnresolved(unresolved, 'the document goes to QC') }

  const qcCount = await app.prisma.documentRaci.count({ where: { documentId, letter: 'Q', removedAt: null } })
  if (qcCount === 0) return { code: 409, body: NO_QC_ASSIGNED }

  // Guarded on the status, so two clicks move it once.
  const moved = await app.prisma.document.updateMany({ where: { id: documentId, status: 'in_review' }, data: { status: 'in_qc' } })
  if (moved.count === 0) return { code: 409, body: { error: 'not_in_review', message: 'The document is no longer in review.' } }
  // A QC's earlier "done" (marked during review, before this step existed) doesn't count: each QC releases it now.
  await app.prisma.documentRaci.updateMany({
    where: { documentId, letter: 'Q', removedAt: null },
    data:  { reviewedAt: null, rejectedAt: null, signatureId: null },
  })

  await app.audit.append({
    timestamp:  new Date().toISOString(),
    actorId:    actor.id,
    action:     'document_status_changed',
    entityType: 'document',
    entityId:   documentId,
    details:    { from: 'in_review', to: 'in_qc', trigger: 'send_to_qc', qcCount },
    ipAddress:  a.ip,
  })
  await notifySentToQc(app, { documentId, doc, actorId: actor.id })
  return { code: 200, body: { document: { id: documentId, status: 'in_qc' } } }
}

export async function sendToApproval(app: FastifyInstance, a: { documentId: string; actor: AuthenticatedUser; ip: string | null }): Promise<Answer> {
  const { documentId, actor } = a
  const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true } })
  if (!doc) return { code: 404, body: { error: 'not_found' } }
  if (await documentProjectIsClosed(app.prisma, documentId)) return { code: 423, body: PROJECT_CLOSED }
  const denied = await leadAuthorCheck(app, actor, documentId)
  if (denied) return denied
  if (doc.status !== 'qc_released') {
    return { code: 409, body: { error: 'not_qc_released', status: doc.status, message: 'The document goes to approval once every QC has released it.' } }
  }
  // Approval starts only with every comment resolved, whichever route gets it there.
  const unresolved = await countUnresolvedComments(app.prisma, documentId)
  if (unresolved > 0) return { code: 409, body: commentsUnresolved(unresolved) }

  const moved = await app.prisma.document.updateMany({ where: { id: documentId, status: 'qc_released' }, data: { status: 'pending_signature' } })
  if (moved.count === 0) return { code: 409, body: { error: 'not_qc_released', message: 'The document has already moved on.' } }

  await app.audit.append({
    timestamp:  new Date().toISOString(),
    actorId:    actor.id,
    action:     'document_status_changed',
    entityType: 'document',
    entityId:   documentId,
    details:    { from: 'qc_released', to: 'pending_signature', trigger: 'send_to_approval' },
    ipAddress:  a.ip,
  })
  await openSignatureStep(app, { documentId, actorId: actor.id, ip: a.ip })
  return { code: 200, body: { document: { id: documentId, status: 'pending_signature' } } }
}
