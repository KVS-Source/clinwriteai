// Part 11 e-signature chain wrappers.
// Shape matches API §9 (apps/api/src/modules/clinical-writing/signatures/routes.ts).

import { api } from './client'

export interface SignatureRecord {
  id: string
  chainId: string
  signerId: string
  signerName: string
  signerRole: string
  step: number
  meaning: 'authored' | 'reviewed' | 'approved' | 'acknowledged'
  // 'returned' is never stored: the E-Signature page shows an Approver who returned the document (as_work_finishes)
  // that way until every other Approver has acted.
  status: 'queued' | 'awaiting' | 'signed' | 'returned'
  /** 'returned' rows only: when and why the Approver returned the document. */
  returnedAt?: string | null
  returnNote?: string | null
  scopeSections: string[]
  documentHash: string | null
  versionAtSigning: string | null
  timestampUtc: string | null
  localTime: string | null
  timeSource: string | null
  authMethod: string | null
  deviceInfo?: string | null
  networkInfo?: string | null
  // The audit trail entry written when this step was signed (null until signed).
  auditEntryId?: string | null
}

export interface SignatureChain {
  id: string
  documentId: string
  // approvers_first: every Approver first (Approve & E-sign), then Authors, Reviewers and Informed together.
  // as_work_finishes: each person signs as their work finishes (Author at Submit for review, Reviewer at Mark
  // review done, Approver with Approve & E-sign once every Author and Reviewer has signed).
  chainType: 'sequential' | 'parallel' | 'grouped' | 'approvers_first' | 'as_work_finishes'
  status: 'initiated' | 'in_progress' | 'complete' | 'cancelled'
  initiatedBy: string
  initiatedAt: string
  completedAt: string | null
  cancelledAt: string | null
  cancelReason: string | null
  records: SignatureRecord[]
  /** as_work_finishes, while running: who is still to sign, from the document's RACI as it is now. An Approver who
   *  returned the document carries `returnedAt` (and their note): they have acted, and won't sign this round. */
  pendingSigners?: Array<{
    userId: string; name: string; meaning: 'authored' | 'reviewed' | 'approved'
    returnedAt?: string | null; returnNote?: string | null
  }>
  /** as_work_finishes, while running: people added after their own step had passed this round (an Author once the
   *  document is in review, a Reviewer once it awaits signature). They sign from the next round, not this one. */
  nextRoundSigners?: Array<{ userId: string; name: string; meaning: 'authored' | 'reviewed' }>
}

/** A running chain that signs as each person's work finishes, or undefined. */
export function runningWorkflowChain(chains: ReadonlyArray<SignatureChain> | undefined): SignatureChain | undefined {
  return (chains ?? []).find(c => c.chainType === 'as_work_finishes' && (c.status === 'in_progress' || c.status === 'initiated'))
}

export interface InitiateChainBody {
  chainType?: 'sequential' | 'parallel' | 'grouped' | 'approvers_first'
  signers: Array<{
    signerId: string
    signerName: string
    signerRole: string
    meaning: 'authored' | 'reviewed' | 'approved' | 'acknowledged'
    scopeSections?: string[]
  }>
}

export interface SignRecordBody {
  // Re-authentication at signing: the signer's own login password.
  password: string
  localTime: string
  deviceInfo?: string
  // An Approver's optional comment from the Approve & E-sign dialog.
  approvalComment?: string
}

export const signaturesApi = {
  initiateChain: (documentId: string, body: InitiateChainBody) =>
    api.post<SignatureChain>(`/documents/${documentId}/signature-chains`, body),

  listChains: (documentId: string) =>
    api.get<SignatureChain[]>(`/documents/${documentId}/signature-chains`),
  /** Why there is no running chain: while the document awaits signature, the reason the automatic start was blocked. */
  startStatus: (documentId: string) =>
    api.get<{ status: string; blocked: { error: string; message: string } | null }>(`/documents/${documentId}/signature-chains/start-status`),

  getChain: (chainId: string) =>
    api.get<SignatureChain>(`/signature-chains/${chainId}`),

  signRecord: (recordId: string, body: SignRecordBody) =>
    api.post<SignatureRecord>(`/signature-records/${recordId}/sign`, body),

  /** Approve & E-sign on a document signed as work finishes: approves and signs in one step. */
  approveAndSign: (documentId: string, body: SignRecordBody) =>
    api.post<SignatureRecord & { documentSigned: boolean }>(`/documents/${documentId}/approve-and-sign`, body),

  cancelChain: (chainId: string, cancelReason: string) =>
    api.post<SignatureChain>(`/signature-chains/${chainId}/cancel`, { cancelReason }),
}
