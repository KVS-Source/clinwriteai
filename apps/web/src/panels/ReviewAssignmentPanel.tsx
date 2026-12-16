import { isPastDate, localToday } from '../utils/formatDate'
import { useEffect, useMemo, useRef, useState } from 'react'

// How long the "your part is submitted" notice stays before the panel closes itself.
const PART_SUBMITTED_CLOSE_MS = 2500
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RACI_META, STATUS_META, type Document, type DocumentStatus, type RACIRole, type TeamMember } from '@platform/types'
import { fromSQLEnum } from '../utils/enumConvert'
import { documentsApi, projectsApi } from '../api'
import { ApiError } from '../api/client'
import { useDocumentStore } from '../store'
import { SigningPasswordInput, RevealPasswordButton } from '../components/ui/SigningPasswordInput'
import { lifecycleStageLabel, lifecycleStageOf } from '../utils/documentLabels'
import { normalizeChecklistStage } from '../utils/checklistStage'

// Plain-language reason for a failed submit — never the server's internal wording
// (e.g. "Invalid document transition: crm_in_progress → in_review").
function submitErrorMessage(err: unknown, currentStatus: string, t: TFunction): string {
  if (!(err instanceof ApiError)) return t('page.review_assignment_panel.err_network')
  // Checklist gate (Phase 2) — the API returns 409 with error='checklist_blocked'
  // and a `blocking` list. Enumerate the blockers so the writer knows what to tick.
  if (err.status === 403 && (err.body as { error?: string } | null)?.error === 'submit_forbidden') {
    return t('page.review_assignment_panel.err_submit_forbidden')
  }
  // Submitting signs the document as Author: the signing refusals say what to do.
  const signError = (err.body as { error?: string; message?: string } | null)
  if (signError?.error === 'wrong_password') return t('page.e_signature.err_wrong_password')
  if (signError?.error === 'no_password_on_file') return t('page.e_signature.err_no_password')
  if (signError?.error === 'switch_role_to_sign' || signError?.error === 'password_required') return signError.message ?? t('page.review_assignment_panel.err_network')
  if (err.status === 409) {
    const body = err.body as { error?: string; blocking?: Array<{ text: string; framework: string }>; blockingCount?: number } | null
    // Comments still open: the author resolves every one before submitting.
    if (body?.error === 'comments_unresolved') {
      return t('page.review_assignment_panel.err_open_comments', { total: (body as { unresolvedCount?: number }).unresolvedCount ?? '' })
    }
    if (body?.error === 'checklist_blocked' && Array.isArray(body.blocking)) {
      const bullets = body.blocking.slice(0, 4).map(b => `• ${b.text} (${b.framework})`).join('\n')
      const totalCount = body.blockingCount ?? body.blocking.length
      const extra = totalCount > 4 ? '\n' + t('page.review_assignment_panel.err_checklist_more', { count: totalCount - 4 }) : ''
      return t('page.review_assignment_panel.err_checklist_blocked', { count: totalCount, bullets }) + extra
    }
  }
  switch (err.status) {
    case 400: return t('page.review_assignment_panel.err_400')
    case 401: return t('page.review_assignment_panel.err_401')
    case 403: return t('page.review_assignment_panel.err_403')
    case 404: return t('page.review_assignment_panel.err_404')
    case 409:
    case 422: return t('page.review_assignment_panel.err_409', { status: currentStatus })
    default:  return t('page.review_assignment_panel.err_default')
  }
}

interface Props {
  documentId: string
  projectId:  string
  onClose:    () => void
}

const RACI_DESCRIPTION_KEYS: Record<RACIRole, string> = {
  R: 'page.review_assignment_panel.raci_r',
  A: 'page.review_assignment_panel.raci_a',
  C: 'page.review_assignment_panel.raci_c',
  I: 'page.review_assignment_panel.raci_i',
}

const AVATAR_COLOURS: Record<string, { bg: string; fg: string }> = {
  MW: { bg: '#DBEAFE', fg: '#1D4ED8' },
  SC: { bg: '#F0FDF4', fg: '#15803D' },
  JO: { bg: '#F5F3FF', fg: '#7C3AED' },
  EV: { bg: '#FEF3C7', fg: '#D97706' },
  PN: { bg: '#FEE2E2', fg: '#DC2626' },
  AH: { bg: '#E0F2FE', fg: '#0369A1' },
  RT: { bg: '#FCE7F3', fg: '#9D174D' },
  LP: { bg: '#F3F4F6', fg: '#374151' },
}

// --- Sub-components ---

function RACIBadge({ role }: { role: RACIRole }) {
  const m = RACI_META[role]
  return (
    <span
      className="flex-none rounded font-mono text-[9px] font-bold"
      style={{
        backgroundColor: m.bg,
        color:           m.fg,
        border:          m.border ? `1px solid ${m.border}` : undefined,
        padding:         '2px 6px',
      }}
    >
      {role}
    </span>
  )
}

function Avatar({ initials, size = 20 }: { initials: string; size?: number }) {
  const c = AVATAR_COLOURS[initials] ?? AVATAR_COLOURS.MW
  return (
    <div
      className="flex flex-none items-center justify-center rounded-full font-mono font-bold"
      style={{
        width:  size,
        height: size,
        backgroundColor: c.bg,
        color: c.fg,
        fontSize: size >= 20 ? 10 : 9,
      }}
    >
      {initials}
    </div>
  )
}

function ArrowRight() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" className="flex-none">
      <rect x="1" y="5.3" width="7" height="1.4" rx="0.7" fill="#94A3B8"/>
      <polygon points="7.4,3.2 11,6 7.4,8.8" fill="#94A3B8"/>
    </svg>
  )
}

function ReviewerRow({
  member,
  canRemove,
  onRemove,
}: {
  member:   TeamMember
  canRemove: boolean
  onRemove: () => void
}) {
  const { t } = useTranslation()
  return (
    // Two lines so the person's name is never squeezed by the role text in a narrow panel:
    // who (avatar + name) on top, their role and what it means underneath.
    <div className="flex items-start gap-2.5 border-b px-4 py-2.5 transition-colors hover:bg-slate-50" style={{ borderColor: '#F1F5F9' }}>
      <span className="mt-0.5"><RACIBadge role={member.raci} /></span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <Avatar initials={member.initials} />
          <p className="min-w-0 truncate text-[13px] font-semibold text-slate-900">{member.name}</p>
        </div>
        <p className="text-[11px] leading-snug text-slate-500">
          <span className="font-semibold text-slate-600">{member.role}</span> · {t(RACI_DESCRIPTION_KEYS[member.raci])}
        </p>
      </div>
      {canRemove ? (
        <button
          type="button"
          onClick={onRemove}
          aria-label={t('page.review_assignment_panel.remove_member_aria', { name: member.name })}
          title={t('page.review_assignment_panel.remove_reviewer_title')}
          className="mt-0.5 flex h-[22px] w-[22px] flex-none items-center justify-center rounded text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600"
        >
          ✕
        </button>
      ) : (
        <div className="w-[22px] flex-none" aria-hidden="true" />
      )}
    </div>
  )
}

// --- Main panel ---

export function ReviewAssignmentPanel({ documentId, projectId, onClose }: Props) {
  const { t } = useTranslation()
  const qc          = useQueryClient()
  const setActiveDocument = useDocumentStore(s => s.setActiveDocument)

  const { data: document } = useQuery({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId),
    enabled:  !!documentId,
  })
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId),
    enabled:  !!projectId,
  })

  // Open comments (approvals don't count) must be resolved by the Author before submitting.
  // Same query key as the Comments panel, so this is a cache read.
  const { data: commentList = [] } = useQuery({
    queryKey: ['comments', documentId],
    queryFn:  () => documentsApi.getComments(documentId),
    enabled:  !!documentId,
    retry:    false,
  })
  const openCommentCount = commentList.filter(c => c.status === 'open' && c.verdict !== 'approve').length

  // The authoring checklist (start-up, during study, reporting): a reminder to finish it before submitting. It never
  // blocks Submit. CRM and sign-off items are not the Author's to finish now. Same query key as the Checklist panel.
  const { data: checklist = [] } = useQuery({
    queryKey: ['checklist', documentId],
    queryFn:  () => documentsApi.getChecklist(documentId),
    enabled:  !!documentId,
    retry:    false,
  })
  // The Authoring group: the items the Author is to finish before submitting (items with no stage count too).
  const authoringPending = checklist.filter(i =>
    i.status === 'pending' && (!i.stage || normalizeChecklistStage(i.stage) === 'authoring')).length
  const setActivePanel = useDocumentStore(s => s.setActivePanel)

  const [reviewType, setReviewType] = useState<'parallel' | 'sequential'>('parallel')
  const [dueDate,    setDueDate]    = useState('')
  const [dateError,  setDateError]  = useState<string | null>(null)
  const [reviewers,  setReviewers]  = useState<TeamMember[]>([])
  const [showPreview, setShowPreview] = useState(false)
  // Submitting signs the document as Author (Authored), so the Author confirms with their login password.
  const [password,    setPassword]    = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [adding,      setAdding]      = useState(false)
  // Set when this author's part is in but other authors (R) still have to submit theirs.
  const [waitingFor,  setWaitingFor]  = useState<string[] | null>(null)

  // Once the Author has submitted and signed, the panel closes by itself (after a moment, so the "your part is
  // submitted" notice can be read). The editor header then reads "You submitted for review ✓", and its tooltip
  // names who is still to submit.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  useEffect(() => {
    if (!waitingFor) return
    const timer = window.setTimeout(() => onCloseRef.current(), PART_SUBMITTED_CLOSE_MS)
    return () => window.clearTimeout(timer)
  }, [waitingFor])

  // Seed reviewers from project.team on first load
  useEffect(() => {
    if (project?.team && reviewers.length === 0) {
      setReviewers(project.team)
    }
  }, [project, reviewers.length])

  const owner = useMemo(() => reviewers.find(r => r.raci === 'R'), [reviewers])
  const nonOwnerReviewers = useMemo(() => reviewers.filter(r => r.raci !== 'R'), [reviewers])

  const submitMut = useMutation({
    mutationFn: () => documentsApi.submitForReview(documentId, {
      reviewType,
      reviewers:  nonOwnerReviewers.map(r => ({ userId: r.userId, raci: r.raci })),
      dueDate,
      password,
      localTime:  new Date().toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
      deviceInfo: navigator.userAgent.slice(0, 200),
    }),
    onSuccess: (updated) => {
      if (updated && 'partSubmitted' in updated && updated.partSubmitted) {
        // The document stays in authoring until every author has submitted.
        setWaitingFor(updated.pendingAuthors.map(a => a.name))
        qc.invalidateQueries({ queryKey: ['document',  documentId] })
        qc.invalidateQueries({ queryKey: ['document-raci', documentId] })
        qc.invalidateQueries({ queryKey: ['signatures', 'chains', documentId] })   // the E-Signature page's list
        return
      }
      // The server may answer with the raw row (snake_case status, no sections), so apply the new
      // status onto the document the screen already has — the editor flips to "In Review" at once,
      // and the refetch below then confirms it.
      const newStatus = fromSQLEnum(String((updated as { status?: string } | null)?.status ?? 'in-review')) as DocumentStatus
      qc.setQueryData<Document>(['document', documentId], old => (old ? { ...old, status: newStatus } : old))
      if (document) setActiveDocument({ ...document, status: newStatus })
      qc.invalidateQueries({ queryKey: ['document',  documentId] })
      qc.invalidateQueries({ queryKey: ['documents', projectId] })
      qc.invalidateQueries({ queryKey: ['signatures', 'chains', documentId] })     // the E-Signature page's list
      onClose()
    },
  })

  const handleSubmit = () => {
    if (!dueDate) {
      setDateError(t('page.review_assignment_panel.err_due_date_required'))
      return
    }
    if (isPastDate(dueDate)) {
      setDateError(t('component.deadlines.past'))
      return
    }
    setDateError(null)
    submitMut.mutate()
  }

  const removeReviewer = (userId: string) => {
    setReviewers(prev => prev.filter(r => r.userId !== userId))
  }

  // Project team members who aren't on the list right now (removed earlier, or never seeded).
  const availableToAdd = useMemo(
    () => (project?.team ?? []).filter(m => !reviewers.some(r => r.userId === m.userId)),
    [project, reviewers],
  )
  const addReviewer = (member: TeamMember) => {
    setReviewers(prev => (prev.some(r => r.userId === member.userId) ? prev : [...prev, member]))
    setAdding(false)
  }

  if (!document) {
    return <div className="p-4 text-sm text-slate-500">{t('page.review_assignment_panel.loading_document')}</div>
  }

  // The document's real current status (the "from" side of the transition).
  const statusMeta = STATUS_META[document.status] ?? { bg: '#EFF6FF', fg: '#2563EB', label: document.status }

  // Notification preview: due date formatted DD MMM YYYY
  const dueDateLabel = dueDate
    ? new Date(dueDate).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
    : t('page.review_assignment_panel.due_not_set')

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">

      {/* One scroll area for everything above the footer, so no section is ever squeezed
          out of view at 100% zoom; the footer below always stays on screen. */}
      <div className="min-h-0 flex-1 overflow-y-auto">

      {/* ===== Document summary card ===== */}
      <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-3" style={{ backgroundColor: '#F8FAFC' }}>
        <p className="text-[14px] font-bold leading-snug">{document.title}</p>
        <p className="text-xs text-slate-500">
          {document.type.toUpperCase()} · v{String(document.version).replace(/^v/i, '')} · {lifecycleStageLabel(lifecycleStageOf(document))}
        </p>
        <div className="flex items-center gap-2">
          <span
            className="rounded-full px-2.5 py-1 text-xs font-semibold"
            style={{ backgroundColor: statusMeta.bg, color: statusMeta.fg }}
          >
            {statusMeta.label}
          </span>
          <ArrowRight />
          <span
            className="rounded-full px-2.5 py-1 text-xs font-semibold"
            style={{ backgroundColor: '#FFFBEB', color: '#B45309' }}
          >
            {t('page.review_assignment_panel.status_in_review')}
          </span>
        </div>
        <div className="flex items-center gap-2.5">
          <label htmlFor="review-due" className="flex-none text-xs text-slate-500">
            {t('page.review_assignment_panel.review_due_label')} <span className="text-red-600" aria-hidden="true">*</span>
          </label>
          <input
            id="review-due"
            type="date"
            required
            aria-required="true"
            value={dueDate}
            min={localToday()}
            onChange={e => { setDueDate(e.target.value); setDateError(isPastDate(e.target.value) ? t('component.deadlines.past') : null) }}
            className="min-w-0 flex-1 rounded-md border px-2.5 py-1.5 text-[13px] outline-none focus:border-blue-600 focus:shadow-focus"
            style={{ borderColor: dateError ? '#DC2626' : '#E2E8F0' }}
          />
        </div>
        {dateError && (
          <p className="text-[11px] font-semibold" style={{ color: '#DC2626' }}>{dateError}</p>
        )}
      </div>

      {/* ===== Review type selector ===== */}
      <div className="flex flex-col gap-2 border-b border-slate-200 px-4 py-3">
        <p className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">{t('page.review_assignment_panel.review_type_label')}</p>
        <div className="flex flex-wrap gap-2">
          <ReviewTypeCard
            active={reviewType === 'parallel'}
            title={t('page.review_assignment_panel.parallel_title')}
            subtitle={t('page.review_assignment_panel.parallel_subtitle')}
            onClick={() => setReviewType('parallel')}
          />
          <ReviewTypeCard
            active={reviewType === 'sequential'}
            title={t('page.review_assignment_panel.sequential_title')}
            subtitle={t('page.review_assignment_panel.sequential_subtitle')}
            onClick={() => setReviewType('sequential')}
          />
        </div>
        {reviewType === 'sequential' && (
          <p className="text-[11px] leading-snug text-amber-700" data-sequential-note>{t('page.review_assignment_panel.sequential_not_enforced')}</p>
        )}
      </div>

      {/* ===== Reviewers list ===== */}
      <div>
        <div className="flex items-baseline justify-between px-4 pt-3 pb-1.5">
          <p className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">{t('page.review_assignment_panel.assign_reviewers')}</p>
          <p className="text-[11px] text-slate-500">{t('page.review_assignment_panel.reviewer_count_plus_author', { count: nonOwnerReviewers.length })}</p>
        </div>
        {reviewers.map(member => (
          <ReviewerRow
            key={member.userId}
            member={member}
            canRemove={member.raci !== 'R'}
            onRemove={() => removeReviewer(member.userId)}
          />
        ))}
        <div className="m-4">
          <button
            type="button"
            onClick={() => setAdding(a => !a)}
            disabled={availableToAdd.length === 0}
            aria-expanded={adding}
            className="w-full rounded-md border border-dashed px-3 py-2 text-center text-[12px] text-slate-600 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-white"
            style={{ borderColor: '#CBD5E1', backgroundColor: '#FFFFFF' }}
            data-add-reviewer
          >
            {availableToAdd.length === 0
              ? t('page.review_assignment_panel.all_assigned')
              : adding ? t('button.cancel') : t('page.review_assignment_panel.add_reviewer_button')}
          </button>
          {adding && availableToAdd.length > 0 && (
            <ul
              className="mt-2 max-h-56 overflow-y-auto rounded-md border border-slate-200 bg-white"
              aria-label={t('page.review_assignment_panel.add_reviewer_list_aria')}
              data-add-reviewer-list
            >
              {availableToAdd.map(m => (
                <li key={m.userId}>
                  <button
                    type="button"
                    onClick={() => addReviewer(m)}
                    className="flex w-full items-start gap-2.5 border-b border-slate-100 px-3 py-2 text-left transition-colors hover:bg-slate-50"
                  >
                    <span className="mt-0.5"><RACIBadge role={m.raci} /></span>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <Avatar initials={m.initials} />
                        <span className="min-w-0 truncate text-[13px] font-semibold text-slate-900">{m.name}</span>
                      </span>
                      <span className="text-[11px] leading-snug text-slate-500">
                        <span className="font-semibold text-slate-600">{m.role}</span> · {t(RACI_DESCRIPTION_KEYS[m.raci])}
                      </span>
                    </span>
                    <span className="mt-0.5 flex-none text-[11px] font-semibold text-blue-600">{t('button.add')}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* ===== Notification preview (collapsed by default — it only repeats what's above) ===== */}
      <div className="border-t border-slate-200 px-4 py-3" style={{ backgroundColor: '#F8FAFC' }}>
        <button
          type="button"
          onClick={() => setShowPreview(v => !v)}
          aria-expanded={showPreview}
          className="flex w-full items-center justify-between text-left"
        >
          <span className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">{t('page.review_assignment_panel.notification_preview_label')}</span>
          <span aria-hidden="true" className="text-[10px] text-slate-400">{showPreview ? '▾' : '▸'}</span>
        </button>
        {showPreview && (
        <div className="mt-1.5 flex flex-col gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-2.5">
          <p className="text-[12px] font-bold text-slate-900">{t('page.review_assignment_panel.preview_review_requested', { title: document.title })}</p>
          <p className="text-[11px] leading-[1.5] text-slate-500">
            {t('page.review_assignment_panel.preview_body', { author: owner?.name ?? t('page.review_assignment_panel.the_author'), due: dueDateLabel })}
          </p>
          <div className="flex items-center gap-2">
            <div className="flex items-center">
              {nonOwnerReviewers.map((r, i) => (
                <div
                  key={r.userId}
                  style={{ marginLeft: i === 0 ? 0 : -5, boxShadow: '0 0 0 2px #FFFFFF' }}
                  className="rounded-full"
                >
                  <Avatar initials={r.initials} size={18} />
                </div>
              ))}
            </div>
            <p className="text-[11px] text-slate-500">{t('page.review_assignment_panel.reviewer_count', { count: nonOwnerReviewers.length })}</p>
          </div>
        </div>
        )}
      </div>

      </div>{/* end scroll area */}

      {/* ===== Footer ===== */}
      <div className="flex flex-none flex-col gap-2 border-t border-slate-200 bg-white px-4 py-3">
        {waitingFor && (
          <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-[12px] text-green-800" role="status" data-part-submitted>
            {t('page.review_assignment_panel.part_submitted', { names: waitingFor.join(', ') })}
          </div>
        )}
        {openCommentCount > 0 && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900" role="alert" data-open-comments-block>
            {t('page.review_assignment_panel.open_comments_block', { count: openCommentCount })}
          </div>
        )}
        {authoringPending > 0 && !waitingFor && (
          <div className="flex items-start justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900" role="status" data-checklist-reminder>
            <span>{t('page.review_assignment_panel.checklist_reminder', { count: authoringPending })}</span>
            <button
              type="button"
              onClick={() => setActivePanel('checklist')}
              className="flex-none whitespace-nowrap font-semibold text-amber-900 underline hover:text-amber-950"
              data-action="open-checklist-from-submit"
            >
              {t('page.review_assignment_panel.checklist_reminder_open')}
            </button>
          </div>
        )}
        {submitMut.isError && (
          <div className="whitespace-pre-line rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" role="alert">
            {submitErrorMessage(submitMut.error, statusMeta.label, t)}
          </div>
        )}
        {!waitingFor && (
          <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2" data-submit-signs>
            <p className="text-[12px] leading-snug text-slate-700">{t('page.review_assignment_panel.sign_notice')}</p>
            <label htmlFor="submit-sign-password" className="mt-2 block text-[12px] font-medium text-slate-800">{t('page.e_signature.password_label')}</label>
            <div className="relative mt-1">
              <SigningPasswordInput
                id="submit-sign-password"
                reveal={showPassword}
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder={t('page.e_signature.password_placeholder')}
                className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-2.5 pr-10 text-[13px] text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
              <RevealPasswordButton shown={showPassword} onToggle={() => setShowPassword(v => !v)} />
            </div>
          </div>
        )}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={submitMut.isPending}
            className="flex-1 rounded-md border border-slate-200 bg-white py-2.5 text-[13px] font-semibold text-slate-900 hover:bg-slate-50 transition-colors disabled:opacity-50"
          >
            {t('page.review_assignment_panel.save_as_draft')}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitMut.isPending || !dueDate || isPastDate(dueDate) || !!waitingFor || openCommentCount > 0 || !password}
            title={!dueDate ? t('page.review_assignment_panel.pick_due_first_title') : undefined}
            className="flex-1 rounded-md bg-blue-600 py-2.5 text-[13px] font-semibold text-white hover:bg-blue-700 transition-colors disabled:cursor-not-allowed disabled:bg-slate-300 disabled:hover:bg-slate-300"
          >
            {submitMut.isPending ? t('page.review_assignment_panel.submitting') : t('page.review_assignment_panel.submit_for_review')}
          </button>
        </div>
        <p className="text-center text-[11px] italic leading-[1.5] text-slate-500">
          {!dueDate
            ? t('page.review_assignment_panel.footer_pick_due')
            : t('page.review_assignment_panel.footer_submit_hint')}
        </p>
      </div>
    </div>
  )
}

// --- Review type card ---

function ReviewTypeCard({
  active, title, subtitle, onClick,
}: {
  active: boolean; title: string; subtitle: string; onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="relative flex min-w-[140px] flex-1 flex-col gap-1 rounded-lg py-2.5 pl-3 pr-7 text-left transition-colors"
      style={{
        border:          active ? '2px solid #2563EB' : '1px solid #E2E8F0',
        backgroundColor: active ? '#EFF6FF' : '#FFFFFF',
      }}
    >
      <p className="text-[13px] font-bold" style={{ color: active ? '#1D4ED8' : '#1E293B' }}>{title}</p>
      <p className="text-[11px] leading-tight" style={{ color: active ? '#475569' : '#64748B' }}>{subtitle}</p>
      {active && (
        <div
          className="absolute right-2 top-2 flex h-[15px] w-[15px] items-center justify-center rounded-full font-mono text-[9px] font-extrabold text-white"
          style={{ backgroundColor: '#2563EB' }}
        >
          ✓
        </div>
      )}
    </button>
  )
}
