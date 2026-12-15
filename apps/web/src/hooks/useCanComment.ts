import { useQuery } from '@tanstack/react-query'
import { documentsApi } from '../api/documents'

const commentAccessQuery = (documentId: string | undefined) => ({
  queryKey:  ['document-comment-access', documentId],
  queryFn:   () => documentsApi.getCommentAccess(documentId!),
  enabled:   !!documentId,
  staleTime: 30_000,
})

// Whether the signed-in user may add comments on this document (R, C, Q or A, and not signed off this round; the
// server rule behind the comment route). undefined until the answer arrives, so screens can leave the composer out
// rather than flash it at someone who can't use it.
export function useCanComment(documentId: string | undefined): boolean | undefined {
  const { data } = useQuery(commentAccessQuery(documentId))
  return data?.canAdd
}

// A Reviewer who marked their review done, or an Approver who signed, adds no more comments this round
// (SME decision, 2026-12-03): the screens say so instead of the composer.
// Added after their own step had passed (a Reviewer once the document awaits signature): they read it now and take part
// from the next round, so the screens show them view-only with that message.
export function useTakesPartNextRound(documentId: string | undefined): boolean {
  const { data } = useQuery(commentAccessQuery(documentId))
  return data?.takesPartNextRound === true
}

export function useCommentsClosedAfterSigning(documentId: string | undefined): boolean {
  const { data } = useQuery(commentAccessQuery(documentId))
  return data?.closedAfterSigning === true
}
