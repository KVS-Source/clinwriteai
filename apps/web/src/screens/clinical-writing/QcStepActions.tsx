// The lead author's QC-step button in the Editor header (decision, 2026-12-21):
//
//   In review    "Send to QC"        once every Reviewer is done, none returned it and no comment is open; with no QC on
//                                    the document it says so, with a link to the RACI panel
//   In QC        "In QC"             (shown to everyone, disabled) while each QC releases it or sends it back
//   QC released  "Send to approval"  once every comment is resolved
//
// Only the lead author acts (the document's assignee; with none, the earliest active Author): the API checks the
// same (POST /documents/:id/send-to-qc, /send-to-approval). Anyone else sees the status as a disabled button.
// The checks shown here are a preview: the API's answer is what counts, and its message is shown if it refuses.

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { Document, DocumentStatus } from '@platform/types'
import { raciApi, type DocumentRaciRow } from '../../api/raci'
import { ApiError } from '../../api/client'
import { fromSQLEnum } from '../../utils/enumConvert'
import { documentRaciKey } from './MyRaciRole'

/** The lead author: the assignee, or (no assignee) the earliest active Author. Same rule as the API's actorIsLeadAuthor. */
export function isLeadAuthor(doc: Pick<Document, 'assigneeId'> | undefined, rows: DocumentRaciRow[] | undefined, userId: string | undefined): boolean {
  if (!doc || !userId) return false
  if (doc.assigneeId) return doc.assigneeId === userId
  const first = (rows ?? []).filter(r => r.letter === 'R' && !r.removedAt).sort((a, b) => a.assignedAt.localeCompare(b.assignedAt))[0]
  return first?.userId === userId
}

type Step = 'send-to-qc' | 'send-to-approval'

export function QcStepActions({ documentId, projectId, document, rows, userId, openCommentCount, onOpenRaci, fallback }: {
  documentId: string
  projectId?: string
  document: Pick<Document, 'status' | 'assigneeId'>
  rows: DocumentRaciRow[] | undefined
  userId: string | undefined
  openCommentCount: number
  /** Opens the RACI panel, for "Go to RACI" when no QC is assigned. */
  onOpenRaci: () => void
  /** What to show someone who isn't the lead author while the document is in review (the "Submitted" button). */
  fallback: React.ReactNode
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [confirming, setConfirming] = useState<Step | null>(null)
  const lead = isLeadAuthor(document, rows, userId)

  const active = (rows ?? []).filter(r => !r.removedAt)
  const reviewers = active.filter(r => r.letter === 'C')
  const reviewerReturned = reviewers.some(r => r.rejectedAt !== null)
  const reviewersWaiting = reviewers.length === 0 || reviewers.some(r => r.reviewedAt === null && r.rejectedAt === null)
  const noQc = active.every(r => r.letter !== 'Q')

  const move = useMutation({
    mutationFn: (step: Step) => (step === 'send-to-qc' ? raciApi.sendToQc(documentId) : raciApi.sendToApproval(documentId)),
    onSuccess: (res) => {
      setConfirming(null)
      const status = fromSQLEnum(res.document.status) as DocumentStatus
      qc.setQueryData<Document>(['document', documentId], old => (old ? { ...old, status } : old))
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      qc.invalidateQueries({ queryKey: documentRaciKey(documentId) })
      qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
      qc.invalidateQueries({ queryKey: ['signature-chains-list', documentId] })
      qc.invalidateQueries({ queryKey: ['signatures', 'chains', documentId] })
      qc.invalidateQueries({ queryKey: ['documents'] })
      if (projectId) qc.invalidateQueries({ queryKey: ['documents', projectId] })
    },
  })
  const errorBody = move.error instanceof ApiError ? move.error.body as { error?: string; message?: string } | null : null
  const serverSaysNoQc = errorBody?.error === 'no_qc_assigned'

  const status = document.status
  if (status === 'in-qc') {
    return (
      <button type="button" disabled title={t('page.document_editor.in_qc_button_tooltip')} data-qc-status="in-qc"
        className="cursor-not-allowed rounded-md border border-cyan-200 bg-cyan-50 px-3.5 py-2 text-[13px] font-semibold text-cyan-800">
        {t('page.document_editor.in_qc_button')}
      </button>
    )
  }
  if (status !== 'in-review' && status !== 'qc-released') return null
  if (!lead) {
    if (status === 'in-review') return <>{fallback}</>
    return (
      <button type="button" disabled title={t('page.document_editor.qc_released_body')} data-qc-status="qc-released"
        className="cursor-not-allowed rounded-md border border-teal-200 bg-teal-50 px-3.5 py-2 text-[13px] font-semibold text-teal-800">
        {t('component.document_labels.status_qc_released')}
      </button>
    )
  }

  const step: Step = status === 'in-review' ? 'send-to-qc' : 'send-to-approval'
  const blockedReason = step === 'send-to-qc'
    ? reviewerReturned ? t('page.document_editor.send_to_qc_reviewer_returned')
      : reviewersWaiting ? t('page.document_editor.send_to_qc_waiting_reviewers')
      : openCommentCount > 0 ? t('page.document_editor.send_to_qc_comments_open', { count: openCommentCount })
      : noQc ? t('page.document_editor.send_to_qc_no_qc')
      : null
    : openCommentCount > 0 ? t('page.document_editor.send_to_approval_comments_open', { count: openCommentCount }) : null
  const showRaciLink = step === 'send-to-qc' && ((noQc && !reviewersWaiting && !reviewerReturned) || serverSaysNoQc)

  return (
    <div className="flex items-center gap-2" data-qc-step={step}>
      {showRaciLink && (
        <span className="flex items-center gap-1.5 text-[12px] text-amber-800" data-no-qc-assigned>
          {t('page.document_editor.send_to_qc_no_qc')}
          <button type="button" onClick={onOpenRaci} className="font-semibold text-blue-700 underline hover:text-blue-800" data-action="go-to-raci">
            {t('page.document_editor.go_to_raci')}
          </button>
        </span>
      )}
      <button
        type="button"
        onClick={() => { move.reset(); setConfirming(step) }}
        disabled={!!blockedReason}
        title={blockedReason ?? undefined}
        className="whitespace-nowrap rounded-md bg-blue-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:hover:bg-slate-300"
        data-action={step}
      >
        {t(step === 'send-to-qc' ? 'page.document_editor.send_to_qc' : 'page.document_editor.send_to_approval')}
      </button>

      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="qc-step-title" data-qc-step-dialog
          onKeyDown={e => { if (e.key === 'Escape' && !move.isPending) setConfirming(null) }}>
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl">
            <h2 id="qc-step-title" className="text-[15px] font-bold text-slate-900">
              {t(confirming === 'send-to-qc' ? 'page.document_editor.send_to_qc_confirm_title' : 'page.document_editor.send_to_approval_confirm_title')}
            </h2>
            <p className="mt-1 text-[12px] leading-relaxed text-slate-600">
              {t(confirming === 'send-to-qc' ? 'page.document_editor.send_to_qc_confirm_body' : 'page.document_editor.send_to_approval_confirm_body')}
            </p>
            {move.isError && (
              <p className="mt-3 rounded-md bg-red-50 px-2.5 py-1.5 text-[12px] text-red-700" role="alert" data-qc-step-error>
                {serverSaysNoQc ? t('page.document_editor.send_to_qc_no_qc')
                  : errorBody?.error === 'lead_author_only' ? t('page.document_editor.qc_step_lead_only')
                  : errorBody?.message ?? t('page.document_editor.qc_step_failed')}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setConfirming(null)} disabled={move.isPending} autoFocus
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                {t('page.document_editor.qc_step_cancel')}
              </button>
              <button type="button" onClick={() => move.mutate(confirming)} disabled={move.isPending}
                className="rounded-md bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                data-action={`confirm-${confirming}`}>
                {move.isPending ? t('page.document_editor.qc_step_sending')
                  : t(confirming === 'send-to-qc' ? 'page.document_editor.send_to_qc_confirm_yes' : 'page.document_editor.send_to_approval_confirm_yes')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
