// Where the Version Diff screen's back button goes, and what it is called: the same names as the tabs. Anyone with an
// Editor tab (Author, PM) goes back to the Editor; a Reviewer or QC to the Reviewer View; an Approver to the Approver
// View (both of those views live at /review). Until the user's access is known the Editor is assumed.
import type { DocumentTabAccess } from '../../hooks/useDocumentTabAccess'

export type DiffBack = 'editor' | 'reviewer-view' | 'approver-view'

export function diffBackTarget(access: Pick<DocumentTabAccess, 'editor' | 'approverOnly'> | undefined): DiffBack {
  if (access?.editor !== false) return 'editor'
  return access.approverOnly ? 'approver-view' : 'reviewer-view'
}

/** The path under the document: the Editor is the document's own address, both review-side views are /review. */
export const diffBackSuffix = (target: DiffBack) => (target === 'editor' ? '' : '/review')
