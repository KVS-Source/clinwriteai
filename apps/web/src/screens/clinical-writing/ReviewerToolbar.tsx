import { useTranslation } from 'react-i18next'
import { useDocumentStore } from '../../store'

interface Props {
  // Left out for someone who may not comment: the Add comment button is then hidden.
  onAddComment?: () => void
  onFlagSection?: () => void
  // The Checklist button is left out once this is known to be false.
  canViewChecklist?: boolean
  // The signed-in reviewer's role, shown on the right. (RACI is per activity,
  // so it isn't a single letter for the whole document.)
  roleLabel?: string
  /** On the Approver View the label reads "Approving as", not "Reviewing as". */
  approving?: boolean
  // Shown as a count on the Comments button.
  openCommentCount?: number
}

function CommentIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
      <rect x="1.4" y="2" width="11.2" height="8" rx="2"/>
      <polygon points="4.2,10 4.2,12.6 7,10" fill="currentColor"/>
    </svg>
  )
}

function FlagIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.2">
      <rect x="2.6" y="1.6" width="1.3" height="10.8" rx="0.65" fill="currentColor"/>
      <path d="M4.4 2.4h7l-1.6 2.6 1.6 2.6h-7z"/>
    </svg>
  )
}

function ChecklistIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
      <rect x="1.2" y="1.8" width="3.6" height="3.6" rx="0.9"/>
      <rect x="1.2" y="8.2" width="3.6" height="3.6" rx="0.9"/>
      <line x1="6.2" y1="3.5" x2="12.8" y2="3.5"/>
      <line x1="6.2" y1="9.9" x2="12.8" y2="9.9"/>
    </svg>
  )
}

function AuditIcon() {
  // Shield + check — same audit-trail icon as the Editor toolbar.
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 1.2 L12 3 V7.2 C12 10 10 11.8 7 12.8 C4 11.8 2 10 2 7.2 V3 Z" />
      <polyline points="4.8,7 6.4,8.6 9.2,5.6" />
    </svg>
  )
}

function IconButton({
  onClick, active, title, children,
}: {
  onClick?: () => void
  active?:  boolean
  title:    string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      data-panel-trigger
      onClick={onClick}
      title={title}
      className="flex h-7 w-7 flex-none items-center justify-center rounded-md border transition-colors hover:bg-slate-100"
      style={{
        borderColor:     active ? '#BFDBFE' : '#E2E8F0',
        backgroundColor: active ? '#EFF6FF' : '#FFFFFF',
        color:           active ? '#1D4ED8' : '#475569',
      }}
    >
      {children}
    </button>
  )
}

function Divider() {
  return <span className="h-[18px] w-px flex-none" style={{ backgroundColor: '#E2E8F0' }} />
}

export function ReviewerToolbar({ onAddComment, onFlagSection, canViewChecklist, roleLabel, approving, openCommentCount }: Props) {
  const { t } = useTranslation()
  const activePanel    = useDocumentStore(s => s.activePanel)
  const setActivePanel = useDocumentStore(s => s.setActivePanel)

  const toggle = (mode: 'comments' | 'checklist' | 'audit') =>
    setActivePanel(activePanel === mode ? null : mode)

  return (
    <div
      className="flex h-10 flex-none items-center gap-2 border-b border-slate-200 px-5"
      style={{ backgroundColor: '#F8FAFC' }}
    >

      {/* Add comment — blue accent */}
      {onAddComment && (
      <button
        type="button"
        onClick={onAddComment}
        data-panel-trigger
        title={t('page.reviewer_toolbar.add_comment_tooltip')}
        data-action="toolbar-add-comment"
        className="flex h-7 flex-none items-center gap-1.5 rounded-md px-2.5 text-xs font-bold text-white transition-colors hover:bg-blue-700"
        style={{ backgroundColor: '#2563EB' }}
      >
        <CommentIcon />
        {t('page.reviewer_toolbar.add_comment_label')}
        <span
          className="rounded-[3px] px-1 py-0.5 font-mono text-[9px] font-medium"
          style={{ backgroundColor: 'rgba(255,255,255,0.22)', color: '#FFFFFF' }}
        >
          ⌘K
        </span>
      </button>
      )}

      {/* Flag section — outline (hidden when left out, like Add comment) */}
      {onFlagSection && (
      <button
        type="button"
        onClick={onFlagSection}
        title={t('page.reviewer_toolbar.flag_section_tooltip')}
        data-action="toolbar-flag-section"
        className="flex h-7 flex-none items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2.5 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-100"
      >
        <FlagIcon />
        {t('page.reviewer_toolbar.flag_section_label')}
      </button>
      )}

      {(onAddComment || onFlagSection) && <Divider />}

      {/* Comments panel — closed until asked for */}
      <button
        type="button"
        onClick={() => toggle('comments')}
        title={t('page.reviewer_toolbar.comments_tooltip')}
        aria-label={openCommentCount ? t('page.reviewer_toolbar.comments_aria_count', { count: openCommentCount }) : t('page.reviewer_toolbar.comments_aria')}
        aria-pressed={activePanel === 'comments'}
        data-open-comments
        data-panel-trigger
        className="flex h-7 flex-none items-center gap-1.5 rounded-md border px-2 text-xs font-semibold transition-colors hover:bg-slate-100"
        style={{
          borderColor:     activePanel === 'comments' ? '#BFDBFE' : '#E2E8F0',
          backgroundColor: activePanel === 'comments' ? '#EFF6FF' : '#FFFFFF',
          color:           activePanel === 'comments' ? '#1D4ED8' : '#475569',
        }}
      >
        <CommentIcon />
        {t('page.reviewer_toolbar.comments_label')}
        {/* Always shown, 0 included. */}
        <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-bold text-slate-700" data-comment-count>{openCommentCount ?? 0}</span>
      </button>

      {/* Checklist (view-only) */}
      {canViewChecklist !== false && (
        <span data-action="toolbar-checklist" className="contents">
          <IconButton
            title={t('page.reviewer_toolbar.view_checklist_tooltip')}
            active={activePanel === 'checklist'}
            onClick={() => toggle('checklist')}
          >
            <ChecklistIcon />
          </IconButton>
        </span>
      )}

      {/* Audit trail */}
      <IconButton
        title={t('page.reviewer_toolbar.audit_trail_tooltip')}
        active={activePanel === 'audit'}
        onClick={() => toggle('audit')}
      >
        <AuditIcon />
      </IconButton>

      {/* Spacer */}
      <div className="flex-1" />

      {/* Role label — right */}
      {roleLabel && (
        <span className="whitespace-nowrap font-mono text-[10px] font-medium tracking-wider text-slate-500">
          {t(approving ? 'page.reviewer_toolbar.approving_as' : 'page.reviewer_toolbar.reviewing_as', { role: roleLabel })}
        </span>
      )}
    </div>
  )
}
