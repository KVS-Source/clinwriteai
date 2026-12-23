import { useEffect, useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { AuditEntry } from '@platform/types'
import { formatDateUtc } from '../../utils/formatDate'
import { documentsApi, projectsApi } from '../../api'
import { useProjectStore } from '../../store'

const LOGGED_IN_USER = 'Dr. Sarah Chen'

// Avatar palette — Pattern 7
const AVATAR_COLOURS: Record<string, { bg: string; fg: string }> = {
  MW: { bg: '#DBEAFE', fg: '#1D4ED8' },
  SC: { bg: '#F0FDF4', fg: '#15803D' },
  JO: { bg: '#F5F3FF', fg: '#7C3AED' },
  EV: { bg: '#FEF3C7', fg: '#D97706' },
  AI: { bg: '#F5F3FF', fg: '#7C3AED' },
}

// Event-type badge palette + label
const EVENT_META: Record<AuditEntry['eventType'], { labelKey: string; bg: string; fg: string; verbKey: string }> = {
  'document-signed':      { labelKey: 'page.audit_review_alert.event_document_signed',     bg: '#F0FDF4', fg: '#15803D', verbKey: 'page.audit_review_alert.verb_signed' },
  'comment-resolved':     { labelKey: 'page.audit_review_alert.event_comment_resolved',    bg: '#F0FDF4', fg: '#15803D', verbKey: 'page.audit_review_alert.verb_resolved' },
  'checklist-completed':  { labelKey: 'page.audit_review_alert.event_checklist_completed', bg: '#F0FDF4', fg: '#15803D', verbKey: 'page.audit_review_alert.verb_completed' },
  'checklist-waived':     { labelKey: 'page.audit_review_alert.event_checklist_waived',    bg: '#FFFBEB', fg: '#B45309', verbKey: 'page.audit_review_alert.verb_waived' },
  'comment-added':        { labelKey: 'page.audit_review_alert.event_comment_added',       bg: '#FFFBEB', fg: '#B45309', verbKey: 'page.audit_review_alert.verb_added_comment' },
  'content-edited':       { labelKey: 'page.audit_review_alert.event_content_edited',      bg: '#EFF6FF', fg: '#2563EB', verbKey: 'page.audit_review_alert.verb_authored' },
  'ai-draft':             { labelKey: 'page.audit_review_alert.event_ai_draft',            bg: '#F5F3FF', fg: '#7C3AED', verbKey: 'page.audit_review_alert.verb_generated_draft' },
  'version-restore':      { labelKey: 'page.audit_review_alert.event_version_restore',     bg: '#EFF6FF', fg: '#2563EB', verbKey: 'page.audit_review_alert.verb_restored' },
  'voice-note-added':     { labelKey: 'page.audit_review_alert.event_voice_note_added',    bg: '#EFF6FF', fg: '#2563EB', verbKey: 'page.audit_review_alert.verb_added_voice_note' },
  'qa-review-completed':  { labelKey: 'page.audit_review_alert.event_qa_review_completed', bg: '#F0FDF4', fg: '#15803D', verbKey: 'page.audit_review_alert.verb_logged_qa' },
  'ai-requested':         { labelKey: 'page.audit_review_alert.event_ai_requested',        bg: '#F5F3FF', fg: '#7C3AED', verbKey: 'page.audit_review_alert.verb_asked_ai' },
  'signature-started':    { labelKey: 'page.audit_review_alert.event_signature_started',   bg: '#EFF6FF', fg: '#2563EB', verbKey: 'page.audit_review_alert.verb_started_signing' },
  'signature-cancelled':  { labelKey: 'page.audit_review_alert.event_signature_cancelled', bg: '#FEF2F2', fg: '#B91C1C', verbKey: 'page.audit_review_alert.verb_cancelled_signing' },
  'signature-failed':     { labelKey: 'page.audit_review_alert.event_signature_failed',    bg: '#FFFBEB', fg: '#B45309', verbKey: 'page.audit_review_alert.verb_wrong_password' },
  'document-accessed':    { labelKey: 'page.audit_review_alert.event_document_accessed',   bg: '#F1F5F9', fg: '#475569', verbKey: 'page.audit_review_alert.verb_opened_document' },
  'presence-session':     { labelKey: 'page.audit_review_alert.event_presence_session',    bg: '#F1F5F9', fg: '#475569', verbKey: 'page.audit_review_alert.verb_had_document_open' },
  'review-decision':      { labelKey: 'page.audit_review_alert.event_review_decision',     bg: '#ECFEFF', fg: '#0E7490', verbKey: 'page.audit_review_alert.verb_review_decision' },
  'status-change':        { labelKey: 'page.audit_review_alert.event_status_change',       bg: '#EEF2FF', fg: '#4338CA', verbKey: 'page.audit_review_alert.verb_status_change' },
  'crm-event':            { labelKey: 'page.audit_review_alert.event_crm_event',           bg: '#FDF4FF', fg: '#A21CAF', verbKey: 'page.audit_review_alert.verb_crm_event' },
  'lock-event':           { labelKey: 'page.audit_review_alert.event_lock_event',          bg: '#F1F5F9', fg: '#475569', verbKey: 'page.audit_review_alert.verb_lock_event' },
  'export-event':         { labelKey: 'page.audit_review_alert.event_export_event',        bg: '#FFF7ED', fg: '#C2410C', verbKey: 'page.audit_review_alert.verb_export_event' },
  'setup-change':         { labelKey: 'page.audit_review_alert.event_setup_change',        bg: '#F8FAFC', fg: '#334155', verbKey: 'page.audit_review_alert.verb_setup_change' },
}

// QA review checklist rows — matches prototype exactly
const CHECKLIST_ITEM_KEYS = [
  'page.audit_review_alert.check_entries',
  'page.audit_review_alert.check_edits',
  'page.audit_review_alert.check_waived',
  'page.audit_review_alert.check_ai',
  'page.audit_review_alert.check_signatures',
  'page.audit_review_alert.check_log',
]

function WarningTriangle({ size = 18, colour = '#D97706' }: { size?: number; colour?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" className="flex-none">
      <path d="M9 2.2l7 12.4H2z" fill="none" stroke={colour} strokeWidth="1.5" strokeLinejoin="round" />
      <rect x="8.25" y="6.6" width="1.5" height="4.2" rx="0.75" fill={colour} />
      <circle cx="9" cy="12.4" r="0.9" fill={colour} />
    </svg>
  )
}

function AISparkle({ colour = '#7C3AED' }: { colour?: string }) {
  return (
    <svg width="11" height="11" viewBox="0 0 14 14" fill="none">
      <polygon points="7,1.2 8.6,5.4 12.8,7 8.6,8.6 7,12.8 5.4,8.6 1.2,7 5.4,5.4" fill={colour} />
    </svg>
  )
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${formatDateUtc(d)} ${hh}:${mm} UTC`
}

function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return formatDateUtc(d)
}

interface AuditRowProps {
  entry: AuditEntry
}

function AuditRow({ entry }: AuditRowProps) {
  const { t } = useTranslation()
  // Fallback so any unknown event type renders as a plain "content edited"
  // row instead of crashing the whole audit-review screen.
  const meta = EVENT_META[entry.eventType] ?? EVENT_META['content-edited']
  const colours = AVATAR_COLOURS[entry.actorInitials] ?? AVATAR_COLOURS.MW
  const isAI = entry.actorInitials === 'AI' || (entry.actor ?? '').toLowerCase().includes(' ai')

  return (
    <div
      className="mb-2 flex flex-col gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-3.5 hover:border-slate-300 transition-colors cursor-pointer"
      data-audit-entry={entry.id}
      data-event-type={entry.eventType}
    >
      <div className="flex items-center justify-between gap-2.5">
        <p className="font-mono text-[10px] font-medium text-slate-500">{formatTimestamp(entry.timestamp)}</p>
        <span
          className="whitespace-nowrap rounded font-mono text-[9px] font-medium uppercase tracking-wider"
          style={{ backgroundColor: meta.bg, color: meta.fg, padding: '2px 6px' }}
          data-event-badge={entry.eventType}
        >
          {t(meta.labelKey)}
        </span>
      </div>

      <div className="flex min-w-0 items-center gap-2">
        <div
          className="flex h-5 w-5 flex-none items-center justify-center rounded-full font-mono text-[10px] font-bold"
          style={{ backgroundColor: colours.bg, color: colours.fg }}
        >
          {isAI ? <AISparkle colour={colours.fg} /> : entry.actorInitials}
        </div>
        <p className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-[13px]">
          <span className="font-bold text-slate-900">{entry.actor}</span>{' '}
          <span className="text-slate-500">{t(meta.verbKey)}</span>
        </p>
      </div>

      <p className="text-xs leading-relaxed text-slate-500">{entry.detail}</p>
    </div>
  )
}

export function AuditReviewAlert() {
  const { t } = useTranslation()
  const { projectId }    = useParams()
  const qc               = useQueryClient()
  const setActiveProject = useProjectStore(s => s.setActiveProject)

  const [checked, setChecked]     = useState<Set<number>>(new Set())
  const [alertDismissed, setAlertDismissed] = useState(false)

  // Module-level audit screen: pick the first document in the project so
  // the page works for any project (not just whichever had 'DOC-001').
  const { data: projectDocs = [] } = useQuery({
    queryKey: ['documents', projectId],
    queryFn:  () => documentsApi.list(projectId!),
    enabled:  !!projectId,
  })
  const activeDocId = projectDocs[0]?.id ?? null

  const { data: auditData } = useQuery({
    queryKey: ['audit', activeDocId],
    queryFn:  () => documentsApi.getAuditTrail(activeDocId!),
    enabled:  !!activeDocId,
  })

  const { data: qaReview } = useQuery({
    queryKey: ['qa-review', activeDocId],
    queryFn:  () => documentsApi.getQAReview(activeDocId!),
    enabled:  !!activeDocId,
  })

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  useEffect(() => {
    if (project) setActiveProject(project)
  }, [project, setActiveProject])

  const entries = useMemo(() => auditData?.entries ?? [], [auditData])
  const totalEntries = auditData?.total ?? entries.length

  // Effective overdue: false once the user has logged a review this session
  const isOverdue = !alertDismissed && (qaReview?.isOverdue ?? false)
  const cadenceDays   = qaReview?.cadenceDays ?? 30
  const lastReviewedAt = qaReview?.lastReviewedAt ?? null
  const nextDueAt      = qaReview?.nextDueAt ?? null

  const logMut = useMutation({
    mutationFn: () => {
      if (!activeDocId) throw new Error('No document available in this project to log a QA review against.')
      return documentsApi.logQAReview(activeDocId, {
        reviewedBy: LOGGED_IN_USER,
        // Goes into the audit trail, so it stays in English whatever the screen language.
        notes:      `QA review logged; ${checked.size} of ${CHECKLIST_ITEM_KEYS.length} checklist items complete.`,
      })
    },
    onSuccess: () => {
      setAlertDismissed(true)
      qc.invalidateQueries({ queryKey: ['qa-review', activeDocId] })
      qc.invalidateQueries({ queryKey: ['audit',     activeDocId] })
    },
  })

  const toggleChecked = (idx: number) => {
    setChecked(prev => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx); else next.add(idx)
      return next
    })
  }

  const scrollToCompliance = () => {
    window.document.getElementById('compliance-record')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  return (
    <div className="flex h-full flex-col" data-screen="audit-review-alert">

      {/* ============ Header ============ */}
      <div className="flex flex-none flex-col gap-2.5 border-b border-slate-200 bg-white px-8 py-5">
        {/* Breadcrumb moved to TopNav (Projects / Project / Clinical Writing / Audit Review). */}

        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-1.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">{t('page.audit_review_alert.title')}</h1>
            <p className="text-[13px] text-slate-500">
              {t('page.audit_review_alert.subtitle', { project: project?.shortTitle ?? 'VELORA-301', days: cadenceDays, date: formatDateShort(lastReviewedAt) })}
            </p>
          </div>
          <div className="flex flex-none items-center gap-2.5">
            {isOverdue && (
              <div
                className="flex items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-1.5"
                style={{ backgroundColor: '#FFFBEB', border: '1px solid #FDE68A' }}
                data-overdue-pill
              >
                <span
                  className="h-2 w-2 rounded-full animate-pulse-amber"
                  style={{ backgroundColor: '#D97706' }}
                  data-overdue-dot
                />
                <span className="text-[13px] font-semibold" style={{ color: '#B45309' }}>
                  {t('page.audit_review_alert.overdue_pill', { days: cadenceDays })}
                </span>
              </div>
            )}
            <button
              type="button"
              onClick={() => logMut.mutate()}
              disabled={logMut.isPending}
              className="whitespace-nowrap rounded-md bg-blue-600 px-4 py-2 text-[13px] font-semibold text-white hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {logMut.isPending ? t('page.audit_review_alert.logging') : t('page.audit_review_alert.begin')}
            </button>
          </div>
        </div>
      </div>

      {/* ============ Full-width amber alert banner ============ */}
      {isOverdue && (
        <div
          className="flex flex-none items-center gap-3 border-b px-8 py-3.5"
          style={{ backgroundColor: '#FFFBEB', borderBottomColor: '#FDE68A' }}
          data-alert-banner
        >
          <WarningTriangle size={18} colour="#D97706" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <p className="text-sm font-bold" style={{ color: '#B45309' }}>{t('page.audit_review_alert.banner_title')}</p>
            <p className="text-[13px] leading-snug" style={{ color: '#B45309' }}>
              {t('page.audit_review_alert.banner_body', { days: cadenceDays, date: formatDateShort(nextDueAt) })}
            </p>
          </div>
          <button
            type="button"
            onClick={scrollToCompliance}
            className="flex-none whitespace-nowrap text-[13px] font-semibold hover:opacity-80 transition-opacity"
            style={{ color: '#B45309' }}
          >
            {t('page.audit_review_alert.view_record')}
          </button>
        </div>
      )}

      {/* ============ Body ============ */}
      <div className="flex flex-1 min-h-0 gap-6 overflow-auto px-8 py-6">

        {/* Left: audit entries list */}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-3 pb-3">
            <p className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
              {t('page.audit_review_alert.entries_label')}
            </p>
            <p className="font-mono text-[10px] font-medium text-slate-500">
              {formatDateShort(lastReviewedAt)} → {formatDateShort(nextDueAt)}
            </p>
          </div>

          {entries.map(entry => <AuditRow key={entry.id} entry={entry} />)}

          <div className="flex items-center justify-between gap-2.5 px-1 pt-1.5">
            <p className="text-xs text-slate-500">
              {t('page.audit_review_alert.showing', { shown: entries.length, total: totalEntries })}
            </p>
            <button className="text-xs font-semibold text-blue-600 hover:text-blue-700">{t('page.audit_review_alert.load_all')}</button>
          </div>
        </div>

        {/* Right: 3 stacked cards */}
        <div className="flex w-[280px] flex-none flex-col gap-3">

          {/* Review status — amber-bordered */}
          <div
            className="flex flex-col gap-1.5 rounded-lg bg-white p-4"
            style={{ border: '2px solid #FDE68A' }}
            data-panel="review-status"
          >
            <div className="flex items-center gap-2">
              <WarningTriangle size={16} colour="#D97706" />
              <p className="text-[13px] font-bold" style={{ color: '#B45309' }}>
                {isOverdue ? t('page.audit_review_alert.status_overdue') : t('page.audit_review_alert.status_current')}
              </p>
            </div>
            <p className="text-xs text-slate-500">
              {t('page.audit_review_alert.last_review', { date: formatDateShort(lastReviewedAt), name: 'Dr. Linda Park' })}
            </p>
            <p className="text-xs font-semibold" style={{ color: isOverdue ? '#B45309' : '#15803D' }} data-next-due>
              {t(isOverdue ? 'page.audit_review_alert.next_due_today' : 'page.audit_review_alert.next_due', { date: formatDateShort(nextDueAt) })}
            </p>
            <p className="text-xs font-semibold" style={{ color: isOverdue ? '#B45309' : '#15803D' }}>
              {t('page.audit_review_alert.days_overdue', { days: qaReview?.daysOverdue ?? 0 })}
            </p>
            <button
              type="button"
              onClick={() => logMut.mutate()}
              disabled={logMut.isPending}
              className="mt-1.5 w-full rounded-md bg-blue-600 py-2.5 text-[13px] font-semibold text-white hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {logMut.isPending ? t('page.audit_review_alert.logging') : t('page.audit_review_alert.begin')}
            </button>
          </div>

          {/* QA review checklist */}
          <div className="flex flex-col rounded-lg border border-slate-200 bg-white p-4" data-panel="qa-checklist">
            <p className="mb-2.5 font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
              {t('page.audit_review_alert.checklist_label')}
            </p>
            {CHECKLIST_ITEM_KEYS.map((itemKey, idx) => {
              const isChecked = checked.has(idx)
              return (
                <button
                  key={idx}
                  type="button"
                  onClick={() => toggleChecked(idx)}
                  className="flex items-center gap-2 border-b py-1.5 text-left text-[13px]"
                  style={{ borderColor: '#F1F5F9' }}
                  data-checklist-item={idx}
                  data-checked={isChecked || undefined}
                >
                  <span
                    className="flex h-4 w-4 flex-none items-center justify-center rounded"
                    style={{
                      border: isChecked ? '1px solid #2563EB' : '1px solid #CBD5E1',
                      backgroundColor: isChecked ? '#2563EB' : '#FFFFFF',
                    }}
                  >
                    {isChecked && (
                      <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                        <polyline points="1.5,5 4,7.5 8.5,2.5" stroke="#FFFFFF" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </span>
                  <span className="min-w-0 text-slate-900">{t(itemKey)}</span>
                </button>
              )
            })}
            <button
              type="button"
              onClick={() => logMut.mutate()}
              disabled={logMut.isPending}
              className="mt-3 w-full rounded-md border border-slate-200 bg-white py-2 text-xs font-semibold text-slate-900 hover:bg-slate-100 transition-colors disabled:opacity-50"
            >
              {logMut.isPending ? t('page.audit_review_alert.logging') : t('page.audit_review_alert.log_completed')}
            </button>
          </div>

          {/* Compliance record */}
          <div
            id="compliance-record"
            className="flex flex-col gap-0.5 rounded-lg border border-slate-200 bg-white p-4"
            data-panel="compliance-record"
          >
            <p className="mb-1 text-[13px] font-bold text-slate-900">{t('page.audit_review_alert.record_title')}</p>
            <div className="flex items-baseline justify-between gap-2.5 py-1 text-xs">
              <span className="text-slate-500">{t('page.audit_review_alert.cadence')}</span>
              <span className="font-bold text-slate-900">{t('page.audit_review_alert.cadence_value', { days: cadenceDays })}</span>
            </div>
            <div className="flex items-baseline justify-between gap-2.5 py-1 text-xs">
              <span className="text-slate-500">{t('page.audit_review_alert.on_time')}</span>
              <span className="font-bold text-slate-900">{t('page.audit_review_alert.on_time_value', { onTime: 11, total: 12 })}</span>
            </div>
            <div className="flex items-baseline justify-between gap-2.5 py-1 text-xs">
              <span className="text-slate-500">{t('page.audit_review_alert.streak')}</span>
              <span className="font-bold" style={{ color: isOverdue ? '#B45309' : '#15803D' }}>
                {isOverdue ? t('page.audit_review_alert.streak_overdue', { days: 0 }) : t('page.audit_review_alert.streak_value', { days: 30 })}
              </span>
            </div>
            <button className="mt-2 self-start text-xs font-semibold" style={{ color: '#B45309' }}>
              {t('page.audit_review_alert.view_history')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
