// TBD panel — the second tab in SectionNavigator's left sidebar.
//
// Lists every "[TBD: ...]" placeholder across the current document, grouped
// by placeholder text, with per-group:
//   - total occurrence badge
//   - expandable list of sections it appears in (click a chip → jump + focus)
//   - "Replace with": this one occurrence, this section, or everywhere, after a
//     confirmation — POST /documents/:id/tbd-replace
//   - undo of the last replace as a whole
//
// Shows only the message text ("protocol number") not the full
// "[TBD: ...]" syntax — the writer's goal is to fill the placeholder, not
// re-type the brackets.

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient, useIsFetching } from '@tanstack/react-query'
import type { Section } from '@platform/types'
import { documentsApi } from '../../api/documents'
import { ApiError } from '../../api/client'
import { findReplaceableRanges } from './referenceHighlights'
import { useDocumentStore } from '../../store'
import { placeholderPattern, scanDocumentForTbds, type TbdGroup } from './tbd-scanner'

interface Props {
  documentId: string
  sections:   Section[]
  /** false: read-only for this user or document — Auto-fill is disabled and Replace is not offered. */
  canEdit:    boolean
  lockNote?:  string
}

/** The server's own explanation of a refusal, when it gave one. */
const failureText = (err: unknown, fallback: string) =>
  (err instanceof ApiError ? (err.body as { message?: string } | null)?.message : undefined)
  ?? (err instanceof Error ? err.message : fallback)

function useRefreshAfterEdit(documentId: string) {
  const qc = useQueryClient()
  return () => {
    void qc.invalidateQueries({ queryKey: ['document', documentId] })
    void qc.invalidateQueries({ queryKey: ['versions', documentId] })
    void qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
  }
}

export function TbdsPanel({ documentId, sections, canEdit, lockNote }: Props) {
  const { t } = useTranslation()
  const groups = useMemo(() => scanDocumentForTbds(sections), [sections])
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [autofillResult, setAutofillResult] = useState<Awaited<ReturnType<typeof documentsApi.tbdAutofill>> | null>(null)
  const [autofillError, setAutofillError]   = useState<string | null>(null)
  const qc = useQueryClient()
  const refreshAfterEdit = useRefreshAfterEdit(documentId)

  // The result of a replace or undo. Held here, not in the row: replacing a group's last
  // occurrence removes the row. Goes away by itself after 5 seconds.
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null)
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  const lastReplace    = useDocumentStore(s => s.lastTbdReplace)
  const setLastReplace = useDocumentStore(s => s.setLastTbdReplace)
  const undoable = lastReplace?.documentId === documentId ? lastReplace : null
  const undoMut = useMutation({
    mutationFn: (historyIds: string[]) => documentsApi.undoTbdReplace(documentId, historyIds),
    onSuccess: () => {
      setLastReplace(null)
      setNotice({ text: t('page.tbds_panel.undone') })
      refreshAfterEdit()
    },
    onError: (err: unknown) => setNotice({ text: failureText(err, t('page.tbds_panel.undo_failed')), failed: true }),
  })

  // "Document is being refetched" — covers initial drafter streaming, manual
  // refresh, and post-replace invalidation. Shown as a spinner on the
  // Refresh button so the writer knows new data is on the way.
  const isFetchingDoc = useIsFetching({ queryKey: ['document', documentId] }) > 0

  const handleRefresh = () => {
    void qc.invalidateQueries({ queryKey: ['document', documentId] })
    void qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
  }

  const autofillMut = useMutation({
    mutationFn: () => documentsApi.tbdAutofill(documentId),
    onSuccess:  (res) => {
      setAutofillError(null)
      setAutofillResult(res)
      // Refetch document so the applied replacements show up in the
      // section bodies + the groups list re-scans.
      void qc.invalidateQueries({ queryKey: ['document', documentId] })
    },
    onError: (err: unknown) => {
      setAutofillResult(null)
      setAutofillError(err instanceof Error ? err.message : 'Auto-fill failed')
    },
  })

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <div className="flex flex-none flex-col gap-1.5 border-b border-slate-200 bg-white px-3 py-2">
        <div className="flex items-stretch justify-end gap-1.5">
          {groups.length > 0 && (
            <button
              type="button"
              onClick={() => autofillMut.mutate()}
              disabled={!canEdit || autofillMut.isPending}
              title={canEdit ? 'Ask the AI to resolve every TBD from the attached sources' : lockNote}
              data-tbd-autofill
              className="flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded border border-blue-600 bg-blue-600 px-2 py-1 text-[10px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {autofillMut.isPending ? 'Auto-filling…' : 'Auto-fill from sources'}
            </button>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isFetchingDoc}
            title="Re-scan the document for new TBD placeholders"
            aria-label={isFetchingDoc ? 'Refreshing…' : 'Refresh'}
            data-tbd-refresh
            className="flex w-7 flex-none items-center justify-center rounded border border-slate-300 bg-white py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
                 className={isFetchingDoc ? 'animate-spin' : undefined}>
              <path d="M10.5 6a4.5 4.5 0 1 1-1.3-3.2" />
              <polyline points="10.5,1.5 10.5,3.5 8.5,3.5" />
            </svg>
          </button>
        </div>
        <span className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
          {groups.length === 0 ? 'No TBDs' : `${groups.length} TBD group${groups.length === 1 ? '' : 's'}`}
        </span>
      </div>

      {lockNote && groups.length > 0 && (
        <div className="flex-none border-b border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900" data-tbd-lock-note>
          {lockNote}
        </div>
      )}

      {autofillError && (
        <div className="flex-none border-b border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800">
          Auto-fill failed: {autofillError}
        </div>
      )}
      {autofillResult && (
        <AutofillResultBanner
          result={autofillResult}
          onDismiss={() => setAutofillResult(null)}
        />
      )}

      {notice && (
        <div
          role="status"
          data-tbd-notice
          className={`flex-none border-b px-3 py-2 text-[11px] ${notice.failed ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-green-200 bg-green-50 text-green-800'}`}
        >
          {notice.text}
        </div>
      )}
      {undoable && canEdit && (
        <div className="flex flex-none items-center gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5" data-tbd-controls>
          <button
            type="button"
            onClick={() => undoMut.mutate(undoable.historyIds)}
            disabled={undoMut.isPending}
            data-tbd-undo
            className="flex-1 rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-blue-400 hover:text-blue-700 disabled:opacity-50"
          >
            {undoMut.isPending
              ? t('page.tbds_panel.undoing')
              : t('page.tbds_panel.undo', { occurrences: undoable.occurrences, sections: undoable.sections })}
          </button>
          <button
            type="button"
            onClick={() => setLastReplace(null)}
            aria-label={t('page.tbds_panel.dismiss_undo')}
            title={t('page.tbds_panel.dismiss_undo')}
            className="rounded px-1 text-[11px] text-slate-400 hover:bg-slate-200 hover:text-slate-700"
          >✕</button>
        </div>
      )}

      {groups.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-5 py-6">
          <p className="text-center text-[12px] italic text-slate-400">
            No TBD placeholders found.<br/>
            The AI drafter inserts <code className="rounded bg-slate-100 px-1 font-mono text-[11px]">[TBD: …]</code> wherever source documents don&rsquo;t contain the fact a section needs.
          </p>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          {groups.map(group => {
            const key = group.placeholder
            const isExpanded = expandedKey === key
            return (
              <TbdRow
                key={key}
                group={group}
                sections={sections}
                documentId={documentId}
                onNotice={setNotice}
                canEdit={canEdit}
                isExpanded={isExpanded}
                onToggle={() => setExpandedKey(isExpanded ? null : key)}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}

interface RowProps {
  group:       TbdGroup
  sections:    Section[]
  onNotice:    (notice: { text: string; failed?: boolean }) => void
  documentId:  string
  canEdit:     boolean
  isExpanded:  boolean
  onToggle:    () => void
}

type Scope = 'one' | 'section' | 'all'

/** How many times a replace would change the placeholder in this HTML. */
const countIn = (html: string, placeholder: string) => html.match(placeholderPattern(placeholder))?.length ?? 0

function TbdRow({ group, sections, documentId, canEdit, isExpanded, onToggle, onNotice }: RowProps) {
  const { t } = useTranslation()
  const focusTbd         = useDocumentStore(s => s.focusTbd)
  const clearTbdFocus    = useDocumentStore(s => s.clearTbdFocus)
  const setActiveSection = useDocumentStore(s => s.setActiveSection)
  const setLastReplace   = useDocumentStore(s => s.setLastTbdReplace)
  const refreshAfterEdit = useRefreshAfterEdit(documentId)

  const [replacement,  setReplacement]  = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [scope,        setScope]        = useState<Scope>('all')
  const [pickedId,     setPickedId]     = useState<string | null>(null)   // the section chip last clicked
  const [index,        setIndex]        = useState(0)                     // which occurrence in it, from 0
  const [confirming,   setConfirming]   = useState(false)

  const picked = group.occurrences.find(o => o.sectionId === pickedId)
  const pickedHtml = sections.find(s => s.id === picked?.sectionId)?.contentHtml ?? ''
  const inSection = picked ? countIn(pickedHtml, group.placeholder) : 0
  const current = Math.min(index, Math.max(0, inSection - 1))
  // "This one" needs the occurrences on screen to line up with the ones the server counts.
  const canPickOne = useMemo(
    () => inSection > 0 && findReplaceableRanges(new DOMParser().parseFromString(pickedHtml, 'text/html').body, group.placeholder).length === inSection,
    [pickedHtml, inSection, group.placeholder],
  )
  const matchesPerSection = sections.map(s => countIn(s.contentHtml || '', group.placeholder))
  const everywhere = matchesPerSection.reduce((a, b) => a + b, 0)

  // What the chosen scope would change.
  const target = scope === 'all'
    ? { count: everywhere, sectionCount: matchesPerSection.filter(Boolean).length }
    : { count: scope === 'one' ? Number(canPickOne) : inSection, sectionCount: 1 }

  const replace = useMutation({
    mutationFn: async (next: string) =>
      documentsApi.replaceTbd(documentId, {
        find: group.placeholder,
        replace: next,
        ...(scope !== 'all' && picked && { sectionId: picked.sectionId, expected: inSection }),
        ...(scope === 'one' && { occurrence: current }),
      }),
    onSuccess: (res) => {
      setReplacement('')
      setErrorMessage(null)
      const historyIds = res.updated.flatMap(u => (u.historyId ? [u.historyId] : []))
      if (historyIds.length > 0) {
        setLastReplace({ documentId, historyIds, occurrences: res.totalOccurrences, sections: res.sectionsAffected })
      }
      onNotice({ text: t('page.tbds_panel.replaced', { occurrences: res.totalOccurrences, sections: res.sectionsAffected }) })
      // After replacing one, stay on the section: the mark moves to the next one.
      if (scope !== 'one') clearTbdFocus()
      refreshAfterEdit()
    },
    onError: (err: unknown) => {
      setErrorMessage(failureText(err, t('page.tbds_panel.replace_failed')))
      refreshAfterEdit()
    },
  })

  function show(sectionId: string, nextScope: Scope, nextIndex: number) {
    setActiveSection(sectionId)
    focusTbd(sectionId, group.placeholder, nextScope === 'one' ? nextIndex : undefined)
  }

  function handleSectionClick(sectionId: string) {
    setPickedId(sectionId)
    setIndex(0)
    setConfirming(false)
    show(sectionId, scope, 0)
  }

  function handleScope(next: Scope) {
    setScope(next)
    setConfirming(false)
    if (picked) show(picked.sectionId, next, current)
  }

  function step(by: number) {
    if (!picked || inSection === 0) return
    const next = (current + by + inSection) % inSection
    setIndex(next)
    setConfirming(false)
    show(picked.sectionId, 'one', next)
  }

  function askToReplace() {
    if (!replacement.trim()) {
      setErrorMessage(t('page.tbds_panel.enter_value'))
      return
    }
    if (target.count === 0 || replace.isPending) return
    setErrorMessage(null)
    setConfirming(true)
  }

  function handleConfirm() {
    setConfirming(false)
    replace.mutate(replacement.trim())
  }

  const where = picked?.sectionNumber ?? ''
  const buttonLabel = scope === 'one' ? t('page.tbds_panel.replace_one')
    : scope === 'section' ? t('page.tbds_panel.replace_section', { count: target.count, section: where })
    : t('page.tbds_panel.replace_all', { count: target.count })

  return (
    <div className="border-b border-slate-200">
      {/* Summary row — click to expand */}
      <button
        type="button"
        onClick={onToggle}
        data-tbd-group={group.placeholder}
        className="flex w-full items-start gap-2 px-3 py-2 text-left text-[12px] hover:bg-slate-100"
      >
        <span
          className="mt-0.5 flex h-4 min-w-[18px] flex-none items-center justify-center rounded-full px-1 font-mono text-[10px] font-bold"
          style={{ backgroundColor: '#FEF3C7', color: '#92400E' }}
          title={`${group.totalCount} occurrence${group.totalCount === 1 ? '' : 's'}`}
        >
          {group.totalCount}
        </span>
        <span className="flex-1 break-words text-slate-700" style={{ fontWeight: isExpanded ? 600 : 500 }}>
          {group.message}
        </span>
        <span
          aria-hidden="true"
          className="mt-0.5 flex-none text-slate-400 transition-transform"
          style={{ transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)' }}
        >
          ▸
        </span>
      </button>

      {/* Expanded — section chips + replace input */}
      {isExpanded && (
        <div className="flex flex-col gap-2 bg-slate-50 px-3 pb-3 pt-1">
          <div className="text-[10px] font-mono uppercase tracking-wider text-slate-500">
            Appears in {group.occurrences.length} section{group.occurrences.length === 1 ? '' : 's'}
          </div>
          <div className="flex flex-wrap gap-1">
            {group.occurrences.map(occ => (
              <button
                key={occ.sectionId}
                type="button"
                onClick={() => handleSectionClick(occ.sectionId)}
                title={occ.sectionTitle}
                aria-pressed={occ.sectionId === picked?.sectionId}
                className={`rounded border bg-white px-1.5 py-0.5 text-[11px] hover:border-blue-400 hover:text-blue-700 ${occ.sectionId === picked?.sectionId ? 'border-blue-500 text-blue-700' : 'border-slate-200 text-slate-700'}`}
              >
                {occ.sectionNumber}
                {occ.count > 1 && (
                  <span className="ml-1 text-[10px] text-slate-400">×{occ.count}</span>
                )}
              </button>
            ))}
          </div>

          {canEdit && (
            <div className="mt-1 flex flex-col gap-1" data-tbd-controls>
              <label className="text-[10px] font-mono uppercase tracking-wider text-slate-500">
                {t('page.tbds_panel.replace_with')}
              </label>
              <input
                type="text"
                value={replacement}
                onChange={e => { setReplacement(e.target.value); setErrorMessage(null); setConfirming(false) }}
                placeholder={t('page.tbds_panel.value_placeholder')}
                maxLength={2000}
                disabled={replace.isPending}
                onKeyDown={e => { if (e.key === 'Enter') askToReplace() }}
                className="h-7 w-full rounded border border-slate-200 bg-white px-2 text-[12px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100 disabled:opacity-50"
              />

              <fieldset className="flex flex-col gap-0.5 py-0.5 text-[11px] text-slate-700">
                {(['one', 'section', 'all'] as const).map(option => (
                  <label key={option} className={`flex items-center gap-1.5 ${option !== 'all' && !picked ? 'text-slate-400' : ''}`}>
                    <input
                      type="radio"
                      name={`tbd-scope-${group.placeholder}`}
                      value={option}
                      checked={scope === option}
                      disabled={option !== 'all' && !picked}
                      onChange={() => handleScope(option)}
                    />
                    {t(`page.tbds_panel.scope_${option}`)}
                  </label>
                ))}
                {!picked && <span className="text-[10px] text-slate-400">{t('page.tbds_panel.pick_section')}</span>}
              </fieldset>

              {scope === 'one' && picked && canPickOne && (
                <div className="flex items-center justify-between gap-1 text-[11px] text-slate-700">
                  <button type="button" onClick={() => step(-1)} aria-label={t('page.tbds_panel.previous')} className="rounded border border-slate-300 bg-white px-2 hover:border-blue-400">‹</button>
                  <button type="button" onClick={() => show(picked.sectionId, 'one', current)} data-tbd-position className="flex-1 hover:text-blue-700">
                    {t('page.tbds_panel.position', { index: current + 1, count: inSection, section: where })}
                  </button>
                  <button type="button" onClick={() => step(1)} aria-label={t('page.tbds_panel.next')} className="rounded border border-slate-300 bg-white px-2 hover:border-blue-400">›</button>
                </div>
              )}

              {confirming ? (
                <div className="flex flex-col gap-1.5 rounded border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-900" data-tbd-confirm>
                  <p className="break-words">
                    {scope === 'one'
                      ? t('page.tbds_panel.confirm_one', { index: current + 1, section: where, value: replacement.trim() })
                      : scope === 'section'
                        ? t('page.tbds_panel.confirm_section', { count: target.count, section: where, value: replacement.trim() })
                        : t('page.tbds_panel.confirm_all', { count: target.count, sections: target.sectionCount, value: replacement.trim() })}
                  </p>
                  <div className="flex gap-1.5">
                    <button type="button" onClick={handleConfirm} data-tbd-confirm-yes className="h-7 flex-1 rounded bg-blue-600 px-2 text-[11px] font-medium text-white hover:bg-blue-700">
                      {t('page.tbds_panel.confirm')}
                    </button>
                    <button type="button" onClick={() => setConfirming(false)} className="h-7 flex-1 rounded border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-slate-50">
                      {t('button.cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={askToReplace}
                  disabled={replace.isPending || !replacement.trim() || target.count === 0}
                  data-tbd-replace
                  className="h-7 rounded bg-blue-600 px-2 text-[11px] font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {replace.isPending ? t('page.tbds_panel.replacing') : buttonLabel}
                </button>
              )}
              {errorMessage && (
                <p className="text-[11px] text-red-600">{errorMessage}</p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Result banner shown after /tbd-autofill runs. Three groups —
// filled (applied), unresolvable (model knew why), missed (model
// didn't answer). Writers can dismiss to clear and re-run later.
function AutofillResultBanner({
  result, onDismiss,
}: {
  result: {
    scanned:          number
    filled:           Array<{ tbd: string; value?: string; occurrences: number }>
    unresolvable:     Array<{ tbd: string; reason?: string }>
    missed:           Array<{ tbd: string; reason?: string }>
    sectionsAffected: number
  }
  onDismiss: () => void
}) {
  return (
    <div className="flex-none border-b border-slate-200 bg-sky-50/60 px-3 py-2 text-[11px]" data-tbd-autofill-result>
      <div className="mb-1 flex items-center justify-between">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-sky-900">
          Auto-fill scan — {result.scanned} TBD{result.scanned === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-1 text-slate-500 hover:bg-slate-200 hover:text-slate-700"
          aria-label="Dismiss"
        >✕</button>
      </div>
      {result.filled.length > 0 && (
        <div className="mb-1.5">
          <p className="font-semibold text-emerald-800">
            Filled from sources ({result.filled.length}) · {result.sectionsAffected} section{result.sectionsAffected === 1 ? '' : 's'} updated
          </p>
          <ul className="mt-0.5 ml-3 list-disc text-emerald-900">
            {result.filled.map(f => (
              <li key={f.tbd} className="break-words">
                <span className="font-semibold">{f.tbd}</span> → <span className="font-mono">{f.value}</span>
                {f.occurrences > 1 && <span className="ml-1 text-slate-500">×{f.occurrences}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(result.unresolvable.length > 0 || result.missed.length > 0) && (
        <div>
          <p className="font-semibold text-amber-800">
            Not resolvable from sources ({result.unresolvable.length + result.missed.length})
          </p>
          <ul className="mt-0.5 ml-3 list-disc text-amber-900">
            {result.unresolvable.map(u => (
              <li key={u.tbd} className="break-words">
                <span className="font-semibold">{u.tbd}</span> — {u.reason}
              </li>
            ))}
            {result.missed.map(m => (
              <li key={`missed-${m.tbd}`} className="break-words text-slate-600">
                <span className="font-semibold">{m.tbd}</span> — {m.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
      {result.filled.length === 0 && result.unresolvable.length === 0 && result.missed.length === 0 && (
        <p className="text-slate-600">The AI returned nothing to apply. Try again or Replace individual TBDs manually.</p>
      )}
    </div>
  )
}
