import { useQuery } from '@tanstack/react-query'
import type { CRMMeeting } from '@platform/types'
import { raciApi, type DocumentRaciRow } from '../api/raci'
import { documentsApi } from '../api/documents'
import { crmApi } from '../api/crm'
import { useCurrentUser } from './useCurrentUser'
import { holdsRole } from '../config/roles'

// Which of the Editor and Reviewer View tabs the signed-in user gets on this document, from
// their RACI letters on it (action table rows 6-14).
//  - Editor: the Author (R) only. Reviewer (C), QC (Q) and Approver (A) have no authoring
//    rights at any stage; their actions (review done, QC released, return, comments,
//    checklist) all live in Reviewer View. So anyone holding C, Q or A without R gets no Editor.
//  - Reviewer View: everyone except a pure Author (R with no C/Q/A).
//  - No letter at all (PM, auditor, admin, Informed): both tabs, read-only as the screens decide.
//  - Working as Project Manager: always the Editor and CRM tabs, whatever letters they also hold (a PM added
//    to the project, e.g. a second PM, may hold A or C there too), and never Approver View: their review tab is
//    the read-only Reviewer View. Approving is done after switching to Contributor. What they may change is still
//    the server's decision.
//  - An Approver-only person who is not a PM gets the CRM tab while invited to a scheduled or running meeting.
// undefined while the answer is loading; a failed lookup leaves both tabs open (the server
// still decides what each screen may do).
// reviewSideOnly: a Reviewer, QC or Approver who is not also an Author and is not working as PM — their
// Reviewer / Approver View stays open while the document awaits signature.
export type DocumentTabAccess = { editor: boolean; review: boolean; crm: boolean; approverOnly: boolean; reviewSideOnly: boolean }

export function useDocumentTabAccess(documentId: string | undefined): DocumentTabAccess | undefined {
  const { data: me, isLoading: meLoading } = useCurrentUser()
  const { data: rows, isLoading: rowsLoading } = useQuery<DocumentRaciRow[]>({
    queryKey:  ['document-raci', documentId],
    queryFn:   () => raciApi.list(documentId!),
    enabled:   !!documentId && !!me?.id,
    staleTime: 30_000,
  })
  const mine = new Set((rows ?? []).filter(r => r.userId === me?.id && !r.removedAt).map(r => r.letter))
  // Someone who is both Reviewer (or QC) and Approver is a Reviewer while the document is in review, and an
  // Approver once their own review is done and the document awaits signature. Only they need the status.
  // An Author who is also an Approver (2026-12-18) is an Author until the document awaits signature, then an Approver.
  const reviewerAndApprover = mine.has('A') && (mine.has('R') || mine.has('C') || mine.has('Q'))
  const { data: doc, isLoading: docLoading } = useQuery({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId!),
    enabled:  !!documentId && reviewerAndApprover,
  })
  const myReviewRows = (rows ?? []).filter(r => r.userId === me?.id && !r.removedAt && (r.letter === 'C' || r.letter === 'Q'))
  const reviewDone = doc?.status === 'pending-signature'
    && myReviewRows.length > 0
    && myReviewRows.every(r => r.reviewedAt !== null || r.rejectedAt !== null)
  const access = tabAccessForLetters(mine, { pm: !!me && holdsRole(me, 'pm'), reviewDone, awaitingSignature: doc?.status === 'pending-signature' })
  // An Approver-only person has the CRM tab while they are invited to a scheduled or running meeting.
  // (Not looked up when they already have it, e.g. a PM.)
  const needsInvite = !access.crm
  const { data: meetings, isLoading: meetingsLoading } = useQuery<CRMMeeting[]>({
    queryKey: ['crm-meetings', documentId],
    queryFn:  () => crmApi.getMeetings(documentId!),
    enabled:  !!documentId && !!me?.id && !rowsLoading && needsInvite,
  })
  // Also wait for the status when the rule depends on it, so the tabs appear once, in their final form.
  if (meLoading || (!!me?.id && rowsLoading) || (reviewerAndApprover && docLoading)) return undefined
  if (!needsInvite) return access
  if (meetingsLoading) return undefined
  const invited = (meetings ?? []).some(m =>
    (m.status === 'scheduled' || m.status === 'in_progress')
    && (m.chair.userId === me?.id || m.attendees.some(a => a.userId === me?.id)))
  return invited ? { ...access, crm: true } : access
}

/** The tab rule on its own, from a user's active RACI letters on the document (and whether they work as PM). */
export function tabAccessForLetters(letters: ReadonlySet<string>, opts: { pm?: boolean; reviewDone?: boolean; awaitingSignature?: boolean } = {}): DocumentTabAccess {
  const author = letters.has('R')
  const reviewSide = letters.has('C') || letters.has('Q') || letters.has('A')
  // An Approver (A) who is not also Author, Reviewer or QC: their tab is "Approver View"
  // and they have no CRM tab (the Comments Resolution Meeting is for the review team), except
  // while they are invited to an open meeting (useDocumentTabAccess adds that) or work as PM.
  // A Reviewer (or QC) who is also an Approver gets it too once their own review is done and the document
  // awaits signature (opts.reviewDone); until then theirs is the Reviewer View.
  // An Author who is also an Approver gets it the same way once the document awaits signature (opts.awaitingSignature):
  // every Author has submitted by then.
  const approverOnly = letters.has('A') && (letters.has('R')
    ? opts.awaitingSignature === true
    : (opts.reviewDone === true || (!letters.has('C') && !letters.has('Q'))))
  const authorApproving = author && letters.has('A') && opts.awaitingSignature === true
  return {
    // A Project Manager keeps the Editor and CRM tabs even when they are on the document as Approver (e.g. a second
    // PM assigned as A): they run the project and the Comments Resolution Meeting. What they may change in the
    // Editor is still decided by the server and their letters.
    // An Author who is also an Approver (2026-12-22) has the Author's tabs until the document awaits signature, and
    // only the Approver View then (no Editor tab): while authoring or in review they have no Reviewer View.
    editor: (author && !authorApproving) || !reviewSide || !!opts.pm,
    review: !author || !!opts.pm || (reviewSide && (letters.has('C') || letters.has('Q') || authorApproving)),
    // Reviewers, QC and Approvers have no CRM tab (the Author and PM run the meetings), except while invited to an open meeting.
    // An Author who is also an Approver loses it too once the document awaits signature: they act as Approver then.
    crm: (author && !authorApproving) || !reviewSide || !!opts.pm,
    // Not for a PM: no "Approver View" tab or approve panel while working as PM.
    approverOnly: approverOnly && !opts.pm,
    // (An Author who is also an Approver counts once the document awaits signature: their Approver View stays open.)
    reviewSideOnly: reviewSide && (!author || (letters.has('A') && opts.awaitingSignature === true)) && !opts.pm,
  }
}
