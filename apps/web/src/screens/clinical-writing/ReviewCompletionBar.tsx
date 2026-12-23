// ReviewCompletionBar — the review stage's own record in Reviewer View: who among the document's
// Reviewers (C) has finished, and for someone still to finish, the button that says so. While the document is
// in QC (the QC step, 2026-12-21) it is QC's (Q) record instead, and the button releases the document.
// Completing is final (POST /documents/:id/raci/:raciId/complete, audited), hence the confirm step.

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { raciApi, type DocumentRaciRow } from '../../api/raci'
import { runningWorkflowChain, signaturesApi } from '../../api/signatures'
import { ApiError } from '../../api/client'
import { documentsApi } from '../../api'
import { useCurrentUser } from '../../hooks'
import { isReadOnlyUser, rolesOf } from '../../config/roles'
import { documentRaciKey } from './MyRaciRole'
import { isSequentialReview, reviewersAhead } from './reviewTurn'
import { SigningPasswordInput } from '../../components/ui/SigningPasswordInput'
import { AUTHOR_REVIEWER_ESIGN_ENABLED } from '../../config/esign'

// In review only Reviewers (C) are counted: QC is not part of the review. In QC only QC (Q) is.
const REVIEW_LETTERS = new Set(['C'])
const QC_LETTERS = new Set(['Q'])

export function ReviewCompletionBar({ documentId, projectId, status }: { documentId: string; projectId?: string; status?: string }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data: me } = useCurrentUser()
  // The confirmation is a pop-up, like the Approver's Approve & E-sign: first what marking done means, then (when it
  // signs) the password.
  const [dialog, setDialog] = useState<'closed' | 'confirm' | 'identity'>('closed')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)

  const { data: rows = [] } = useQuery({
    queryKey: documentRaciKey(documentId),
    queryFn:  () => raciApi.list(documentId),
    retry:    false,
  })

  const inQc = status === 'in-qc'
  const letters = inQc ? QC_LETTERS : REVIEW_LETTERS
  const cohort = rows.filter(r => r.removedAt === null && letters.has(r.letter))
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
  const isQc = inQc
  // Signed as work finishes: marking the review done signs the document as Reviewer, so it asks for the
  // password. A document submitted before that flow doesn't (its Approvers sign first once review is over).
  const { data: chains } = useQuery({
    queryKey: ['signature-chains-list', documentId],
    queryFn:  () => signaturesApi.listChains(documentId),
    retry:    false,
    enabled:  myOpen.length > 0,
  })
  // (Only while Reviewer e-sign is on — config/esign.ts. Off since 2026-12-18: marking done asks for no password.)
  const signsOnDone = AUTHOR_REVIEWER_ESIGN_ENABLED && !isQc && !!runningWorkflowChain(chains)

  // No Reviewer marks their review done while a comment is open (an approval isn't one; the server holds the same
  // rule, and lifts it once a Reviewer has returned the document). Said up front, before the pop-up and the
  // password, not as a refusal afterwards.
  const { data: commentList } = useQuery({
    queryKey: ['comments', documentId],
    queryFn:  () => documentsApi.getComments(documentId),
    retry:    false,
    enabled:  myOpen.length > 0,
  })
  const openComments = (Array.isArray(commentList) ? commentList : []).filter(c => c.status === 'open' && c.verdict !== 'approve').length
  // Someone in this step (a Reviewer in review, a QC in QC) returned the document: it is going back to the author.
  const someoneReturned = cohort.some(r => r.removedAt === null && r.rejectedAt !== null)
  // QC releases only with every comment resolved (the API holds the same rule): a released document is locked, so an
  // open comment could no longer be acted on. If the text must change, QC sends it back to the author instead.
  const commentsBlock = (myOpen.some(r => r.letter === 'C') && !someoneReturned && openComments > 0)
    || (isQc && myOpen.some(r => r.letter === 'Q') && !someoneReturned && openComments > 0)
  const commentsBlockText = t(isQc ? 'page.reviewer_view.qc_comments_unresolved' : 'page.reviewer_view.comments_unresolved', { count: openComments })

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
      setDialog('closed')
      setPassword('')
      setShowPassword(false)
    },
    onError: () => setPassword(''),
    onSettled: () => {
      // The last person finishing can move the document on, so status and tabs refresh too.
      qc.invalidateQueries({ queryKey: documentRaciKey(documentId) })
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      qc.invalidateQueries({ queryKey: ['document-comment-access', documentId] })   // signed off: comments close
      qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
      qc.invalidateQueries({ queryKey: ['signature-chains-list', documentId] })
      qc.invalidateQueries({ queryKey: ['signatures', 'chains', documentId] })   // the E-Signature page's list
      qc.invalidateQueries({ queryKey: ['signature-chain', documentId] })
      if (projectId) qc.invalidateQueries({ queryKey: ['documents', projectId] })
    },
  })

  if (cohort.length === 0) return null

  const doneCount = cohort.filter(r => r.reviewedAt !== null).length
  // A Reviewer who returned the document has finished too (it goes back once every Reviewer has acted), so the review
  // count includes them and says how many returned it.
  const returnedCount = cohort.filter(r => r.reviewedAt === null && r.rejectedAt !== null).length
  const errorBody = complete.error instanceof ApiError ? complete.error.body as { message?: string; error?: string } | null : null

  return (
    <div className="flex flex-none flex-col gap-1.5 border-b border-slate-200 bg-white px-6 py-2.5" data-review-completion>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="whitespace-nowrap text-[12px] font-semibold text-slate-700" data-review-progress>
          {inQc
            ? (returnedCount > 0
              ? t('page.reviewer_view.qc_progress_returned', { done: doneCount + returnedCount, total: cohort.length, returned: returnedCount })
              : t('page.reviewer_view.qc_progress', { done: doneCount, total: cohort.length }))
            : returnedCount > 0
              ? t('page.reviewer_view.review_progress_returned', { done: doneCount + returnedCount, total: cohort.length, returned: returnedCount })
              : t('page.reviewer_view.review_progress', { done: doneCount, total: cohort.length })}
        </span>
        {cohort.map(row => <PersonChip key={row.id} row={row} showPlace={sequential} />)}
        <div className="flex-1" />

        {iMarkedDone && (
          <span
            className="whitespace-nowrap rounded-md border border-green-200 bg-green-50 px-3 py-1.5 text-[12px] font-semibold text-green-800"
            title={othersPending.length > 0 ? t(isQc ? 'page.reviewer_view.qc_released_by_you_waiting' : 'page.reviewer_view.you_marked_done_waiting', { names: othersPending.join(', ') }) : undefined}
            data-review-marked-by-you
          >
            {t(isQc ? 'page.reviewer_view.qc_released_by_you' : 'page.reviewer_view.you_marked_done')}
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
        {canAct && (
          <button
            type="button"
            onClick={() => { complete.reset(); setDialog('confirm') }}
            disabled={needsSignature || waiting || commentsBlock}
            title={commentsBlock ? commentsBlockText : waiting ? t('page.reviewer_view.waiting_for_reviewer', { names: ahead.map(a => a.name).join(', ') }) : needsSignature ? t('page.reviewer_view.complete_needs_signature') : undefined}
            className="whitespace-nowrap rounded-md bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            data-action="complete-review"
          >
            {isQc ? t('page.reviewer_view.qc_release') : t('page.reviewer_view.mark_review_done')}
          </button>
        )}
      </div>

      {canAct && commentsBlock && (
        <p role="alert" className="text-[12px] text-red-700" data-review-comments-open>{commentsBlockText}</p>
      )}
      {canAct && waiting && (
        <p className="text-[11px] text-amber-800" data-review-waiting>{t('page.reviewer_view.waiting_for_reviewer', { names: ahead.map(a => a.name).join(', ') })}</p>
      )}
      {canAct && needsSignature && (
        <p className="text-[11px] text-amber-800" data-review-needs-signature>{t('page.reviewer_view.complete_needs_signature')}</p>
      )}

      {/* 1. What marking the review done means. Without a signature this is the whole confirmation. */}
      {canAct && dialog === 'confirm' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="complete-review-title" data-review-confirm>
          <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl">
            <h2 id="complete-review-title" className="text-[15px] font-bold text-slate-900">{t(isQc ? 'page.reviewer_view.qc_release_confirm_title' : 'page.reviewer_view.complete_dialog_title')}</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-slate-600">
              {t(isQc ? 'page.reviewer_view.qc_release_confirm_body' : signsOnDone ? 'page.reviewer_view.complete_dialog_explainer_sign' : 'page.reviewer_view.complete_confirm')}
            </p>
            {/* Part 11: the meaning of the signature is shown before signing. */}
            {signsOnDone && (
              <div className="mt-3 rounded-md border-2 border-blue-600 bg-blue-50 p-2.5" data-meaning="reviewed">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-blue-700">{t('page.e_signature.meaning_label')}</p>
                <p className="mt-0.5 text-[13px] font-bold text-blue-700">{t('page.e_signature.meaning_reviewed')}</p>
              </div>
            )}
            {!signsOnDone && complete.isError && (
              <p className="mt-3 rounded-md bg-red-50 px-2.5 py-1.5 text-[12px] text-red-700" role="alert" data-review-complete-error>
                {errorBody?.message ?? errorBody?.error ?? t('page.reviewer_view.complete_failed')}
              </p>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { complete.reset(); setDialog('closed') }}
                disabled={complete.isPending}
                className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                data-action="cancel-complete-review"
              >
                {t('page.reviewer_view.cancel')}
              </button>
              {signsOnDone ? (
                <button
                  type="button"
                  onClick={() => { complete.reset(); setDialog('identity') }}
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700"
                  data-action="continue-complete-review"
                >
                  {t('page.reviewer_view.complete_dialog_continue')}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => complete.mutate()}
                  disabled={complete.isPending}
                  className="rounded-md bg-blue-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                  data-action="confirm-complete-review"
                >
                  {complete.isPending ? t('page.reviewer_view.completing') : t(isQc ? 'page.reviewer_view.qc_release_confirm_yes' : 'page.reviewer_view.complete_confirm_yes')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 2. Confirm your identity: the login password (§11.200 re-authentication), as for Approve & E-sign. */}
      {canAct && dialog === 'identity' && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="complete-identity-title" data-review-identity>
          <form
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-xl"
            onSubmit={e => { e.preventDefault(); if (password && !complete.isPending) complete.mutate() }}
          >
            <div className="flex items-start justify-between gap-3">
              <h2 id="complete-identity-title" className="flex items-center gap-2 text-[17px] font-bold text-slate-900">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#D97706" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
                {t('page.reviewer_view.identity_title')}
              </h2>
              <button
                type="button"
                onClick={() => { complete.reset(); setPassword(''); setDialog('closed') }}
                disabled={complete.isPending}
                aria-label={t('page.reviewer_view.cancel')}
                className="rounded p-1 text-slate-500 hover:bg-slate-100"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
              </button>
            </div>
            <p className="mt-1 text-[13px] leading-relaxed text-slate-500">{t('page.reviewer_view.identity_subtitle')}</p>

            <label htmlFor="complete-identity-password" className="mt-5 block text-[13px] font-medium text-slate-800">{t('page.e_signature.password_label')}</label>
            <div className="relative mt-1.5">
              <SigningPasswordInput
                id="complete-identity-password"
                reveal={showPassword}
                autoFocus
                value={password}
                onChange={e => setPassword(e.currentTarget.value)}
                className="h-10 w-full rounded-lg border-2 border-indigo-500 px-3 pr-10 text-sm outline-none focus:ring-2 focus:ring-indigo-200"
                data-credential-input
                data-review-sign-password
              />
              <button
                type="button"
                onClick={() => setShowPassword(v => !v)}
                aria-label={t(showPassword ? 'page.reviewer_view.identity_hide_password' : 'page.reviewer_view.identity_show_password')}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-slate-500 hover:text-slate-700"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
                  {!showPassword && <line x1="3" y1="3" x2="21" y2="21" />}
                </svg>
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-500">{t('page.reviewer_view.identity_signing_as', { meaning: t('page.e_signature.meaning_reviewed') })}</p>
            {complete.isError && (
              <p className="mt-2 rounded-md bg-red-50 px-2.5 py-1.5 text-[12px] text-red-700" role="alert" data-review-complete-error>
                {errorBody?.message ?? errorBody?.error ?? t('page.reviewer_view.complete_failed')}
              </p>
            )}

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { complete.reset(); setPassword(''); setDialog('closed') }}
                disabled={complete.isPending}
                className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-[13px] font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                data-action="cancel-complete-review"
              >
                {t('page.reviewer_view.cancel')}
              </button>
              <button
                type="submit"
                disabled={!password || complete.isPending}
                className="rounded-lg bg-indigo-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-indigo-300"
                data-action="confirm-complete-review"
              >
                {complete.isPending ? t('page.reviewer_view.identity_signing') : t('page.reviewer_view.identity_confirm')}
              </button>
            </div>
          </form>
        </div>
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
