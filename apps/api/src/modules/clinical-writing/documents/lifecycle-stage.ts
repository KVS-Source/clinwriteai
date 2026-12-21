// A document's lifecycle stage, the same for every Clinical Writing document:
//
//   Authoring → Review → Approval → Pending signature → Final document
//
//   authoring          not started, in authoring
//   review             in review, in QC or QC released, and a CRM meeting under way (CRM is optional and never a
//                      stage of its own)
//   approval           awaiting signature, and no Approver has signed yet
//   pending-signature  awaiting signature, and at least one Approver has signed but the document is not signed yet
//   final-document     signed
//
// It comes from the document's status; only the split of "awaiting signature" needs the signatures.

import type { PrismaClient } from '@prisma/client'

export type LifecycleStage = 'authoring' | 'review' | 'approval' | 'pending-signature' | 'final-document'

/** `status` in either spelling (pending_signature / pending-signature). */
export function lifecycleStageOf(status: string | null | undefined, approversSigned: number): LifecycleStage {
  switch ((status ?? '').replace(/_/g, '-')) {
    case 'in-review':
    case 'in-qc':
    case 'qc-released':
    case 'crm-in-progress':
      return 'review'
    case 'pending-signature':
      return approversSigned > 0 ? 'pending-signature' : 'approval'
    case 'signed':
      return 'final-document'
    default:
      return 'authoring'
  }
}

/** Per document, how many Approvers have signed in its running signature chain (only documents with one appear). */
export async function approversSignedByDocument(
  prisma: Pick<PrismaClient, 'signatureRecord'>,
  documentIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>()
  if (documentIds.length === 0) return counts
  const rows = await prisma.signatureRecord.findMany({
    where: {
      meaning: 'approved',
      status:  'signed',
      chain:   { documentId: { in: [...documentIds] }, status: { in: ['initiated', 'in_progress'] } },
    },
    select: { chain: { select: { documentId: true } } },
  })
  for (const r of rows) counts.set(r.chain.documentId, (counts.get(r.chain.documentId) ?? 0) + 1)
  return counts
}
