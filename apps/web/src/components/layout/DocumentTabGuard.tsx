// DocumentTabGuard — redirects deep-links to disabled tabs to E-Signature
// (pending-signature) or the Final Document view (signed). Pairs with the subnav lockdown in
// DocumentLayout.tsx: once a doc is pending-signature ("Approved") the
// Editor / Version Diff / Reviewer View tabs are UI-greyed, but a
// bookmark or shared URL still renders the page in a half-locked state.
// This component short-circuits that path with a Navigate.
//
// Usage: wrap a tab's element in the router:
//
//   { path: 'review', element: <DocumentTabGuard tab="review"><ReviewerView /></DocumentTabGuard> }
//
// Lockdown rules mirror DocumentLayout's tabDisablesFor:
//   status = 'pending-signature' → nothing is 404'd: the Editor (view-only), Version Diff and Reviewer View stay open
//   status = 'signed'            → same three; sign stays open (read-only record)
//
// We render nothing while the document fetch is pending (short — the
// shared ['document', id] cache usually has it already). On fetch
// error we fall through to the child; the child will handle its own
// error-state.

import { Navigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { documentsApi } from '../../api/documents'
import { useCanViewVersions } from '../../hooks/useCanViewVersions'
import { useDocumentTabAccess } from '../../hooks/useDocumentTabAccess'

export type GuardedTab = 'editor' | 'diff' | 'review' | 'sign' | 'crm'

interface Props {
  tab: GuardedTab
  children: React.ReactNode
}

function isDisabled(tab: GuardedTab, status: string | undefined): boolean {
  if (status === 'signed') return tab !== 'sign'   // the E-Signature record stays viewable
  if (status === 'pending-signature') return false   // Editor (view-only), Version Diff and Reviewer View stay open (2026-12-21)
  return false
}

export function DocumentTabGuard({ tab, children }: Props) {
  const { projectId, documentId } = useParams<{ projectId: string; documentId: string }>()
  const docQuery = useQuery({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId!),
    enabled:  !!documentId,
    staleTime: 10_000,
  })
  const canViewVersions = useCanViewVersions(documentId)
  const tabAccess = useDocumentTabAccess(documentId)

  // A deep link to Version Diff for someone without version access goes to the document instead.
  if (tab === 'diff' && canViewVersions === false) {
    return <Navigate to={`/projects/${projectId}/clinical-writing/documents/${documentId}`} replace />
  }

  // An Author (R) has no Reviewer View and a Reviewer (C) has no Editor: a deep link to
  // the other one lands on the tab that is theirs. Nothing is shown until that is known.
  if ((tab === 'editor' || tab === 'review') && tabAccess === undefined) return null
  // The Approver has no CRM tab: a deep link goes to their Approver View.
  if (tab === 'crm' && tabAccess === undefined) return null
  if (tab === 'crm' && tabAccess?.crm === false) {
    return <Navigate to={`/projects/${projectId}/clinical-writing/documents/${documentId}/review`} replace />
  }
  if (tab === 'review' && tabAccess?.review === false) {
    return <Navigate to={`/projects/${projectId}/clinical-writing/documents/${documentId}`} replace />
  }
  if (tab === 'editor' && tabAccess?.editor === false) {
    return <Navigate to={`/projects/${projectId}/clinical-writing/documents/${documentId}/review`} replace />
  }

  // While loading we render nothing to avoid a flash of the editor
  // followed by a redirect. If the fetch errors (e.g. 404 on the doc
  // itself) we fall through — the child's own error UI handles it.
  if (docQuery.isLoading) return null
  if (!docQuery.data)     return <>{children}</>

  // A Reviewer or Approver keeps their view while the document awaits signature.
  const reviewViewOpen = tab === 'review' && tabAccess?.reviewSideOnly === true && docQuery.data.status === 'pending-signature'
  if (!reviewViewOpen && isDisabled(tab, docQuery.data.status)) {
    // A document awaiting signature opens on E-Signature, where the next step is; a signed one on its final copy.
    const landing = docQuery.data.status === 'pending-signature' ? 'sign' : 'final'
    return <Navigate to={`/projects/${projectId}/clinical-writing/documents/${documentId}/${landing}`} replace />
  }
  return <>{children}</>
}
