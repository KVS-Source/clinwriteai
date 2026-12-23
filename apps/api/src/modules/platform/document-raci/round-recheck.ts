// Moving a document on when its round is complete, after a Reviewer finishes and after any RACI change.
//
// A round moves on when everyone it waits for has acted: every Author submitted (authoring → review), every Reviewer
// done or returned (review → awaiting signature, or back to authoring), every Approver signed or returned (signed,
// or back to authoring). Adding or removing someone is checked the same way (SME decision, 2026-12-03): removing the
// last person still to act moves the document on, at any stage.
//
// Authors may add people at any stage. Someone added after their own step has passed this round (an Author once the
// document is in review, a Reviewer once it awaits signature) takes part from the next round and is not waited for
// now (workflow-chain.ts nextRoundSigners). Removing the last Reviewer or the last Approver moves nothing: a stage
// with nobody on it is not complete, and an Author adds someone.

import type { FastifyInstance } from 'fastify'
import type { DocumentService } from '../../clinical-writing/documents/service.js'
import { canTransitionDocument, type DocumentStatus } from '../../clinical-writing/document-status.js'
import { moveToReview } from '../../clinical-writing/documents/move-to-review.js'
import { startChainWhenReviewDone } from '../../clinical-writing/signatures/auto-start.js'
import { activeWorkflowChain, authorReviewerEsignEnabled, notifyApproversReady, openWorkflowChain, workflowSigningState } from '../../clinical-writing/signatures/workflow-chain.js'
import { afterWorkflowSigned, completeWorkflowChain, publishWorkflowSigned } from '../../clinical-writing/signatures/finish-workflow.js'
import { noteAuthoringStarted } from '../../projects/auto-status.js'
import { approvalRoundState, bounceToAuthoring, qcRoundState, reviewRoundState } from './return-to-authoring.js'
import { evaluateStageTransition, type RaciRowForEval } from './transition-engine.js'
import { notifyQcReleased } from './qc-notify.js'

type Doc = { status: string; title: string; projectId: string; assigneeId: string }

export type ReviewStageResult =
  | { kind: 'returned'; snap: Awaited<ReturnType<typeof bounceToAuthoring>>['snap'] }
  | { kind: 'evaluated'; evaluation: ReturnType<typeof evaluateStageTransition>; transitioned: boolean }

/**
 * Review over? Every Reviewer has finished (done or returned) and at least one returned it: back to authoring, as if
 * the last of them had returned it (only when `checkReturns`). Otherwise, the gating cohort complete: on to the next
 * status, and once it awaits signature the Approvers are told (or an older document's chain opens).
 */
export async function advanceReviewStage(app: FastifyInstance, svc: DocumentService, a: {
  documentId: string
  doc: Doc | null
  actorId: string
  ip: string | null
  checkReturns: boolean
  raciId?: string | null
  trigger?: string
}): Promise<ReviewStageResult> {
  const { documentId, doc } = a
  if (a.checkReturns && doc && (doc.status === 'in_review' || doc.status === 'crm_in_progress')) {
    const state = await reviewRoundState(app.prisma, documentId)
    if (state.allIn && state.rejected.length > 0) {
      const trigger = state.rejected[state.rejected.length - 1]!
      const { snap } = await bounceToAuthoring(app, svc, {
        documentId, from: doc.status as DocumentStatus, actorId: a.actorId, ip: a.ip,
        returnedBy: { raciId: trigger.id, userId: trigger.userId, letter: 'C', sectionId: trigger.sectionId },
        note: trigger.rejectionNote ?? 'Returned by a Reviewer',
        doc: { title: doc.title, projectId: doc.projectId, assigneeId: doc.assigneeId },
      })
      return { kind: 'returned', snap }
    }
  }

  // In QC: a QC's return is held like a Reviewer's. Once every QC has released it or returned it, and at least one
  // returned it, the document goes back to authoring (the lead author gets every QC's comments in one round).
  if (a.checkReturns && doc && doc.status === 'in_qc') {
    const state = await qcRoundState(app.prisma, documentId)
    if (state.allIn && state.rejected.length > 0) {
      const trigger = state.rejected[state.rejected.length - 1]!
      const { snap } = await bounceToAuthoring(app, svc, {
        documentId, from: 'in_qc', actorId: a.actorId, ip: a.ip,
        returnedBy: { raciId: trigger.id, userId: trigger.userId, letter: 'Q', sectionId: trigger.sectionId },
        note: trigger.rejectionNote ?? 'Returned by QC',
        doc: { title: doc.title, projectId: doc.projectId, assigneeId: doc.assigneeId },
      })
      return { kind: 'returned', snap }
    }
  }

  // Evaluate the stage transition. If the gating cohort is complete AND
  // the state machine permits the move, flip Document.status here. The
  // canTransitionDocument guard preserves the Part 11-aware invariant:
  // we never jump a stage, never move from a terminal state, never
  // bypass the explicit edges in document-status.ts.
  const allRows = await app.prisma.documentRaci.findMany({
    where: { documentId },
    select: {
      letter: true, signatureRequired: true,
      submittedAt: true, reviewedAt: true, approvedAt: true,
      signatureId: true, rejectedAt: true, removedAt: true,
    },
  })
  const currentStatus = (doc?.status ?? 'not_started') as DocumentStatus
  const evaluation = evaluateStageTransition(currentStatus, allRows as RaciRowForEval[])

  // No CRM condition: once every Reviewer has finished a CRM-held document goes to the Approvers, whether or
  // not a CRM meeting was held or is still open. In review, every Reviewer done moves nothing: the lead
  // author sends it to QC by hand (qc-step.ts). In QC, every QC released moves it to qc_released.
  let transitioned = false
  if (
    currentStatus !== 'in_review' &&
    evaluation.cohortComplete &&
    evaluation.nextStatus !== null &&
    canTransitionDocument(currentStatus, evaluation.nextStatus)
  ) {
    await app.prisma.document.update({
      where: { id: documentId },
      data: { status: evaluation.nextStatus },
    })
    transitioned = true

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: a.actorId,
      action: 'document_status.auto_transition',
      entityType: 'document',
      entityId: documentId,
      details: {
        from: currentStatus,
        to: evaluation.nextStatus,
        gatingLetter: evaluation.gatingLetter,
        cohortTotal: evaluation.cohortTotal,
        trigger: a.trigger ?? 'raci_cohort_complete',
        raciId: a.raciId ?? null,
      },
      ipAddress: a.ip,
    })
    if (currentStatus === 'not_started') {
      await noteAuthoringStarted(app, { documentId, actorId: a.actorId, ipAddress: a.ip })
    }
    // Every Reviewer is done. Signed as work finishes: the Approvers are told they can approve and sign.
    // A document submitted before that flow: its chain opens now, Approvers first (Approve & E-sign).
    // Never fails the status move; the E-Signature tab shows why if a gate holds the chain back.
    if (evaluation.nextStatus === 'pending_signature') {
      await openSignatureStep(app, { documentId, actorId: a.actorId, ip: a.ip })
    }
    // Every QC has released it: the lead author is told to send it to approval.
    if (evaluation.nextStatus === 'qc_released' && doc) {
      await notifyQcReleased(app, { documentId, doc, actorId: a.actorId })
    }
  }
  return { kind: 'evaluated', evaluation, transitioned }
}

/**
 * The document now awaits signature. Signed as work finishes: the Approvers are told they can approve and sign.
 * A document submitted before that flow: its chain opens now, Approvers first (Approve & E-sign). Never fails the
 * status move; the E-Signature tab shows why if a gate holds the chain back.
 */
export async function openSignatureStep(app: FastifyInstance, a: { documentId: string; actorId: string; ip: string | null }): Promise<void> {
  const { documentId } = a
  try {
    // With Author / Reviewer signing off no signature has opened the chain: open it now, empty, so the
    // E-Signature tab and the Approvers' list have it.
    if (!authorReviewerEsignEnabled()) await openWorkflowChain(app, { documentId, actorId: a.actorId, ipAddress: a.ip })
    if (await activeWorkflowChain(app.prisma, documentId)) {
      await notifyApproversReady(app, documentId, a.actorId)
    } else {
      await startChainWhenReviewDone(app, { documentId, actorId: a.actorId, ipAddress: a.ip })
    }
  } catch (err) {
    app.log.warn({ err, documentId }, 'signature step after review failed')
  }
}

/** Where a RACI change left the document: the status it moved to, or null when it stays where it was. */
export type RecheckResult = { movedTo: DocumentStatus | null }

/**
 * After a RACI row is added or removed: is the current round now complete? Never throws (the RACI change is already
 * saved); a failure is logged and the document stays where it was, to move on with the next person who acts.
 */
export async function recheckRoundAfterRaciChange(app: FastifyInstance, svc: DocumentService, a: {
  documentId: string
  actorId: string
  ip: string | null
}): Promise<RecheckResult> {
  const { documentId } = a
  try {
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, status: true, title: true, projectId: true, assigneeId: true },
    })
    if (!doc) return { movedTo: null }

    // Authoring: every remaining Author has submitted their part.
    if (doc.status === 'in_authoring') {
      const authors = await app.prisma.documentRaci.findMany({
        where:  { documentId, letter: 'R', removedAt: null },
        select: { submittedAt: true, rejectedAt: true },
      })
      if (authors.length === 0 || !authors.every(r => r.submittedAt && !r.rejectedAt)) return { movedTo: null }
      // The review order the Authors last set is kept on the Reviewers (sequential when any has a place).
      const reviewers = await app.prisma.documentRaci.findMany({
        where:   { documentId, letter: 'C', removedAt: null },
        select:  { userId: true, approvalOrder: true },
        orderBy: { assignedAt: 'asc' },
      })
      const ordered = reviewers.filter(r => r.approvalOrder !== null).sort((x, y) => x.approvalOrder! - y.approvalOrder!)
      await moveToReview(app, svc, {
        documentId, doc, from: 'in_authoring', actorId: a.actorId, ipAddress: a.ip,
        reviewAssignment: ordered.length > 0
          ? { reviewType: 'sequential', reviewers: ordered.map(r => ({ userId: r.userId })) }
          : { reviewType: 'parallel', reviewers: [] },
        reviewDueAt: null,
        trigger: 'raci_change',
      })
      return { movedTo: 'in_review' }
    }

    // Review: every remaining Reviewer has finished (or one returned it, once all are in). In QC: every remaining
    // QC has released it (removing the last QC still to act moves it on; removing every QC moves nothing).
    if (doc.status === 'in_review' || doc.status === 'crm_in_progress' || doc.status === 'in_qc') {
      const result = await advanceReviewStage(app, svc, {
        documentId, doc, actorId: a.actorId, ip: a.ip, checkReturns: true, trigger: 'raci_change',
      })
      if (result.kind === 'returned') return { movedTo: 'in_authoring' }
      return { movedTo: result.transitioned ? result.evaluation.nextStatus : null }
    }

    // Awaiting signature (signed as work finishes): every remaining Approver signed or returned it.
    if (doc.status === 'pending_signature') {
      const chain = await activeWorkflowChain(app.prisma, documentId)
      if (!chain) return { movedTo: null }   // an older chain finishes on its own rules
      const approvers = await approvalRoundState(app.prisma, documentId)
      if (approvers.allIn && approvers.rejected.length > 0) {
        const trigger = approvers.rejected[approvers.rejected.length - 1]!
        await bounceToAuthoring(app, svc, {
          documentId, from: 'pending_signature', actorId: a.actorId, ip: a.ip,
          returnedBy: { raciId: trigger.id, userId: trigger.userId, letter: 'A', sectionId: trigger.sectionId },
          note: trigger.rejectionNote ?? 'Returned by an Approver',
          doc: { title: doc.title, projectId: doc.projectId, assigneeId: doc.assigneeId },
        })
        return { movedTo: 'in_authoring' }
      }
      const state = await workflowSigningState(app.prisma, doc, chain.records)
      if (!state.complete) return { movedTo: null }
      const now = new Date()
      if (!(await completeWorkflowChain(app, { documentId, chainId: chain.id, now }))) return { movedTo: null }
      const finished = await afterWorkflowSigned(app, { documentId, chainId: chain.id, actorId: a.actorId, ipAddress: a.ip })
      const last = chain.records[chain.records.length - 1]
      await app.audit.append({
        timestamp:  now.toISOString(),
        actorId:    a.actorId,
        action:     'document_signed',
        entityType: 'document',
        entityId:   documentId,
        details:    { chainId: chain.id, trigger: 'raci_change', lastRecordId: last?.id ?? null, ...finished },
        ipAddress:  a.ip,
      })
      await publishWorkflowSigned(app, { doc, chainId: chain.id, actorId: a.actorId, ipAddress: a.ip })
      return { movedTo: 'signed' }
    }
    return { movedTo: null }
  } catch (err) {
    app.log.warn({ err, documentId }, 'round re-check after a RACI change failed — the document stays where it was')
    return { movedTo: null }
  }
}
