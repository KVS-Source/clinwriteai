// "Return to authoring" — a Reviewer (C), QC (Q) or Approver (A) sends the whole
// document back one stage, with a required note. The API (POST
// /documents/:id/raci/:raciId/reject) moves it to In Authoring, takes a new
// version snapshot, cancels any open signature chain and starts a new round.
//
// Shown only while the document is in review, in a CRM, in QC or awaiting signature, and
// only to someone holding C, Q or A on it. QC (Q) sends it back only while it is in QC (the QC step, 2026-12-21),
// with at least one open comment of their own saying what to fix, and not after releasing it. The per-section "Return for revision"
// verdict is different: it flags one section and leaves the document where it is.

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { raciApi, type DocumentRaciRow } from '../../api/raci'
import { ApiError } from '../../api/client'
import { runningWorkflowChain, signaturesApi } from '../../api/signatures'
import { useCurrentUser } from '../../hooks'
import { documentsApi } from '../../api'
import { fromSQLEnum } from '../../utils/enumConvert'
import type { Document, DocumentStatus } from '@platform/types'

const RETURNABLE_STATUSES = new Set(['in-review', 'in-qc', 'crm-in-progress', 'pending-signature'])

// The caller's row to return the document with: an Approver's row while awaiting
// signature, otherwise a Reviewer's; in QC, QC's only. An Approver reads the document earlier
// but decides only at signature (the API refuses before that).
function pickRow(rows: DocumentRaciRow[], userId: string | undefined, status: string): DocumentRaciRow | undefined {
  const mine = rows.filter(r => r.userId === userId && !r.removedAt && !r.rejectedAt)
  const order = status === 'in-qc' ? ['Q'] : status === 'pending-signature' ? ['A', 'C'] : ['C']
  for (const letter of order) {
    const row = mine.find(r => r.letter === letter)
    if (row) return row
  }
  return undefined
}

export function ReturnToAuthoring({ documentId, status, onReturned, onRecorded, onAddComment }: {
  documentId: string
  status: string
  onReturned: (versionNumber: string) => void
  // A Reviewer's return during review is recorded and the document waits for the other Reviewers.
  onRecorded?: (waitingFor: string[]) => void
  // Opens the comment box: QC without a comment of their own is offered it instead of the send-back form.
  onAddComment?: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data: me } = useCurrentUser()
  const raci = useQuery({
    queryKey: ['document-raci', documentId],
    queryFn:  () => raciApi.list(documentId),
    retry:    false,
  })
  const row = useMemo(() => pickRow(raci.data ?? [], me?.id, status), [raci.data, me?.id, status])
  // Signed as work finishes, an Approver's return sends the document back at once; on an older chain it waits for
  // the other Approvers. Only an Approver at signature needs to know which, for the dialog's explanation.
  const chains = useQuery({
    queryKey: ['signature-chains-list', documentId],
    queryFn:  () => signaturesApi.listChains(documentId),
    retry:    false,
    enabled:  row?.letter === 'A' && status === 'pending-signature',
  })
  const returnsAtOnce = !!runningWorkflowChain(chains.data)
  // QC sends it back only with an open comment of their own (the API refuses otherwise).
  const comments = useQuery({
    queryKey: ['comments', documentId],
    queryFn:  () => documentsApi.getComments(documentId),
    retry:    false,
    enabled:  row?.letter === 'Q',
  })
  const myOpenComments = (Array.isArray(comments.data) ? comments.data : []).filter(c => c.reviewerId === me?.id && c.status === 'open').length

  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')

  const returnMut = useMutation({
    mutationFn: () => raciApi.reject(documentId, row!.id, { note: note.trim() }),
    onSuccess: (res) => {
      setOpen(false)
      setNote('')
      // Recorded only: the document stays where it is until every Reviewer has finished.
      if (res.deferred || !res.version) {
        qc.invalidateQueries({ queryKey: ['document-raci', documentId] })
        qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
        onRecorded?.((res.waitingFor ?? []).map(w => w.name))
        return
      }
      // Put the new status in the cache at once: a screen that changes route next
      // (E-Signature → editor) would otherwise be redirected by the tab guard on the
      // old "awaiting signature" status before the refetch lands.
      const newStatus = fromSQLEnum(res.document.status) as DocumentStatus
      qc.setQueryData<Document>(['document', documentId], old => (old ? { ...old, status: newStatus } : old))
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      qc.invalidateQueries({ queryKey: ['document-raci', documentId] })
      qc.invalidateQueries({ queryKey: ['documents'] })
      onReturned(res.version.versionNumber)
    },
  })

  if (!RETURNABLE_STATUSES.has(status) || !row) return null

  // A Reviewer who marked their review done can't also return it in this round, in review or once it awaits
  // signature, where the Approvers decide (the API refuses too).
  const reviewDone = row.letter === 'C' && row.reviewedAt !== null && (status === 'in-review' || status === 'crm-in-progress' || status === 'pending-signature')
  // QC who passed it can't send it back. QC with no open comment of their own can still click: the dialog says why
  // and offers Add comment, instead of a disabled button nobody hovers over (2026-12-22).
  const qcReleased = row.letter === 'Q' && row.reviewedAt !== null
  const qcNeedsComment = row.letter === 'Q' && !qcReleased && comments.isSuccess && myOpenComments === 0
  const blockedTitle = reviewDone ? t('page.reviewer_view.return_doc_after_review_done')
    : qcReleased ? t('page.reviewer_view.return_doc_qc_released')
    : undefined

  const errorCode = returnMut.error instanceof ApiError ? (returnMut.error.body as { error?: string } | null)?.error : undefined
  const errorMessage = errorCode === 'qc_comment_required' ? t('page.reviewer_view.return_doc_qc_needs_comment')
    : errorCode === 'qc_already_released' ? t('page.reviewer_view.return_doc_qc_released')
    : returnMut.error instanceof ApiError && returnMut.error.status === 409
    ? t('page.reviewer_view.return_doc_not_returnable')
    : returnMut.isError ? t('page.reviewer_view.return_doc_failed') : null

  return (
    <>
      <button
        type="button"
        onClick={() => { returnMut.reset(); setOpen(true) }}
        disabled={!!blockedTitle}
        title={blockedTitle}
        data-action="return-to-authoring"
        className="whitespace-nowrap rounded-md border px-3.5 py-2 text-[13px] font-semibold transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        style={{ backgroundColor: '#FEF2F2', color: '#B91C1C', borderColor: '#FECACA' }}
      >
        {t(row.letter === 'Q' ? 'page.reviewer_view.return_doc_button_q' : row.letter === 'A' ? 'page.reviewer_view.return_doc_button_a' : 'page.reviewer_view.return_doc_button')}
      </button>

      {open && qcNeedsComment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="return-doc-comment-first"
          data-return-comment-first onKeyDown={e => { if (e.key === 'Escape') setOpen(false) }}>
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl">
            <h2 id="return-doc-comment-first" className="text-[15px] font-bold text-slate-900">{t('page.reviewer_view.return_doc_qc_comment_first_title')}</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-slate-600">{t('page.reviewer_view.return_doc_qc_comment_first_body')}</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                autoFocus={!onAddComment}
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t('button.cancel')}
              </button>
              {onAddComment && (
                <button
                  type="button"
                  onClick={() => { setOpen(false); onAddComment() }}
                  autoFocus
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700"
                  data-action="return-add-comment"
                >
                  {t('page.reviewer_view.return_doc_qc_add_comment')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {open && !qcNeedsComment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="return-doc-title" data-return-dialog>
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl">
            <h2 id="return-doc-title" className="text-[15px] font-bold text-slate-900">{t(row.letter === 'A' ? 'page.reviewer_view.return_doc_title_a' : 'page.reviewer_view.return_doc_title')}</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-slate-600">
              {row.letter === 'Q'
                ? t('page.reviewer_view.return_doc_explainer_qc')
                : row.letter === 'C' && (status === 'in-review' || status === 'crm-in-progress')
                ? t('page.reviewer_view.return_doc_explainer_reviewer')
                : row.letter === 'A' && status === 'pending-signature'
                  ? t(returnsAtOnce ? 'page.reviewer_view.return_doc_explainer_approver_workflow' : 'page.reviewer_view.return_doc_explainer_approver')
                  : t('page.reviewer_view.return_doc_explainer')}
            </p>
            <label htmlFor="return-doc-note" className="mt-4 block text-[12px] font-semibold text-slate-700">
              {t(row.letter === 'A' ? 'page.reviewer_view.return_doc_note_label_a' : 'page.reviewer_view.return_doc_note_label')}<span className="ml-0.5 text-red-600" aria-hidden="true">*</span>
            </label>
            <textarea
              id="return-doc-note"
              value={note}
              onChange={e => setNote(e.currentTarget.value)}
              rows={4}
              maxLength={2000}
              required
              autoFocus
              placeholder={t('page.reviewer_view.return_doc_note_placeholder')}
              className="mt-1 w-full resize-none rounded-md border border-slate-300 px-2.5 py-2 text-[13px] text-slate-900 outline-none focus:border-red-400 focus:ring-2 focus:ring-red-100"
              data-input="return-note"
            />
            {errorMessage && <p className="mt-2 rounded-md bg-red-50 px-2.5 py-1.5 text-[12px] text-red-700" role="alert">{errorMessage}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={returnMut.isPending}
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {t('button.cancel')}
              </button>
              <button
                type="button"
                onClick={() => returnMut.mutate()}
                disabled={!note.trim() || returnMut.isPending}
                className="rounded-md bg-red-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:bg-slate-300"
                data-action="confirm-return"
              >
                {returnMut.isPending ? t('page.reviewer_view.return_doc_returning') : t(row.letter === 'Q' ? 'page.reviewer_view.return_doc_button_q' : row.letter === 'A' ? 'page.reviewer_view.return_doc_confirm_a' : 'page.reviewer_view.return_doc_confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
