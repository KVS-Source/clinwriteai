import { ResolveForm, parseResolutionNote } from '../../panels/ResolveCommentForm'
import { cleanSectionRef } from '../../panels/CommentComposer'
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { Comment, CommentSeverity, Document, ResolutionType, TeamMember } from '@platform/types'
import { documentsApi, projectsApi } from '../../api'
import { ApiError } from '../../api/client'

// Comments dashboard (PRD A FR-A-052, AC-A-034) — every review comment across the project's
// documents. Comments are fetched per document (the same cache key the Comments panel and the
// module home use). Reviewer "approve" verdicts are stored as comments but are approvals, not
// review issues, so they're left out here.

// The API returns a few fields the shared Comment type doesn't declare yet.
type ProjectComment = Comment & {
  resolvedBy?: string | null
  resolvedAt?: string | null
  resolutionNote?: string | null
  documentTitle: string
}

const AVATAR_PALETTE: Array<{ bg: string; fg: string }> = [
  { bg: '#DBEAFE', fg: '#1D4ED8' },
  { bg: '#F0FDF4', fg: '#15803D' },
  { bg: '#F5F3FF', fg: '#7C3AED' },
  { bg: '#FEF3C7', fg: '#D97706' },
  { bg: '#FEE2E2', fg: '#DC2626' },
  { bg: '#E0F2FE', fg: '#0369A1' },
  { bg: '#FCE7F3', fg: '#9D174D' },
]

const RACI_META_LOCAL: Record<string, { bg: string; fg: string; border?: string }> = {
  R: { bg: '#EFF6FF', fg: '#2563EB' },
  A: { bg: '#F0FDF4', fg: '#15803D' },
  C: { bg: '#F8FAFC', fg: '#64748B', border: '#E2E8F0' },
  I: { bg: '#F8FAFC', fg: '#94A3B8', border: '#E2E8F0' },
}

const SEVERITY_META_KEY: Record<CommentSeverity, { bg: string; fg: string; labelKey: string; dotColour: string }> = {
  major: { bg: '#FEE2E2', fg: '#DC2626', labelKey: 'severity_major', dotColour: '#DC2626' },
  minor: { bg: '#FFFBEB', fg: '#B45309', labelKey: 'severity_minor', dotColour: '#D97706' },
  query: { bg: '#EFF6FF', fg: '#2563EB', labelKey: 'severity_query', dotColour: '#2563EB' },
}
const SEVERITY_RANK: Record<CommentSeverity, number> = { major: 0, minor: 1, query: 2 }

type FilterKey = 'all' | 'open' | 'resolved' | 'major' | 'minor' | 'query'
type SortKey = 'newest' | 'oldest' | 'severity'

const FILTER_CHIP_KEYS: { key: FilterKey; labelKey: string }[] = [
  { key: 'all',      labelKey: 'filter_all' },
  { key: 'open',     labelKey: 'filter_open' },
  { key: 'resolved', labelKey: 'filter_resolved' },
  { key: 'major',    labelKey: 'filter_major' },
  { key: 'minor',    labelKey: 'filter_minor' },
  { key: 'query',    labelKey: 'filter_query' },
]

// --- Small helpers ---

function hashString(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

// Initials skip honorifics, so "Dr Elena Vasquez" → "EV", not "DE".
const initialsOf = (name: string) =>
  name.trim().split(/\s+/).filter(w => !/^(dr|mr|mrs|ms|prof)\.?$/i.test(w))
    .slice(0, 2).map(w => w[0]?.toUpperCase() ?? '').join('') || '?'

const fmtDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

// --- Small primitives ---

function Avatar({ name, size = 24 }: { name: string; size?: number }) {
  const c = AVATAR_PALETTE[hashString(name) % AVATAR_PALETTE.length]
  return (
    <div
      className="flex flex-none items-center justify-center rounded-full font-mono font-bold"
      style={{
        width: size, height: size,
        backgroundColor: c.bg, color: c.fg,
        fontSize: size >= 24 ? 10 : 9,
      }}
    >
      {initialsOf(name)}
    </div>
  )
}

function RACIBadge({ role }: { role: 'R' | 'A' | 'C' | 'I' }) {
  const { t } = useTranslation()
  const meta = RACI_META_LOCAL[role]
  return (
    <span
      className="rounded font-mono text-[9px] font-bold"
      title={t('page.comments_dashboard.raci_role_title')}
      style={{
        backgroundColor: meta.bg,
        color: meta.fg,
        border: meta.border ? `1px solid ${meta.border}` : undefined,
        padding: '2px 6px',
      }}
    >
      {role}
    </span>
  )
}

function DocIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="#94A3B8" strokeWidth="1.3">
      <rect x="2.4" y="1.4" width="9.2" height="11.2" rx="1.2"/>
      <rect x="4.4" y="4.2" width="5.2" height="1.2" rx="0.6" fill="#94A3B8"/>
      <rect x="4.4" y="7" width="5.2" height="1.2" rx="0.6" fill="#94A3B8"/>
    </svg>
  )
}

function FilterSelect({ label, value, onChange, options }: {
  label: string
  value: string
  onChange: (v: string) => void
  options: { value: string; label: string }[]
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={e => onChange(e.target.value)}
      className="max-w-[220px] rounded-md border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700"
    >
      {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  )
}

// --- Comment card ---

interface CardProps {
  comment: ProjectComment
  raci: 'R' | 'A' | 'C' | 'I' | null
  resolverName: string | null
  resolvingId: string | null
  onResolveClick: (id: string) => void
  onResolveCancel: () => void
  onResolveConfirm: (comment: ProjectComment, type: ResolutionType, note: string) => void
  onOpen: (comment: ProjectComment) => void
  isPending: boolean
  resolveError: string | null
}

function CommentCard({ comment, raci, resolverName, resolvingId, onResolveClick, onResolveCancel, onResolveConfirm, onOpen, isPending, resolveError }: CardProps) {
  const { t } = useTranslation()
  const isResolved  = comment.status === 'resolved'
  const isResolving = resolvingId === comment.id
  const sevMeta     = SEVERITY_META_KEY[comment.severity] ?? SEVERITY_META_KEY.minor
  const sevLabel    = t(`page.comments_dashboard.${sevMeta.labelKey}`)
  const resolution  = parseResolutionNote(comment.resolutionNote)

  const cardStyle = isResolved
    ? { borderColor: '#BBF7D0', backgroundColor: '#F0FDF4' }
    : { borderColor: '#E2E8F0', backgroundColor: '#FFFFFF' }

  return (
    <div
      data-comment-id={comment.id}
      data-status={comment.status}
      className="mb-3 flex flex-col gap-2.5 rounded-lg border p-4"
      style={cardStyle}
    >
      {/* Header row */}
      <div className="flex flex-wrap items-center gap-2.5">
        <Avatar name={comment.reviewerName ?? ''} />
        <p className="whitespace-nowrap text-sm font-bold">{comment.reviewerName}</p>
        {raci && <RACIBadge role={raci} />}
        <div className="flex-1" />
        {comment.sectionRef && (
          <span
            className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-slate-900"
            style={{ backgroundColor: '#F1F5F9' }}
          >
            {cleanSectionRef(comment.sectionRef)}
          </span>
        )}
        <p className="whitespace-nowrap font-mono text-[9px] tracking-wider text-slate-500">{comment.id}</p>
        <p className="whitespace-nowrap text-xs text-slate-500">{comment.age}</p>
        {isResolved ? (
          <span
            className="whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold"
            style={{ backgroundColor: '#F0FDF4', color: '#15803D' }}
          >
            {t('page.comments_dashboard.status_resolved_check')}
          </span>
        ) : (
          <span
            className="whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold"
            style={{ backgroundColor: '#FFFBEB', color: '#B45309' }}
          >
            {t('page.comments_dashboard.status_open')}
          </span>
        )}
      </div>

      {/* Doc reference */}
      <div className="flex items-center gap-2">
        <DocIcon />
        <p className="text-xs text-slate-500">{comment.documentTitle}</p>
      </div>

      {/* Comment text */}
      <p className="text-sm leading-relaxed text-slate-900">
        {comment.text || <span className="italic text-slate-400">{t('page.comments_dashboard.no_comment_text')}</span>}
      </p>

      {/* Resolution note — only when resolved */}
      {isResolved && (
        <div
          className="rounded-md px-2.5 py-2 text-xs leading-relaxed"
          style={{ backgroundColor: '#F0FDF4', color: '#15803D' }}
          data-resolution
        >
          {resolution.decision ?? t('page.comments_dashboard.resolved_generic')}
          {resolverName ? t('page.comments_dashboard.resolved_by_suffix', { name: resolverName }) : ''}
          {comment.resolvedAt ? ` · ${fmtDate(comment.resolvedAt)}` : ''}
          {resolution.viaCrm ? ` · in CRM ${resolution.viaCrm}` : ''}
          {resolution.text ? ` · ${resolution.text}` : ''}
        </div>
      )}

      {/* Severity row */}
      <div className="flex items-center gap-2">
        <span className="text-xs text-slate-500">{t('page.comments_dashboard.severity_label')}</span>
        <span
          className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold"
          style={{ backgroundColor: sevMeta.bg, color: sevMeta.fg }}
        >
          {sevLabel}
        </span>
      </div>

      {/* Resolve inline form */}
      {isResolving && (
        <ResolveForm
          onCancel={onResolveCancel}
          onConfirm={(type, note) => onResolveConfirm(comment, type, note)}
          isPending={isPending}
          error={resolveError}
        />
      )}

      {/* Action row */}
      {!isResolving && (
        <div className="flex items-center gap-2 border-t pt-2.5" style={{ borderColor: '#F1F5F9' }}>
          {/* No Reply control: replies aren't part of the PRD (FR-A-052). */}
          {!isResolved && comment.canResolve !== false && (
            <button
              type="button"
              onClick={() => onResolveClick(comment.id)}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 transition-colors"
            >
              {t('page.comments_dashboard.action_resolve')}
            </button>
          )}
          <div className="flex-1" />
          <button
            type="button"
            onClick={() => onOpen(comment)}
            className="whitespace-nowrap text-xs font-semibold text-blue-600 hover:text-blue-700"
            data-action="open-in-document"
          >
            {isResolved ? t('page.comments_dashboard.view_in_document') : t('page.comments_dashboard.open_in_document')}
          </button>
        </div>
      )}
    </div>
  )
}

// --- Main screen ---

export function CommentsDashboard() {
  const { t } = useTranslation()
  const { projectId } = useParams()
  const navigate      = useNavigate()
  const qc            = useQueryClient()

  const [filter, setFilter]           = useState<FilterKey>('all')
  const [docFilter, setDocFilter]     = useState('all')
  const [reviewerFilter, setReviewer] = useState('all')
  const [sectionFilter, setSection]   = useState('all')
  const [sort, setSort]               = useState<SortKey>('newest')
  const [resolvingId, setResolvingId] = useState<string | null>(null)

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  const { data: documents = [], isLoading: docsLoading } = useQuery({
    queryKey: ['documents', projectId],
    queryFn:  () => documentsApi.list(projectId!),
    enabled:  !!projectId,
  })

  // One project-wide comments call (not one per document); comment mutations invalidate ['project-comments'].
  const projectComments = useQuery({
    queryKey: ['project-comments', projectId],
    queryFn:  () => documentsApi.getProjectComments(projectId!),
    enabled:  !!projectId,
    staleTime: 30_000,
  })
  const isLoading      = docsLoading || projectComments.isLoading
  const someFailed     = projectComments.isError

  const docTitleById = new Map(documents.map((d: Document) => [d.id, d.title]))
  const comments: ProjectComment[] = ((projectComments.data ?? []) as ProjectComment[])
    .filter(c => c.verdict !== 'approve')
    .map(c => ({ ...c, documentTitle: docTitleById.get(c.documentId) ?? c.documentId }))

  // Project team → RACI badge + resolver names. People outside the team get no badge.
  const teamById = useMemo(() => {
    const map = new Map<string, TeamMember>()
    project?.team.forEach(t => map.set(t.userId, t))
    return map
  }, [project])
  // Reviewer ids → names, from the comments themselves (covers people outside the team).
  const nameById = new Map<string, string>()
  comments.forEach(c => { if (c.reviewerId && c.reviewerName) nameById.set(c.reviewerId, c.reviewerName) })
  const resolverNameOf = (c: ProjectComment) =>
    c.resolvedBy ? (teamById.get(c.resolvedBy)?.name ?? nameById.get(c.resolvedBy) ?? null) : null

  const resolveMut = useMutation({
    mutationFn: (args: { comment: ProjectComment; type: ResolutionType; note: string }) =>
      documentsApi.resolveComment(args.comment.documentId, args.comment.id, {
        resolutionType: args.type,
        note:           args.note,
      }),
    onSuccess: (_data, args) => {
      setResolvingId(null)
      qc.invalidateQueries({ queryKey: ['comments', args.comment.documentId] })
      qc.invalidateQueries({ queryKey: ['project-comments'] })
    },
  })
  const resolveError = resolveMut.isError
    ? resolveMut.error instanceof ApiError && resolveMut.error.status === 403
      ? t('page.comments_dashboard.resolve_err_forbidden')
      : t('page.comments_dashboard.resolve_err_generic')
    : null

  // Dropdown options come from the loaded comments.
  const docOptions = [...new Set(comments.map(c => c.documentId))]
    .map(id => ({ value: id, label: docTitleById.get(id) ?? id }))
    .sort((a, b) => a.label.localeCompare(b.label))
  // Authors who cannot comment (an admin, PM or auditor: old data) stay out of the reviewer lists (CW-086).
  const reviewerOptions = [...new Set(comments.filter(c => c.reviewerCanComment !== false).map(c => c.reviewerName).filter(Boolean))].sort()
  const sectionOptions  = [...new Set(comments.map(c => c.sectionRef).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

  const filtered = comments
    .filter(c => {
      switch (filter) {
        case 'all':      break
        case 'open':     if (c.status !== 'open') return false; break
        case 'resolved': if (c.status !== 'resolved') return false; break
        default:         if (c.severity !== filter) return false
      }
      if (docFilter !== 'all' && c.documentId !== docFilter) return false
      if (reviewerFilter !== 'all' && c.reviewerName !== reviewerFilter) return false
      if (sectionFilter !== 'all' && c.sectionRef !== sectionFilter) return false
      return true
    })
    .sort((a, b) => {
      if (sort === 'oldest') return a.createdAt.localeCompare(b.createdAt)
      if (sort === 'severity') return (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9) || b.createdAt.localeCompare(a.createdAt)
      return b.createdAt.localeCompare(a.createdAt)
    })
  const filtersDirty = filter !== 'all' || docFilter !== 'all' || reviewerFilter !== 'all' || sectionFilter !== 'all'
  const resetFilters = () => { setFilter('all'); setDocFilter('all'); setReviewer('all'); setSection('all') }

  // Counts
  const openCount     = comments.filter(c => c.status === 'open').length
  const resolvedCount = comments.filter(c => c.status === 'resolved').length
  const totalCount    = comments.length
  const resolutionPct = totalCount > 0 ? Math.round((resolvedCount / totalCount) * 100) : 0

  // By-severity counts (of OPEN comments)
  const openBySeverity: Record<CommentSeverity, number> = {
    major: comments.filter(c => c.status === 'open' && c.severity === 'major').length,
    minor: comments.filter(c => c.status === 'open' && c.severity === 'minor').length,
    query: comments.filter(c => c.status === 'open' && c.severity === 'query').length,
  }

  // By reviewer — total comments and how many are still open
  const byReviewer = (() => {
    const map = new Map<string, { name: string; count: number; open: number }>()
    for (const c of comments) {
      if (c.reviewerCanComment === false) continue
      const cur = map.get(c.reviewerName) ?? { name: c.reviewerName, count: 0, open: 0 }
      cur.count += 1
      if (c.status === 'open') cur.open += 1
      map.set(c.reviewerName, cur)
    }
    return [...map.values()].sort((a, b) => b.open - a.open || b.count - a.count)
  })()

  // The document with the most open comments is the natural one to take into CRM.
  const crmDocId = (() => {
    const openByDoc = new Map<string, number>()
    comments.forEach(c => { if (c.status === 'open') openByDoc.set(c.documentId, (openByDoc.get(c.documentId) ?? 0) + 1) })
    return [...openByDoc.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
  })()
  const startCrm = () => navigate(`/projects/${projectId}/clinical-writing/crm${crmDocId ? `?doc=${encodeURIComponent(crmDocId)}` : ''}`)

  const openInDocument = (c: ProjectComment) =>
    navigate(`/projects/${projectId}/clinical-writing/documents/${c.documentId}/review?panel=comments`)

  // CSV of the comments currently shown (respects the filters). CSV content is machine-oriented;
  // the column headers stay as the stable English keys so downstream consumers (Excel templates,
  // compliance tooling) don't break when the UI language changes.
  const exportCsv = () => {
    const header = ['Comment ID', 'Document', 'Section', 'Severity', 'Status', 'Reviewer', 'Comment', 'Created', 'Resolved by', 'Resolved at', 'Decision', 'Resolution note']
    const rows = filtered.map(c => {
      const r = parseResolutionNote(c.resolutionNote)
      const sevKey = SEVERITY_META_KEY[c.severity]?.labelKey
      return [
        c.id, c.documentTitle, c.sectionRef, sevKey ? t(`page.comments_dashboard.${sevKey}`) : c.severity, c.status,
        c.reviewerName, c.text, c.createdAt, resolverNameOf(c) ?? c.resolvedBy ?? '', c.resolvedAt ?? '',
        r.decision ?? '', r.text,
      ]
    })
    const csv = [header, ...rows].map(r => r.map(csvCell).join(',')).join('\r\n')
    const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }))
    const a = window.document.createElement('a')
    a.href = url
    a.download = `comments-${project?.shortTitle ?? projectId}-${new Date().toISOString().slice(0, 10)}.csv`
    window.document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const projectLabel = project?.shortTitle ?? t('page.comments_dashboard.project_fallback')

  return (
    <div className="flex h-full flex-col" data-screen="comments-dashboard">

      {/* Page header */}
      <div className="flex flex-none flex-col gap-2.5 border-b border-slate-200 bg-white px-8 py-5">
        {/* Breadcrumb moved to TopNav (Projects / Project / Clinical Writing / Comments). */}
        <div className="flex items-end justify-between gap-6">
          <div className="flex flex-col gap-1.5">
            <h1 className="text-2xl font-bold tracking-tight">{t('page.comments_dashboard.title')}</h1>
            <p className="text-sm text-slate-500">
              {isLoading
                ? t('page.comments_dashboard.subtitle_loading', { project: projectLabel })
                : t('page.comments_dashboard.subtitle_counts', { project: projectLabel, open: openCount, resolved: resolvedCount })}
            </p>
          </div>
          <div className="flex flex-none items-center gap-2.5">
            <button
              type="button"
              onClick={exportCsv}
              disabled={isLoading || filtered.length === 0}
              title={t('page.comments_dashboard.export_tooltip')}
              className="rounded-md border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-900 hover:bg-slate-50 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
              data-action="export-comments"
            >
              {t('page.comments_dashboard.export_comments')}
            </button>
            <button
              type="button"
              onClick={startCrm}
              className="rounded-md bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 transition-colors"
            >
              {t('page.comments_dashboard.start_crm')}
            </button>
          </div>
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex flex-none flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-8 py-3">
        {FILTER_CHIP_KEYS.map(chip => {
          const active = filter === chip.key
          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => setFilter(chip.key)}
              className="whitespace-nowrap rounded-full px-3 py-1.5 text-xs font-semibold transition-colors"
              style={active ? {
                border: '1px solid #2563EB', backgroundColor: '#EFF6FF', color: '#1D4ED8',
              } : {
                border: '1px solid #E2E8F0', backgroundColor: '#FFFFFF', color: '#475569',
              }}
            >
              {t(`page.comments_dashboard.${chip.labelKey}`)}
            </button>
          )
        })}
        <span className="h-5 w-px" style={{ backgroundColor: '#E2E8F0' }} />
        <FilterSelect label={t('page.comments_dashboard.filter_by_document')} value={docFilter} onChange={setDocFilter}
          options={[{ value: 'all', label: t('page.comments_dashboard.all_documents') }, ...docOptions]} />
        <FilterSelect label={t('page.comments_dashboard.filter_by_reviewer')} value={reviewerFilter} onChange={setReviewer}
          options={[{ value: 'all', label: t('page.comments_dashboard.all_reviewers') }, ...reviewerOptions.map(r => ({ value: r, label: r }))]} />
        <FilterSelect label={t('page.comments_dashboard.filter_by_section')} value={sectionFilter} onChange={setSection}
          options={[{ value: 'all', label: t('page.comments_dashboard.all_sections') }, ...sectionOptions.map(s => ({ value: s, label: s }))]} />
        <span className="h-5 w-px" style={{ backgroundColor: '#E2E8F0' }} />
        <FilterSelect label={t('page.comments_dashboard.sort_comments')} value={sort} onChange={v => setSort(v as SortKey)}
          options={[
            { value: 'newest',   label: t('page.comments_dashboard.sort_newest') },
            { value: 'oldest',   label: t('page.comments_dashboard.sort_oldest') },
            { value: 'severity', label: t('page.comments_dashboard.sort_severity') },
          ]} />
        {filtersDirty && (
          <button type="button" onClick={resetFilters} className="text-xs font-semibold text-blue-600 hover:text-blue-700">
            {t('page.comments_dashboard.reset_filters')}
          </button>
        )}
      </div>

      {/* Main content row */}
      <div className="flex flex-1 items-start gap-6 overflow-auto px-8 py-6">

        {/* Left — cards */}
        <div className="min-w-0 flex-1">
          {someFailed && (
            <p className="mb-3 rounded-md border border-warning-200 bg-warning-50 px-3 py-2 text-xs text-warning-900" role="alert">
              {t('page.comments_dashboard.some_failed')}
            </p>
          )}
          {isLoading && (
            <p className="p-8 text-center font-mono text-xs text-slate-400">{t('page.comments_dashboard.loading_comments')}</p>
          )}
          {!isLoading && totalCount === 0 && (
            <div className="rounded-lg border border-dashed border-slate-300 bg-white px-8 py-12 text-center" data-empty-comments>
              <p className="text-sm font-semibold text-slate-900">{t('page.comments_dashboard.empty_project_title')}</p>
              <p className="mt-1 text-xs text-slate-500">{t('page.comments_dashboard.empty_project_hint')}</p>
            </div>
          )}
          {!isLoading && totalCount > 0 && filtered.length === 0 && (
            <div className="rounded-lg border border-dashed border-slate-300 bg-white px-8 py-12 text-center">
              <p className="text-sm font-semibold text-slate-900">{t('page.comments_dashboard.empty_filtered_title')}</p>
              <button
                onClick={resetFilters}
                className="mt-2 text-xs font-semibold text-blue-600 hover:text-blue-700"
              >
                {t('page.comments_dashboard.reset_filters')}
              </button>
            </div>
          )}
          {!isLoading && filtered.map(c => (
            <CommentCard
              key={c.id}
              comment={c}
              raci={(teamById.get(c.reviewerId)?.raci as 'R' | 'A' | 'C' | 'I' | undefined) ?? null}
              resolverName={resolverNameOf(c)}
              resolvingId={resolvingId}
              onResolveClick={id => { resolveMut.reset(); setResolvingId(id) }}
              onResolveCancel={() => setResolvingId(null)}
              onResolveConfirm={(comment, type, note) => resolveMut.mutate({ comment, type, note })}
              onOpen={openInDocument}
              isPending={resolveMut.isPending}
              resolveError={resolveError}
            />
          ))}
        </div>

        {/* Right — summary panels */}
        <div className="flex w-[280px] flex-none flex-col gap-3">

          {/* Review progress */}
          <div className="flex flex-col gap-2.5 rounded-lg border border-slate-200 bg-white p-4">
            <p className="text-[13px] font-bold">{t('page.comments_dashboard.review_progress')}</p>
            <div className="mt-0.5 flex items-baseline justify-between">
              <p className="text-xs text-slate-900">{t('page.comments_dashboard.resolved_count_of_total', { resolved: resolvedCount, total: totalCount })}</p>
              <p className="text-xs font-bold" style={{ color: '#2563EB' }}>{resolutionPct}%</p>
            </div>
            <div className="h-1.5 overflow-hidden rounded-[3px]" style={{ backgroundColor: '#E2E8F0' }}>
              <div className="h-full transition-all" style={{ width: `${resolutionPct}%`, backgroundColor: '#2563EB' }} />
            </div>
            {byReviewer.length > 0 && (
              <div className="border-t pt-1" style={{ borderColor: '#F1F5F9' }}>
                {byReviewer.map(r => (
                  <div key={r.name} className="flex items-center gap-2 py-1.5">
                    <Avatar name={r.name} size={20} />
                    <p className="min-w-0 flex-1 truncate text-xs">{r.name}</p>
                    <p className="whitespace-nowrap text-[11px]" style={{ color: r.open ? '#B45309' : '#15803D' }}>
                      {r.open ? t('page.comments_dashboard.reviewer_open_count', { count: r.open }) : t('page.comments_dashboard.all_resolved_check')}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* By severity + By reviewer */}
          <div className="flex flex-col gap-2.5 rounded-lg border border-slate-200 bg-white p-4">
            <p className="text-[13px] font-bold">{t('page.comments_dashboard.by_severity')} <span className="font-normal text-slate-400">{t('page.comments_dashboard.by_severity_sub')}</span></p>
            {(['major', 'minor', 'query'] as const).map(sev => (
              <div key={sev} className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: SEVERITY_META_KEY[sev].dotColour }} />
                <p className="text-xs text-slate-500">{t(`page.comments_dashboard.${SEVERITY_META_KEY[sev].labelKey}`)}</p>
                <div className="flex-1" />
                <p className="text-[13px] font-bold">{openBySeverity[sev]}</p>
              </div>
            ))}
            <div className="flex items-center gap-2">
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: '#15803D' }} />
              <p className="text-xs text-slate-500">{t('page.comments_dashboard.resolved_bar')}</p>
              <div className="flex-1" />
              <p className="text-[13px] font-bold">{resolvedCount}</p>
            </div>
            <div className="h-px" style={{ backgroundColor: '#E2E8F0' }} />
            <p className="text-[13px] font-bold">{t('page.comments_dashboard.by_reviewer')}</p>
            {byReviewer.length === 0 && <p className="text-xs text-slate-400">{t('page.comments_dashboard.no_comments_yet')}</p>}
            {byReviewer.map(r => (
              <div key={r.name} className="flex items-center justify-between text-xs text-slate-500">
                <span className="min-w-0 truncate">{r.name}</span>
                <span className="font-bold" style={{ color: '#1E293B' }}>{r.count}</span>
              </div>
            ))}
          </div>

          {/* Ready for CRM? */}
          <div
            className="flex flex-col gap-2 rounded-lg bg-white p-4"
            style={{ border: '2px solid #2563EB' }}
          >
            <p className="text-[13px] font-bold">{t('page.comments_dashboard.ready_for_crm')}</p>
            <p className="text-xs leading-relaxed text-slate-500">
              {totalCount === 0
                ? t('page.comments_dashboard.ready_for_crm_none')
                : t('page.comments_dashboard.ready_for_crm_body', { open: openCount, total: totalCount })}
            </p>
            <button
              type="button"
              onClick={startCrm}
              className="mt-0.5 w-full rounded-md bg-blue-600 py-2.5 text-[13px] font-semibold text-white hover:bg-blue-700 transition-colors"
            >
              {t('page.comments_dashboard.start_crm')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
