// The QC step's people and notifications (document-status.ts: in_review → in_qc → qc_released → pending_signature).
//
// The lead author sends the document to QC and, once every QC has released it, to approval. The lead author is the
// document's assignee; if the assignee was cleared, the author assigned earliest who is still active (the same rule
// as actorIsLeadAuthor, access.ts). A QC sending it back is told to the authors by bounceToAuthoring.
// A notification that fails never fails the status move: it is logged and the move stands.

import type { FastifyInstance } from 'fastify'
import type { PrismaClient } from '@prisma/client'

/** The document's lead author's user id, or null when it has neither an assignee nor an active Author (R). */
export async function leadAuthorId(prisma: PrismaClient, documentId: string): Promise<string | null> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } })
  if (!doc) return null
  if (doc.assigneeId) return doc.assigneeId
  const first = await prisma.documentRaci.findFirst({
    where:   { documentId, letter: 'R', removedAt: null },
    orderBy: { assignedAt: 'asc' },
    select:  { userId: true },
  })
  return first?.userId ?? null
}

type DocRef = { title: string; projectId: string }

const docBase = (projectId: string, documentId: string) => `/projects/${projectId}/clinical-writing/documents/${documentId}`

/** Sent to QC: each active QC (Q) is told to open the document in the Reviewer View. */
export async function notifySentToQc(app: FastifyInstance, a: { documentId: string; doc: DocRef; actorId: string }): Promise<void> {
  if (!app.hasDecorator('notifications')) return
  try {
    const rows = await app.prisma.documentRaci.findMany({
      where:  { documentId: a.documentId, letter: 'Q', removedAt: null },
      select: { userId: true },
    })
    for (const recipientId of new Set(rows.map(r => r.userId))) {
      if (recipientId === a.actorId) continue
      try {
        await app.notifications.send({
          recipientId,
          kind:     'document.sent_to_qc',
          title:    `"${a.doc.title}" is ready for QC`,
          body:     'Every Reviewer has finished. Open the document to check it, then release it or send it back to the author.',
          linkPath: `${docBase(a.doc.projectId, a.documentId)}/review`,
          payload:  { documentId: a.documentId, projectId: a.doc.projectId, sentBy: a.actorId },
        })
      } catch (err) {
        app.log.warn({ err, documentId: a.documentId, recipientId }, 'sent_to_qc notification failed')
      }
    }
  } catch (err) {
    app.log.warn({ err, documentId: a.documentId }, 'sent_to_qc notifications failed')
  }
}

/** Every Reviewer has finished (none returned it): the lead author is told to send it to QC. */
export async function notifyReviewFinished(app: FastifyInstance, a: { documentId: string; doc: DocRef; actorId: string }): Promise<void> {
  if (!app.hasDecorator('notifications')) return
  try {
    const recipientId = await leadAuthorId(app.prisma, a.documentId)
    if (!recipientId || recipientId === a.actorId) return
    await app.notifications.send({
      recipientId,
      kind:     'document.review_finished',
      title:    `Every Reviewer has finished "${a.doc.title}"`,
      body:     'Open the document and use Send to QC.',
      linkPath: docBase(a.doc.projectId, a.documentId),
      payload:  { documentId: a.documentId, projectId: a.doc.projectId, lastReviewer: a.actorId },
    })
  } catch (err) {
    app.log.warn({ err, documentId: a.documentId }, 'review_finished notification failed')
  }
}

/** Every QC has released it: the lead author is told to send it to approval. */
export async function notifyQcReleased(app: FastifyInstance, a: { documentId: string; doc: DocRef; actorId: string }): Promise<void> {
  if (!app.hasDecorator('notifications')) return
  try {
    const recipientId = await leadAuthorId(app.prisma, a.documentId)
    if (!recipientId || recipientId === a.actorId) return
    await app.notifications.send({
      recipientId,
      kind:     'document.qc_released',
      title:    `QC released "${a.doc.title}"`,
      body:     'Every QC has released the document. Open it and use Send to approval.',
      linkPath: docBase(a.doc.projectId, a.documentId),
      payload:  { documentId: a.documentId, projectId: a.doc.projectId, releasedBy: a.actorId },
    })
  } catch (err) {
    app.log.warn({ err, documentId: a.documentId }, 'qc_released notification failed')
  }
}
