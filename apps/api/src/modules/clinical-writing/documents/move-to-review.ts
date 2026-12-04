// The move from authoring into review, once every Author has submitted their part. Used by Submit for review (the
// last Author's submit) and by a RACI change that leaves every remaining Author submitted: the last Author still to
// submit removed from the document (SME decision, 2026-12-03).
//
// In one go: the status and the review due date, the Reviewers put in line (sequential review, FR-A-042) and told
// it is their turn, the stage moved on, the checklist items that complete on submit ticked, and the audit entry.

import type { FastifyInstance } from 'fastify'
import type { DocumentService } from './service.js'
import type { DocumentStatus } from '../document-status.js'
import { assignReviewOrder, reviewersWhoseTurnItIs } from '../../platform/document-raci/review-order.js'
import { fireAutoComplete } from '../checklist/auto-complete.js'

// documents.reviewDueAt unavailable: the column is missing (P2022, migration
// 52 not applied) or the Prisma client predates it ("Unknown argument").
export const isMissingReviewDueColumn = (err: unknown) => {
  const e = err as { code?: string; message?: string } | null
  const msg = e?.message ?? ''
  return e?.code === 'P2022' || (msg.includes('reviewDueAt') && (msg.includes('Unknown argument') || msg.includes('does not exist')))
}

export interface ReviewAssignment {
  reviewType: 'parallel' | 'sequential' | null
  reviewers:  Array<{ userId: string; raci?: string }>
}

export async function moveToReview(app: FastifyInstance, svc: DocumentService, a: {
  documentId: string
  doc: { title: string; projectId: string }
  from: DocumentStatus
  actorId: string
  ipAddress: string | null
  reviewAssignment: ReviewAssignment
  reviewDueAt: Date | null
  /** What moved it: the last Author's submit, or a RACI change (recorded in the audit entry). */
  trigger?: 'submit' | 'raci_change'
}) {
  const { documentId, doc, reviewAssignment, reviewDueAt } = a
  const submitData = { status: 'in_review', submittedForReviewAt: new Date() }
  const updated = await app.prisma.document.update({
    where: { id: documentId },
    data: { ...submitData, reviewDueAt },
  }).catch(err => {
    // Migration 52 (documents.reviewDueAt) not applied yet, or a Prisma
    // client older than the column: submit without the due date.
    if (!isMissingReviewDueColumn(err)) throw err
    app.log.warn('documents.reviewDueAt missing — submitting without a review due date until migration 52 is applied')
    return app.prisma.document.update({ where: { id: documentId }, data: submitData })
  })

  // Sequential review (FR-A-042): put the Reviewers (C) in a line in the order the author saw in the panel
  // (or clear the line for a parallel review), then tell whoever's turn it is. The move has already
  // gone through, so a failure here is logged and left in the audit entry, never turned into an error.
  let reviewLine: Array<{ userId: string; place: number | null }> | null = null
  try {
    const reviewerRows = await app.prisma.documentRaci.findMany({
      where: { documentId, letter: 'C', removedAt: null }, select: { userId: true }, orderBy: { assignedAt: 'asc' },
    })
    const places = assignReviewOrder({
      reviewType: reviewAssignment.reviewType, reviewerIds: reviewerRows.map(r => r.userId),
      payloadOrder: reviewAssignment.reviewers.map(r => r.userId),
    })
    for (const [userId, place] of places) {
      await app.prisma.documentRaci.updateMany({ where: { documentId, letter: 'C', userId, removedAt: null }, data: { approvalOrder: place } })
    }
    reviewLine = [...places].map(([userId, place]) => ({ userId, place }))
    const turn = reviewersWhoseTurnItIs([...places].map(([userId, place]) => ({ userId, letter: 'C', approvalOrder: place, reviewedAt: null, removedAt: null })))
    for (const recipientId of turn) {
      await app.notifications.send({
        recipientId,
        kind:     'review_requested',
        title:    places.get(recipientId) !== null ? `It's your turn to review "${doc.title}"` : `Your review is needed on "${doc.title}"`,
        body:     'Open Reviewer View to review.',
        linkPath: `/projects/${doc.projectId}/clinical-writing/documents/${documentId}/review`,
        payload:  { documentId, projectId: doc.projectId, sequential: places.get(recipientId) !== null },
      }).catch(err => app.log.warn({ err, documentId, recipientId }, 'review_requested notification failed'))
    }
  } catch (err) {
    app.log.warn({ err, documentId }, 'could not set the review order or notify the reviewers')
  }

  // Auto-advance stage: submitting for review implies the document has
  // left authoring and is now in the Cross-Functional Review stage.
  // Only moves forward (never backward), so a resubmit on a CRM-stage
  // document is a no-op on stage. PRD-A-010 § linear stage-gating.
  const stageMove = await svc.advanceStageTo({
    documentId,
    target: 'cross_functional_review',
  })

  // Auto-complete any ChecklistInstanceItem tagged autoCompleteOn=
  // 'submit_for_review' — typically "Author draft completed and
  // submitted for review" on CSR / CSR Synopsis / Patient Narrative /
  // Safety Narrative. Non-fatal if it fails (status transition already
  // committed); we audit the attempt.
  const autoReport = await fireAutoComplete(app.prisma, app.audit, {
    trigger: 'submit_for_review',
    documentId,
    actorId: a.actorId,
    ipAddress: a.ipAddress,
  }).catch(err => {
    app.log.warn({ err, documentId }, 'auto_complete submit_for_review failed — items left pending')
    return null
  })

  await app.audit.append({
    timestamp: new Date().toISOString(),
    actorId: a.actorId,
    action: 'document_submitted_for_review',
    entityType: 'document',
    entityId: documentId,
    details: {
      from: a.from,
      to: 'in_review',
      stageFrom: stageMove?.from ?? null,
      stageTo: stageMove?.to ?? null,
      reviewDueAt: reviewDueAt?.toISOString() ?? null,
      ...reviewAssignment,
      reviewLine,
      autoCompletedCount: autoReport?.completedCount ?? 0,
      ...(a.trigger === 'raci_change' && { trigger: 'raci_change' }),
    },
    ipAddress: a.ipAddress,
  })

  return updated
}
