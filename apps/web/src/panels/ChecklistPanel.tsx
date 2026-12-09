import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ChecklistItem, ChecklistItemStatus } from '@platform/types'
import { documentsApi } from '../api'
import { useAuthStore } from '../store/authStore'
import { ApiError } from '../api/client'
import { CHECKLIST_STAGE_LABEL_KEYS, CHECKLIST_STAGE_ORDER, checklistStageRank, normalizeChecklistStage, type ChecklistStageKey } from '../utils/checklistStage'

interface Props {
  documentId: string
}

// --- Metadata maps (Phase 4 UI polish) ---

// The items are grouped under the same five stages as the document's own stage progress. Items stored under the old
// six names are read as the stage they map to (utils/checklistStage.ts).
const STAGE_ORDER = CHECKLIST_STAGE_ORDER
const STAGE_LABEL_KEYS = CHECKLIST_STAGE_LABEL_KEYS

// "＋ Add checklist item" and its form are retired from the document's Checklist panel at every stage (decision,
// 2026-12-03): the items come from the checklist templates. Kept behind this switch so it can be brought back.
const SHOW_ADD_ITEM = false

const RACI_LABEL_KEYS: Record<NonNullable<ChecklistItem['ownerRaci']>, string> = {
  R: 'page.checklist_panel.raci_responsible',
  A: 'page.checklist_panel.raci_accountable',
  C: 'page.checklist_panel.raci_consulted',
  I: 'page.checklist_panel.raci_informed',
  Q: 'page.checklist_panel.raci_qc_release',
}

const RACI_COLOUR: Record<NonNullable<ChecklistItem['ownerRaci']>, { bg: string; fg: string }> = {
  R: { bg: '#DBEAFE', fg: '#1D4ED8' },  // blue
  A: { bg: '#FEF3C7', fg: '#B45309' },  // amber (owning accountability)
  C: { bg: '#E0E7FF', fg: '#4338CA' },  // indigo
  I: { bg: '#F1F5F9', fg: '#475569' },  // slate
  Q: { bg: '#FEF9C3', fg: '#854D0E' },  // yellow (QC release — distinct from A amber)
}

// Legacy workflow-trigger labels. Modern autocheck strategies (content-min-words,
// references-complete, signal:*, ai-pass:*) fall through to a generic label.
const AUTO_COMPLETE_LABEL_KEYS: Record<string, string> = {
  submit_for_review: 'page.checklist_panel.auto_on_submit',
  crm_complete:      'page.checklist_panel.auto_on_crm_close',
  document_signed:   'page.checklist_panel.auto_on_signature',
}

function autoCompleteLabelFor(tag: string | null | undefined, t: TFunction): string | null {
  if (!tag) return null
  if (AUTO_COMPLETE_LABEL_KEYS[tag]) return t(AUTO_COMPLETE_LABEL_KEYS[tag])
  // Autocheck strategy tag — show a shortened form (strategy name, no args).
  const strategy = tag.split(':')[0]
  if (!strategy) return null
  return t('page.checklist_panel.auto_generic', { strategy })
}

function errorMessage(err: unknown, fallback: string, t: TFunction): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string } | null
    return body?.message ?? t('page.checklist_panel.error_with_http', { fallback, status: err.status })
  }
  return t('page.checklist_panel.error_please_try_again', { fallback })
}

// --- Icons ---

function CheckIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
      <polyline points="2,6.4 4.6,9 10,3.2" stroke="#FFFFFF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  )
}

function InProgressArc() {
  return (
    <svg width="12" height="12" viewBox="0 0 18 18">
      <circle cx="9" cy="9" r="6" fill="none" stroke="#2563EB" strokeWidth="2" strokeDasharray="28 10" transform="rotate(-90 9 9)"/>
    </svg>
  )
}

// --- State icon ---

// Same glyphs as the ICH E3 tab so both lists read as one tool.
function StatusIcon({ status }: { status: ChecklistItemStatus }) {
  if (status === 'complete') {
    return (
      <div
        className="flex h-4 w-4 flex-none items-center justify-center rounded-full"
        style={{ backgroundColor: '#16A34A' }}
      >
        <CheckIcon />
      </div>
    )
  }
  if (status === 'in-progress') {
    return (
      <div className="flex h-4 w-4 flex-none items-center justify-center">
        <InProgressArc />
      </div>
    )
  }
  if (status === 'waived') {
    return (
      <div
        className="flex h-4 w-4 flex-none items-center justify-center text-xs font-extrabold"
        style={{ color: '#D97706' }}
      >
        ⚠
      </div>
    )
  }
  // pending
  return (
    <div
      className="h-4 w-4 flex-none rounded-full"
      style={{ border: '1px solid #CBD5E1', backgroundColor: '#FFFFFF' }}
    />
  )
}

// --- Item row ---

interface ItemRowProps {
  item:          ChecklistItem
  waivingId:     string | null
  waiverText:    string
  waiverError:   string | null
  onComplete:    (id: string) => void
  onWaiveBegin:  (id: string) => void
  onWaiveText:   (text: string) => void
  onWaiveCancel: () => void
  onWaiveConfirm:() => void
  isWaiving:     boolean
  isMutating:    boolean
  showReason:    string | null
  onShowReason:  (id: string | null) => void
  // Whether the caller may change items; false hides every action.
  canEdit:       boolean
  removingId:    string | null
  removeText:    string
  removeError:   string | null
  onRemoveBegin: (id: string) => void
  onRemoveText:  (text: string) => void
  onRemoveCancel:() => void
  onRemoveConfirm:() => void
  reopeningId:   string | null
  reopenText:    string
  reopenError:   string | null
  onReopenBegin: (id: string) => void
  onReopenText:  (text: string) => void
  onReopenCancel:() => void
  onReopenConfirm:() => void
  onUntick:      (id: string) => void
}

function ItemRow(p: ItemRowProps) {
  const { t } = useTranslation()
  const { item }        = p
  const isComplete      = item.status === 'complete'
  const isWaived        = item.status === 'waived'
  const isCurrWaiving   = p.waivingId === item.id
  const isCurrRemoving  = p.removingId === item.id
  const isCurrReopening = p.reopeningId === item.id
  const isMandatory     = item.frameworkMandatory
  const secondaryColour =
    isComplete   ? '#15803D' :
    item.status === 'in-progress' ? '#2563EB' :
    isWaived     ? '#B45309' :
    '#B45309'  // pending → amber

  const secondaryText =
    isComplete
      ? (item.completedBy
          ? t('page.checklist_panel.secondary_completed_by', { name: item.completedBy })
          : t('page.checklist_panel.secondary_complete'))
    : item.status === 'in-progress' ? t('page.checklist_panel.secondary_in_progress')
    : isWaived
      ? t('page.checklist_panel.secondary_waived', {
          name: item.waivedBy ?? '—',
          suffix: item.waivedAt ? ' · ' + new Date(item.waivedAt).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '',
        })
    : t('page.checklist_panel.secondary_pending')

  const mandatorySuffix = isMandatory ? t('page.checklist_panel.mandatory_suffix') : ''

  return (
    <div className="flex items-start gap-2.5 border-b px-4 py-2.5 transition-colors hover:bg-slate-50" style={{ borderColor: '#F1F5F9' }}>
      <StatusIcon status={item.status} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-[13px] font-semibold text-slate-900">
          {item.itemNumber && <span className="mr-1.5 font-mono text-[12px] font-medium text-slate-500" data-item-number>{item.itemNumber}</span>}
          {item.text}
        </p>

        {isWaived ? (
          <div>
            <span
              className="inline-block rounded border px-1.5 py-px text-[11px] font-semibold"
              style={{ backgroundColor: '#FFFBEB', color: '#B45309', borderColor: '#D97706' }}
            >
              {item.framework}{mandatorySuffix}
            </span>
          </div>
        ) : (
          <p className="text-[11px] text-slate-500">
            {item.framework}{mandatorySuffix}
            {item.isUserAdded && t('page.checklist_panel.custom_suffix')}
          </p>
        )}

        {/* Metadata badge row — RACI owner + auto-complete trigger.
            Rendered inline when the backend has supplied the Phase 1+
            fields; silently absent on legacy items that pre-date the
            schema migration. */}
        {(item.ownerRaci || item.autoCompleteOn) && (
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {item.ownerRaci && (
              <span
                className="inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide"
                style={{ backgroundColor: RACI_COLOUR[item.ownerRaci].bg, color: RACI_COLOUR[item.ownerRaci].fg }}
                title={t('page.checklist_panel.raci_owner_tooltip', { role: t(RACI_LABEL_KEYS[item.ownerRaci]), code: item.ownerRaci })}
                data-raci={item.ownerRaci}
              >
                {item.ownerRaci}
              </span>
            )}
            {item.autoCompleteOn && (
              <span
                className="inline-flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[10px] font-medium"
                style={{ backgroundColor: '#F0F9FF', borderColor: '#BAE6FD', color: '#0369A1' }}
                title={t('page.checklist_panel.auto_complete_tooltip')}
                data-auto-complete={item.autoCompleteOn}
              >
                ⚡ {autoCompleteLabelFor(item.autoCompleteOn, t)}
              </span>
            )}
          </div>
        )}

        <p className="text-[11px]" style={{ color: secondaryColour }}>{secondaryText}</p>

        {/* Waive reason toggle */}
        {isWaived && item.waiverReason && (
          <>
            <button
              type="button"
              onClick={() => p.onShowReason(p.showReason === item.id ? null : item.id)}
              className="text-left text-[11px] font-semibold text-blue-600 hover:text-blue-700"
            >
              {p.showReason === item.id ? t('page.checklist_panel.hide_waiver_reason') : t('page.checklist_panel.view_waiver_reason')}
            </button>
            {p.showReason === item.id && (
              <p className="mt-1 rounded border px-2 py-1.5 text-[11px] text-slate-700"
                 style={{ backgroundColor: '#FFFBEB', borderColor: '#FDE68A' }}>
                {item.waiverReason}
              </p>
            )}
          </>
        )}

        {/* Actions row — only for people who can edit. Complete and waived
            items can still be removed (with a reason). */}
        {p.canEdit && !isCurrWaiving && !isCurrRemoving && !isCurrReopening && (
          <div className="mt-1 flex gap-3">
            {!isComplete && !isWaived && (
              <>
                <button
                  type="button"
                  onClick={() => p.onComplete(item.id)}
                  disabled={p.isMutating}
                  className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-50"
                >
                  {t('page.checklist_panel.action_mark_complete')}
                </button>
                <button
                  type="button"
                  onClick={() => p.onWaiveBegin(item.id)}
                  disabled={p.isMutating}
                  className="text-[11px] font-semibold hover:text-amber-700 disabled:opacity-50"
                  style={{ color: '#B45309' }}
                >
                  {t('page.checklist_panel.action_waive')}
                </button>
              </>
            )}
            {isComplete && (
              <button
                type="button"
                onClick={() => p.onUntick(item.id)}
                disabled={p.isMutating}
                data-action="reopen-item"
                className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-50"
              >
                {t('page.checklist_panel.action_mark_incomplete')}
              </button>
            )}
            {isWaived && (
              <button
                type="button"
                onClick={() => p.onReopenBegin(item.id)}
                disabled={p.isMutating}
                data-action="unwaive-item"
                className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 disabled:opacity-50"
              >
                {t('page.checklist_panel.action_unwaive')}
              </button>
            )}
            <button
              type="button"
              onClick={() => p.onRemoveBegin(item.id)}
              disabled={p.isMutating}
              data-action="remove-item"
              className="text-[11px] font-semibold text-slate-500 hover:text-red-700 disabled:opacity-50"
            >
              {t('button.remove')}
            </button>
          </div>
        )}

        {/* Inline waive form */}
        {isCurrWaiving && (
          <div className="mt-2 flex flex-col gap-1.5 rounded border p-2" style={{ borderColor: '#FDE68A', backgroundColor: '#FFFBEB' }}>
            {isMandatory && (
              <p className="text-[11px] font-semibold" style={{ color: '#B45309' }}>
                {t('page.checklist_panel.waive_mandatory_warning')}
              </p>
            )}
            <label className="block">
              <span className="text-[11px] font-semibold text-slate-700">{t('page.checklist_panel.waiver_reason_label')}</span>
              <input
                type="text"
                value={p.waiverText}
                onChange={e => p.onWaiveText(e.target.value)}
                placeholder={t('page.checklist_panel.waiver_reason_placeholder')}
                className="mt-1 h-8 w-full rounded border px-2 text-[12px] outline-none focus:border-blue-600 focus:shadow-focus"
                style={{ borderColor: '#E2E8F0' }}
                autoFocus
              />
            </label>
            {p.waiverError && (
              <p className="text-[11px] font-semibold" style={{ color: '#DC2626' }}>{p.waiverError}</p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={p.onWaiveCancel}
                className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t('button.cancel')}
              </button>
              <button
                type="button"
                onClick={p.onWaiveConfirm}
                disabled={p.isMutating}
                className="rounded px-3 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                style={{ backgroundColor: '#B45309' }}
              >
                {t('page.checklist_panel.confirm_waive')}
              </button>
            </div>
          </div>
        )}

        {/* Inline un-waive form */}
        {isCurrReopening && (
          <div className="mt-2 flex flex-col gap-1.5 rounded border p-2" style={{ borderColor: '#BFDBFE', backgroundColor: '#EFF6FF' }} data-form="unwaive-item">
            <p className="text-[11px] font-semibold" style={{ color: '#1D4ED8' }}>
              {t('page.checklist_panel.unwaive_hint')}
            </p>
            <label className="block">
              <span className="text-[11px] font-semibold text-slate-700">{t('page.checklist_panel.reason_required_label')}</span>
              <input
                type="text"
                value={p.reopenText}
                onChange={e => p.onReopenText(e.target.value)}
                placeholder={t('page.checklist_panel.unwaive_reason_placeholder')}
                className="mt-1 h-8 w-full rounded border px-2 text-[12px] outline-none focus:border-blue-600 focus:shadow-focus"
                style={{ borderColor: '#E2E8F0' }}
                autoFocus
              />
            </label>
            {p.reopenError && (
              <p className="text-[11px] font-semibold" style={{ color: '#DC2626' }}>{p.reopenError}</p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={p.onReopenCancel}
                className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t('button.cancel')}
              </button>
              <button
                type="button"
                onClick={p.onReopenConfirm}
                disabled={p.isMutating}
                className="rounded bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {t('page.checklist_panel.confirm_unwaive')}
              </button>
            </div>
          </div>
        )}

        {/* Inline remove form */}
        {isCurrRemoving && (
          <div className="mt-2 flex flex-col gap-1.5 rounded border p-2" style={{ borderColor: '#FECACA', backgroundColor: '#FEF2F2' }} data-form="remove-item">
            <p className="text-[11px] font-semibold" style={{ color: '#B91C1C' }}>
              {isMandatory
                ? t('page.checklist_panel.remove_mandatory_warning', { framework: item.framework })
                : t('page.checklist_panel.remove_hint')}
            </p>
            <label className="block">
              <span className="text-[11px] font-semibold text-slate-700">{t('page.checklist_panel.removal_reason_label')}</span>
              <input
                type="text"
                value={p.removeText}
                onChange={e => p.onRemoveText(e.target.value)}
                placeholder={t('page.checklist_panel.removal_reason_placeholder')}
                className="mt-1 h-8 w-full rounded border px-2 text-[12px] outline-none focus:border-blue-600 focus:shadow-focus"
                style={{ borderColor: '#E2E8F0' }}
                autoFocus
              />
            </label>
            {p.removeError && (
              <p className="text-[11px] font-semibold" style={{ color: '#DC2626' }}>{p.removeError}</p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={p.onRemoveCancel}
                className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t('button.cancel')}
              </button>
              <button
                type="button"
                onClick={p.onRemoveConfirm}
                disabled={p.isMutating}
                className="rounded px-3 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                style={{ backgroundColor: '#B91C1C' }}
              >
                {t('page.checklist_panel.confirm_remove')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// --- Newer template (CW-028, FR-A-001c / AC-A-014) ---
//
// The document keeps the checklist it was created with. When a newer approved
// template applies, everyone who can see the checklist sees this notice; the
// Author can review exactly what changes and adopt it. Nothing changes until
// they do, and adopting is recorded in the audit trail.

function TemplateUpdateBanner({ documentId }: { documentId: string }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { data } = useQuery({
    queryKey: ['checklist-template-update', documentId],
    queryFn:  () => documentsApi.getChecklistTemplateUpdate(documentId),
    enabled:  !!documentId,
  })
  const adopt = useMutation({
    mutationFn: (templateId: string) => documentsApi.adoptChecklistTemplate(documentId, templateId),
    onMutate:   () => setError(null),
    onSuccess:  () => {
      setConfirming(false); setOpen(false)
      void qc.invalidateQueries({ queryKey: ['checklist', documentId] })
      void qc.invalidateQueries({ queryKey: ['checklist-template-update', documentId] })
      void qc.invalidateQueries({ queryKey: ['compliance-summary', documentId] })
    },
    onError: (err: unknown) => {
      setError(errorMessage(err, t('page.checklist_panel.template_update_adopt_failed'), t))
      void qc.invalidateQueries({ queryKey: ['checklist-template-update', documentId] })
    },
  })
  if (!data || data.available === null) return null
  const u = data
  const nothingChanges = u.added.length === 0 && u.changed.length === 0 && u.removed.length === 0

  return (
    <div className="flex-none border-b px-4 py-2.5 text-[11px]" style={{ backgroundColor: '#EFF6FF', borderColor: '#BFDBFE', color: '#1E3A8A' }} data-checklist-template-update>
      <p className="font-semibold">
        {t('page.checklist_panel.template_update_title', { version: u.available.version, current: u.currentVersion })}
      </p>
      <p className="mt-0.5">
        {u.canAdopt ? t('page.checklist_panel.template_update_body_author') : t('page.checklist_panel.template_update_body_viewer')}
        {u.available.changeReason && <> {t('page.checklist_panel.template_update_reason', { reason: u.available.changeReason })}</>}
      </p>
      <button type="button" onClick={() => setOpen(o => !o)} className="mt-1 font-semibold underline" data-action="toggle-template-changes">
        {open ? t('page.checklist_panel.template_update_hide') : t('page.checklist_panel.template_update_show')}
      </button>
      {open && (
        <div className="mt-1.5 space-y-1.5 rounded border border-blue-200 bg-white p-2 text-slate-700" data-template-changes>
          {nothingChanges && <p>{t('page.checklist_panel.template_update_no_item_changes')}</p>}
          {u.added.length > 0 && (
            <div data-template-changes-added>
              <p className="font-semibold text-emerald-700">{t('page.checklist_panel.template_update_added', { count: u.added.length })}</p>
              <ul className="ml-4 list-disc">{u.added.map((i, k) => <li key={k}>{i.text}</li>)}</ul>
            </div>
          )}
          {u.changed.length > 0 && (
            <div data-template-changes-changed>
              <p className="font-semibold text-amber-700">{t('page.checklist_panel.template_update_changed', { count: u.changed.length })}</p>
              <ul className="ml-4 list-disc">{u.changed.map((c, k) => <li key={k}>{c.text} <span className="text-slate-500">({c.fields.map(f => t(`page.checklist_panel.template_update_field_${f}`)).join(', ')})</span></li>)}</ul>
            </div>
          )}
          {u.removed.length > 0 && (
            <div data-template-changes-removed>
              <p className="font-semibold text-red-700">{t('page.checklist_panel.template_update_removed', { count: u.removed.length })}</p>
              <ul className="ml-4 list-disc">{u.removed.map((i, k) => <li key={k}>{i.text}</li>)}</ul>
            </div>
          )}
          <p className="text-slate-500">{t('page.checklist_panel.template_update_kept', { count: u.unchangedCount + u.changed.length })}</p>
        </div>
      )}
      {u.canAdopt && !confirming && (
        <button type="button" onClick={() => { setConfirming(true); setOpen(true) }} className="mt-2 rounded-md bg-blue-600 px-2.5 py-1 font-semibold text-white hover:bg-blue-700" data-action="adopt-template">
          {t('page.checklist_panel.template_update_adopt', { version: u.available.version })}
        </button>
      )}
      {u.canAdopt && confirming && (
        <div className="mt-2 flex flex-wrap items-center gap-2" data-adopt-confirm>
          <span className="font-semibold">{t('page.checklist_panel.template_update_confirm')}</span>
          <button type="button" disabled={adopt.isPending} onClick={() => adopt.mutate(u.available.templateId)} className="rounded-md bg-blue-600 px-2.5 py-1 font-semibold text-white hover:bg-blue-700 disabled:opacity-60" data-action="confirm-adopt-template">
            {adopt.isPending ? t('page.checklist_panel.template_update_adopting') : t('page.checklist_panel.template_update_confirm_button')}
          </button>
          <button type="button" disabled={adopt.isPending} onClick={() => setConfirming(false)} className="rounded-md border border-slate-300 bg-white px-2.5 py-1 font-semibold text-slate-700 hover:bg-slate-50">
            {t('button.cancel')}
          </button>
        </div>
      )}
      {error && <p className="mt-1.5 font-semibold text-red-700" role="alert">{error}</p>}
    </div>
  )
}

// --- Panel ---

export function ChecklistPanel({ documentId }: Props) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const currentUserName = useAuthStore(s => s.user?.name ?? 'unknown')

  const { data: allItems = [] } = useQuery({
    queryKey: ['checklist', documentId],
    queryFn:  () => documentsApi.getChecklist(documentId),
    enabled:  !!documentId,
  })
  // Whether this caller may change the list (same query as useCanViewChecklist). Read from here rather
  // than from the items, so an empty or still-loading checklist is not treated as editable (CW-079).
  const { data: access } = useQuery({
    queryKey:  ['document-checklist-access', documentId],
    queryFn:   () => documentsApi.getChecklistAccess(documentId),
    enabled:   !!documentId,
    staleTime: 30_000,
  })
  // Removed items stay visible (PRD FR-A-001b) but are not part of the counts.
  const items        = useMemo(() => allItems.filter(i => i.status !== 'removed'), [allItems])
  const removedItems = useMemo(() => allItems.filter(i => i.status === 'removed'), [allItems])
  // The removed list starts closed: it is a record, not something to work through.
  const [removedOpen, setRemovedOpen] = useState(false)
  // Editable only once the API has said so: from the items when there are any (fresh on every refetch),
  // otherwise from the access check. Unknown = not editable.
  const canEdit = allItems.length > 0 ? allItems[0]!.canEdit !== false : access?.canEdit === true
  // A signature chain is in progress: the checklist is fixed until it is cancelled or complete.
  const chainActive = allItems.length > 0 ? allItems[0]!.chainActive === true : access?.chainActive === true

  const [actionError, setActionError] = useState<string | null>(null)
  const [filter,      setFilter]      = useState<'all' | 'pending' | 'mandatory' | 'waived'>('all')
  const [reopeningId, setReopeningId] = useState<string | null>(null)
  const [reopenText,  setReopenText]  = useState('')
  const [reopenError, setReopenError] = useState<string | null>(null)
  const [removingId,  setRemovingId]  = useState<string | null>(null)
  const [removeText,  setRemoveText]  = useState('')
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [waivingId,   setWaivingId]   = useState<string | null>(null)
  const [waiverText,  setWaiverText]  = useState('')
  const [waiverError, setWaiverError] = useState<string | null>(null)
  const [showReason,  setShowReason]  = useState<string | null>(null)
  const [addingItem,  setAddingItem]  = useState(false)
  const [newItemText, setNewItemText] = useState('')
  const [newItemFwk,  setNewItemFwk]  = useState('Custom')
  const [newItemMandatory, setNewItemMandatory] = useState(false)
  const [newItemStage, setNewItemStage] = useState<ChecklistStageKey>('authoring')

  const invalidate = () => qc.invalidateQueries({ queryKey: ['checklist', documentId] })

  const completeMut = useMutation({
    mutationFn: (id: string) => documentsApi.completeItem(documentId, id, { completedBy: currentUserName }),
    onMutate:   () => setActionError(null),
    onSuccess:  invalidate,
    onError:    (err: unknown) => setActionError(errorMessage(err, t('page.checklist_panel.error_complete_failed'), t)),
  })

  const waiveMut = useMutation({
    mutationFn: (args: { id: string; reason: string }) =>
      documentsApi.waiveItem(documentId, args.id, { waivedBy: currentUserName, reason: args.reason }),
    onSuccess: () => {
      setWaivingId(null); setWaiverText(''); setWaiverError(null)
      invalidate()
    },
    onError: (err: unknown) => setWaiverError(errorMessage(err, t('page.checklist_panel.error_waive_failed'), t)),
  })

  const removeMut = useMutation({
    mutationFn: (args: { id: string; reason: string }) =>
      documentsApi.removeChecklistItem(documentId, args.id, { reason: args.reason }),
    onSuccess: () => {
      setRemovingId(null); setRemoveText(''); setRemoveError(null)
      invalidate()
      // A removed Framework Mandatory item is disclosed in the Compliance Summary.
      qc.invalidateQueries({ queryKey: ['compliance-summary', documentId] })
    },
    onError: (err: unknown) => setRemoveError(errorMessage(err, t('page.checklist_panel.error_remove_failed'), t)),
  })

  const reopenMut = useMutation({
    mutationFn: (args: { id: string; reason?: string }) =>
      documentsApi.reopenChecklistItem(documentId, args.id, args.reason ? { reason: args.reason } : {}),
    onMutate:  () => setActionError(null),
    onSuccess: () => {
      setReopeningId(null); setReopenText(''); setReopenError(null)
      invalidate()
      qc.invalidateQueries({ queryKey: ['compliance-summary', documentId] })
    },
    onError: (err: unknown) => {
      const msg = errorMessage(err, t('page.checklist_panel.error_reopen_failed'), t)
      if (reopeningId) setReopenError(msg); else setActionError(msg)
    },
  })

  const addMut = useMutation({
    mutationFn: (args: { text: string; framework: string; frameworkMandatory: boolean; stage: ChecklistStageKey }) =>
      documentsApi.addChecklistItem(documentId, args),
    onMutate:  () => setActionError(null),
    onSuccess: () => {
      setAddingItem(false); setNewItemText(''); setNewItemFwk('Custom'); setNewItemMandatory(false); setNewItemStage('authoring')
      invalidate()
    },
    onError: (err: unknown) => setActionError(errorMessage(err, t('page.checklist_panel.error_add_failed'), t)),
  })

  const isMutating = completeMut.isPending || waiveMut.isPending || addMut.isPending || removeMut.isPending || reopenMut.isPending

  // --- Derived groupings ---

  // Phase 4 UI: primary grouping is by stage (matches the stage-gated
  // model from Phase 2). Items without a stage field (legacy / custom)
  // fall into the "Unscoped" bucket at the bottom.
  const byStage = useMemo(() => {
    const groups = new Map<string | 'unscoped', ChecklistItem[]>()
    const shown = items.filter(i =>
      filter === 'all' ? true
      : filter === 'pending' ? i.status === 'pending'
      : filter === 'mandatory' ? i.frameworkMandatory
      : i.status === 'waived')
    for (const i of shown) {
      const key = normalizeChecklistStage(i.stage) ?? 'unscoped'
      const list = groups.get(key) ?? []
      list.push(i)
      groups.set(key, list)
    }
    // A group can hold items stored under several old stages: keep the order those had (stable sort).
    for (const list of groups.values()) list.sort((a, b) => checklistStageRank(a.stage) - checklistStageRank(b.stage))
    // Preserve the canonical stage order; unscoped last.
    const ordered: Array<{ stage: string | 'unscoped'; label: string; items: ChecklistItem[] }> = []
    for (const s of STAGE_ORDER) {
      if (groups.has(s)) ordered.push({ stage: s, label: t(STAGE_LABEL_KEYS[s]), items: groups.get(s)! })
    }
    if (groups.has('unscoped')) ordered.push({ stage: 'unscoped', label: t('page.checklist_panel.stage_unscoped'), items: groups.get('unscoped')! })
    return ordered
  }, [items, filter, t])

  // A waived item is a recorded decision that it doesn't apply, so it counts
  // as done — the same rule the ICH E3 tab uses.
  const completeCount = items.filter(i => i.status === 'complete').length
  const waivedCount   = items.filter(i => i.status === 'waived').length
  // Mandatory items still pending are only counted and shown: they no longer block "Submit for review" (the Submit
  // panel reminds the Author instead).
  const mandatoryPendingTotal = items.filter(i => i.frameworkMandatory && i.status === 'pending').length
  // Frameworks already on this document, offered when adding an item.
  const frameworkOptions = useMemo(
    () => ['Custom', ...[...new Set(items.map(i => i.framework))].filter(f => f !== 'Custom').sort()],
    [items],
  )
  const pct = items.length > 0 ? Math.round(((completeCount + waivedCount) / items.length) * 100) : 0

  // Per-stage completion count — rendered beside each stage heading so
  // the writer sees "4 of 7" at a glance before expanding.
  const stageSummary = (stageItems: ChecklistItem[]) => {
    const complete = stageItems.filter(i => i.status === 'complete').length
    const waived   = stageItems.filter(i => i.status === 'waived').length
    const pending  = stageItems.length - complete - waived
    const mandatoryPending = stageItems.filter(i => i.frameworkMandatory && i.status === 'pending').length
    return { complete, pending, waived, mandatoryPending, total: stageItems.length }
  }

  // SME checklists come in numbered groups ("1. Project initiation and configuration"). Within a stage, items that
  // carry a group are shown under collapsible group headings, closed by default; a filter other than "All" opens
  // every group so its matches are visible. Items without a group are listed as before.
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set())
  const toggleGroup = (key: string) => setOpenGroups(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })
  const splitByGroup = (stageItems: ChecklistItem[]) => {
    const ungrouped: ChecklistItem[] = []
    const groups: Array<{ label: string; items: ChecklistItem[] }> = []
    for (const i of stageItems) {
      if (!i.groupLabel) { ungrouped.push(i); continue }
      const g = groups.find(x => x.label === i.groupLabel)
      if (g) g.items.push(i); else groups.push({ label: i.groupLabel, items: [i] })
    }
    return { ungrouped, groups }
  }

  // --- Handlers ---

  const beginReopen = (id: string) => {
    setReopeningId(id); setReopenText(''); setReopenError(null)
    setWaivingId(null); setRemovingId(null)
  }
  const cancelReopen = () => { setReopeningId(null); setReopenText(''); setReopenError(null) }
  const confirmReopen = () => {
    if (!reopeningId) return
    if (reopenText.trim().length < 3) { setReopenError(t('page.checklist_panel.error_unwaive_reason_required')); return }
    reopenMut.mutate({ id: reopeningId, reason: reopenText.trim() })
  }

  const beginRemove = (id: string) => {
    setRemovingId(id); setRemoveText(''); setRemoveError(null)
    setWaivingId(null); setReopeningId(null)
  }
  const cancelRemove = () => { setRemovingId(null); setRemoveText(''); setRemoveError(null) }
  const confirmRemove = () => {
    if (!removingId) return
    if (removeText.trim().length < 3) { setRemoveError(t('page.checklist_panel.error_removal_reason_required')); return }
    removeMut.mutate({ id: removingId, reason: removeText.trim() })
  }

  const beginWaive = (id: string) => {
    setWaivingId(id)
    setRemovingId(null); setReopeningId(null)
    setWaiverText('')
    setWaiverError(null)
  }
  const cancelWaive = () => {
    setWaivingId(null); setWaiverText(''); setWaiverError(null)
  }
  const confirmWaive = () => {
    if (!waivingId) return
    if (!waiverText.trim()) {
      setWaiverError(t('page.checklist_panel.error_waiver_reason_required'))
      return
    }
    waiveMut.mutate({ id: waivingId, reason: waiverText.trim() })
  }

  const submitAdd = () => {
    if (!newItemText.trim()) return
    addMut.mutate({ text: newItemText.trim(), framework: newItemFwk || 'Custom', frameworkMandatory: newItemMandatory, stage: newItemStage })
  }

  const rowProps = useMemo(() => ({
    waivingId,
    waiverText,
    waiverError,
    isMutating,
    showReason,
    onComplete:    (id: string) => completeMut.mutate(id),
    onWaiveBegin:  beginWaive,
    onWaiveText:   (t: string) => { setWaiverText(t); if (waiverError) setWaiverError(null) },
    onWaiveCancel: cancelWaive,
    onWaiveConfirm:confirmWaive,
    onShowReason:  setShowReason,
    isWaiving:     waivingId !== null,
    canEdit,
    removingId,
    removeText,
    removeError,
    onRemoveBegin:   beginRemove,
    onRemoveText:    (t: string) => { setRemoveText(t); if (removeError) setRemoveError(null) },
    onRemoveCancel:  cancelRemove,
    onRemoveConfirm: confirmRemove,
    reopeningId,
    reopenText,
    reopenError,
    onReopenBegin:   beginReopen,
    onReopenText:    (t: string) => { setReopenText(t); if (reopenError) setReopenError(null) },
    onReopenCancel:  cancelReopen,
    onReopenConfirm: confirmReopen,
    onUntick:        (id: string) => reopenMut.mutate({ id }),
  }), [reopeningId, reopenText, reopenError, confirmReopen, waivingId, waiverText, waiverError, isMutating, showReason, completeMut, confirmWaive, canEdit, removingId, removeText, removeError, confirmRemove])

  return (
    <div className="flex h-full flex-col overflow-hidden">

      {/* Progress header */}
      <div className="flex-none border-b border-slate-200 px-4 py-3" style={{ backgroundColor: '#F8FAFC' }}>
        <div className="flex items-baseline justify-between">
          <p className="text-xs font-semibold text-slate-900">
            {waivedCount > 0
              ? t('page.checklist_panel.progress_summary_with_waived', { complete: completeCount, waived: waivedCount, total: items.length })
              : t('page.checklist_panel.progress_summary', { complete: completeCount, total: items.length })}
          </p>
          <p className="text-xs font-bold" style={{ color: '#2563EB' }}>{pct}%</p>
        </div>
        <div className="mt-2 h-1.5 overflow-hidden rounded-[3px]" style={{ backgroundColor: '#E2E8F0' }}>
          <div className="h-full transition-all" style={{ width: `${pct}%`, backgroundColor: '#2563EB' }} />
        </div>
      </div>

      <TemplateUpdateBanner documentId={documentId} />

      {mandatoryPendingTotal > 0 && (
        <p
          className="flex-none border-b px-4 py-2 text-[11px] font-semibold"
          style={{ backgroundColor: '#FFFBEB', borderColor: '#FDE68A', color: '#92400E' }}
          data-checklist-mandatory-banner
        >
          {t('page.checklist_panel.mandatory_banner', { count: mandatoryPendingTotal })}
        </p>
      )}

      {items.length > 0 && (
        <div className="flex flex-none flex-wrap gap-1.5 border-b border-slate-200 px-4 py-2" role="group" aria-label={t('page.checklist_panel.filter_items_aria')} data-checklist-filter>
          {([
            ['all', 'page.checklist_panel.filter_all'],
            ['pending', 'page.checklist_panel.filter_pending'],
            ['mandatory', 'page.checklist_panel.filter_mandatory'],
            ['waived', 'page.checklist_panel.filter_waived'],
          ] as const).map(([key, labelKey]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              aria-pressed={filter === key}
              data-checklist-filter-option={key}
              className="rounded-full border px-2.5 py-0.5 text-[11px] font-semibold transition-colors hover:bg-slate-50"
              style={{
                borderColor:     filter === key ? '#2563EB' : '#E2E8F0',
                backgroundColor: filter === key ? '#EFF6FF' : '#FFFFFF',
                color:           filter === key ? '#2563EB' : '#64748B',
              }}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      )}

      {actionError && (
        <p
          className="flex-none border-b px-4 py-2 text-[11px] font-semibold"
          style={{ backgroundColor: '#FEF2F2', borderColor: '#FECACA', color: '#B91C1C' }}
          role="alert"
          data-checklist-error
        >
          {actionError}
        </p>
      )}
      {!canEdit && (allItems.length > 0 || access?.canEdit === false) && (
        <p
          className="flex-none border-b border-slate-200 px-4 py-2 text-[11px] text-slate-500"
          data-checklist-readonly={chainActive ? 'chain' : 'role'}
        >
          {chainActive ? t('page.checklist_panel.chain_locked_note') : t('page.checklist_panel.readonly_note')}
        </p>
      )}

      {/* Scroll list */}
      <div className="flex-1 overflow-y-auto">

        {items.length > 0 && byStage.length === 0 && (
          <p className="px-4 py-6 text-center text-[12px] text-slate-500" data-checklist-filter-empty>
            {t('page.checklist_panel.filter_empty', { filter: t(`page.checklist_panel.filter_${filter}`) })}
          </p>
        )}

        {byStage.map(group => {
          const sum = stageSummary(group.items)
          const stageBlockedByMandatory = sum.mandatoryPending > 0
          return (
            <div key={group.stage} data-stage-group={group.stage}>
              <div className="flex items-baseline justify-between px-4 pt-3 pb-1.5">
                <p className="font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500">
                  {group.label}
                </p>
                <p className="text-[11px] text-slate-500">
                  {sum.complete}/{sum.total}
                  {stageBlockedByMandatory && (
                    <span className="ml-2 font-semibold" style={{ color: '#B45309' }}>
                      {t('page.checklist_panel.stage_mandatory_pending_suffix', { count: sum.mandatoryPending })}
                    </span>
                  )}
                </p>
              </div>
              {(() => {
                const { ungrouped, groups } = splitByGroup(group.items)
                return (
                  <>
                    {ungrouped.map(item => <ItemRow key={item.id} item={item} {...rowProps} />)}
                    {groups.map(g => {
                      const key = `${group.stage}::${g.label}`
                      const isOpen = filter !== 'all' || openGroups.has(key)
                      const gs = stageSummary(g.items)
                      return (
                        <div key={key} data-checklist-group={g.label}>
                          <button
                            type="button"
                            onClick={() => toggleGroup(key)}
                            aria-expanded={isOpen}
                            className="flex w-full items-center justify-between gap-2 border-b bg-slate-50 px-4 py-2 text-left hover:bg-slate-100"
                            style={{ borderColor: '#E2E8F0' }}
                            data-action="toggle-checklist-group"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="text-[10px] text-slate-400">{isOpen ? '▾' : '▸'}</span>
                              <span className="truncate text-[12px] font-semibold text-slate-800">{g.label}</span>
                            </span>
                            <span className="flex-none text-[11px] text-slate-500">
                              {gs.complete}/{gs.total}
                              {gs.mandatoryPending > 0 && (
                                <span className="ml-2 font-semibold" style={{ color: '#B45309' }}>
                                  {t('page.checklist_panel.stage_mandatory_pending_suffix', { count: gs.mandatoryPending })}
                                </span>
                              )}
                            </span>
                          </button>
                          {isOpen && g.items.map(item => <ItemRow key={item.id} item={item} {...rowProps} />)}
                        </div>
                      )
                    })}
                  </>
                )
              })()}
            </div>
          )
        })}

        {/* Add item form: retired (decision, 2026-12-03). Items come from the checklist templates only; the
            document's items can still be completed, waived or removed. */}
        {SHOW_ADD_ITEM && canEdit && <div className="m-4">
          {!addingItem ? (
            <button
              type="button"
              onClick={() => setAddingItem(true)}
              className="w-full rounded-md border border-dashed px-3 py-2.5 text-center text-[13px] text-slate-700 transition-colors hover:bg-slate-50"
              style={{ borderColor: '#CBD5E1', backgroundColor: '#FFFFFF' }}
            >
              ＋ {t('page.checklist_panel.add_checklist_item')}
            </button>
          ) : (
            <div className="flex flex-col gap-2 rounded-md border border-slate-200 bg-white p-3">
              <input
                type="text"
                value={newItemText}
                onChange={e => setNewItemText(e.target.value)}
                placeholder={t('page.checklist_panel.item_description_placeholder')}
                className="h-8 rounded border px-2 text-[12px] outline-none focus:border-blue-600 focus:shadow-focus"
                style={{ borderColor: '#E2E8F0' }}
                autoFocus
              />
              <label className="block">
                <span className="text-[11px] font-semibold text-slate-700">{t('page.checklist_panel.framework_label')}</span>
                <select
                  value={newItemFwk}
                  onChange={e => setNewItemFwk(e.target.value)}
                  className="mt-1 h-8 w-full rounded border bg-white px-2 text-[12px] outline-none focus:border-blue-600"
                  style={{ borderColor: '#E2E8F0' }}
                  data-add-framework
                >
                  {frameworkOptions.map(f => <option key={f} value={f}>{f}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold text-slate-700">{t('page.checklist_panel.stage_label')}</span>
                <select
                  value={newItemStage}
                  onChange={e => setNewItemStage(e.currentTarget.value as ChecklistStageKey)}
                  className="mt-1 h-8 w-full rounded border bg-white px-2 text-[12px] outline-none focus:border-blue-600"
                  style={{ borderColor: '#E2E8F0' }}
                  data-add-stage
                >
                  {STAGE_ORDER.map(st => <option key={st} value={st}>{t(STAGE_LABEL_KEYS[st])}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2 text-[12px] text-slate-700">
                <input
                  type="checkbox"
                  checked={newItemMandatory}
                  onChange={e => setNewItemMandatory(e.target.checked)}
                  data-add-mandatory
                />
                {t('page.checklist_panel.mandatory_checkbox_label')}
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setAddingItem(false); setNewItemText(''); setNewItemFwk('Custom'); setNewItemMandatory(false); setNewItemStage('authoring') }}
                  className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                >
                  {t('button.cancel')}
                </button>
                <button
                  type="button"
                  onClick={submitAdd}
                  disabled={isMutating || !newItemText.trim()}
                  className="rounded bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {t('page.checklist_panel.add_item')}
                </button>
              </div>
            </div>
          )}
        </div>}

        {/* Removed items — kept visible to the whole team, set apart from the live list */}
        {removedItems.length > 0 && (
          <div className="border-t border-slate-200 pb-3" data-removed-items>
            <button
              type="button"
              onClick={() => setRemovedOpen(o => !o)}
              aria-expanded={removedOpen}
              className="flex w-full items-center gap-2 px-4 pt-3 pb-1.5 text-left font-mono text-[10px] font-medium uppercase tracking-widest text-slate-500 hover:text-slate-700"
              data-removed-items-toggle
            >
              <svg
                width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6"
                strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
                className={`flex-none transition-transform ${removedOpen ? 'rotate-90' : ''}`}
              >
                <path d="M4.5 2.5 8 6l-3.5 3.5" />
              </svg>
              {t('page.checklist_panel.removed_items_header', { count: removedItems.length })}
            </button>
            {removedOpen && removedItems.map(item => (
              <div key={item.id} className="border-b px-4 py-2" style={{ borderColor: '#F1F5F9' }} data-removed-item={item.id}>
                <p className="text-[12px] text-slate-500 line-through">{item.text}</p>
                <p className="text-[11px] text-slate-500">
                  {item.framework}{item.frameworkMandatory ? t('page.checklist_panel.mandatory_suffix') : ''}
                </p>
                <p className="text-[11px]" style={{ color: '#B91C1C' }}>
                  {t('page.checklist_panel.removed_prefix')} · {item.removal?.by ?? '—'}
                  {item.removal?.at ? ' · ' + new Date(item.removal.at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : ''}
                </p>
                {item.removal?.reason && <p className="text-[11px] text-slate-600">{t('page.checklist_panel.removed_reason_label', { reason: item.removal.reason })}</p>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
