// ReviewCompletionBar — the review stage's own record in Reviewer View: who among the document's
// Reviewers (C) and QC (Q) has finished, and for someone still to finish, the button that says so.
// Completing is final (POST /documents/:id/raci/:raciId/complete, audited), hence the confirm step.

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { raciApi, type DocumentRaciRow } from '../../api/raci'
import { runningWorkflowChain, signaturesApi } from '../../api/signatures'
import { ApiError } from '../../api/client'
import { useCurrentUser } from '../../hooks'
import { isReadOnlyUser, rolesOf } from '../../config/roles'
import { documentRaciKey } from './MyRaciRole'
import { isSequentialReview, reviewersAhead } from './reviewTurn'
import { SigningPasswordInput } from '../../components/ui/SigningPasswordInput'

// Only Reviewers (C) are counted: QC is not part of the review.
const REVIEW_LETTERS = new Set(['C'])

export function ReviewCompletionBar({ documentId, projectId }: { documentId: string; projectId?: string }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data: me } = useCurrentUser()
  const [confirming, setConfirming] = useState(false)
  const [password, setPassword] = useState('')

  const { data: rows = [] } = useQuery({
    queryKey: documentRaciKey(documentId),
    queryFn:  () => raciApi.list(documentId),
    retry:    false,
  })

  const cohort = rows.filter(r => r.removedAt === null && REVIEW_LETTERS.has(r.letter))
  // Someone reviewing section by section holds several rows, and finishes them together.
  const mine = cohort.filter(r => r.userId === me?.id)
  const myOpen = mine.filter(r => r.reviewedAt === null && r.rejectedAt === null)
  // In a sequential review a Reviewer waits for everyone ahead of them (the API refuses otherwise).
  const ahead = myOpen.some(r => r.letter === 'C') ? reviewersAhead(rows, me?.id) : []
  const waiting = ahead.length > 0
  const sequential = isSequentialReview(rows)
  // Not while working only as Project Manager (the role switcher narrows a two-role user to one role):
  // a PM who is also a Reviewer marks the review done after switching to Contributor.
  const workingAsPm = rolesOf(me).length > 0 && rolesOf(me).every(r => r === 'pm')
  const canAct = myOpen.length > 0 && !isReadOnlyUser(me) && !workingAsPm
  const needsSignature = myOpen.some(r => r.signatureRequired)
  const isQc = myOpen.length > 0 && myOpen.every(r => r.letter === 'Q')
  // Signed as work finishes: marking the review done signs the document as Reviewer, so it asks for the
  // password. A document submitted before that flow doesn't (its Approvers sign first once review is over).
  const { data: chains } = useQuery({
    queryKey: ['signature-chains-list', documentId],
    queryFn:  () => signaturesApi.listChains(documentId),
    retry:    false,
    enabled:  myOpen.length > 0,
  })
  const signsOnDone = !isQc && !!runningWorkflowChain(chains)

  // My part is in (every row of mine is done) while others are still reviewing: say so in the
  // button's place. The document moves on only when the whole cohort has finished.
  const iMarkedDone = mine.length > 0 && mine.every(r => r.reviewedAt !== null) && !isReadOnlyUser(me)
  const othersPending = cohort.filter(r => r.userId !== me?.id && r.reviewedAt === null && r.rejectedAt === null).map(r => r.userName ?? r.userId)
  // I returned the document: it goes back to authoring once the other Reviewers have finished too.
  const iReturned = mine.length > 0 && mine.some(r => r.rejectedAt !== null) && !isReadOnlyUser(me)

  const complete = useMutation({
    mutationFn: async () => {
      let last: Awaited<ReturnType<typeof raciApi.complete>> | null = null
      const signing = signsOnDone
        ? {
            password,
            localTime:  new Date().toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
            deviceInfo: navigator.userAgent.slice(0, 200),
          }
        : {}
      for (const row of myOpen) last = await raciApi.complete(documentId, row.id, row.letter === 'C' ? signing : {})
      return last
    },
    onSuccess: () => {
      setConfirming(false)
      setPassword('')
    },
    onSettled: () => {
      // The last person finishing can move the document on, so status and tabs refresh too.
      qc.invalidateQueries({ queryKey: documentRaciKey(documentId) })
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
      qc.invalidateQueries({ queryKey: ['signature-chains-list', documentId] })
      qc.invalidateQueries({ queryKey: ['signatures', 'chains', documentId] })   // the E-Signature page's list
      qc.invalidateQueries({ queryKey: ['signature-chain', documentId] })
      if (projectId) qc.invalidateQueries({ queryKey: ['documents', projectId] })
    },
  })

  if (cohort.length === 0) return null

  const doneCount = cohort.filter(r => r.reviewedAt !== null).length
  const errorBody = complete.error instanceof ApiError ? complete.error.body as { message?: string; error?: string } | null : null

  return (
    <div className="flex flex-none flex-col gap-1.5 border-b border-slate-200 bg-white px-6 py-2.5" data-review-completion>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="whitespace-nowrap text-[12px] font-semibold text-slate-700" data-review-progress>
          {t('page.reviewer_view.review_progress', { done: doneCount, total: cohort.length })}
        </span>
        {cohort.map(row => <PersonChip key={row.id} row={row} showPlace={sequential} />)}
        <div className="flex-1" />

        {iMarkedDone && (
          <span
            className="whitespace-nowrap rounded-md border border-green-200 bg-green-50 px-3 py-1.5 text-[12px] font-semibold text-green-800"
            title={othersPending.length > 0 ? t('page.reviewer_view.you_marked_done_waiting', { names: othersPending.join(', ') }) : undefined}
            data-review-marked-by-you
          >
            {t('page.reviewer_view.you_marked_done')}
          </span>
        )}
        {iReturned && (
          <span
            className="whitespace-nowrap rounded-md border border-red-200 bg-red-50 px-3 py-1.5 text-[12px] font-semibold text-red-800"
            title={othersPending.length > 0 ? t('page.reviewer_view.you_returned_waiting', { names: othersPending.join(', ') }) : undefined}
            data-review-returned-by-you
          >
            {t('page.reviewer_view.you_returned')}
          </span>
        )}
        {canAct && !confirming && (
          <button
            type="button"
            onClick={() => { complete.reset(); setConfirming(true) }}
            disabled={needsSignature || waiting}
            title={waiting ? t('page.reviewer_view.waiting_for_reviewer', { names: ahead.map(a => a.name).join(', ') }) : needsSignature ? t('page.reviewer_view.complete_needs_signature') : undefined}
            className="whitespace-nowrap rounded-md bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            data-action="complete-review"
          >
            {isQc ? t('page.reviewer_view.qc_complete') : t('page.reviewer_view.mark_review_done')}
          </button>
        )}
        {canAct && confirming && (
          <span className="flex items-center gap-2" data-review-confirm>
            <span className="text-[12px] text-slate-600">{t(signsOnDone ? 'page.reviewer_view.complete_confirm_sign' : 'page.reviewer_view.complete_confirm')}</span>
            {signsOnDone && (
              <SigningPasswordInput
                autoFocus
                value={password}
                onChange={e => setPassword(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && password && !complete.isPending) complete.mutate() }}
                placeholder={t('page.e_signature.password_placeholder')}
                aria-label={t('page.e_signature.password_label')}
                className="w-48 rounded-md border border-slate-300 px-2 py-1 text-[12px] focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                data-review-sign-password
              />
            )}
            <button
              type="button"
              onClick={() => complete.mutate()}
              disabled={complete.isPending || (signsOnDone && !password)}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              data-action="confirm-complete-review"
            >
              {complete.isPending ? t('page.reviewer_view.completing') : t('page.reviewer_view.complete_confirm_yes')}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={complete.isPending}
              className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50"
              data-action="cancel-complete-review"
            >
              {t('page.reviewer_view.cancel')}
            </button>
          </span>
        )}
      </div>

      {canAct && waiting && (
        <p className="text-[11px] text-amber-800" data-review-waiting>{t('page.reviewer_view.waiting_for_reviewer', { names: ahead.map(a => a.name).join(', ') })}</p>
      )}
      {canAct && needsSignature && (
        <p className="text-[11px] text-amber-800" data-review-needs-signature>{t('page.reviewer_view.complete_needs_signature')}</p>
      )}
      {complete.isError && (
        <p role="alert" className="text-[12px] text-red-700" data-review-complete-error>
          {errorBody?.message ?? errorBody?.error ?? t('page.reviewer_view.complete_failed')}
        </p>
      )}
    </div>
  )
}

function PersonChip({ row, showPlace }: { row: DocumentRaciRow; showPlace: boolean }) {
  const { t } = useTranslation()
  const done = row.reviewedAt !== null
  const rejected = !done && row.rejectedAt !== null
  const state = done ? 'done' : rejected ? 'rejected' : 'pending'
  const when = row.reviewedAt ? new Date(row.reviewedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : null
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] ${done ? 'border-green-200 bg-green-50 text-green-800' : rejected ? 'border-red-200 bg-red-50 text-red-800' : 'border-slate-200 bg-slate-50 text-slate-600'}`}
      title={when ? t('page.reviewer_view.completed_at', { when }) : undefined}
      data-review-person={row.userId}
      data-review-state={state}
    >
      {showPlace && row.letter === 'C' && row.approvalOrder !== null && <span className="font-mono text-[10px] font-semibold" data-review-place>{row.approvalOrder}.</span>}
      <span className="font-mono text-[10px] font-semibold">{row.letter === 'Q' ? t('page.reviewer_view.letter_qc') : t('page.reviewer_view.letter_reviewer')}</span>
      <span className="font-medium">{row.userName ?? row.userId}</span>
      <span>{done ? `✓ ${t('page.reviewer_view.state_done')}` : rejected ? t('page.reviewer_view.state_rejected') : t('page.reviewer_view.state_pending')}</span>
    </span>
  )
}
