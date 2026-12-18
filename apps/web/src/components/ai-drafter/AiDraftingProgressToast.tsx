// Floating progress toast for an in-flight AI draft/validation chain.
//
// Rendered inside DocumentEditor (not AppShell) because the only time
// a writer needs this is when they're looking at the doc the worker is
// drafting. Position: fixed, bottom-right, above the keyboard-shortcut
// footer. Dismissable but not persistent (next poll resurrects it if
// the chain is still active).
//
// Shows nothing when the chain isn't in flight.

import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import type { TFunction } from 'i18next'
import type { AiDraftSummary } from '../../hooks/useAiDraftStatus'
import { aiDrafterApi, type AiDraftState } from '../../api/ai-drafter'
import { ApiError } from '../../api/client'
import { useAiDebugLayoutOptional } from './AiDebugLayoutContext'
import { useDocumentStore } from '../../store'

interface Props {
  state:      AiDraftState | null
  summary:    AiDraftSummary
  documentId: string
}

const STATE_HEADLINE_KEY: Record<AiDraftState, string> = {
  pending:    'headline_pending',
  drafting:   'headline_drafting',
  validating: 'headline_validating',
  complete:   'headline_complete',
  failed:     'headline_failed',
  cancelled:  'headline_cancelled',
  paused:     'headline_paused',
  not_configured: 'headline_not_configured',
  blocked:    'headline_blocked',
}

/** Prefer the server's human message over the raw status code — pause
 *  / stop / resume all return structured { error, message } bodies for
 *  403 / 409 cases, and showing "Pause: 403" is useless. */
function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    return body?.message ?? body?.error ?? `${err.status}`
  }
  return err instanceof Error ? err.message : fallback
}

export function AiDraftingProgressToast({ state, summary, documentId }: Props) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [dismissed, setDismissed] = useState(false)
  const [stopError, setStopError] = useState<string | null>(null)

  const stopMut = useMutation({
    mutationFn: () => aiDrafterApi.stopDraft(documentId),
    onSuccess: () => {
      setStopError(null)
      // Invalidate the status query so the SPA picks up the new
      // 'cancelled' state and the toast hides on its own.
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
    },
    onError: (err: unknown) => setStopError(extractErrorMessage(err, 'Stop failed')),
  })

  const pauseMut = useMutation({
    mutationFn: () => aiDrafterApi.pauseDraft(documentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] }),
    onError:   (err: unknown) => setStopError(extractErrorMessage(err, 'Pause failed')),
  })
  const resumeMut = useMutation({
    mutationFn: () => aiDrafterApi.resumeDraft(documentId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
    },
    onError:   (err: unknown) => setStopError(extractErrorMessage(err, 'Resume failed')),
  })

  // The draft moved on (e.g. resumed from AI Debug after a refused Resume, or paused and resumed): an old
  // refusal no longer applies, and a finished Pause/Stop/Resume mustn't keep its button disabled. The refusal
  // used to stay on screen next to Pause/Stop for the rest of the draft, and Pause stayed greyed out.
  useEffect(() => {
    setStopError(null)
    pauseMut.reset(); stopMut.reset(); resumeMut.reset()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the state changes
  }, [state])

  // Reset the dismiss flag the moment the chain re-enters an in-flight
  // state (so a fresh regenerate shows the toast even if the user
  // dismissed the last one). Also force-show when state flips to
  // 'paused' so the Resume button is always reachable — otherwise a
  // writer who hit X on the in-flight toast then paused via chat
  // would have no way back to it.
  useEffect(() => {
    if (summary.inFlight || state === 'paused') setDismissed(false)
  }, [summary.inFlight, state])

  // The toast is purely for in-flight drafts + "paused" (so the writer
  // can resume) + the one-off "AI not configured" explainer so writers
  // don't stare at a hanging progress bar when the admin hasn't pasted
  // a key. Everything else (complete, failed, cancelled, blocked) is
  // told via the confidence chip in the header.
  // AI Debug panel is docked open → it renders an equivalent status
  // footer inside its own body (option Z). Hide the floating toast to
  // avoid duplicate UI + the toast getting hidden under the docked
  // panel's position. Hook must come before any early return.
  const aiDebug = useAiDebugLayoutOptional()
  const setActivePanel = useDocumentStore(s => s.setActivePanel)
  if (!state) return null
  if (!summary.inFlight && state !== 'not_configured' && state !== 'paused') return null
  if (aiDebug?.isOpen) return null
  if (dismissed) return null

  // "Not configured" renders without a spinner and offers a link to the
  // Admin → AI engine tab where the writer can either paste a key (if they
  // are also IT admin) or ask whoever is.
  if (state === 'not_configured') return <NotConfiguredToast onDismiss={() => setDismissed(true)} t={t} />

  const headline = t(`component.ai_drafting_progress_toast.${STATE_HEADLINE_KEY[state]}`)
  const line = buildStatusLine(state, summary, t)
  const canStopOrPause = state === 'pending' || state === 'drafting' || state === 'validating'
  const canResume      = state === 'paused'
  // The drafting progress bar: while sections are being written, and on a pause that came before the last one.
  // Once every section is written the bar gives way to the confidence bar (validation).
  const showDraftedBar = summary.totalSections > 0 && (state === 'drafting' || (state === 'paused' && !summary.aiDraftingDone))
  // Re-drafting the sections a validation pass flagged: its own bar, so the toast moves while it runs.
  const redraft = state === 'validating' && summary.activity?.kind === 'redraft' ? summary.activity : null
  const redraftPercent = redraft && redraft.total > 0 ? Math.round((redraft.done / redraft.total) * 100) : 0

  return (
    <div
      className="fixed bottom-6 right-6 z-40 flex max-w-[360px] items-start gap-3 rounded-lg border bg-white px-4 py-3 shadow-lg"
      style={{ borderColor: '#DBEAFE' }}
      role="status"
      aria-live="polite"
      data-testid="ai-drafting-toast"
    >
      {/* Spinner (in-flight) or static pause glyph (paused) */}
      {state === 'paused' ? (
        <span
          className="mt-0.5 flex h-3.5 w-3.5 flex-none items-center justify-center text-[10px] font-semibold"
          style={{ color: '#92400E' }}
          aria-hidden="true"
        >‖</span>
      ) : (
        <span
          className="mt-0.5 h-3.5 w-3.5 flex-none animate-spin rounded-full border-[1.5px]"
          style={{ borderColor: '#DBEAFE', borderTopColor: '#2563EB' }}
        />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-[13px] font-semibold text-slate-900">{headline}</div>
        <div className="text-[12px] text-slate-500">
          {line}
          {/* Sections the AI review raised a concern about: opens the report, which lists each one and why. */}
          {state === 'validating' && summary.flaggedSections > 0 && (
            <>
              {' · '}
              <button
                type="button"
                onClick={() => setActivePanel('ai-drafting-report')}
                className="font-medium text-rose-700 underline decoration-dotted underline-offset-2 hover:text-rose-800"
                title={t('component.ai_drafting_progress_toast.flagged_tooltip')}
                data-action="open-flagged-sections"
              >
                {t('component.ai_drafting_progress_toast.line_validating_flagged', { count: summary.flaggedSections })}
              </button>
            </>
          )}
        </div>
        {showDraftedBar && (
          <div className="mt-1 flex items-center gap-2" data-testid="ai-drafting-progress">
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-slate-200">
              <span
                className="block h-full"
                style={{ width: `${summary.draftedPercent}%`, backgroundColor: '#2563EB', transition: 'width 300ms ease-out' }}
              />
            </span>
            <span className="font-mono text-[10px] text-slate-500">{summary.draftedPercent}%</span>
          </div>
        )}
        {redraft && (
          <div className="mt-1 flex items-center gap-2" data-testid="ai-redraft-progress">
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-slate-200">
              <span className="block h-full" style={{ width: `${redraftPercent}%`, backgroundColor: '#2563EB', transition: 'width 300ms ease-out' }} />
            </span>
            <span className="font-mono text-[10px] text-slate-500">{redraft.done}/{redraft.total}</span>
          </div>
        )}
        {!showDraftedBar && !redraft && summary.hasConfidence && (
          <div className="mt-1 flex items-center gap-2">
            <span className="h-1 flex-1 overflow-hidden rounded-full bg-slate-200">
              <span
                className="block h-full"
                style={{
                  width: `${summary.confidence}%`,
                  backgroundColor:
                    summary.tone === 'green' ? '#15803D' :
                    summary.tone === 'amber' ? '#D97706' : '#E11D48',
                  transition: 'width 300ms ease-out',
                }}
              />
            </span>
            <span className="font-mono text-[10px] text-slate-500">{summary.confidence}%</span>
          </div>
        )}
        {canStopOrPause && (
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              onClick={() => pauseMut.mutate()}
              disabled={pauseMut.isPending || pauseMut.isSuccess}
              className="rounded-md border border-warning-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-warning-800 hover:bg-warning-50 disabled:opacity-50"
              data-action="pause-ai-draft"
            >
              {pauseMut.isPending ? 'Pausing…' : 'Pause'}
            </button>
            <button
              type="button"
              onClick={() => { if (confirm('Stop the AI draft? Already-written sections stay intact; the chain exits at the next section boundary.')) stopMut.mutate() }}
              disabled={stopMut.isPending || stopMut.isSuccess}
              className="rounded-md border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              data-action="stop-ai-draft"
            >
              {stopMut.isSuccess ? 'Stopping…' : stopMut.isPending ? 'Stopping…' : 'Stop'}
            </button>
          </div>
        )}
        {canResume && (
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              onClick={() => { setStopError(null); resumeMut.mutate() }}
              disabled={resumeMut.isPending}
              className="rounded-md border border-emerald-600 bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              data-action="resume-ai-draft"
            >
              {resumeMut.isPending ? 'Resuming…' : 'Resume'}
            </button>
            <button
              type="button"
              onClick={() => { if (confirm('Discard the paused draft? Already-written sections stay, but the chain is cancelled and cannot be resumed.')) stopMut.mutate() }}
              disabled={stopMut.isPending || stopMut.isSuccess}
              className="rounded-md border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              data-action="stop-ai-draft"
            >
              {stopMut.isPending ? 'Discarding…' : 'Discard'}
            </button>
          </div>
        )}
        {/* On its own line, readable: e.g. Resume refused because the AI cost limit is still reached. */}
        {(canResume || canStopOrPause) && stopError && <p className="mt-1 max-w-xs text-[11px] leading-snug text-rose-700" role="alert" data-resume-error>{stopError}</p>}
      </div>
      {/* X is hidden while paused so the writer can't lose the Resume
          affordance by closing the toast. In-flight + not_configured
          are dismissible — paused needs an explicit Resume or Discard. */}
      {state !== 'paused' && (
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label={t('component.ai_drafting_progress_toast.dismiss')}
          className="flex h-5 w-5 flex-none items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <line x1="3" y1="3" x2="9" y2="9" />
            <line x1="9" y1="3" x2="3" y2="9" />
          </svg>
        </button>
      )}
    </div>
  )
}

function NotConfiguredToast({ onDismiss, t }: { onDismiss: () => void; t: TFunction }) {
  return (
    <div
      className="fixed bottom-6 right-6 z-40 flex max-w-[380px] items-start gap-3 rounded-lg border bg-white px-4 py-3 shadow-lg"
      style={{ borderColor: '#FDE68A' }}
      role="alert"
      aria-live="polite"
      data-testid="ai-drafting-toast"
      data-state="not_configured"
    >
      <span
        className="mt-0.5 flex h-5 w-5 flex-none items-center justify-center rounded-full"
        style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}
        aria-hidden="true"
      >!</span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-[13px] font-semibold text-slate-900">AI isn&rsquo;t configured for this install</div>
        <div className="text-[12px] text-slate-600">
          The drafter couldn&rsquo;t start because no Anthropic key is set. Paste one in
          {' '}<Link to="/admin" className="font-semibold text-blue-700 hover:underline">Settings &rsaquo; AI engine</Link>{' '}
          and create the document again.
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('component.ai_drafting_progress_toast.dismiss')}
        className="flex h-5 w-5 flex-none items-center justify-center rounded text-slate-400 hover:bg-slate-100 hover:text-slate-700"
      >
        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
          <line x1="3" y1="3" x2="9" y2="9" />
          <line x1="9" y1="3" x2="3" y2="9" />
        </svg>
      </button>
    </div>
  )
}

// "· 3 built by code": the sections of the total that code builds (table of contents, abbreviations, references)
// rather than the AI. They count as done once built: the table of contents as soon as drafting ends, the others when
// the checking passes end.
function codeBuiltNote(summary: AiDraftSummary, t: TFunction): string {
  return summary.builtByCodeSections > 0
    ? t('component.ai_drafting_progress_toast.line_built_by_code', { count: summary.builtByCodeSections })
    : ''
}

function buildStatusLine(state: AiDraftState, summary: AiDraftSummary, t: TFunction): string {
  if (state === 'pending') return t('component.ai_drafting_progress_toast.line_pending')
  if (state === 'drafting') {
    return summary.totalSections > 0
      ? t('component.ai_drafting_progress_toast.line_drafting_progress', { count: summary.totalSections, done: summary.draftedSections, pct: summary.draftedPercent })
        + codeBuiltNote(summary, t)
      : t('component.ai_drafting_progress_toast.line_drafting_no_count')
  }
  if (state === 'paused' && summary.totalSections > 0) {
    // What was kept, and where Resume picks up (the sections already written are skipped).
    return summary.aiDraftingDone
      ? t('component.ai_drafting_progress_toast.line_paused_all_drafted', { count: summary.totalSections })
      : t('component.ai_drafting_progress_toast.line_paused_progress', { count: summary.totalSections, done: summary.draftedSections })
  }
  if (state === 'validating' && summary.activity?.kind === 'redraft') {
    const a = summary.activity
    return t('component.ai_drafting_progress_toast.line_redrafting', { done: a.done, total: a.total, current: a.current ?? '…' })
  }
  if (state === 'validating') {
    const pass = summary.currentPass > 0
      ? t('component.ai_drafting_progress_toast.line_validating_pass', { current: summary.currentPass })
      : t('component.ai_drafting_progress_toast.line_validating_pass_running')
    // The flagged count is a link, added by the toast itself.
    if (summary.flaggedSections > 0) return pass
    return t('component.ai_drafting_progress_toast.line_validating_combined', { pass, flagged: t('component.ai_drafting_progress_toast.line_validating_all_clean') })
  }
  return ''
}
