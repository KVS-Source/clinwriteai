import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { AiEngineSaveBody, PlatformConfig } from '@platform/types'
import { PLATFORM_ACCENT } from '@platform/types'
import { platformApi } from '../api/platformApi'
import { describeApiError } from '../../api'
import { usePlatformStore } from '../store'
import { useTopNavSection } from '../../components/layout/topNavSection'
import { LicensingTab } from './LicensingTab'
import { BrandingTab } from './BrandingTab'
import { LocalisationTab } from './LocalisationTab'
import { SsoTab } from './SsoTab'
import { AiEnginesSection } from './AiEnginesSection'
import { VoiceTab } from './VoiceTab'

type TabKey =
  | 'ai-engine' | 'voice' | 'ectd' | 'external-apis' | 'licensing'
  | 'branding' | 'localisation' | 'sso'

const TABS: { key: TabKey; labelKey: string }[] = [
  // Phase-3 tabs (Branding / SSO / Localisation) ordered first so IT
  // admins see install identity before the deeper per-feature config.
  { key: 'branding',           labelKey: 'page.admin_panel.tab_branding' },
  { key: 'sso',                labelKey: 'page.admin_panel.tab_sso' },
  { key: 'localisation',       labelKey: 'page.admin_panel.tab_localisation' },
  { key: 'ai-engine',          labelKey: 'page.admin_panel.tab_ai_engine' },
  { key: 'voice',              labelKey: 'page.admin_panel.tab_voice' },
  { key: 'ectd',               labelKey: 'page.admin_panel.tab_ectd' },
  // Licensing (migration 92) — IT admin pastes the signed JWT issued by
  // GenBioCa to enable modules/features (+ plan + renewal) for this install.
  // Payments are invoiced out-of-band; no self-serve payment or subscription
  // surface lives here.
  { key: 'licensing',          labelKey: 'page.admin_panel.tab_licensing' },
  { key: 'external-apis',      labelKey: 'page.admin_panel.tab_external_apis' },
]

function formatDay(iso: string): string {
  const d = new Date(iso)
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  return `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}
function StatusChip({ status, label }: { status: 'ok' | 'warn' | 'off' | 'info'; label: string }) {
  const palette = {
    ok:   { bg: '#F0FDF4', fg: '#166534', border: '#BBF7D0' },
    warn: { bg: '#FFFBEB', fg: '#B45309', border: '#FDE68A' },
    off:  { bg: '#F1F5F9', fg: '#475569', border: '#CBD5E1' },
    info: { bg: PLATFORM_ACCENT.bgTint, fg: PLATFORM_ACCENT.primary, border: PLATFORM_ACCENT.borderMedium },
  }[status]
  return (
    <span
      className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium"
      style={{ backgroundColor: palette.bg, color: palette.fg, border: `1px solid ${palette.border}` }}
      data-status-chip={status}
    >{label}</span>
  )
}

function SectionHeader({ eyebrow, title, subtitle }: { eyebrow: string; title: string; subtitle?: string }) {
  return (
    <div className="border-b border-slate-200 pb-4">
      <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{eyebrow}</p>
      <h2 className="mt-1 text-[18px] font-bold text-slate-900">{title}</h2>
      {subtitle && <p className="mt-1 text-[13px] text-slate-600">{subtitle}</p>}
    </div>
  )
}

// -------------- Tab bodies --------------

export type AiDraft = AiEngineSaveBody
const draftOf = (config: PlatformConfig): AiDraft => ({
  default:                  config.aiEngine.default,
  fallback:                 config.aiEngine.fallback,
  perModuleOverrideEnabled: config.aiEngine.perModuleOverrideEnabled,
  engineModels:             config.aiEngine.engineModels ?? {},
  enabledModels:            config.aiEngine.enabledModels ?? {},
})
const sameModels = (a: AiDraft['engineModels'], b: AiDraft['engineModels']) => {
  const x = a ?? {}, y = b ?? {}
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => x[k] === y[k])
}
const sameEnabled = (a: AiDraft['enabledModels'], b: AiDraft['enabledModels']) => {
  const x = a ?? {}, y = b ?? {}
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every(k => (x[k] ?? []).join('|') === (y[k] ?? []).join('|'))
}
const sameDraft = (a: AiDraft, b: AiDraft) =>
  a.default === b.default && a.fallback === b.fallback && a.perModuleOverrideEnabled === b.perModuleOverrideEnabled
  && sameModels(a.engineModels, b.engineModels) && sameEnabled(a.enabledModels, b.enabledModels)

// AI engine tab: every engine the company can use (key + Test connection + default model, AiEnginesSection),
// the fallback, and whether modules may override the engine.
function AIEngineTab({ draft, onDraft }: { draft: AiDraft; onDraft: (d: AiDraft) => void }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-5" data-tab-panel="ai-engine">
      <SectionHeader
        eyebrow={t('page.admin_panel.tab_ai_engine')}
        title={t('page.admin_panel.ai_section_title')}
        subtitle={t('page.admin_panel.ai_section_subtitle')}
      />

      <AiEnginesSection draft={draft} onDraft={onDraft} />

      <label className="flex items-start gap-3 rounded-lg border border-slate-200 bg-white p-4" data-override-toggle>
        <input
          type="checkbox"
          checked={draft.perModuleOverrideEnabled}
          onChange={e => onDraft({ ...draft, perModuleOverrideEnabled: e.target.checked })}
          className="mt-0.5 h-4 w-4"
          style={{ accentColor: PLATFORM_ACCENT.primary }}
        />
        <div>
          <p className="text-[13px] font-semibold text-slate-900">{t('page.admin_panel.override_toggle_label')}</p>
          <p className="mt-0.5 text-[12px] text-slate-600">{t('page.admin_panel.override_toggle_hint')}</p>
        </div>
      </label>
    </div>
  )
}

function EctdTab({ config }: { config: PlatformConfig }) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-col gap-5" data-tab-panel="ectd">
      <SectionHeader
        eyebrow={t('page.admin_panel.tab_ectd')}
        title={t('page.admin_panel.ectd_section_title')}
        subtitle={t('page.admin_panel.ectd_section_subtitle')}
      />

      <div className="grid gap-3" style={{ gridTemplateColumns: '1fr 1fr' }} data-ectd-versions>
        <div
          className="rounded-lg bg-white p-4"
          style={{ border: `2px solid ${PLATFORM_ACCENT.primary}`, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}
          data-ectd-version={config.ectd.defaultVersion}
        >
          <div className="flex items-center justify-between">
            <p className="text-[14px] font-bold text-slate-900">eCTD {config.ectd.defaultVersion}</p>
            <StatusChip status="ok" label={`✓ ${t('page.admin_panel.chip_default')}`} />
          </div>
          <p className="mt-1 font-mono text-[10px] text-slate-500">{t('page.admin_panel.ich_m2_profile')}</p>
        </div>
        <div
          className="rounded-lg bg-white p-4"
          style={{ border: '1px solid #E2E8F0', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}
          data-ectd-version="v4.0"
        >
          <div className="flex items-center justify-between">
            <p className="text-[14px] font-bold text-slate-900">eCTD v4.0</p>
            <StatusChip status="off" label={`○ ${t('page.admin_panel.chip_available')}`} />
          </div>
          <p className="mt-1 font-mono text-[10px] text-slate-500">{t('page.admin_panel.next_gen_format')}</p>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white p-4" data-ectd-validator>
        <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.validation_tool')}</p>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[14px] font-semibold text-slate-900">{config.ectd.validationTool}</p>
          <StatusChip status="ok" label={`✓ ${t('page.admin_panel.chip_configured')}`} />
        </div>
        <p className="mt-1 font-mono text-[11px] text-slate-500">
          {t('page.admin_panel.api_credentials_on_file', { date: formatDay(config.ectd.validationCredentialsLastValidated) })}
        </p>
      </div>
    </div>
  )
}

// Credentials entered in the Configure modal. Persisted to the API via
// GET/PUT /admin/external-apis/:apiId/credentials. The GET response
// masks every apiKey; this component never shows the raw secret back
// after save (the user re-types if they need to see it).
export interface ApiCredentialsDraft {
  apiKey?:   string
  baseUrl?:  string
  username?: string
  notes?:    string
}

function ExternalApisTab({ config, onChange: _onChange }: { config: PlatformConfig; onChange: () => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [editing, setEditing] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)

  const { data: credRows = [] } = useQuery({
    queryKey: ['external-api-credentials'],
    queryFn:  () => platformApi.listExternalApiCredentials(),
    retry: false,
  })
  const credByApiId = useMemo(
    () => new Map(credRows.map(r => [r.apiId, r])),
    [credRows],
  )

  const saveMut = useMutation({
    mutationFn: ({ apiId, body }: { apiId: string; body: ApiCredentialsDraft }) =>
      // Omit (undefined) keeps the stored value; empty string clears it.
      // Preserves "leave API key blank to keep the existing one" semantics
      // because the modal passes undefined when the input is blank.
      platformApi.saveExternalApiCredentials(apiId, {
        apiKey:   body.apiKey   === undefined ? undefined : (body.apiKey   || null),
        username: body.username === undefined ? undefined : (body.username || null),
        baseUrl:  body.baseUrl  === undefined ? undefined : (body.baseUrl  || null),
        notes:    body.notes    === undefined ? undefined : (body.notes    || null),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['external-api-credentials'] })
      setSaveError(null)
      setEditing(null)
    },
    onError: err => setSaveError(describeApiError(err).message),
  })

  const openConfig = (id: string) => { setSaveError(null); setEditing(id) }
  const closeConfig = () => { setEditing(null); setSaveError(null) }

  const activeConnector = editing ? config.externalApis.find(a => a.id === editing) ?? null : null
  const activeRow       = editing ? credByApiId.get(editing) ?? null : null
  // Prefill the modal with what the server knows about this connector.
  // apiKey is intentionally blank (we only have the mask); username,
  // baseUrl, notes come through verbatim so admins can tweak without
  // retyping.
  const activeDraft: ApiCredentialsDraft = activeRow
    ? { username: activeRow.username ?? undefined, baseUrl: activeRow.baseUrl ?? undefined, notes: activeRow.notes ?? undefined }
    : {}

  const saveDraft = (id: string, next: ApiCredentialsDraft) => {
    saveMut.mutate({ apiId: id, body: next })
  }
  return (
    <div className="flex flex-col gap-5" data-tab-panel="external-apis">
      <SectionHeader
        eyebrow={t('page.admin_panel.tab_external_apis')}
        title={t('page.admin_panel.external_apis_section_title')}
        subtitle={t('page.admin_panel.external_apis_section_subtitle', { count: config.externalApis.length })}
      />

      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white" data-apis-table>
        <table className="w-full text-[13px]">
          <thead style={{ backgroundColor: '#F8FAFC' }}>
            <tr className="text-left text-[11px] font-semibold uppercase tracking-widest text-slate-500">
              <th className="px-4 py-2">{t('page.admin_panel.col_connector')}</th>
              <th className="px-4 py-2">{t('page.admin_panel.col_status')}</th>
              <th className="px-4 py-2">{t('page.admin_panel.col_last_checked')}</th>
              <th className="px-4 py-2 text-right">{t('page.admin_panel.col_actions')}</th>
            </tr>
          </thead>
          <tbody>
            {config.externalApis.map(a => {
              // "Has saved key" wins over the backend status for the chip —
              // once the admin stores credentials, the row reads as
              // configured until explicitly cleared.
              const saved = credByApiId.get(a.id)
              const hasSaved = !!saved?.hasApiKey || !!saved?.username
              const chipStatus = hasSaved || a.status === 'connected' ? 'connected' : a.status
              return (
                <tr key={a.id} className="border-t border-slate-200" data-api-row={a.id}>
                  <td className="px-4 py-3">
                    <p className="font-semibold text-slate-900">{a.label}</p>
                    {a.note && <p className="mt-0.5 font-mono text-[10px] text-slate-500">{a.note}</p>}
                  </td>
                  <td className="px-4 py-3">
                    {chipStatus === 'connected'      && <StatusChip status="ok"   label={`✓ ${t('page.admin_panel.chip_connected')}`} />}
                    {chipStatus === 'not-configured' && <StatusChip status="warn" label={`⚠ ${t('page.admin_panel.chip_not_configured')}`} />}
                    {chipStatus === 'inactive'       && <StatusChip status="off"  label={`○ ${t('page.admin_panel.chip_inactive')}`} />}
                  </td>
                  <td className="px-4 py-3 font-mono text-[11px] text-slate-500">
                    {a.lastTested ? formatDay(a.lastTested) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => openConfig(a.id)}
                      className="text-[12px] font-semibold hover:underline"
                      style={{ color: PLATFORM_ACCENT.primary }}
                      data-api-action={chipStatus === 'connected' ? 'edit' : 'configure'}
                    >{chipStatus === 'connected' ? t('page.admin_panel.edit_credentials') : t('page.admin_panel.configure')}</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {editing && activeConnector && activeConnector.id === 'smtp' && (
        <SmtpCredentialsModal
          initial={activeDraft}
          existingApiKeyMasked={activeRow?.apiKeyMasked ?? null}
          saving={saveMut.isPending}
          error={saveError}
          onCancel={closeConfig}
          onSave={next => saveDraft(editing, next)}
        />
      )}
      {editing && activeConnector && activeConnector.id !== 'smtp' && (
        <ApiCredentialsModal
          connector={activeConnector}
          initial={activeDraft}
          existingApiKeyMasked={activeRow?.apiKeyMasked ?? null}
          saving={saveMut.isPending}
          error={saveError}
          onCancel={closeConfig}
          onSave={next => saveDraft(editing, next)}
        />
      )}
    </div>
  )
}

// Credentials modal — simple form over an API key / base URL / username /
// notes. One shape fits every connector today (expand to per-connector
// field schemas once the backend endpoint lands). Masked api-key input +
// show/hide toggle so the admin can confirm what they typed without
// leaving the secret on screen.
function ApiCredentialsModal({
  connector,
  initial,
  existingApiKeyMasked,
  saving,
  error,
  onCancel,
  onSave,
}: {
  connector: { id: string; label: string; note?: string }
  initial:   ApiCredentialsDraft
  /** '••••abcd' if the server already stores a key; null if not set. */
  existingApiKeyMasked: string | null
  saving:  boolean
  error:   string | null
  onCancel:  () => void
  onSave:    (next: ApiCredentialsDraft) => void
}) {
  const { t } = useTranslation()
  const [apiKey,   setApiKey]   = useState(initial.apiKey   ?? '')
  const [baseUrl,  setBaseUrl]  = useState(initial.baseUrl  ?? '')
  const [username, setUsername] = useState(initial.username ?? '')
  const [notes,    setNotes]    = useState(initial.notes    ?? '')
  const [reveal,   setReveal]   = useState(false)

  // Save is allowed if the admin is editing an existing row (any field
  // change is fine) OR entering a fresh row with at least a key/username.
  const canSave =
    existingApiKeyMasked !== null ||
    apiKey.trim().length > 0 ||
    username.trim().length > 0

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-6"
      onClick={onCancel}
      data-modal="api-credentials"
    >
      <div
        className="mt-16 w-full max-w-md rounded-lg bg-white shadow-xl"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`cfg-${connector.id}-title`}
      >
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-3">
          <div>
            <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
              {t('page.admin_panel.configure')}
            </p>
            <h3 id={`cfg-${connector.id}-title`} className="text-[16px] font-bold text-slate-900">
              {connector.label}
            </h3>
            {connector.note && <p className="mt-1 text-[12px] text-slate-500">{connector.note}</p>}
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label={t('button.close')}
          >
            ✕
          </button>
        </div>

        <div className="flex flex-col gap-3 px-5 py-4">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.admin_panel.api_key_label')}</span>
            <div className="flex gap-2">
              <input
                type={reveal ? 'text' : 'password'}
                value={apiKey}
                onChange={e => setApiKey(e.currentTarget.value)}
                placeholder={existingApiKeyMasked ? t('page.admin_panel.api_key_current_placeholder', { masked: existingApiKeyMasked }) : t('page.admin_panel.api_key_paste_placeholder')}
                className="h-9 flex-1 rounded-md border border-slate-300 px-3 font-mono text-[12px]"
                data-input="apiKey"
              />
              <button
                type="button"
                onClick={() => setReveal(v => !v)}
                className="rounded-md border border-slate-300 bg-white px-3 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >
                {reveal ? t('page.admin_panel.hide_key') : t('page.admin_panel.show_key')}
              </button>
            </div>
            {existingApiKeyMasked && !apiKey && (
              <span className="text-[11px] text-slate-500">
                {t('page.admin_panel.key_already_stored_hint')}
              </span>
            )}
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              {t('page.admin_panel.username_label')} <span className="font-normal text-slate-400">{t('page.admin_panel.username_hint')}</span>
            </span>
            <input
              type="text"
              value={username}
              onChange={e => setUsername(e.currentTarget.value)}
              placeholder={t('page.admin_panel.optional_placeholder')}
              className="h-9 rounded-md border border-slate-300 px-3 text-[13px]"
              data-input="username"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
              {t('page.admin_panel.base_url_label')} <span className="font-normal text-slate-400">{t('page.admin_panel.base_url_hint')}</span>
            </span>
            <input
              type="url"
              value={baseUrl}
              onChange={e => setBaseUrl(e.currentTarget.value)}
              placeholder="https://api.example.com"
              className="h-9 rounded-md border border-slate-300 px-3 text-[13px]"
              data-input="baseUrl"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.admin_panel.notes_label')}</span>
            <textarea
              value={notes}
              onChange={e => setNotes(e.currentTarget.value)}
              rows={2}
              placeholder={t('page.admin_panel.notes_placeholder')}
              className="rounded-md border border-slate-300 px-3 py-2 text-[12px]"
              data-input="notes"
            />
          </label>

          <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-600">
            {t('page.admin_panel.credentials_stored_note')}
          </p>
          {error && (
            <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700" role="alert">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            className="rounded-md border border-slate-300 bg-white px-4 py-2 text-[13px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-60"
          >{t('button.cancel')}</button>
          <button
            type="button"
            onClick={() => onSave({
              apiKey:   apiKey.trim()   || undefined,
              baseUrl:  baseUrl.trim()  || undefined,
              username: username.trim() || undefined,
              notes:    notes.trim()    || undefined,
            })}
            disabled={!canSave || saving}
            className="rounded-md bg-blue-600 px-4 py-2 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
          >{saving ? t('page.admin_panel.saving') : t('page.admin_panel.save_credentials')}</button>
        </div>
      </div>
    </div>
  )
}

// Dedicated SMTP configuration modal — the generic one has only (host, user,
// key, notes); SMTP needs port + from + TLS in a first-class form. Internally
// the fields still map onto the same credential row:
//   • host     → baseUrl
//   • port     → notes.port   (JSON)
//   • user     → username
//   • password → apiKey
//   • from     → notes.from   (JSON)
//   • secure   → notes.secure (JSON)
function SmtpCredentialsModal({
  initial,
  existingApiKeyMasked,
  saving,
  error,
  onCancel,
  onSave,
}: {
  initial:              ApiCredentialsDraft
  existingApiKeyMasked: string | null
  saving:               boolean
  error:                string | null
  onCancel:             () => void
  onSave:               (next: ApiCredentialsDraft) => void
}) {
  const parsedNotes = (() => {
    if (!initial.notes) return { port: 587 as number, secure: false, from: '' }
    try {
      const obj = JSON.parse(initial.notes) as { port?: unknown; secure?: unknown; from?: unknown }
      const port = typeof obj.port === 'number' ? obj.port : typeof obj.port === 'string' ? Number.parseInt(obj.port, 10) : 587
      const secure = typeof obj.secure === 'boolean' ? obj.secure : obj.secure === 'true'
      const from = typeof obj.from === 'string' ? obj.from : ''
      return { port: Number.isFinite(port) ? port : 587, secure, from }
    } catch {
      return { port: 587 as number, secure: false, from: '' }
    }
  })()

  const [host, setHost]     = useState(initial.baseUrl  ?? '')
  const [port, setPort]     = useState<number>(parsedNotes.port)
  const [user, setUser]     = useState(initial.username ?? '')
  const [pass, setPass]     = useState('')
  const [from, setFrom]     = useState(parsedNotes.from)
  const [secure, setSecure] = useState<boolean>(parsedNotes.secure)
  const [reveal, setReveal] = useState(false)

  const canSave =
    (existingApiKeyMasked !== null || pass.trim().length > 0) &&
    host.trim().length > 0 && user.trim().length > 0 && from.trim().length > 0 && Number.isFinite(port)

  const handleSave = () => {
    const notesPayload = JSON.stringify({ port, secure, from: from.trim() })
    onSave({
      baseUrl:  host.trim(),
      username: user.trim(),
      apiKey:   pass.trim() || undefined,                     // undefined = keep existing
      notes:    notesPayload,
    })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-6"
      onClick={onCancel}
      data-modal="smtp-credentials"
    >
      <div
        className="mt-16 w-full max-w-md rounded-lg bg-white shadow-xl"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cfg-smtp-title"
      >
        <div className="flex items-start justify-between border-b border-slate-200 px-5 py-3">
          <div>
            <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Configure</p>
            <h3 id="cfg-smtp-title" className="text-[16px] font-bold text-slate-900">Email SMTP</h3>
            <p className="mt-1 text-[12px] text-slate-500">Outbound email for password resets, invitations, and Master Library share codes.</p>
          </div>
          <button type="button" onClick={onCancel} aria-label="Close" className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700">✕</button>
        </div>

        <div className="flex flex-col gap-3 px-5 py-4">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">SMTP host</span>
            <input value={host} onChange={e => setHost(e.currentTarget.value)} placeholder="smtp.sendgrid.net"
              className="h-9 rounded-md border border-slate-300 px-3 font-mono text-[13px]" data-field="host" />
          </label>

          <div className="grid grid-cols-3 gap-3">
            <label className="col-span-1 flex flex-col gap-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Port</span>
              <input type="number" value={port} onChange={e => setPort(Number.parseInt(e.currentTarget.value, 10) || 0)}
                min={1} max={65535}
                className="h-9 rounded-md border border-slate-300 px-3 font-mono text-[13px]" data-field="port" />
            </label>
            <label className="col-span-2 flex items-end gap-2">
              <input type="checkbox" checked={secure} onChange={e => setSecure(e.currentTarget.checked)}
                className="mb-2 h-4 w-4" data-field="secure" id="smtp-secure" />
              <span className="mb-1.5 text-[12px] text-slate-700">
                Use TLS (<code className="font-mono text-[11px]">secure: true</code>, port 465 — otherwise STARTTLS on 587)
              </span>
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Username</span>
            <input value={user} onChange={e => setUser(e.currentTarget.value)} placeholder="apikey"
              autoComplete="off"
              className="h-9 rounded-md border border-slate-300 px-3 font-mono text-[13px]" data-field="username" />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">Password</span>
            <div className="flex items-center gap-2">
              <input type={reveal ? 'text' : 'password'} value={pass} onChange={e => setPass(e.currentTarget.value)}
                placeholder={existingApiKeyMasked ? `Leave blank to keep ${existingApiKeyMasked}` : 'SMTP password or API key'}
                autoComplete="new-password"
                className="h-9 flex-1 rounded-md border border-slate-300 px-3 font-mono text-[13px]" data-field="password" />
              <button type="button" onClick={() => setReveal(r => !r)}
                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50">
                {reveal ? 'Hide' : 'Show'}
              </button>
            </div>
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">From address</span>
            <input value={from} onChange={e => setFrom(e.currentTarget.value)} placeholder="noreply@yourorg.com"
              className="h-9 rounded-md border border-slate-300 px-3 font-mono text-[13px]" data-field="from" />
            <span className="text-[10px] text-slate-500">Appears in the From header of every password-reset, invite and share-code email.</span>
          </label>

          {error && (
            <p className="rounded-md border border-rose-200 bg-rose-50 px-2 py-1.5 text-[11px] text-rose-800">{error}</p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3">
          <button type="button" onClick={onCancel} className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50">Cancel</button>
          <button type="button" onClick={handleSave} disabled={!canSave || saving}
            className="rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-60"
            style={{ backgroundColor: canSave ? PLATFORM_ACCENT.primary : '#94A3B8' }}>
            {saving ? 'Saving…' : 'Save credentials'}
          </button>
        </div>
      </div>
    </div>
  )
}

// -------------- Screen shell --------------

export function AdminPanel() {
  const { t } = useTranslation()
  const currentUser = usePlatformStore(s => s.currentUser)
  const setConfig   = usePlatformStore(s => s.setConfig)

  // ?tab=<key> opens that tab (AI Debug's "Fix →" for a missing AI engine links to ?tab=ai-engine).
  const [activeTab, setActiveTab] = useState<TabKey>(() => {
    const asked = new URLSearchParams(window.location.search).get('tab')
    return TABS.some(tab => tab.key === asked) ? asked as TabKey : 'branding'
  })
  // The top bar reads "Administrative Panel / <this tab>".
  useTopNavSection('/admin', t(TABS.find(tab => tab.key === activeTab)?.labelKey ?? TABS[0]!.labelKey))
  const [aiDraft,   setAiDraft]   = useState<AiDraft | null>(null)
  // AI engine changes save themselves a moment after the last one (no Save button): 'saved' once the server has them.
  const [aiSaved,   setAiSaved]   = useState(false)
  const [aiWaiting, setAiWaiting] = useState(false)     // a change is waiting for its save to start
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const qc = useQueryClient()

  const { data: config, isError: configFailed, refetch: refetchConfig } = useQuery({
    queryKey: ['platform-config'],
    queryFn:  () => platformApi.getConfig(),
  })
  useEffect(() => { if (config) setConfig(config) }, [config, setConfig])

  const aiDraftEffective = aiDraft ?? (config ? draftOf(config) : null)

  const saveAi = useMutation({
    mutationFn: (body: AiDraft) => platformApi.saveAiEngine(body),
    onSuccess: async (_r, sent) => {
      // Also invalidate ai-readiness so the admin screens' banner +
      // the New Document wizard's gate update immediately after a key
      // lands, rather than waiting out the 30s hook staleTime.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['platform-config'] }),
        qc.invalidateQueries({ queryKey: ['ai-readiness'] }),
        qc.invalidateQueries({ queryKey: ['ai-engines'] }),
      ])
      // The reloaded settings now show it: drop the draft — unless a newer change is already on screen.
      setAiDraft(cur => (cur === sent ? null : cur))
      setAiSaved(true)
    },
  })

  // Each change: shown at once, saved 600 ms after the last one (a drag of chips or several picks is one save).
  const changeAi = (d: AiDraft) => {
    if (config && sameDraft(d, aiDraftEffective ?? draftOf(config))) return
    setAiDraft(d)
    setAiSaved(false)
    setAiWaiting(true)
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => { saveTimer.current = null; setAiWaiting(false); saveAi.mutate(d) }, 600)
  }
  // Leaving the page with a change still waiting: save it now rather than lose it.
  const pending = useRef<AiDraft | null>(null)
  pending.current = saveTimer.current ? aiDraft : null
  useEffect(() => () => {
    if (saveTimer.current && pending.current) { clearTimeout(saveTimer.current); void platformApi.saveAiEngine(pending.current).catch(() => undefined) }
  }, [])
  const aiStatus = aiWaiting || saveAi.isPending ? 'saving' : saveAi.isError ? 'error' : aiSaved ? 'saved' : null

  return (
    <div className="bg-slate-50" data-screen="admin-panel">
      <div className="flex flex-col gap-4" style={{ maxWidth: 1280, padding: '20px 32px 48px' }}>

        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-6">
          <div>
            <h1 className="text-[22px] font-bold text-slate-900" style={{ margin: 0 }}>{t('page.admin_panel.title')}</h1>
            <p className="mt-1 font-mono text-xs" style={{ color: '#64748B' }} data-current-user>
              {t('page.admin_panel.user_admin_client', { name: currentUser.name, client: config?.clientName ?? '—' })}
            </p>
          </div>
          {/* Changes save themselves; this says where that is. */}
          {aiStatus && aiStatus !== 'error' && (
            <span
              className="inline-flex items-center gap-1.5 text-[12px] font-semibold"
              style={{ color: aiStatus === 'saving' ? '#475569' : '#166534' }}
              role="status"
              data-autosave-status={aiStatus}
            >
              <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: aiStatus === 'saving' ? '#94A3B8' : '#16A34A' }} />
              {aiStatus === 'saving' ? t('page.admin_panel.saving') : t('page.admin_panel.ai_settings_saved_note')}
            </span>
          )}
        </div>

        {saveAi.isError && (
          <p className="rounded-md bg-red-50 p-2.5 text-[13px] font-semibold text-red-800" role="alert" data-save-error>
            {t('page.admin_panel.err_save_ai_settings', { message: describeApiError(saveAi.error).message })}
          </p>
        )}

        {/* Two-column: settings nav + content */}
        <div className="grid gap-4" style={{ gridTemplateColumns: '240px 1fr' }}>

          {/* Left settings nav */}
          <aside
            className="flex flex-col gap-1 rounded-lg border border-slate-200 bg-white p-2"
            data-settings-nav
            data-tab-count={TABS.length}
          >
            {TABS.map(tab => {
              const isActive = tab.key === activeTab
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setActiveTab(tab.key)}
                  data-settings-tab={tab.key}
                  data-active={isActive || undefined}
                  className="rounded-md px-3 py-2 text-left text-[13px] font-semibold transition-colors"
                  style={{
                    backgroundColor: isActive ? PLATFORM_ACCENT.primary : 'transparent',
                    color:           isActive ? '#FFFFFF' : '#334155',
                  }}
                >{t(tab.labelKey)}</button>
              )
            })}
          </aside>

          {/* Right content panel */}
          <section className="flex flex-col gap-4 rounded-lg border border-slate-200 bg-white p-5" data-settings-content>
            {!config && !configFailed && <p className="text-[13px] text-slate-500">{t('page.admin_panel.loading_configuration')}</p>}
            {!config && configFailed && (
              <div className="rounded-md bg-red-50 p-3 text-[13px] text-red-800" data-config-error>
                {t('page.admin_panel.err_load_config')}{' '}
                <button type="button" onClick={() => { void refetchConfig() }} className="font-semibold underline">{t('page.admin_panel.try_again')}</button>
              </div>
            )}
            {config && aiDraftEffective && activeTab === 'ai-engine' && <AIEngineTab draft={aiDraftEffective} onDraft={changeAi} />}
            {config && activeTab === 'voice'              && <VoiceTab             config={config} />}
            {config && activeTab === 'ectd'               && <EctdTab              config={config} />}
            {config && activeTab === 'external-apis'      && <ExternalApisTab      config={config} onChange={() => undefined} />}
            {activeTab === 'licensing'                     && <LicensingTab />}
            {activeTab === 'branding'                      && <BrandingTab />}
            {activeTab === 'localisation'                  && <LocalisationTab />}
            {activeTab === 'sso'                           && <SsoTab />}
          </section>
        </div>
      </div>
    </div>
  )
}
