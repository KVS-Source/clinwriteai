// Finishing a document that signs as work finishes (the 'as_work_finishes' chain): once nobody is left to sign,
// the chain completes and the document is signed, it gets its v1.0 "Final" version, the checklist items that
// complete on signing are ticked, it goes into the Master Library and the Informed are told.
//
// Used by Approve & E-sign (the last signature) and by a RACI change that leaves nobody to sign: the last person
// still to sign removed from the document (SME decision, 2026-12-03).

import type { FastifyInstance } from 'fastify'
import { DocumentService } from '../documents/service.js'
import { fireAutoComplete } from '../checklist/auto-complete.js'
import { autoPushSignedDocument } from '../../platform/library/auto-push.js'
import { notifyInformedSigned } from './start-chain.js'

/**
 * AC-A-046: the signed document becomes v1.0, a "Final" snapshot of the exact content that was signed. Never
 * overwrites an existing v1.0. A failure is retried, then reported (versionNumber null) so the caller can record it;
 * it must not undo a signature that is already committed.
 */
export async function ensureFinalVersion(
  app: FastifyInstance, documentId: string, userId: string, chainId: string,
): Promise<{ versionNumber: string | null; created: boolean }> {
  const existing = await app.prisma.documentVersion.findFirst({
    where: { documentId, versionNumber: 'v1.0' },
    select: { id: true },
  })
  if (existing) return { versionNumber: 'v1.0', created: false }
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const snap = await new DocumentService(app.prisma).createVersionSnapshot({
        documentId,
        createdBy: userId,
        label:     'Final',
        reason:    'final_signature',
        note:      `Signed — signature chain ${chainId} complete`,
        versionNumber: 'v1.0',
      })
      return { versionNumber: snap.version.versionNumber, created: true }
    } catch (err) {
      app.log.error({ err, documentId, attempt }, 'final v1.0 version snapshot failed')
      if (attempt < 3) await new Promise(r => setTimeout(r, 150 * attempt))
    }
  }
  return { versionNumber: null, created: false }
}

/** Closes the running chain and marks the document signed, once. False when someone else already did. */
export async function completeWorkflowChain(app: FastifyInstance, args: { documentId: string; chainId: string; now: Date }): Promise<boolean> {
  return app.prisma.$transaction(async (tx) => {
    const closed = await tx.signatureChain.updateMany({
      where: { id: args.chainId, status: { in: ['initiated', 'in_progress'] } },
      data:  { status: 'complete', completedAt: args.now },
    })
    if (closed.count === 0) return false
    await tx.document.updateMany({
      where: { id: args.documentId, status: 'pending_signature' },
      data:  { status: 'signed', signedAt: args.now, watermarked: false },
    })
    return true
  })
}

/** Right after completeWorkflowChain: the v1.0 version and the checklist items that complete on signing. */
export async function afterWorkflowSigned(
  app: FastifyInstance, args: { documentId: string; chainId: string; actorId: string; ipAddress: string | null },
): Promise<{ finalVersionNumber: string | null; finalSnapshotFailed: boolean; autoCompletedCount: number }> {
  const final = await ensureFinalVersion(app, args.documentId, args.actorId, args.chainId)
  const autoReport = await fireAutoComplete(app.prisma, app.audit, {
    trigger: 'document_signed', documentId: args.documentId, actorId: args.actorId, ipAddress: args.ipAddress,
  }).catch(err => {
    app.log.warn({ err, documentId: args.documentId }, 'auto_complete document_signed failed — items left pending')
    return null
  })
  return {
    finalVersionNumber:  final.created ? final.versionNumber : null,
    finalSnapshotFailed: final.versionNumber === null,
    autoCompletedCount:  autoReport?.completedCount ?? 0,
  }
}

/** Last of all, once the signing is on the audit trail: the Master Library and the Informed. Never throws. */
export async function publishWorkflowSigned(
  app: FastifyInstance, args: { doc: { id: string; projectId: string; title: string }; chainId: string; actorId: string; ipAddress: string | null },
): Promise<void> {
  await autoPushSignedDocument(app, args.doc.id, { trigger: 'signing', signedBy: args.actorId, ipAddress: args.ipAddress })
  await notifyInformedSigned(app, args.doc, args.chainId)
}
