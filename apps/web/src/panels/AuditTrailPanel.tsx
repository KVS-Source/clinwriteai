import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query'
import type { AuditEntry } from '@platform/types'
import { documentsApi } from '../api'
import { ApiError, apiConfig, identityHeaders } from '../api/client'
import { useSignatureAccess } from '../screens/output/useSignatureAccess'
import { DateTimeRangeFilter, defaultRange, rangeToIso, toInputValue, type TimeZoneMode } from '../components/ui/DateTimeRangeFilter'
import { wordDiff, type DiffOp } from './wordDiff'

interface ScopeSection { id: string; number: string; title: string }

interface Props {
  documentId: string
  // The section selected in the editor. When set, the trail opens scoped to it.
  section?: ScopeSection | null
}

// '§1' / '1' / '§ 1' → '1', so comment sectionRefs match the section number either way.
const normRef = (v: string) => v.replace(/^§\s*/, '').trim().toLowerCase()

// Signing, and the access / presence log, are recorded for the whole document, not a section.
const WHOLE_DOCUMENT_EVENTS: ReadonlyArray<AuditEntry['eventType']> = [
  'document-signed', 'signature-started', 'signature-cancelled', 'signature-failed', 'document-accessed', 'presence-session',
]
const isSigningEvent = (e: AuditEntry) => WHOLE_DOCUMENT_EVENTS.includes(e.eventType)

// Returns, status changes, CRM meetings, exports and setup changes are about the document as a whole;
// one that names a section stays with that section.
const DOC_LEVEL_EVENTS: ReadonlyArray<AuditEntry['eventType']> = [
  'review-decision', 'status-change', 'crm-event', 'export-event', 'setup-change', 'checklist-waived', 'checklist-completed',
]
const isWholeDocumentEntry = (e: AuditEntry) =>
  isSigningEvent(e) ||
  (DOC_LEVEL_EVENTS.includes(e.eventType) && typeof e.details?.sectionId !== 'string' && typeof e.details?.sectionRef !== 'string')

// Does this audit entry belong to the given section? Edits, AI drafts, reverts and
// source references record the section key; comments record a "§n" reference.
function entryInSection(e: AuditEntry, s: ScopeSection): boolean {
  if (isWholeDocumentEntry(e)) return true   // signing, returns, status and the like cover every section
  const d = e.details ?? {}
  if (typeof d.sectionId === 'string') return d.sectionId === s.id
  if (typeof d.sectionRef === 'string') {
    const ref = normRef(d.sectionRef)
    return ref === normRef(s.number) || ref.startsWith(`${normRef(s.number)} `)
  }
  return false
}

const PAGE_SIZE = 100

type FilterKey = 'all' | 'edits' | 'ai' | 'comments' | 'signatures' | 'access' | 'review' | 'status' | 'crm' | 'locks' | 'export' | 'setup'
type EventType = AuditEntry['eventType']

// Which event types belong to each filter chip
const FILTER_MAP: Record<FilterKey, EventType[] | 'all'> = {
  all:        'all',
  edits:      ['content-edited', 'version-restore'],
  ai:         ['ai-draft', 'ai-requested', 'qa-review-completed'],
  comments:   ['comment-added', 'comment-resolved'],
  signatures: ['document-signed', 'signature-started', 'signature-cancelled', 'signature-failed'],
  access:     ['document-accessed', 'presence-session'],
  review:     ['review-decision'],
  status:     ['status-change'],
  crm:        ['crm-event'],
  locks:      ['lock-event'],
  export:     ['export-event'],
  setup:      ['setup-change', 'checklist-waived', 'checklist-completed'],
}

const FILTER_CHIP_KEYS: { key: FilterKey; labelKey: string }[] = [
  { key: 'all',        labelKey: 'page.audit_trail_panel.filter_all' },
  { key: 'edits',      labelKey: 'page.audit_trail_panel.filter_edits' },
  { key: 'ai',         labelKey: 'page.audit_trail_panel.filter_ai' },
  { key: 'comments',   labelKey: 'page.audit_trail_panel.filter_comments' },
  { key: 'signatures', labelKey: 'page.audit_trail_panel.filter_signatures' },
  { key: 'access',     labelKey: 'page.audit_trail_panel.filter_access' },
  { key: 'review',     labelKey: 'page.audit_trail_panel.filter_review' },
  { key: 'status',     labelKey: 'page.audit_trail_panel.filter_status' },
  { key: 'crm',        labelKey: 'page.audit_trail_panel.filter_crm' },
  { key: 'locks',      labelKey: 'page.audit_trail_panel.filter_locks' },
  { key: 'export',     labelKey: 'page.audit_trail_panel.filter_export' },
  { key: 'setup',      labelKey: 'page.audit_trail_panel.filter_setup' },
]

// Event badge palette. Translate the display label via AUDIT_ACTION_LABEL_KEYS;
// the raw enum identifier stays as the event type key.
export const EVENT_BADGE_PALETTE: Record<EventType, { bg: string; fg: string }> = {
  'content-edited':      { bg: '#EFF6FF', fg: '#2563EB' },
  'ai-draft':            { bg: '#F5F3FF', fg: '#7C3AED' },
  'comment-added':       { bg: '#FFFBEB', fg: '#B45309' },
  'comment-resolved':    { bg: '#F0FDF4', fg: '#15803D' },
  'checklist-waived':    { bg: '#FFFBEB', fg: '#B45309' },
  'checklist-completed': { bg: '#F0FDF4', fg: '#15803D' },
  'document-signed':     { bg: '#F0FDF4', fg: '#15803D' },
  'version-restore':     { bg: '#EFF6FF', fg: '#2563EB' },
  'voice-note-added':    { bg: '#F5F3FF', fg: '#7C3AED' },
  'qa-review-completed': { bg: '#F0FDF4', fg: '#15803D' },
  'ai-requested':        { bg: '#F5F3FF', fg: '#7C3AED' },
  'signature-started':   { bg: '#EFF6FF', fg: '#2563EB' },
  'signature-cancelled': { bg: '#FEF2F2', fg: '#B91C1C' },
  'signature-failed':    { bg: '#FFFBEB', fg: '#B45309' },
  'document-accessed':   { bg: '#F1F5F9', fg: '#475569' },
  'presence-session':    { bg: '#F1F5F9', fg: '#475569' },
  'review-decision':     { bg: '#ECFEFF', fg: '#0E7490' },
  'status-change':       { bg: '#EEF2FF', fg: '#4338CA' },
  'crm-event':           { bg: '#FDF4FF', fg: '#A21CAF' },
  'lock-event':          { bg: '#F1F5F9', fg: '#475569' },
  'export-event':        { bg: '#FFF7ED', fg: '#C2410C' },
  'setup-change':        { bg: '#F8FAFC', fg: '#334155' },
}

export const AUDIT_ACTION_LABEL_KEYS: Record<EventType, string> = {
  'content-edited':      'page.audit_trail_panel.badge_content_edited',
  'ai-draft':            'page.audit_trail_panel.badge_ai_draft',
  'comment-added':       'page.audit_trail_panel.badge_comment_added',
  'comment-resolved':    'page.audit_trail_panel.badge_comment_resolved',
  'checklist-waived':    'page.audit_trail_panel.badge_checklist_waived',
  'checklist-completed': 'page.audit_trail_panel.badge_checklist_completed',
  'document-signed':     'page.audit_trail_panel.badge_document_signed',
  'version-restore':     'page.audit_trail_panel.badge_version_restored',
  'voice-note-added':    'page.audit_trail_panel.badge_voice_note',
  'qa-review-completed': 'page.audit_trail_panel.badge_qa_review',
  'ai-requested':        'page.audit_trail_panel.badge_ai_requested',
  'signature-started':   'page.audit_trail_panel.badge_signature_started',
  'signature-cancelled': 'page.audit_trail_panel.badge_signature_cancelled',
  'signature-failed':    'page.audit_trail_panel.badge_signature_failed',
  'document-accessed':   'page.audit_trail_panel.badge_document_accessed',
  'presence-session':    'page.audit_trail_panel.badge_presence_session',
  'review-decision':     'page.audit_trail_panel.badge_review_decision',
  'status-change':       'page.audit_trail_panel.badge_status_change',
  'crm-event':           'page.audit_trail_panel.badge_crm_event',
  'lock-event':          'page.audit_trail_panel.badge_lock_event',
  'export-event':        'page.audit_trail_panel.badge_export_event',
  'setup-change':        'page.audit_trail_panel.badge_setup_change',
}

export const ACTION_PHRASE_KEYS: Record<EventType, string> = {
  'content-edited':      'page.audit_trail_panel.phrase_content_edited',
  'ai-draft':            'page.audit_trail_panel.phrase_ai_draft',
  'comment-added':       'page.audit_trail_panel.phrase_comment_added',
  'comment-resolved':    'page.audit_trail_panel.phrase_comment_resolved',
  'checklist-waived':    'page.audit_trail_panel.phrase_checklist_waived',
  'checklist-completed': 'page.audit_trail_panel.phrase_checklist_completed',
  'document-signed':     'page.audit_trail_panel.phrase_document_signed',
  'version-restore':     'page.audit_trail_panel.phrase_version_restored',
  'voice-note-added':    'page.audit_trail_panel.phrase_voice_note_added',
  'qa-review-completed': 'page.audit_trail_panel.phrase_qa_review',
  'ai-requested':        'page.audit_trail_panel.phrase_ai_requested',
  'signature-started':   'page.audit_trail_panel.phrase_signature_started',
  'signature-cancelled': 'page.audit_trail_panel.phrase_signature_cancelled',
  'signature-failed':    'page.audit_trail_panel.phrase_signature_failed',
  'document-accessed':   'page.audit_trail_panel.phrase_document_accessed',
  'presence-session':    'page.audit_trail_panel.phrase_presence_session',
  'review-decision':     'page.audit_trail_panel.phrase_review_decision',
  'status-change':       'page.audit_trail_panel.phrase_status_change',
  'crm-event':           'page.audit_trail_panel.phrase_crm_event',
  'lock-event':          'page.audit_trail_panel.phrase_lock_event',
  'export-event':        'page.audit_trail_panel.phrase_export_event',
  'setup-change':        'page.audit_trail_panel.phrase_setup_change',
}

// Actor avatar colours (matches design-system Pattern 7)
const AVATAR_COLOURS: Record<string, { bg: string; fg: string }> = {
  MW: { bg: '#DBEAFE', fg: '#1D4ED8' },
  SC: { bg: '#F0FDF4', fg: '#15803D' },
  JO: { bg: '#F5F3FF', fg: '#7C3AED' },
  EV: { bg: '#FEF3C7', fg: '#D97706' },
  PN: { bg: '#FEE2E2', fg: '#DC2626' },
  AH: { bg: '#E0F2FE', fg: '#0369A1' },
  RT: { bg: '#FCE7F3', fg: '#9D174D' },
  LP: { bg: '#F3F4F6', fg: '#374151' },
  AI: { bg: '#F5F3FF', fg: '#7C3AED' },
}

// Format ISO → "2024-10-22 16:47 GMT+5:30" in the viewer's own time zone.
const localParts = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short',
})
function formatTimestamp(iso: string): string {
  const p = Object.fromEntries(localParts.formatToParts(new Date(iso)).map(x => [x.type, x.value]))
  const hh = p.hour === '24' ? '00' : p.hour
  return `${p.year}-${p.month}-${p.day} ${hh}:${p.minute} ${p.timeZoneName}`
}

// Same moment in UTC, shown as the hover text.
function formatTimestampUtc(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function SparkleIcon({ colour = '#7C3AED' }: { colour?: string }) {
  return (
    <svg width="11" height="11" viewBox="0 0 14 14">
      <polygon points="7,1.2 8.6,5.4 12.8,7 8.6,8.6 7,12.8 5.4,8.6 1.2,7 5.4,5.4" fill={colour}/>
    </svg>
  )
}

function Avatar({ initials, colourKey, isAI }: { initials: string; colourKey: string; isAI: boolean }) {
  const c = AVATAR_COLOURS[colourKey] ?? AVATAR_COLOURS.MW
  return (
    <div
      className="flex h-5 w-5 flex-none items-center justify-center rounded-full font-mono text-[9px] font-bold"
      style={{ backgroundColor: c.bg, color: c.fg }}
    >
      {isAI ? <SparkleIcon colour={c.fg} /> : initials}
    </div>
  )
}

// Derive verb phrase for row 2 from eventType — action label from fixture is a full sentence, verb is nicer
function actionPhrase(eventType: EventType, t: TFunction): string {
  const key = ACTION_PHRASE_KEYS[eventType]
  return key ? t(key) : eventType
}

// Same marks as the Version Diff screen (DiffView): struck-through red for removed
// words, green for added ones.
const DEL_STYLE = { backgroundColor: '#FEE2E2', color: '#DC2626', textDecoration: 'line-through', borderRadius: 2, padding: '0 2px' } as const
const INS_STYLE = { backgroundColor: '#DCFCE7', color: '#15803D', textDecoration: 'none',         borderRadius: 2, padding: '0 2px' } as const

// Words joined by single spaces, with a marked run rendered in its highlight.
function renderRuns(ops: DiffOp[], show: 'del' | 'ins' | 'both'): ReactNode[] {
  const out: ReactNode[] = []
  ops.forEach((op, i) => {
    if (op.type === 'del' && show === 'ins') return
    if (op.type === 'ins' && show === 'del') return
    const text = op.words.join(' ')
    if (out.length) out.push(' ')
    out.push(
      op.type === 'eq'  ? <span key={i}>{text}</span>
      : op.type === 'del' ? <del key={i} style={DEL_STYLE} data-diff="del">{text}</del>
      :                     <ins key={i} style={INS_STYLE} data-diff="ins">{text}</ins>,
    )
  })
  return out
}

// What a section edit changed: only the changed words, in place, with a few words
// of surrounding text to show where. The full before/after stays available.
function ChangeBlock({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation()
  const [showFull, setShowFull] = useState(false)
  const diff = useMemo(() => wordDiff(before, after), [before, after])

  const summary = [
    diff.added   ? t('page.audit_trail_panel.words_added', { count: diff.added }) : '',
    diff.removed ? t('page.audit_trail_panel.words_removed', { count: diff.removed }) : '',
  ].filter(Boolean).join(' · ')

  return (
    <div className="mt-1 flex flex-col gap-1.5 text-[12px] leading-[1.55]" data-audit-change>
      <p className="font-mono text-[10px] text-slate-500" data-change-summary>
        {diff.hunks.length === 0
          ? t('page.audit_trail_panel.no_wording_change')
          : `${summary} · ${t('page.audit_trail_panel.places_count', { count: diff.hunks.length })}`}
      </p>

      {/* Each change inline in its sentence: removed words struck through, added words in green. */}
      {diff.hunks.map((h, i) => (
        <div key={i} className="rounded border border-slate-200 bg-white px-2.5 py-1.5" data-change-hunk={i + 1}>
          <span className="block font-mono text-[9px] font-semibold uppercase tracking-wider text-slate-400">
            {h.atStart && h.atEnd
              ? t('page.audit_trail_panel.hunk_whole_text')
              : h.atStart ? t('page.audit_trail_panel.hunk_at_start')
              : h.atEnd ? t('page.audit_trail_panel.hunk_at_end')
              : t('page.audit_trail_panel.hunk_change_n', { n: i + 1 })}
          </span>
          <p className="text-[12.5px] leading-[1.7] text-slate-700">
            {h.before.length > 0 && <span className="text-slate-500">…{h.before.join(' ')} </span>}
            {renderRuns(h.ops, 'both')}
            {h.after.length > 0 && <span className="text-slate-500"> {h.after.join(' ')}…</span>}
          </p>
        </div>
      ))}

      <button type="button" onClick={() => setShowFull(s => !s)} className="self-start text-[11px] font-semibold text-blue-600 hover:text-blue-700">
        {showFull ? t('page.audit_trail_panel.hide_full_before_after') : t('page.audit_trail_panel.show_full_before_after')}
      </button>
      {/* Full text, highlighting only what changed: removed words in Before, added words in After. */}
      {showFull && (
        <div className="flex flex-col gap-1.5" data-change-full>
          <div className="rounded border border-slate-200 border-l-2 border-l-red-400 bg-white px-2.5 py-1.5">
            <span className="font-mono text-[9px] font-semibold uppercase tracking-wider text-red-700">{t('page.audit_trail_panel.before_label')}</span>
            <p className="text-[12px] leading-[1.7] text-slate-700" data-full="before">
              {before ? renderRuns(diff.ops, 'del') : <span className="italic text-slate-400">{t('page.audit_trail_panel.empty_marker')}</span>}
            </p>
          </div>
          <div className="rounded border border-slate-200 border-l-2 border-l-green-500 bg-white px-2.5 py-1.5">
            <span className="font-mono text-[9px] font-semibold uppercase tracking-wider text-green-700">{t('page.audit_trail_panel.after_label')}</span>
            <p className="text-[12px] leading-[1.7] text-slate-700" data-full="after">
              {after ? renderRuns(diff.ops, 'ins') : <span className="italic text-slate-400">{t('page.audit_trail_panel.empty_marker')}</span>}
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

export function AuditTrailPanel({ documentId, section = null }: Props) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState<FilterKey>('all')
  // Scoped to the selected section by default; picking another section re-scopes to it.
  const [wholeDocument, setWholeDocument] = useState(false)
  useEffect(() => { setWholeDocument(false) }, [section?.id])
  const scopeSection = wholeDocument ? null : section

  // Date & time range — opens on the last month, same as the admin Audit Trail page.
  const [tz, setTz] = useState<TimeZoneMode>('local')
  const [range, setRange] = useState(() => defaultRange('local'))
  const rangeActive  = range.from !== '' || range.to !== ''
  const rangeInvalid = range.from !== '' && range.to !== '' && range.from > range.to
  const fromIso = rangeToIso(range.from, 'start', tz)
  const toIso   = rangeToIso(range.to, 'end', tz)
  // Switching timezone keeps the range on the same moments, re-expressed in the new zone.
  const changeTz = (next: TimeZoneMode) => {
    const convert = (v: string) => (v ? toInputValue(new Date(rangeToIso(v, 'start', tz)!), next) : '')
    setRange(r => ({ from: convert(r.from), to: convert(r.to) }))
    setTz(next)
  }

  // The trail is loaded a page at a time, newest first; "Load more" fetches the next page.
  // A From that is after the To isn't sent — the list keeps showing the last valid range.
  // Exporting is for a PM or an auditor (the e-signature action table); everyone else with access only reads.
  const { canExportAudit } = useSignatureAccess(documentId)
  const { data, error, isLoading, hasNextPage, fetchNextPage, isFetchingNextPage } = useInfiniteQuery({
    // Section scope is applied by the API, so the total and "Load more" count only that section.
    // The chip is applied by the API too, so a chip filters the whole trail, not only the pages loaded.
    queryKey: ['audit', documentId, 'pages', fromIso ?? null, toIso ?? null, scopeSection?.id ?? null, filter],
    queryFn:  ({ pageParam }) => documentsApi.getAuditTrail(documentId, {
      limit: PAGE_SIZE, offset: pageParam, from: fromIso, to: toIso,
      sectionId: scopeSection?.id, sectionNumber: scopeSection?.number,
      filter: filter === 'all' ? undefined : filter,
    }),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const loaded = all.reduce((n, p) => n + p.entries.length, 0)
      return last.entries.length > 0 && loaded < last.total ? loaded : undefined
    },
    enabled:  !!documentId && !rangeInvalid,
    placeholderData: keepPreviousData,
  })

  const entries: AuditEntry[] = useMemo(() => data?.pages.flatMap(p => p.entries) ?? [], [data])
  const total   = data?.pages[0]?.total ?? 0

  // Newest first
  const sorted = useMemo(() => {
    return [...entries].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
  }, [entries])

  const filtered = useMemo(() => {
    const allowed = FILTER_MAP[filter]
    const inScope = scopeSection ? sorted.filter(e => entryInSection(e, scopeSection)) : sorted
    if (allowed === 'all') return inScope
    return inScope.filter(e => allowed.includes(e.eventType))
  }, [sorted, filter, scopeSection])

  // Downloads come from the API so the export is itself audited server-side.
  const [downloading, setDownloading] = useState<'csv' | 'pdf' | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)

  const download = async (format: 'csv' | 'pdf') => {
    setDownloading(format)
    setDownloadError(null)
    try {
      const path = format === 'csv' ? 'audit/export' : 'audit/pdf'
      const res = await fetch(`${apiConfig.baseUrl}/documents/${encodeURIComponent(documentId)}/${path}`, { credentials: 'include', headers: identityHeaders() })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const blob = await res.blob()
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1]
        ?? `audit-trail-${documentId}.${format}`
      const url = URL.createObjectURL(blob)
      const a = window.document.createElement('a')
      a.href = url
      a.download = name
      window.document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
    } catch (err) {
      setDownloadError(t('page.audit_trail_panel.download_failed', { detail: err instanceof Error ? err.message : t('page.audit_trail_panel.network_error') }))
    } finally {
      setDownloading(null)
    }
  }
  const handleExport      = () => { void download('csv') }
  const handleDownloadPDF = () => { void download('pdf') }

  return (
    <div className="flex h-full flex-col overflow-hidden">

      {/* Sub-header: filter chips + date range placeholder */}
      <div className="flex flex-none flex-col gap-2 border-b border-slate-200 px-4 py-2.5" style={{ backgroundColor: '#F8FAFC' }}>
        {/* Scope: the selected section, or the whole document */}
        {section && (
          <div className="flex items-center gap-2" data-audit-scope={scopeSection ? 'section' : 'document'}>
            {scopeSection ? (
              <span className="inline-flex min-w-0 items-center gap-1 rounded-full border border-blue-300 bg-blue-50 py-0.5 pl-2.5 pr-1 text-[11px] font-semibold text-blue-800">
                <span className="truncate">{scopeSection.number.startsWith('§') ? '' : '§'}{scopeSection.number} {scopeSection.title}</span>
                <button
                  type="button"
                  onClick={() => setWholeDocument(true)}
                  aria-label={t('page.audit_trail_panel.show_whole_aria')}
                  title={t('page.audit_trail_panel.show_whole_title')}
                  className="flex h-4 w-4 flex-none items-center justify-center rounded-full hover:bg-blue-100"
                >
                  <svg width="8" height="8" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M3 3l6 6M9 3l-6 6" /></svg>
                </button>
              </span>
            ) : (
              <>
                <span className="text-[11px] font-semibold text-slate-700">{t('page.audit_trail_panel.whole_document')}</span>
                <button type="button" onClick={() => setWholeDocument(false)} className="text-[11px] font-semibold text-blue-600 hover:text-blue-700">
                  {t('page.audit_trail_panel.only_section', { number: `${section.number.startsWith('§') ? '' : '§'}${section.number}` })}
                </button>
              </>
            )}
          </div>
        )}
        <div className="flex flex-wrap gap-1.5">
          {FILTER_CHIP_KEYS.map(chip => {
            const active = filter === chip.key
            return (
              <button
                key={chip.key}
                type="button"
                onClick={() => setFilter(chip.key)}
                className="rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors"
                style={active ? {
                  border: '1px solid #2563EB',
                  backgroundColor: '#EFF6FF',
                  color: '#1D4ED8',
                } : {
                  border: '1px solid #E2E8F0',
                  backgroundColor: '#FFFFFF',
                  color: '#475569',
                }}
              >
                {t(chip.labelKey)}
              </button>
            )
          })}
        </div>
        <DateTimeRangeFilter
          align="left"
          from={range.from} to={range.to} tz={tz} invalid={rangeInvalid}
          onChange={setRange} onTzChange={changeTz}
        />
        {rangeInvalid && <p className="text-[11px] text-red-700">{t('page.audit_trail_panel.range_invalid')}</p>}
      </div>

      {/* Scroll list */}
      <div className="flex-1 overflow-y-auto">
        {isLoading && (
          <div className="p-8 text-center font-mono text-xs text-slate-400">{t('page.audit_trail_panel.loading')}</div>
        )}

        {error instanceof ApiError && error.status === 403 && (
          <div className="p-8 text-center" data-audit-access-denied>
            <p className="text-sm font-semibold text-slate-900">{t('page.audit_trail_panel.no_access', { defaultValue: "You don't have access to this document's audit trail." })}</p>
          </div>
        )}

        {!isLoading && !(error instanceof ApiError && error.status === 403) && filtered.length === 0 && (
          <div className="p-8 text-center">
            <p className="text-sm font-semibold text-slate-900">
              {(() => {
                const base = scopeSection
                  ? (rangeActive ? t('page.audit_trail_panel.empty_section_in_range') : t('page.audit_trail_panel.empty_section'))
                  : rangeActive && entries.length === 0 ? t('page.audit_trail_panel.empty_in_range')
                  : t('page.audit_trail_panel.empty_matching')
                return hasNextPage ? `${base} ${t('page.audit_trail_panel.in_entries_loaded')}` : base
              })()}
            </p>
            {rangeActive && (
              <button type="button" onClick={() => setRange({ from: '', to: '' })} className="mt-1 mr-3 text-xs font-semibold text-blue-600 hover:text-blue-700" data-action="show-all-time">
                {t('page.audit_trail_panel.show_all_time')}
              </button>
            )}
            {scopeSection && (
              <button type="button" onClick={() => setWholeDocument(true)} className="mt-1 mr-3 text-xs font-semibold text-blue-600 hover:text-blue-700">
                {t('page.audit_trail_panel.show_whole_document')}
              </button>
            )}
            {hasNextPage && filter !== 'all' && (
              <button
                type="button"
                onClick={() => { void fetchNextPage() }}
                disabled={isFetchingNextPage}
                className="mt-1 mr-3 text-xs font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-60"
                data-action="load-more-audit"
              >{isFetchingNextPage ? t('page.audit_trail_panel.loading_short') : t('page.audit_trail_panel.load_older')}</button>
            )}
            <button
              type="button"
              onClick={() => setFilter('all')}
              className="mt-1 text-xs font-semibold text-blue-600 hover:text-blue-700"
            >
              {t('page.audit_trail_panel.reset_filter')}
            </button>
          </div>
        )}

        {!isLoading && filtered.map((entry: AuditEntry) => {
          // Real audit rows include actions the panel has no badge for
          // (status changes, uploads, CRM…) — fall back to a neutral badge
          // labelled from the raw action instead of crashing the editor.
          const rawAction = (entry.action ?? '').replace(/[._]/g, ' ').trim()
          const palette = EVENT_BADGE_PALETTE[entry.eventType] ?? { bg: '#F1F5F9', fg: '#475569' }
          const labelKey = AUDIT_ACTION_LABEL_KEYS[entry.eventType]
          const badgeLabel = labelKey ? t(labelKey) : (rawAction || t('page.audit_trail_panel.badge_event_fallback')).toUpperCase()
          const isAI  = entry.actorColourKey === 'AI'
          return (
            <div
              key={entry.id}
              data-entry-id={entry.id}
              className="flex flex-col gap-1 border-b px-4 py-3 transition-colors hover:bg-slate-50"
              style={{ borderColor: '#F1F5F9' }}
            >
              {/* Row 1: timestamp + badge */}
              <div className="flex items-center justify-between gap-2.5">
                <p className="font-mono text-[10px] text-slate-500" title={t('page.audit_trail_panel.utc_tooltip', { time: formatTimestampUtc(entry.timestamp) })}>{formatTimestamp(entry.timestamp)}</p>
                <span
                  className="whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[9px] font-medium tracking-wider"
                  style={{ backgroundColor: palette.bg, color: palette.fg }}
                >
                  {badgeLabel}
                </span>
              </div>
              {/* Shown in a section's trail, but it covers the whole document. */}
              {scopeSection && isWholeDocumentEntry(entry) && (
                <p className="font-mono text-[9px] font-semibold uppercase tracking-wider text-slate-400" data-whole-document-event>{t('page.audit_trail_panel.whole_document')}</p>
              )}

              {/* Row 2: avatar + name/action */}
              <div className="flex min-w-0 items-center gap-1.5">
                <Avatar initials={entry.actorInitials} colourKey={entry.actorColourKey} isAI={isAI} />
                <p className="min-w-0 truncate text-[13px]">
                  <span className="font-bold text-slate-900">{entry.actor}</span>{' '}
                  <span className="text-slate-500">{actionPhrase(entry.eventType, t) || rawAction}</span>
                </p>
              </div>

              {/* Row 3: detail */}
              <p className="text-[12px] leading-[1.5] text-slate-500">{entry.detail}</p>

              {/* Section edits: previous → new content */}
              {typeof entry.details?.before === 'string' && typeof entry.details?.after === 'string' && (
                <ChangeBlock before={entry.details.before} after={entry.details.after} />
              )}
            </div>
          )
        })}

        {/* Footer. The API returns the whole trail in one response, so there is
            nothing more to load — when a chip hides entries, offer to clear it. */}
        {!isLoading && hasNextPage && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <p className="text-xs text-slate-500">
              {scopeSection
                ? t('page.audit_trail_panel.showing_of_total_section', { shown: entries.length, total })
                : t('page.audit_trail_panel.showing_of_total', { shown: entries.length, total })}
            </p>
            <button
              type="button"
              onClick={() => { void fetchNextPage() }}
              disabled={isFetchingNextPage}
              className="flex-none text-xs font-semibold text-blue-600 hover:text-blue-700 disabled:cursor-wait disabled:opacity-60"
              data-action="load-more-audit"
            >{isFetchingNextPage ? t('page.audit_trail_panel.loading_short') : t('page.audit_trail_panel.load_more')}</button>
          </div>
        )}
        {!isLoading && !hasNextPage && filter !== 'all' && filtered.length > 0 && total > filtered.length && (
          <div className="flex items-center justify-between px-4 py-3">
            <p className="text-xs text-slate-500">{t('page.audit_trail_panel.showing_filtered', { shown: filtered.length, total })}</p>
            <button
              type="button"
              onClick={() => setFilter('all')}
              className="text-xs font-semibold text-blue-600 hover:text-blue-700"
              data-action="show-all-audit"
            >{t('page.audit_trail_panel.show_all_total', { total })}</button>
          </div>
        )}
        {!isLoading && !hasNextPage && (filter === 'all' || total <= filtered.length) && filtered.length > 0 && (
          <p className="px-4 py-3 text-xs text-slate-500">
            {scopeSection && rangeActive
              ? t('page.audit_trail_panel.showing_all_section_range', { count: filtered.length })
              : scopeSection
                ? t('page.audit_trail_panel.showing_all_section', { count: filtered.length })
                : rangeActive
                  ? t('page.audit_trail_panel.showing_all_range', { count: filtered.length })
                  : t('page.audit_trail_panel.showing_all', { count: filtered.length })}
          </p>
        )}
      </div>

      {/* Sticky footer */}
      {downloadError && (
        <p className="flex-none border-t border-red-200 bg-red-50 px-4 py-2 text-[11px] text-red-800" data-download-error>{downloadError}</p>
      )}
      {canExportAudit && (
      <div
        className="flex flex-none gap-2 border-t border-slate-200 px-4 py-3"
        style={{ backgroundColor: '#F8FAFC' }}
      >
        <button
          type="button"
          onClick={handleExport}
          disabled={downloading !== null}
          className="flex-1 rounded-md border border-slate-200 bg-white py-2 text-xs font-semibold text-slate-900 hover:bg-slate-100 transition-colors disabled:cursor-wait disabled:opacity-60"
          data-action="export-audit-csv"
        >
          {downloading === 'csv' ? t('page.audit_trail_panel.exporting') : t('page.audit_trail_panel.export_audit_trail')}
        </button>
        <button
          type="button"
          onClick={handleDownloadPDF}
          disabled={downloading !== null}
          className="flex-1 rounded-md border border-slate-200 bg-white py-2 text-xs font-semibold text-slate-900 hover:bg-slate-100 transition-colors disabled:cursor-wait disabled:opacity-60"
          data-action="export-audit-pdf"
        >
          {downloading === 'pdf' ? t('page.audit_trail_panel.preparing_pdf') : t('page.audit_trail_panel.download_as_pdf')}
        </button>
      </div>
      )}
    </div>
  )
}
