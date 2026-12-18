// Search tab — fourth tab in SectionNavigator.
//
// Full-text find across the current document's sections, with optional
// Replace-all powered by the existing POST /documents/:id/tbd-replace route
// (despite the name, the route takes arbitrary strings).
//
// Scope toggle: whole document (default) or active section. Case-sensitive
// is off by default (writers search for a word, not a camelCase token).
// Clicking a hit sets the active section and focuses the first occurrence
// via the same pendingTbdFocus hook the TBDs tab uses — one jump mechanism
// for every "take me to this text" surface.

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Section } from '@platform/types'
import { documentsApi } from '../../api/documents'
import { ApiError } from '../../api/client'
import { useDocumentStore } from '../../store'
import { countInText } from './text-replace'

interface Props {
  documentId: string
  sections:   Section[]
  /** false: the user can't edit this document now (same check as the TBDs tab) — search only, no Replace. */
  canEdit:    boolean
  /** Why it is read-only, as the editor's banner and the TBDs tab say it. */
  lockNote?:  string
}

interface Hit {
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  /** Plain-text snippet around the first match in this section. */
  snippet:       string
  /** Number of matches in this section. */
  count:         number
}

const CONTEXT_CHARS = 32

export function SearchPanel({ documentId, sections, canEdit, lockNote }: Props) {
  const { t } = useTranslation()
  const [query,         setQuery]         = useState('')
  const [scope,         setScope]         = useState<'document' | 'section'>('document')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [replacement,   setReplacement]   = useState('')
  const [errorMessage,  setErrorMessage]  = useState<string | null>(null)

  const activeSectionId  = useDocumentStore(s => s.activeSection)
  const setActiveSection = useDocumentStore(s => s.setActiveSection)
  const focusTbd         = useDocumentStore(s => s.focusTbd)
  const qc = useQueryClient()

  const targetSections = useMemo(
    () => scope === 'section' && activeSectionId
      ? sections.filter(s => s.id === activeSectionId)
      : sections,
    [scope, activeSectionId, sections],
  )

  const hits = useMemo(
    () => scanSections(targetSections, query, caseSensitive),
    [targetSections, query, caseSensitive],
  )
  const totalMatches = hits.reduce((n, h) => n + h.count, 0)

  // What a replace would actually change: matches in the visible text only, by the server's own rule
  // (text-replace.ts), so the button and the confirmation say exactly what will happen. A match that runs
  // across formatting or paragraphs is listed above but can't be replaced from here.
  const replaceable = useMemo(() => {
    if (!canEdit || !query.trim()) return { count: 0, sections: 0 }
    let count = 0, inSections = 0
    for (const s of targetSections) {
      const n = countInText(s.contentHtml || '', query, caseSensitive)
      count += n
      if (n > 0) inSections += 1
    }
    return { count, sections: inSections }
  }, [canEdit, targetSections, query, caseSensitive])
  const notReplaceable = Math.max(0, totalMatches - replaceable.count)
  const replaceInSection = scope === 'section' && !!activeSectionId
  const activeSectionNumber = sections.find(s => s.id === activeSectionId)?.number ?? ''

  const [confirming, setConfirming] = useState(false)
  // A confirmation is for exactly what it showed: any change to the search, value or scope takes it away.
  useEffect(() => { setConfirming(false) }, [query, replacement, scope, caseSensitive, activeSectionId])
  const lastReplace    = useDocumentStore(s => s.lastTbdReplace)
  const setLastReplace = useDocumentStore(s => s.setLastTbdReplace)
  // The same "undo last replace" as the TBDs tab: either tab can undo the other's last replace.
  const undoable = lastReplace?.documentId === documentId ? lastReplace : null

  const refreshAfterEdit = () => {
    void qc.invalidateQueries({ queryKey: ['document', documentId] })
    void qc.invalidateQueries({ queryKey: ['versions', documentId] })
    void qc.invalidateQueries({ queryKey: ['document-audit', documentId] })
  }
  const serverReason = (err: unknown, fallback: string) =>
    (err instanceof ApiError ? (err.body as { message?: string } | null)?.message : undefined)
    ?? (err instanceof Error ? err.message : fallback)

  const replace = useMutation({
    mutationFn: (args: { find: string; replace: string; sectionId?: string; expected: number }) =>
      documentsApi.replaceTbd(documentId, { ...args, match: 'text', caseSensitive }),
    onSuccess: (res) => {
      setReplacement('')
      setErrorMessage(null)
      const historyIds = res.updated.flatMap(u => (u.historyId ? [u.historyId] : []))
      if (historyIds.length > 0) {
        setLastReplace({ documentId, historyIds, occurrences: res.totalOccurrences, sections: res.sectionsAffected })
      }
      refreshAfterEdit()
    },
    onError: (err: unknown) => {
      // The server's own explanation (e.g. who is editing the section, or that the text changed), when it gave one.
      setErrorMessage(serverReason(err, 'Replace failed'))
      refreshAfterEdit()
    },
  })

  const undo = useMutation({
    mutationFn: (historyIds: string[]) => documentsApi.undoTbdReplace(documentId, historyIds),
    onSuccess: () => { setLastReplace(null); replace.reset(); setErrorMessage(null); refreshAfterEdit() },
    onError: (err: unknown) => setErrorMessage(serverReason(err, t('page.tbds_panel.undo_failed'))),
  })

  function handleHitClick(h: Hit) {
    setActiveSection(h.sectionId)
    // Re-use the TBD focus hand-off: the editor's pendingTbdFocus effect
    // walks text nodes for an exact match and flashes it. Works for any
    // string, not only [TBD: ...] markers.
    focusTbd(h.sectionId, query)
  }

  function handleReplaceAll() {
    const trimmedFind = query.trim()
    if (!trimmedFind) { setErrorMessage('Enter a search term first.'); return }
    if (!replacement) { setErrorMessage('Enter a replacement value (or leave blank — but confirm first).'); return }
    if (replaceable.count === 0 || replace.isPending) return
    setErrorMessage(null)
    setConfirming(true)
  }

  function handleConfirm() {
    setConfirming(false)
    // "Active section" limits the replace, not just the list of results. `expected` is the count the writer
    // was shown: if the text changed since, the server replaces nothing and says so.
    replace.mutate({
      find: query.trim(), replace: replacement, expected: replaceable.count,
      ...(replaceInSection && { sectionId: activeSectionId! }),
    })
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      {/* Search input */}
      <div className="flex-none border-b border-slate-200 bg-white p-3">
        <input
          type="search"
          value={query}
          onChange={e => { setQuery(e.target.value); setErrorMessage(null) }}
          placeholder="Find text in document…"
          className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-[12px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100"
          data-search-query
        />

        {/* Scope + options */}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-slate-600">
          <span className="font-mono text-[10px] uppercase tracking-wider text-slate-500">Scope</span>
          <button
            type="button"
            onClick={() => setScope('document')}
            className="rounded border px-2 py-0.5"
            style={{
              borderColor:     scope === 'document' ? '#2563EB' : '#CBD5E1',
              backgroundColor: scope === 'document' ? '#EFF6FF' : 'white',
              color:           scope === 'document' ? '#1D4ED8' : '#475569',
            }}
          >Document</button>
          <button
            type="button"
            onClick={() => setScope('section')}
            disabled={!activeSectionId}
            title={!activeSectionId ? 'Open a section first' : undefined}
            className="rounded border px-2 py-0.5 disabled:cursor-not-allowed disabled:opacity-50"
            style={{
              borderColor:     scope === 'section' ? '#2563EB' : '#CBD5E1',
              backgroundColor: scope === 'section' ? '#EFF6FF' : 'white',
              color:           scope === 'section' ? '#1D4ED8' : '#475569',
            }}
          >Active section</button>
          <label className="ml-auto flex items-center gap-1">
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={e => setCaseSensitive(e.target.checked)}
              className="h-3 w-3"
            />
            Case
          </label>
        </div>

        {query && (
          <p className="mt-2 font-mono text-[10px] text-slate-500">
            {totalMatches} match{totalMatches === 1 ? '' : 'es'} in {hits.length} section{hits.length === 1 ? '' : 's'}
          </p>
        )}
      </div>

      {/* Results */}
      <div className="flex-1 overflow-y-auto">
        {query.trim().length === 0 ? (
          <p className="px-5 py-6 text-center text-[12px] italic text-slate-400">
            Type to search. Results update as you type.
          </p>
        ) : hits.length === 0 ? (
          <p className="px-5 py-6 text-center text-[12px] italic text-slate-400">
            No matches.
          </p>
        ) : (
          hits.map(h => (
            <button
              key={h.sectionId}
              type="button"
              onClick={() => handleHitClick(h)}
              className="flex w-full flex-col gap-0.5 border-b border-slate-100 px-3 py-2 text-left text-[12px] hover:bg-slate-100"
              data-search-hit={h.sectionId}
            >
              <span className="flex items-center gap-2">
                <span className="font-semibold text-slate-800">{h.sectionNumber}</span>
                <span className="flex-1 truncate text-slate-600">{h.sectionTitle}</span>
                {h.count > 1 && (
                  <span className="rounded-full bg-amber-50 px-1.5 text-[10px] font-bold text-amber-800">
                    ×{h.count}
                  </span>
                )}
              </span>
              <span className="truncate font-mono text-[11px] text-slate-500">
                …{h.snippet}…
              </span>
            </button>
          ))
        )}
      </div>

      {/* Replace block — only for those who can edit the document now. Others get the reason instead, in the
          same amber note the TBDs tab uses; the server still refuses a replace from anyone else. */}
      {!canEdit ? (
        <div
          className="flex-none border-t border-warning-200 bg-warning-50 px-3 py-2 text-[11px] text-warning-900"
          data-search-replace-unavailable
        >
          {lockNote
            ? <><span className="font-semibold">{t('page.tbds_panel.replace_unavailable')}</span> {lockNote}</>
            : t('page.tbds_panel.replace_authors_only')}
        </div>
      ) : (
      <div className="flex-none border-t border-slate-200 bg-slate-50 p-3" data-search-replace>
        <div className="text-[10px] font-mono uppercase tracking-wider text-slate-500">Replace with</div>
        <input
          type="text"
          value={replacement}
          onChange={e => { setReplacement(e.target.value); setErrorMessage(null) }}
          placeholder={query ? `Replace every "${query}"…` : 'Enter search text above'}
          disabled={!query || replace.isPending}
          className="mt-1 h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-[12px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100 disabled:opacity-50"
        />
        {query.trim() && notReplaceable > 0 && (
          <p className="mt-1 text-[11px] text-amber-700" data-search-not-replaceable>
            {notReplaceable} match{notReplaceable === 1 ? '' : 'es'} {notReplaceable === 1 ? 'runs' : 'run'} across formatting
            or paragraphs and won’t be replaced here; edit {notReplaceable === 1 ? 'it' : 'them'} in the section.
          </p>
        )}
        {confirming ? (
          // The same confirmation as the TBDs tab.
          <div className="mt-2 flex flex-col gap-1.5 rounded border border-warning-300 bg-warning-50 p-2 text-[11px] text-warning-900" data-search-confirm>
            <p className="break-words">
              {replaceInSection
                ? t('page.tbds_panel.confirm_section', { count: replaceable.count, section: activeSectionNumber, value: replacement })
                : t('page.tbds_panel.confirm_all', { count: replaceable.count, sections: replaceable.sections, value: replacement })}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" onClick={handleConfirm} data-search-confirm-yes className="h-7 min-w-[5.5rem] flex-1 whitespace-nowrap rounded bg-blue-600 px-3 text-[11px] font-medium text-white hover:bg-blue-700">
                {t('page.tbds_panel.confirm')}
              </button>
              <button type="button" onClick={() => setConfirming(false)} className="h-7 min-w-[5.5rem] flex-1 whitespace-nowrap rounded border border-slate-300 bg-white px-3 text-[11px] text-slate-700 hover:bg-slate-50">
                {t('button.cancel')}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={handleReplaceAll}
            disabled={!query || !replacement || replace.isPending || replaceable.count === 0}
            className="mt-2 h-8 w-full rounded-md bg-blue-600 px-3 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
            data-search-replace-button
          >
            {replace.isPending
              ? 'Replacing…'
              : replaceInSection
                ? `Replace ${replaceable.count} in section`
                : `Replace all ${replaceable.count} occurrence${replaceable.count === 1 ? '' : 's'}`}
          </button>
        )}
        {errorMessage && (
          <p className="mt-1 text-[11px] text-red-600">{errorMessage}</p>
        )}
        {replace.isSuccess && !errorMessage && (
          <p className="mt-1 text-[11px] text-green-700">
            Replaced {replace.data?.totalOccurrences} across {replace.data?.sectionsAffected} section
            {(replace.data?.sectionsAffected ?? 0) === 1 ? '' : 's'}.
          </p>
        )}
        {undoable && (
          <button
            type="button"
            onClick={() => undo.mutate(undoable.historyIds)}
            disabled={undo.isPending}
            className="mt-2 w-full rounded border border-slate-300 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:border-blue-400 hover:text-blue-700 disabled:opacity-50"
            data-search-undo
          >
            {undo.isPending
              ? t('page.tbds_panel.undoing')
              : t('page.tbds_panel.undo', { occurrences: undoable.occurrences, sections: undoable.sections })}
          </button>
        )}
      </div>
      )}
    </div>
  )
}

function scanSections(sections: Section[], query: string, caseSensitive: boolean): Hit[] {
  const q = query.trim()
  if (!q) return []
  const flags = caseSensitive ? 'g' : 'gi'
  // Escape regex metacharacters in the search string — writers type text,
  // not patterns, so a '.' should match a literal dot not any character.
  const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)

  const hits: Hit[] = []
  for (const section of sections) {
    const plain = stripHtml(section.contentHtml || '')
    if (!plain) continue
    re.lastIndex = 0
    const matches = Array.from(plain.matchAll(re))
    if (matches.length === 0) continue
    const first = matches[0]!
    const start = Math.max(0, (first.index ?? 0) - CONTEXT_CHARS)
    const end   = Math.min(plain.length, (first.index ?? 0) + first[0].length + CONTEXT_CHARS)
    hits.push({
      sectionId:     section.id,
      sectionNumber: section.number,
      sectionTitle:  section.title,
      snippet:       plain.slice(start, end).replace(/\s+/g, ' ').trim(),
      count:         matches.length,
    })
  }
  return hits
}

function stripHtml(html: string): string {
  return html
    .replace(/<\/?(p|br|div|li|ul|ol|h[1-6]|blockquote|table|thead|tbody|tr|th|td)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
}
