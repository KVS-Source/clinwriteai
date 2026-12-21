// E-Signature (Screen — Part 11 signature chain, FR-A-062/063/066).
//
// Wired to the real chain API:
//   GET  /documents/:id/signature-chains     → newest chain + records
//   POST /documents/:id/signature-chains     → initiate (InitiateSignatureChain)
//   POST /signature-records/:recordId/sign   → the signature act
//   POST /signature-chains/:chainId/cancel   → cancel (document → in authoring)
// The meaning of each signature is fixed when the chain is initiated, so it is
// shown read-only here. The step the signed-in user may sign is the record
// that is `awaiting` AND has their signerId (no delegation).

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { crmApi, documentsApi, type SignatureChain, type SignatureRecord as ChainRecord } from '../../api'
import type { CRMMeeting } from '@platform/types'
import { ApiError } from '../../api/client'
import { signerRoleLabel } from '../../utils/documentLabels'
import { MyRaciRole } from '../clinical-writing/MyRaciRole'
import { useCancelSignatureChain, useCurrentUser, useSignatureChains, useSignRecord } from '../../hooks'
import { useDocumentStore } from '../../store'
import { SigningNotStarted } from './SigningNotStarted'
// import { ReturnToAuthoring } from '../clinical-writing/ReturnToAuthoring'
import { useSignatureAccess } from './useSignatureAccess'
import { useCanEditDocument } from '../../hooks/useCanEditDocument'
import { useDocumentTabAccess } from '../../hooks/useDocumentTabAccess'
import { chooseActiveRole } from '../../config/activeRole'
import { SigningPasswordInput, RevealPasswordButton } from '../../components/ui/SigningPasswordInput'
import { PLATFORM_USER_ROLE_LABEL } from '@platform/types'

// Signer avatar palette (matches Pattern 7). A signer's colour comes from their initials, so it is stable.
const AVATAR_PALETTE: Array<{ bg: string; fg: string }> = [
  { bg: '#DBEAFE', fg: '#1D4ED8' },
  { bg: '#F0FDF4', fg: '#15803D' },
  { bg: '#F5F3FF', fg: '#7C3AED' },
  { bg: '#FEF3C7', fg: '#D97706' },
  { bg: '#FEE2E2', fg: '#DC2626' },
  { bg: '#E0F2FE', fg: '#0369A1' },
  { bg: '#FCE7F3', fg: '#9D174D' },
  { bg: '#F3F4F6', fg: '#374151' },
]
const avatarColour = (initials: string) =>
  AVATAR_PALETTE[[...initials].reduce((h, ch) => h + ch.charCodeAt(0), 0) % AVATAR_PALETTE.length]!

// 'you' = awaiting and yours to sign; 'awaiting' = awaiting someone else.
// 'returned' = an Approver who returned the document (signed as work finishes); it goes back once every Approver has acted.
type RowState = 'signed' | 'you' | 'awaiting' | 'queued' | 'returned'

const MEANING_KEY: Record<ChainRecord['meaning'], string> = {
  authored: 'page.e_signature.meaning_authored',
  reviewed: 'page.e_signature.meaning_reviewed',
  approved: 'page.e_signature.meaning_approved',
  acknowledged: 'page.e_signature.meaning_acknowledged',
}

// A grouped chain signs Authors, then Reviewers, then Approvers, then Informed. An approvers_first chain
// signs every Approver first, then Authors, Reviewers and Informed together (one group, shown by role).
const GROUP_ORDER: Array<ChainRecord['meaning']> = ['authored', 'reviewed', 'approved', 'acknowledged']
const APPROVERS_FIRST_ORDER: Array<ChainRecord['meaning']> = ['approved', 'authored', 'reviewed', 'acknowledged']
// as_work_finishes signs as each person's work finishes: Authors at submit, Reviewers at review done, Approvers last.
const isGroupChain = (chainType: SignatureChain['chainType']) => chainType === 'grouped' || chainType === 'approvers_first' || chainType === 'as_work_finishes'
const displayOrder = (chainType: SignatureChain['chainType']) => (chainType === 'approvers_first' ? APPROVERS_FIRST_ORDER : GROUP_ORDER)
// The signing group of a meaning (0 = first to sign).
const signingGroupOf = (chainType: SignatureChain['chainType'], meaning: ChainRecord['meaning']) =>
  chainType === 'approvers_first' ? (meaning === 'approved' ? 0 : 1) : GROUP_ORDER.indexOf(meaning)
const GROUP_NAME_KEY: Record<ChainRecord['meaning'], string> = {
  authored: 'page.e_signature.group_authored',
  reviewed: 'page.e_signature.group_reviewed',
  approved: 'page.e_signature.group_approved',
  acknowledged: 'page.e_signature.group_acknowledged',
}
const CHAIN_LABEL_KEY: Record<SignatureChain['chainType'], string> = {
  grouped: 'page.e_signature.chain_grouped',
  approvers_first: 'page.e_signature.chain_approvers_first',
  as_work_finishes: 'page.e_signature.chain_as_work_finishes',
  sequential: 'page.e_signature.chain_sequential',
  parallel: 'page.e_signature.chain_parallel',
}
const scopeLabel = (record: ChainRecord) =>
  record.scopeSections.length ? record.scopeSections.join(', ') : i18n.t('page.e_signature.scope_whole_document')

const initialsOf = (name: string) =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]!.toUpperCase()).join('') || '?'

const fmtUtc = (iso: string | null | undefined) =>
  iso ? `${new Date(iso).toISOString().replace('T', ' ').slice(0, 16)} UTC` : '—'

// Signing panel width (Screen 20: 320–760px, default 480), remembered per browser.
const PANEL_MIN = 320
const PANEL_MAX = 760
const PANEL_DEFAULT = 480
const PANEL_WIDTH_KEY = 'clinwrite.signPanelWidth'
const clampPanel = (w: number) => Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(w)))
function savedPanelWidth(): number {
  try {
    const v = Number(window.localStorage.getItem(PANEL_WIDTH_KEY))
    return Number.isFinite(v) && v > 0 ? clampPanel(v) : PANEL_DEFAULT
  } catch { return PANEL_DEFAULT }
}

// Map the API's refusal codes to plain messages.
function signErrorText(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: string; message?: string; issues?: Array<{ message: string }> } | null
    switch (body?.error) {
      case 'wrong_signer':   return i18n.t('page.e_signature.err_wrong_signer')
      case 'wrong_password': return i18n.t('page.e_signature.err_wrong_password')
      case 'no_password_on_file': return i18n.t('page.e_signature.err_no_password')
      case 'already_signed': return i18n.t('page.e_signature.err_already_signed')
      case 'not_awaiting':   return i18n.t('page.e_signature.err_not_awaiting')
      case 'chain_closed':   return i18n.t('page.e_signature.err_chain_closed')
      case 'document_not_pending_signature': return i18n.t('page.e_signature.err_not_pending')
      case 'document_missing_version': return i18n.t('page.e_signature.err_no_version')
      case 'validation':     return body.issues?.[0]?.message ?? i18n.t('page.e_signature.err_validation')
    }
    if (body?.message) return body.message
  }
  return i18n.t('page.e_signature.err_sign_generic')
}

// --- Icons / primitives ---

function LockIcon({ colour = '#2563EB', size = 20 }: { colour?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke={colour} strokeWidth="1.5" className="flex-none">
      <rect x="4" y="8.6" width="12" height="8.4" rx="1.6"/>
      <path d="M6.8 8.6V6.4a3.2 3.2 0 0 1 6.4 0v2.2"/>
      <circle cx="10" cy="12.6" r="1.1" fill={colour}/>
    </svg>
  )
}

function Avatar({ initials, size = 24 }: { initials: string; size?: number }) {
  const c = avatarColour(initials)
  return (
    <div
      className="flex flex-none items-center justify-center rounded-full font-mono font-bold"
      style={{ width: size, height: size, backgroundColor: c.bg, color: c.fg, fontSize: size >= 24 ? 12 : 10 }}
    >
      {initials}
    </div>
  )
}

function StatePill({ state }: { state: RowState }) {
  const { t } = useTranslation()
  const map = {
    signed:   { label: t('page.e_signature.state_signed'),   bg: '#F0FDF4', fg: '#15803D', border: '1px solid #BBF7D0' },
    you:      { label: t('page.e_signature.state_you'),      bg: '#EFF6FF', fg: '#2563EB', border: 'none' },
    awaiting: { label: t('page.e_signature.state_awaiting'), bg: '#FFFBEB', fg: '#B45309', border: '1px solid #FDE68A' },
    queued:   { label: t('page.e_signature.state_queued'),   bg: '#F8FAFC', fg: '#64748B', border: '1px solid #E2E8F0' },
    returned: { label: t('page.e_signature.state_returned'), bg: '#FEF2F2', fg: '#B91C1C', border: '1px solid #FECACA' },
  }[state]
  return (
    <span className="whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold" style={{ backgroundColor: map.bg, color: map.fg, border: map.border }}>
      {map.label}
    </span>
  )
}

function MonoLabel({ children, color = '#64748B' }: { children: React.ReactNode; color?: string }) {
  return <p className="font-mono text-[10px] font-medium uppercase tracking-widest" style={{ color }}>{children}</p>
}

function KVRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b py-1.5" style={{ borderColor: '#F1F5F9' }}>
      <span className="flex-none text-xs text-slate-500">{label}</span>
      <span
        className="min-w-0 break-all text-right"
        style={mono ? { fontFamily: 'IBM Plex Mono, monospace', fontSize: 11, color: '#1E293B', fontWeight: 500 } : { fontSize: 12, fontWeight: 600, color: '#1E293B' }}
      >
        {value}
      </span>
    </div>
  )
}

// --- Signer row ---

function SignerRow({ record, state, isSelected, onSelect, grouped, notYet, crmRef, hideStep }: {
  record: ChainRecord; state: RowState; isSelected: boolean; onSelect: () => void; grouped?: boolean
  /** Signed as work finishes there is no signing order, and unsigned rows are numbered after the signed ones (so a
   *  number can change as people sign): no step number, the role groups say who signs. */
  hideStep?: boolean
  /** Signed as work finishes: an Approver whose turn hasn't come (the document isn't awaiting signature yet). */
  notYet?: boolean
  /** An Approver held up by this open CRM meeting (the document awaits signature, the meeting isn't closed). */
  crmRef?: string
}) {
  const { t } = useTranslation()
  const baseStyle: React.CSSProperties =
    state === 'signed' ? { border: '1px solid #BBF7D0', borderLeft: '4px solid #16A34A', backgroundColor: '#F0FDF4' }
    : state === 'you'  ? { border: '2px solid #2563EB', backgroundColor: '#FFFFFF', boxShadow: '0 0 0 3px rgba(37,99,235,0.10)' }
    : state === 'awaiting' ? { border: '1px solid #FDE68A', backgroundColor: '#FFFFFF' }
    : state === 'returned' ? { border: '1px solid #FECACA', borderLeft: '4px solid #DC2626', backgroundColor: '#FEF2F2' }
    : { border: '1px solid #E2E8F0', backgroundColor: '#FFFFFF', opacity: 0.6 }

  const meta =
    state === 'signed'   ? t('page.e_signature.row_signed', { time: fmtUtc(record.timestampUtc) })
    : state === 'you'    ? t('page.e_signature.row_you')
    : state === 'awaiting' && crmRef ? t('page.e_signature.row_approver_crm', { ref: crmRef })
    : state === 'awaiting' && notYet ? t('page.e_signature.row_approver_after')
    : state === 'awaiting' ? t('page.e_signature.row_awaiting')
    : state === 'returned' ? t('page.e_signature.row_returned', { time: fmtUtc(record.returnedAt ?? null) })
    : grouped ? t('page.e_signature.row_queued_grouped') : t('page.e_signature.row_queued')

  return (
    <button
      type="button"
      onClick={onSelect}
      data-signer-id={record.id}
      data-state={state}
      data-selected={isSelected || undefined}
      className="flex items-center gap-3 rounded-lg p-3.5 text-left transition-colors"
      style={baseStyle}
    >
      {!hideStep && (
        <div className="flex h-8 w-8 flex-none items-center justify-center rounded-md font-mono text-[13px] font-bold" style={{ backgroundColor: '#F1F5F9', color: '#475569' }}>
          {record.step}
        </div>
      )}
      <Avatar initials={initialsOf(record.signerName)} size={28} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <p className="truncate text-sm font-bold">{record.signerName}</p>
          <p className="whitespace-nowrap font-mono text-[9px] tracking-wider text-slate-500">{signerRoleLabel(record.signerRole).toUpperCase()}</p>
        </div>
        <p className="text-xs text-slate-500">{t(MEANING_KEY[record.meaning])}</p>
        <p className="text-[11px]" style={{ color: state === 'you' ? '#2563EB' : '#64748B' }}>{meta}</p>
      </div>
      <StatePill state={state} />
    </button>
  )
}

// --- Panel bodies ---

function SignedPanel({ record }: { record: ChainRecord }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg p-3 pl-3.5" style={{ backgroundColor: '#F0FDF4', border: '1px solid #BBF7D0' }}>
        <MonoLabel color="#15803D">{t('page.e_signature.meaning_label')}</MonoLabel>
        <p className="mt-1 text-[13px] leading-relaxed" style={{ color: '#15803D' }}>{t(MEANING_KEY[record.meaning])}</p>
      </div>
      <div>
        <MonoLabel>{t('page.e_signature.record_label')}</MonoLabel>
        <div className="mt-1.5">
          <KVRow label={t('page.e_signature.field_signature_id')} value={record.id} mono />
          <KVRow label={t('page.e_signature.field_recorded')}     value={fmtUtc(record.timestampUtc)} mono />
          <KVRow label={t('page.e_signature.field_local_time')}   value={record.localTime ?? '—'} />
          <KVRow label={t('page.e_signature.field_time_source')}  value={record.timeSource ?? '—'} />
          <KVRow label={t('page.e_signature.field_authentication')} value={record.authMethod ?? '—'} />
          <KVRow label={t('page.e_signature.field_hash_signed')}  value={record.documentHash ?? '—'} mono />
          <KVRow label={t('page.e_signature.field_version')}      value={record.versionAtSigning ?? '—'} />
          <KVRow label={t('page.e_signature.field_scope')}        value={scopeLabel(record)} />
          <KVRow label={t('page.e_signature.field_audit_id')}     value={record.auditEntryId ?? '—'} mono />
          <KVRow label={t('page.e_signature.field_device')}       value={record.deviceInfo ?? '—'} />
          <KVRow label={t('page.e_signature.field_network')}      value={record.networkInfo ?? '—'} mono />
        </div>
      </div>
      <div className="flex items-start gap-2 rounded-lg border border-slate-200 px-3.5 py-2.5" style={{ backgroundColor: '#F8FAFC' }}>
        <span className="mt-0.5"><LockIcon colour="#94A3B8" size={12} /></span>
        <p className="text-[12px] italic leading-relaxed text-slate-500">
          {t('page.e_signature.manifest_note')}
        </p>
      </div>
    </div>
  )
}

// Signed as work finishes, nobody signs on this page except through the step that finishes their work: where each
// role signs, and (for the signed-in user's own row) the button that takes them there.
const SIGNS_WHERE_KEY: Partial<Record<ChainRecord['meaning'], string>> = {
  authored: 'page.e_signature.signs_where_authored',
  reviewed: 'page.e_signature.signs_where_reviewed',
  approved: 'page.e_signature.signs_where_approved',
}
const GO_SIGN_KEY: Partial<Record<ChainRecord['meaning'], string>> = {
  authored: 'page.e_signature.go_sign_editor',
  reviewed: 'page.e_signature.go_sign_reviewer_view',
  approved: 'page.e_signature.approver_use_approve_cta',
}

function PendingPanel({ record, previous, state, waitingOn, workflow, onGoSign }: {
  record: ChainRecord; previous?: ChainRecord; state: 'awaiting' | 'queued'; waitingOn?: string
  /** Signed as work finishes: say where this person signs. */
  workflow?: boolean
  /** The signed-in user's own row: go to where they sign. */
  onGoSign?: () => void
}) {
  const { t } = useTranslation()
  const whereKey = workflow ? SIGNS_WHERE_KEY[record.meaning] : undefined
  const goKey = GO_SIGN_KEY[record.meaning]
  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-lg border border-slate-200 p-3 pl-3.5" style={{ backgroundColor: '#F8FAFC' }}>
        <MonoLabel>{t('page.e_signature.meaning_required_label')}</MonoLabel>
        <p className="mt-1 text-[13px] leading-relaxed text-slate-900">{t(MEANING_KEY[record.meaning])}</p>
      </div>
      {whereKey && (
        <div className="rounded-lg border border-blue-200 bg-blue-50 p-3 pl-3.5" data-signs-where={record.meaning}>
          <MonoLabel color="#1D4ED8">{t('page.e_signature.signs_where_label')}</MonoLabel>
          <p className="mt-1 text-[12px] leading-relaxed text-slate-900">{t(whereKey, { name: record.signerName })}</p>
          {onGoSign && goKey && (
            <button
              type="button"
              onClick={onGoSign}
              className="mt-3 rounded-md bg-blue-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-700"
              data-action="go-sign"
            >{t(goKey)}</button>
          )}
        </div>
      )}
      <div>
        <MonoLabel>{t('page.e_signature.pending_label')}</MonoLabel>
        <div className="mt-1.5">
          <KVRow label={t('page.e_signature.field_status')} value={state === 'awaiting' ? t('page.e_signature.awaiting_name', { name: record.signerName }) : t('page.e_signature.queued')} />
          {state === 'queued' && <KVRow label={t('page.e_signature.field_waiting_on')} value={waitingOn ?? (previous ? t('page.e_signature.waiting_on_step', { step: previous.step, name: previous.signerName }) : '—')} />}
          <KVRow label={t('page.e_signature.field_delegation')} value={t('page.e_signature.delegation_value')} />
          <KVRow label={t('page.e_signature.field_scope')} value={scopeLabel(record)} />
        </div>
      </div>
      <p className="text-[11px] italic leading-relaxed text-slate-500">
        {t('page.e_signature.only_signer', { name: record.signerName })}
      </p>
    </div>
  )
}

// An Approver who returned the document: their reason, and that the document goes back once the others have acted.
function ReturnedPanel({ record }: { record: ChainRecord }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-4" data-returned-panel>
      <div className="rounded-lg border border-red-200 p-3 pl-3.5" style={{ backgroundColor: '#FEF2F2' }}>
        <MonoLabel color="#B91C1C">{t('page.e_signature.returned_reason_label')}</MonoLabel>
        <p className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-slate-900">{record.returnNote?.trim() || t('page.e_signature.returned_no_note')}</p>
      </div>
      <div className="mt-1.5">
        <KVRow label={t('page.e_signature.field_status')} value={t('page.e_signature.returned_name', { name: record.signerName })} />
        <KVRow label={t('page.e_signature.returned_at_label')} value={fmtUtc(record.returnedAt ?? null)} />
      </div>
      <p className="text-[11px] italic leading-relaxed text-slate-500">{t('page.e_signature.returned_explain')}</p>
    </div>
  )
}

// "Waiting on" for a person in a later group of a grouped chain: who in the nearest earlier group is yet to sign.
function groupedWaitingOn(chainType: SignatureChain['chainType'], records: ChainRecord[], record: ChainRecord): string | undefined {
  if (!isGroupChain(chainType)) return undefined
  const mine = signingGroupOf(chainType, record.meaning)
  for (let g = mine - 1; g >= 0; g--) {
    const unsigned = records.filter(r => signingGroupOf(chainType, r.meaning) === g && r.status !== 'signed')
    if (unsigned.length === 0) continue
    // In an approvers_first chain the only earlier group is the Approvers.
    const groupName = chainType === 'approvers_first' ? GROUP_NAME_KEY.approved : GROUP_NAME_KEY[GROUP_ORDER[g]!]
    return i18n.t('page.e_signature.waiting_on_group', { group: i18n.t(groupName), names: unsigned.map(r => r.signerName).join(', ') })
  }
  return undefined
}

function YouPanel({ record, credential, onCredential, error }: {
  record: ChainRecord; credential: string; onCredential: (v: string) => void; error: string | null
}) {
  const { t } = useTranslation()
  const [showPassword, setShowPassword] = useState(false)
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[12px] leading-relaxed text-slate-500">
        {t('page.e_signature.binding_note')}
      </p>

      {/* Meaning is fixed when the chain is initiated (shown read-only). */}
      <div className="rounded-lg p-3 pl-3.5" style={{ border: '2px solid #2563EB', backgroundColor: '#EFF6FF' }} data-meaning={record.meaning}>
        <MonoLabel color="#1D4ED8">{t('page.e_signature.meaning_label')}</MonoLabel>
        <p className="mt-1 text-[13px] font-bold" style={{ color: '#1D4ED8' }}>{t(MEANING_KEY[record.meaning])}</p>
      </div>

      <div className="flex flex-col gap-2">
        <label htmlFor="sig-password" className="text-xs font-semibold text-slate-500">{t('page.e_signature.password_label')}</label>
        <div className="relative">
          <SigningPasswordInput
            id="sig-password"
            reveal={showPassword}
            value={credential}
            onChange={e => onCredential(e.target.value)}
            placeholder={t('page.e_signature.password_placeholder')}
            className="h-10 w-full rounded-md border px-3 pr-10 text-sm outline-none focus:border-blue-600 focus:shadow-focus"
            style={{ borderColor: '#E2E8F0' }}
            data-credential-input
          />
          <RevealPasswordButton shown={showPassword} onToggle={() => setShowPassword(v => !v)} />
        </div>
        <p className="text-[11px] leading-relaxed text-slate-500">
          {t('page.e_signature.password_help')}
        </p>
        {error && <p className="rounded-md bg-red-50 p-2 text-[12px] text-red-800" data-sign-error>{error}</p>}
      </div>

      <div>
        <MonoLabel>{t('page.e_signature.will_record_label')}</MonoLabel>
        <div className="mt-1.5">
          <KVRow label={t('page.e_signature.field_timestamp')}      value={t('page.e_signature.timestamp_value')} />
          <KVRow label={t('page.e_signature.field_authentication')} value={t('page.e_signature.authentication_value')} />
          <KVRow label={t('page.e_signature.field_hash')}           value={t('page.e_signature.hash_value')} />
          <KVRow label={t('page.e_signature.field_scope')}          value={scopeLabel(record)} />
          <KVRow label={t('page.e_signature.field_device')}         value={typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 60) : '—'} />
        </div>
      </div>
    </div>
  )
}

// --- Main screen ---

export function ESignature() {
  const { t } = useTranslation()
  const { projectId, documentId } = useParams()
  const navigate = useNavigate()
  const qc = useQueryClient()

  const { data: me } = useCurrentUser()
  const { data: document } = useQuery({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId!),
    enabled:  !!documentId,
  })
  const { data: chains = [], isLoading, isError, error } = useSignatureChains(documentId!)
  const access = useSignatureAccess(documentId)
  const editorLocked = document?.status === 'pending-signature' || document?.status === 'signed'
  // Reviewers and approvers can't edit the document, so their "back" is the Reviewer View, not the Editor.
  const canEdit = useCanEditDocument(documentId)
  const tabAccess = useDocumentTabAccess(documentId)
  const backToReview = canEdit === false && tabAccess?.review !== false

  // Push the loaded document into the store so TopNav's enriched breadcrumb
  // picks up the title on the E-Signature tab the same way it does on the
  // Editor tab.
  const setActiveDocument = useDocumentStore(s => s.setActiveDocument)
  useEffect(() => { if (document) setActiveDocument(document) }, [document, setActiveDocument])

  // Newest chain first (API order). An active chain wins; otherwise show the
  // newest completed/cancelled one for its record.
  const chain: SignatureChain | undefined =
    chains.find(c => c.status === 'initiated' || c.status === 'in_progress') ?? chains[0]
  const chainActive = chain?.status === 'initiated' || chain?.status === 'in_progress'
  // The chain is re-read while it runs (useSignatureChains). When it moves (a signature recorded, the chain
  // complete or cancelled) the document's own status — "Pending signature" → "Signed" — is re-read too.
  const chainMoves = `${chain?.id ?? ''}:${chain?.status ?? ''}:${(chain?.records ?? []).filter(r => r.status === 'signed').length}`
  const seenChainMoves = useRef(chainMoves)
  useEffect(() => {
    if (seenChainMoves.current === chainMoves) return
    seenChainMoves.current = chainMoves
    void qc.invalidateQueries({ queryKey: ['document', documentId] })
    void qc.invalidateQueries({ queryKey: ['document-raci', documentId] })
    void qc.invalidateQueries({ queryKey: ['documents'] })
  }, [chainMoves, documentId, qc])
  // Signed as work finishes: a record exists only once someone has signed, so the people still to sign (from the
  // API's pendingSigners) are shown as rows still awaiting. Authors sign with Submit for review and Reviewers
  // with Mark review done, never from this page; an Approver's own row points to Approve & E-sign.
  const workflow = chain?.chainType === 'as_work_finishes'
  const records = useMemo(() => {
    const signed = [...(chain?.records ?? [])].sort((a, b) => a.step - b.step)
    if (!workflow || !chainActive) return signed
    const pending: ChainRecord[] = (chain?.pendingSigners ?? []).map((p, i) => ({
      id: `pending-${p.userId}-${p.meaning}`, chainId: chain!.id, signerId: p.userId, signerName: p.name,
      signerRole: p.meaning === 'authored' ? 'Author' : p.meaning === 'reviewed' ? 'Reviewer' : 'Approver',
      step: signed.length + i + 1, meaning: p.meaning, status: p.returnedAt ? 'returned' : 'awaiting', scopeSections: [],
      returnedAt: p.returnedAt ?? null, returnNote: p.returnNote ?? null,
      documentHash: null, versionAtSigning: null, timestampUtc: null, localTime: null, timeSource: null, authMethod: null,
    }))
    return [...signed, ...pending]
  }, [chain, workflow, chainActive])

  // An Approver's own row is theirs to act on ("Go to Approver View") only once the document awaits signature,
  // i.e. every Author and Reviewer — themselves included, if they review too — has signed. While it is in review
  // the row simply waits, with nothing to do.
  // The last Reviewer can finish while a CRM meeting is still open, so the document can await signature with a
  // meeting scheduled or under way; Approve & E-sign is refused until it is completed or cancelled. Same query (and
  // cache) as the document tabs use.
  const { data: crmMeetings = [] } = useQuery<CRMMeeting[]>({
    queryKey: ['crm-meetings', documentId],
    queryFn:  () => crmApi.getMeetings(documentId!),
    enabled:  !!documentId && workflow && document?.status === 'pending-signature',
  })
  const openCrm = crmMeetings.find(m => m.status === 'scheduled' || m.status === 'in_progress')
  const approverMaySign = document?.status === 'pending-signature' && !openCrm
  const states: RowState[] = useMemo(() => records.map(r =>
    r.status === 'signed' ? 'signed'
    : r.status === 'returned' ? 'returned'
    : r.status === 'awaiting' ? (r.signerId === me?.id && chainActive && (!workflow || (r.meaning === 'approved' && approverMaySign)) ? 'you' : 'awaiting')
    : 'queued'), [records, me?.id, chainActive, workflow, approverMaySign])

  const [selectedIndex, setSelectedIndex] = useState<number | null>(null)
  const [switchRoleOpen, setSwitchRoleOpen] = useState(false)   // "switch to Contributor" before the Approver View
  const [credential, setCredential] = useState('')
  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelReason, setCancelReason] = useState('')

  // Drag the panel's left edge to resize it; the width is remembered.
  const [panelWidth, setPanelWidth] = useState(savedPanelWidth)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => setPanelWidth(clampPanel(window.innerWidth - e.clientX))
    const onUp = () => setDragging(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.document.body.style.userSelect = 'none'
    window.document.body.style.cursor = 'ew-resize'
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.document.body.style.userSelect = ''
      window.document.body.style.cursor = ''
    }
  }, [dragging])
  useEffect(() => {
    if (dragging) return
    try { window.localStorage.setItem(PANEL_WIDTH_KEY, String(panelWidth)) } catch { /* width just isn't remembered */ }
  }, [dragging, panelWidth])

  const signMut   = useSignRecord({ chainId: chain?.id ?? '', documentId: documentId! })
  const cancelMut = useCancelSignatureChain({ chainId: chain?.id ?? '', documentId: documentId! })

  // Default selection: the user's own step first (the one to sign now, else another of theirs still awaiting, else
  // one they have signed), so someone with two roles sees their own details and not another person's; then the first
  // awaiting. Done once per chain, when it first loads — after that, closing the panel or signing leaves it closed.
  // It waits for the signed-in user to be known, or it would pick someone else's row and never look again.
  const yourIndex = states.indexOf('you')
  const autoSelectedChain = useRef<string | null>(null)
  useEffect(() => {
    if (!chain || !me || records.length === 0 || autoSelectedChain.current === chain.id) return
    autoSelectedChain.current = chain.id
    const own = (state: RowState) => records.findIndex((r, idx) => r.signerId === me.id && states[idx] === state)
    const i = [yourIndex, own('awaiting'), own('signed'), states.indexOf('awaiting')].find(idx => idx >= 0) ?? -1
    if (i >= 0) setSelectedIndex(i)
  }, [chain, me, records, yourIndex, states])

  // The typed name belongs to one signing panel: clear it whenever a different row is opened or the panel is closed.
  useEffect(() => { setCredential('') }, [selectedIndex])

  // Opening another signer shows the top of the panel, not wherever the last one was scrolled to.
  const panelBodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => { panelBodyRef.current?.scrollTo({ top: 0 }) }, [selectedIndex])

  // Esc or a click outside the panel closes it (clicking a signer row switches to that signer instead).
  const panelOpen = selectedIndex !== null
  useEffect(() => {
    if (!panelOpen) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelectedIndex(null) }
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null
      if (!t || t.closest('[data-sign-panel], [data-signer-id]')) return
      setSelectedIndex(null)
    }
    window.addEventListener('keydown', onKey)
    window.document.addEventListener('mousedown', onDown)
    return () => { window.removeEventListener('keydown', onKey); window.document.removeEventListener('mousedown', onDown) }
  }, [panelOpen])

  const refreshAfterChange = () => {
    // Final signature flips the document to signed + clears the watermark.
    qc.invalidateQueries({ queryKey: ['document', documentId] })
    qc.invalidateQueries({ queryKey: ['signature-chain', documentId] })   // Final Document tab
    qc.invalidateQueries({ queryKey: ['documents'] })
  }

  const handleSign = () => {
    if (selectedIndex === null || !credential) return
    const record = records[selectedIndex]
    signMut.mutate(
      {
        recordId: record.id,
        body: {
          password: credential,
          localTime: new Date().toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }),
          deviceInfo: navigator.userAgent.slice(0, 200),
        },
      },
      {
        onSuccess: () => {
          setCredential('')
          setSelectedIndex(null)
          refreshAfterChange()
        },
        onError: () => setCredential(''),
      },
    )
  }

  const handleCancelChain = () => {
    if (!cancelReason.trim()) return
    cancelMut.mutate(cancelReason.trim(), {
      onSuccess: () => {
        setCancelOpen(false)
        setCancelReason('')
        setSelectedIndex(null)
        refreshAfterChange()
      },
    })
  }

  // backToEditor was consumed by the in-screen breadcrumb's document-title
  // link; now that TopNav owns the breadcrumb, the helper is unused.

  // Back to the step before this one: the Editor while the
  // document is still being authored — the Reviewer View for someone who can't edit it (a reviewer or approver) —
  // else to the document list (the Editor and Reviewer View are locked from here on).
  const backTarget =
    // An Approver (A only) has no CRM tab: back goes to their Approver View.
    tabAccess?.approverOnly ? { to: `/projects/${projectId}/clinical-writing/documents/${documentId}/review`, label: t('page.e_signature.back_approver_view'), kind: 'approver-view' }
    : editorLocked ? { to: `/projects/${projectId}/clinical-writing`, label: t('page.e_signature.back_documents'), kind: 'documents' }
    : backToReview ? { to: `/projects/${projectId}/clinical-writing/documents/${documentId}/review`, label: t('page.e_signature.back_reviewer_view'), kind: 'reviewer-view' }
    : { to: `/projects/${projectId}/clinical-writing/documents/${documentId}`, label: t('page.e_signature.back_editor'), kind: 'editor' }
  const backToCrm = (
    <button
      type="button"
      onClick={() => navigate(backTarget.to)}
      className="whitespace-nowrap rounded-md border border-slate-200 bg-white px-3.5 py-2 text-[13px] font-semibold text-slate-900 transition-colors hover:bg-slate-50"
      data-back-to={backTarget.kind}
    >{backTarget.label}</button>
  )

  if (isLoading) {
    return <div className="flex h-full items-center justify-center"><p className="font-mono text-sm text-slate-400">{t('page.e_signature.loading')}</p></div>
  }
  if (isError) {
    // 403: the API refuses the signature record to a user the e-signature table gives no access.
    if (error instanceof ApiError && error.status === 403) {
      return (
        <div className="flex h-full flex-col items-start gap-1 px-8 py-7" data-screen="e-signature" data-signature-access-denied>
          <div className="mb-3 flex w-full justify-start">{backToCrm}</div>
          <p className="font-mono text-sm text-slate-600">{t('page.e_signature.denied_title')}</p>
          <p className="max-w-xl text-xs text-slate-500">{t('page.e_signature.denied_body')}</p>
        </div>
      )
    }
    return <div className="flex h-full items-center justify-center"><p className="font-mono text-sm text-red-600">{t('page.e_signature.load_failed')}</p></div>
  }

  // An Approver (A) — or a Reviewer / QC — can send the document back to authoring from here
  // while it awaits signature: the Reviewer View is unavailable at this stage. The document then
  // edits on, so go to the editor.
  // const returnToAuthoring = access.canGiveVerdict && documentId && document ? (
  //   <ReturnToAuthoring
  //     documentId={documentId}
  //     status={document.status}
  //     onReturned={() => navigate(`/projects/${projectId}/clinical-writing/documents/${documentId}`)}
  //   />
  // ) : null

  // No active chain: signing starts by itself when every Reviewer has finished (Approvers first), so there is
  // nothing to start here. Say so, or why the automatic start was blocked.
  if (!chain || chain.status === 'cancelled') {
    return (
      <div className="flex h-full flex-col items-start gap-4 overflow-y-auto px-8 py-7" data-screen="e-signature">
        <div className="flex w-full justify-start gap-2">
          {backToCrm}
          {/* {returnToAuthoring} */}
        </div>
        {chain?.status === 'cancelled' && (
          <p className="text-[12px] text-amber-700" data-chain-cancelled>
            {chain.cancelReason ? t('page.e_signature.previous_cancelled_reason', { reason: chain.cancelReason }) : t('page.e_signature.previous_cancelled')}
          </p>
        )}
        <SigningNotStarted documentId={documentId!} />
      </div>
    )
  }

  const signedCount    = states.filter(s => s === 'signed').length
  // The version signing started on: the first signature's version. Signing as work finishes, another Author can
  // still edit after the first one signs, so the document's current version can be later (and v1.0 once signed).
  // An older chain's records wait unsigned from the start, so until one is signed the current version is used.
  const startVersion = [...(chain.records ?? [])].sort((a, b) => a.step - b.step).find(r => r.versionAtSigning)?.versionAtSigning
    ?? document?.version ?? null
  // Approvers who returned the document won't sign this round: counted apart, not as still to sign.
  const returnedCount  = states.filter(s => s === 'returned').length
  const totalCount     = records.length
  const progressPct    = totalCount > 0 ? Math.round((signedCount / totalCount) * 100) : 0
  // Every non-signed record — surfaced in the "Final Document is locked
  // until these sign" callout + inside each row's hover affordances.
  const missingRecords = records.filter(r => r.status !== 'signed')
  const selected      = selectedIndex !== null ? records[selectedIndex] : null
  const selectedState = selectedIndex !== null ? states[selectedIndex] : null
  // In an approvers-first chain an Approver approves and signs in one step, "Approve & E-sign" in the Approver
  // View — they cannot sign their step from this page. (The server records the same signature either way.)
  const approveInApproverView = selected?.meaning === 'approved' && (chain.chainType === 'approvers_first' || chain.chainType === 'as_work_finishes')
  // A PM takes part in a document only through their other role (normally Contributor), so someone working as
  // Project Manager switches before signing: Approvers (who also never get the Approver View as PM), Authors and
  // Reviewers alike; the API refuses a signature sent as PM. The page reloads as that role, like the top-bar switcher.
  const approverViewPath = `/projects/${projectId}/clinical-writing/documents/${documentId}/review`
  const signPath = `/projects/${projectId}/clinical-writing/documents/${documentId}/sign`
  const otherRoles = (me?.allRoles ?? []).filter(r => r !== 'pm')
  const switchRole = me?.role === 'pm' ? (otherRoles.find(r => r === 'contributor') ?? otherRoles[0]) : undefined
  const roleLabel = (r: string) => PLATFORM_USER_ROLE_LABEL[r as keyof typeof PLATFORM_USER_ROLE_LABEL] ?? r
  const panelTitle =
    selectedState === 'signed' ? t('page.e_signature.panel_signed')
    : selectedState === 'you' ? t('page.e_signature.panel_you')
    : selectedState ? t('page.e_signature.panel_pending') : ''
  const title = document?.title ?? t('page.e_signature.title_fallback')
  // Signed as work finishes, the chain opens at the first Author's submit, so "Pending signature" would show while
  // the document is still being written or reviewed: say which stage it is in. Older chains only run while the
  // document awaits signature, so they keep "Pending signature".
  const statusLabel =
    chain.status === 'complete' || document?.status === 'signed' ? t('page.e_signature.status_signed')
    : !workflow ? t('page.e_signature.status_pending')
    : document?.status === 'in-authoring' || document?.status === 'not-started' ? t('page.e_signature.status_collecting_authoring')
    : document?.status === 'in-review' || document?.status === 'crm-in-progress' ? t('page.e_signature.status_collecting_review')
    : document?.status === 'in-qc' || document?.status === 'qc-released' ? t('page.e_signature.status_collecting_qc')
    : t('page.e_signature.status_awaiting_approvers')

  return (
    <div className="flex h-full flex-col" data-screen="e-signature">

      {/* ============ Document header ============ */}
      <div className="flex flex-none flex-col gap-2 border-b border-slate-200 bg-white px-6 pt-3" style={{ position: 'relative', zIndex: 6 }}>
        {/* Breadcrumb moved to TopNav (same cleanup as DocumentEditor). */}
        <div className="flex h-14 items-center justify-between gap-6">
          <div className="flex min-w-0 items-center gap-3">
            <h1 className="truncate text-base font-bold tracking-tight">{title}</h1>
            <span
              className="inline-flex flex-none items-center rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold"
              style={chain.status === 'complete' ? { backgroundColor: '#F0FDF4', color: '#15803D' } : { backgroundColor: '#FFFBEB', color: '#B45309' }}
              data-chain-status={chain.status}
            >
              {statusLabel}
            </span>
            {documentId && <MyRaciRole documentId={documentId} />}
            <span className="flex-none font-mono text-[11px] text-slate-500">{document?.version ?? ''}</span>
          </div>
          <div className="flex flex-none items-center gap-2">
            {backToCrm}
            {/* {returnToAuthoring} */}
            {chainActive && access.canCancelChain(chain) && (
              <button
                type="button"
                onClick={() => setCancelOpen(v => !v)}
                className="whitespace-nowrap rounded-md border px-3.5 py-2 text-[13px] font-semibold transition-colors hover:opacity-90"
                style={{ backgroundColor: '#FFFBEB', color: '#B45309', borderColor: '#FDE68A' }}
                data-cancel-chain
              >
                {t('page.e_signature.cancel_chain')}
              </button>
            )}
          </div>
        </div>
        {cancelOpen && chainActive && access.canCancelChain(chain) && (
          <div className="mb-3 flex flex-col gap-2 rounded-md border border-amber-200 bg-amber-50 p-3" data-cancel-form>
            <p className="text-[12px] text-amber-900">
              {t('page.e_signature.cancel_explainer')}
            </p>
            <div className="flex gap-2">
              <input
                value={cancelReason}
                onChange={e => setCancelReason(e.target.value)}
                placeholder={t('page.e_signature.cancel_reason_placeholder')}
                className="h-9 flex-1 rounded-md border border-amber-300 bg-white px-3 text-[13px]"
                data-cancel-reason
              />
              <button
                type="button"
                onClick={handleCancelChain}
                disabled={!cancelReason.trim() || cancelMut.isPending}
                className="rounded-md bg-amber-600 px-3 text-[13px] font-semibold text-white disabled:opacity-50"
              >{cancelMut.isPending ? t('page.e_signature.cancelling') : t('page.e_signature.confirm_cancel')}</button>
            </div>
            {cancelMut.isError && (
              <p className="text-[12px] text-red-800" data-cancel-error>
                {cancelMut.error instanceof ApiError && (cancelMut.error.body as { error?: string; message?: string } | null)?.error === 'cancel_forbidden'
                  ? t('page.e_signature.err_cancel_forbidden')
                  : t('page.e_signature.err_cancel_generic')}
              </p>
            )}
          </div>
        )}
      </div>

      {/* ============ Main + panel overlay ============ */}
      <div className="relative flex flex-1 min-h-0">
        <div className="flex-1 min-w-0 overflow-y-auto px-8 py-7" style={{ backgroundColor: '#F8FAFC' }}>
          <div className="flex flex-col gap-5" style={{ maxWidth: 820 }}>

            {/* Document manifest card */}
            <div className="flex items-center gap-4 rounded-lg border border-slate-200 bg-white px-5 py-4">
              <LockIcon />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <p className="text-sm font-bold">{title}</p>
                <p className="font-mono text-[11px] text-slate-500">
                  {t('page.e_signature.chain_started', { version: startVersion ?? '—', started: fmtUtc(chain.initiatedAt) })}
                  {chain.completedAt ? t('page.e_signature.chain_completed', { completed: fmtUtc(chain.completedAt) }) : ''}
                </p>
              </div>
              <div className="flex flex-none flex-col gap-0.5 text-right">
                <p className="text-xs text-slate-500">{t('page.e_signature.progress_label')}</p>
                <p className="text-sm font-bold" data-signature-progress>
                  {returnedCount > 0
                    ? t('page.e_signature.progress_value_returned', { signed: signedCount, total: totalCount, returned: returnedCount })
                    : t('page.e_signature.progress_value', { signed: signedCount, total: totalCount })}
                </p>
              </div>
              <div className="w-[120px] flex-none">
                <div className="h-1.5 overflow-hidden rounded-[3px]" style={{ backgroundColor: '#E2E8F0' }}>
                  <div className="h-full transition-all" style={{ width: `${progressPct}%`, backgroundColor: '#2563EB' }} />
                </div>
              </div>
            </div>

            {chain.status === 'complete' && (
              <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-[13px] text-green-800" data-chain-complete>
                {t('page.e_signature.all_recorded')}{' '}
                <button onClick={() => navigate(`/projects/${projectId}/clinical-writing/documents/${documentId}/final`)} className="font-semibold underline">
                  {t('page.e_signature.open_final')}
                </button>
              </div>
            )}

            {/* Missing-signatures callout: who still has to sign before the document is signed (the Final Document
                page is a draft preview until then, never locked). Lists every unsigned record by name + role. The
                current user's own pending step is flagged so they can see at a glance it's their turn. */}
            {chain.status !== 'complete' && missingRecords.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3" data-missing-signatures>
                <p className="text-[13px] font-semibold text-amber-900">
                  {/* Once an Approver has returned it, the document goes back to authoring when the rest have acted,
                      so "signed when everyone has signed" no longer applies. */}
                  {returnedCount > 0
                    ? t('page.e_signature.missing_summary_returned', { missing: missingRecords.length - returnedCount, returned: returnedCount })
                    : t('page.e_signature.missing_summary', { missing: missingRecords.length, total: totalCount })}
                </p>
                <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-amber-800">
                  {missingRecords.map(r => (
                    <li key={r.id} className="flex items-center gap-1.5" data-missing-signer={r.id} data-missing-state={r.status}>
                      <span className="font-semibold">{r.signerName}</span>
                      {/* An Approver who returned the document reads "returned", as on their row below, not "awaiting". */}
                      <span className={`font-mono text-[10px] ${r.status === 'returned' ? 'font-semibold text-red-700' : 'text-amber-700'}`}>
                        {t(workflow ? 'page.e_signature.missing_meta_no_step' : 'page.e_signature.missing_meta', {
                          role: signerRoleLabel(r.signerRole), step: r.step,
                          state: r.status === 'returned' ? t('page.e_signature.missing_returned')
                            : r.status === 'queued' ? t('page.e_signature.missing_queued')
                            : t('page.e_signature.missing_awaiting'),
                        })}
                      </span>
                      {/* Only when the row itself is the signed-in user's to sign now ('you'): not a Reviewer who signs at
                          Mark review done in the Reviewer View, nor an Approver while the document is still in review. */}
                      {states[records.indexOf(r)] === 'you' && (
                        <span className="rounded-full bg-blue-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                          {t('page.e_signature.your_turn')}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* People added after their own step had passed this round: they sign from the next round, so they have no
                row above. Says so, instead of leaving them out without a word. */}
            {workflow && chainActive && (chain.nextRoundSigners?.length ?? 0) > 0 && (
              <div className="rounded-lg border border-slate-200 bg-white px-4 py-3" data-next-round-signers>
                <p className="text-[13px] font-semibold text-slate-900">{t('page.e_signature.next_round_title')}</p>
                <p className="mt-0.5 text-[12px] leading-relaxed text-slate-600">{t('page.e_signature.next_round_body')}</p>
                <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-slate-700">
                  {chain.nextRoundSigners!.map(p => (
                    <li key={`${p.userId}:${p.meaning}`} className="flex items-center gap-1.5" data-next-round-signer={p.userId}>
                      <span className="font-semibold">{p.name}</span>
                      <span className="font-mono text-[10px] text-slate-500">· {signerRoleLabel(p.meaning === 'authored' ? 'Author' : 'Reviewer')}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Signature chain */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-baseline justify-between gap-3">
                <MonoLabel>{t('page.e_signature.chain_label', { type: CHAIN_LABEL_KEY[chain.chainType] ? t(CHAIN_LABEL_KEY[chain.chainType]) : chain.chainType })}</MonoLabel>
                <p className="text-xs text-slate-500">{t('page.e_signature.select_hint')}</p>
              </div>
              {/* A group chain shows each role in its own labelled section; other chains keep their signing order. */}
              {(isGroupChain(chain.chainType)
                ? displayOrder(chain.chainType).map(meaning => ({ meaning: meaning as ChainRecord['meaning'] | null, rows: records.map((record, i) => ({ record, i })).filter(r => r.record.meaning === meaning) }))
                : [{ meaning: null, rows: records.map((record, i) => ({ record, i })) }]
              ).filter(group => group.rows.length > 0).map(group => {
                const rows = group.rows.map(({ record, i }) => (
                  <SignerRow
                    grouped={isGroupChain(chain.chainType)}
                    key={record.id}
                    record={record}
                    state={states[i]}
                    // An Approver signs only once every Author and Reviewer has: until then they aren't holding it up.
                    notYet={workflow && record.meaning === 'approved' && !approverMaySign}
                    crmRef={workflow && record.meaning === 'approved' && openCrm ? openCrm.meetingRef : undefined}
                    hideStep={workflow}
                    isSelected={selectedIndex === i}
                    onSelect={() => { setSelectedIndex(i); signMut.reset() }}
                  />
                ))
                if (!group.meaning) return <Fragment key="all">{rows}</Fragment>
                return (
                  <fieldset key={group.meaning} className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-slate-200 px-3 pb-3 pt-1" data-signer-group={group.meaning}>
                    <legend className="px-2 text-left text-[13px] font-bold text-slate-900">{t(GROUP_NAME_KEY[group.meaning])}</legend>
                    {rows}
                  </fieldset>
                )
              })}
            </div>

            <div className="flex items-start gap-2.5 rounded-lg border border-slate-200 px-4 py-3" style={{ backgroundColor: '#F8FAFC' }}>
              <span className="mt-0.5"><LockIcon colour="#94A3B8" size={12} /></span>
              {/* Signed (CW-102): the chain is closed, so the "while collecting" wording no longer applies. */}
              <p className="text-[12px] italic leading-relaxed text-slate-500" data-lock-note={chain.status === 'complete' ? 'signed' : 'collecting'}>
                {chain.status === 'complete'
                  ? t('page.e_signature.lock_signed')
                  : t(workflow ? 'page.e_signature.lock_collecting_workflow' : 'page.e_signature.lock_collecting')}
              </p>
            </div>
          </div>
        </div>

        {/* Right panel — absolute overlay */}
        {selected && selectedState && (
          <div
            className="absolute top-0 right-0 bottom-0 flex flex-col border-l border-slate-200 bg-white"
            style={{ width: panelWidth, maxWidth: '100%', zIndex: 10, boxShadow: '-16px 0 40px rgba(15,23,42,0.12)', minHeight: 0 }}
            data-sign-panel
          >
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('page.e_signature.resize_aria')}
              aria-valuemin={PANEL_MIN}
              aria-valuemax={PANEL_MAX}
              aria-valuenow={panelWidth}
              tabIndex={0}
              title={t('page.e_signature.resize_title')}
              onMouseDown={e => { e.preventDefault(); setDragging(true) }}
              onDoubleClick={() => setPanelWidth(PANEL_DEFAULT)}
              onKeyDown={e => {
                if (e.key === 'ArrowLeft')  { e.preventDefault(); setPanelWidth(w => clampPanel(w + 20)) }
                if (e.key === 'ArrowRight') { e.preventDefault(); setPanelWidth(w => clampPanel(w - 20)) }
              }}
              className="absolute inset-y-0 -left-1 z-10 w-2 cursor-ew-resize transition-colors hover:bg-blue-300/60 focus:bg-blue-300/60 focus:outline-none"
              style={dragging ? { backgroundColor: 'rgba(147,197,253,0.7)' } : undefined}
              data-panel-resize
            />
            <div className="flex h-12 flex-none items-center gap-2 border-b border-slate-200 px-4">
              <span style={{ color: '#2563EB' }}><LockIcon size={14} /></span>
              <h3 className="whitespace-nowrap text-sm font-bold">{panelTitle}</h3>
              {/* No signing order when signing as work finishes, so no "STEP x OF y" there. */}
              {!workflow && (
                <span className="ml-1 whitespace-nowrap font-mono text-[10px] tracking-wider text-slate-500">{t('page.e_signature.step_of', { step: selected.step, total: totalCount })}</span>
              )}
              <div className="flex-1" />
              <button
                type="button"
                onClick={() => setSelectedIndex(null)}
                aria-label={t('page.e_signature.close_panel')}
                className="flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 transition-colors"
              >✕</button>
            </div>

            <div ref={panelBodyRef} className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
              <div className="flex items-center gap-2.5">
                <Avatar initials={initialsOf(selected.signerName)} size={32} />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <p className="truncate text-sm font-bold">{selected.signerName}</p>
                  <p className="text-xs text-slate-500">{signerRoleLabel(selected.signerRole)}</p>
                </div>
                <div className="flex-1" />
                <StatePill state={selectedState} />
              </div>

              {selectedState === 'signed' && <SignedPanel record={selected} />}
              {selectedState === 'returned' && <ReturnedPanel record={selected} />}
              {(selectedState === 'awaiting' || selectedState === 'queued') && (
                <PendingPanel
                  record={selected} previous={records[selectedIndex! - 1]} state={selectedState}
                  waitingOn={groupedWaitingOn(chain.chainType, records, selected)}
                  workflow={workflow}
                  // The signed-in user's own row: Authors sign in the Editor, Reviewers in the Reviewer View, and
                  // Approvers in the Approver View (the same page as the Reviewer View, shown to an Approver).
                  onGoSign={workflow && selected.signerId === me?.id
                    ? () => navigate(selected.meaning === 'authored' ? `/projects/${projectId}/clinical-writing/documents/${documentId}` : approverViewPath)
                    : undefined}
                />
              )}
              {selectedState === 'you' && approveInApproverView && (
                <div className="rounded-lg border border-green-200 bg-green-50 p-3.5" data-approver-use-approve-and-sign>
                  <p className="text-[13px] font-semibold text-green-800">{t('page.e_signature.approver_use_approve_title')}</p>
                  <p className="mt-1 text-[12px] leading-relaxed text-green-900">{t('page.e_signature.approver_use_approve_body')}</p>
                  <button
                    type="button"
                    onClick={() => (switchRole ? setSwitchRoleOpen(true) : navigate(approverViewPath))}
                    className="mt-3 rounded-md bg-green-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-green-700"
                    data-action="go-approver-view"
                  >{t('page.e_signature.approver_use_approve_cta')}</button>
                </div>
              )}
              {/* Working as PM: switch to Contributor to sign (the API refuses a signature sent as PM). */}
              {selectedState === 'you' && !approveInApproverView && switchRole && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-3.5" data-switch-role-to-sign>
                  <p className="text-[13px] font-semibold text-amber-900">{t('page.e_signature.switch_sign_title', { role: roleLabel(switchRole) })}</p>
                  <p className="mt-1 text-[12px] leading-relaxed text-amber-900">{t('page.e_signature.switch_sign_notice', { role: roleLabel(switchRole), current: roleLabel(me?.role ?? 'pm') })}</p>
                  <button
                    type="button"
                    onClick={() => setSwitchRoleOpen(true)}
                    className="mt-3 rounded-md bg-blue-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-700"
                    data-action="switch-role-to-sign"
                  >{t('page.e_signature.switch_sign_cta', { role: roleLabel(switchRole) })}</button>
                </div>
              )}
              {switchRoleOpen && switchRole && me && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4" role="dialog" aria-modal="true" aria-labelledby="switch-role-title" data-switch-role-dialog>
                  <div className="w-full max-w-md rounded-lg border border-slate-200 bg-white p-5 shadow-xl">
                    <h2 id="switch-role-title" className="text-[15px] font-bold text-slate-900">
                      {t(approveInApproverView ? 'page.e_signature.switch_role_title' : 'page.e_signature.switch_sign_title', { role: roleLabel(switchRole) })}
                    </h2>
                    <p className="mt-1 text-[12px] leading-relaxed text-slate-600">
                      {t(approveInApproverView ? 'page.e_signature.switch_role_body' : 'page.e_signature.switch_sign_body', { role: roleLabel(switchRole), current: roleLabel(me.role) })}
                    </p>
                    <div className="mt-4 flex justify-end gap-2">
                      <button type="button" onClick={() => setSwitchRoleOpen(false)} data-action="cancel-switch-role"
                        className="rounded-md border border-slate-200 bg-white px-3.5 py-2 text-[13px] font-semibold text-slate-700 hover:bg-slate-50">
                        {t('page.e_signature.switch_role_cancel')}
                      </button>
                      <button type="button" data-action="confirm-switch-role"
                        onClick={() => { chooseActiveRole(me.id, switchRole); window.location.assign(approveInApproverView ? approverViewPath : signPath) }}
                        className="rounded-md bg-green-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-green-700">
                        {t(approveInApproverView ? 'page.e_signature.switch_role_confirm' : 'page.e_signature.switch_sign_confirm', { role: roleLabel(switchRole) })}
                      </button>
                    </div>
                  </div>
                </div>
              )}
              {selectedState === 'you' && !approveInApproverView && !switchRole && (
                <YouPanel
                  record={selected}
                  credential={credential}
                  onCredential={setCredential}
                  error={signMut.isError ? signErrorText(signMut.error) : null}
                />
              )}
            </div>

            {selectedState === 'you' && !approveInApproverView && !switchRole && (
              <div className="flex flex-none flex-col border-t border-slate-200" style={{ backgroundColor: '#F8FAFC' }}>
                <div className="flex items-center gap-2.5 px-4 pt-3.5 pb-2">
                  <button
                    type="button"
                    onClick={() => setSelectedIndex(null)}
                    disabled={signMut.isPending}
                    className="rounded-md border border-slate-200 bg-white px-4 py-2.5 text-[13px] font-semibold text-slate-900 hover:bg-slate-100 transition-colors disabled:opacity-50"
                  >{t('button.cancel')}</button>
                  <div className="flex-1" />
                  <button
                    type="button"
                    onClick={handleSign}
                    disabled={!credential || signMut.isPending}
                    className="whitespace-nowrap rounded-md bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    data-sign-submit
                  >{signMut.isPending ? t('page.e_signature.signing') : t('page.e_signature.sign')}</button>
                </div>
                <p className="pb-2.5 text-center font-mono text-[10px] font-medium tracking-wider leading-relaxed text-slate-500">
                  {t('page.e_signature.sign_footer')}
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
