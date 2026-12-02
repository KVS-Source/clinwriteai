// Admin Panel -> AI engine: one card per engine (Anthropic / OpenAI / Gemini) for the IT admin's company.
//
// Each card: the engine's API key (masked; saved at once, scoped to the company — a company without its own key uses
// the platform key), a Test connection button whose result shows right under the key, and — once the engine has a
// key — its Enabled models: a multi-select field of chips (drag to reorder; the first chip is the engine's default)
// with a searchable list that opens above it, over the built-in options, the models the key can use (live from the
// engine, tidied the same way for every engine) and any other model id typed in the search.
// AI calls may only use enabled models. "Use as default" makes the engine the company default. Model and default changes are part of the page's
// "Save changes" (PUT /admin/config/ai-engine); keys are saved on their own (PUT /admin/external-apis/:engine/credentials).
//
// Section drafting runs on Claude only, so the card list says which Claude model drafting uses.

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { AiEngineLastTest, AiEngineSaveBody, AiEngineView, AiEnginesView, AiModelOption } from '@platform/types'
import { PLATFORM_ACCENT } from '@platform/types'
import { platformApi } from '../api/platformApi'
import { describeApiError } from '../../api'

type Draft = AiEngineSaveBody

/** Which engine a model id belongs to (mirrors providerOf in the API's config/ai-providers.ts). */
export function engineOf(model: string | null | undefined): string | null {
  const m = (model ?? '').trim().toLowerCase()
  if (m.startsWith('claude-')) return 'anthropic'
  if (/^(gpt-|chatgpt-|o\d)/.test(m)) return 'openai'
  if (m.startsWith('gemini-')) return 'gemini'
  return null
}

function formatUTC(iso: string): string {
  const d = new Date(iso)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`
}

const modelName = (id: string, options: AiModelOption[]) => options.find(o => o.id === id)?.label ?? id

export function AiEnginesSection({ draft, onDraft }: { draft: Draft; onDraft: (d: Draft) => void }) {
  const { t } = useTranslation()
  const { data, isLoading, error } = useQuery({ queryKey: ['ai-engines'], queryFn: () => platformApi.getAiEngines(), retry: false })

  if (isLoading) return <p className="text-[13px] text-slate-600" data-ai-engines-loading>{t('page.admin_panel.engines.loading')}</p>
  if (error || !data) {
    return <p className="rounded-md bg-red-50 p-3 text-[13px] text-red-700" role="alert">{t('page.admin_panel.engines.load_failed', { message: error ? describeApiError(error).message : '' })}</p>
  }
  return <EngineList view={data} draft={draft} onDraft={onDraft} />
}

function EngineList({ view, draft, onDraft }: { view: AiEnginesView; draft: Draft; onDraft: (d: Draft) => void }) {
  const { t } = useTranslation()
  const engineModels: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...view.settings.engineModels, ...(draft.engineModels ?? {}) })) if (v) engineModels[k] = v
  const chosenFor = (e: AiEngineView) => engineModels[e.id] ?? e.defaultModel
  const defaultEngine = engineOf(draft.default)
  // Each engine's enabled models (the draft's, else the saved ones), its default model first.
  const enabledFor = (e: AiEngineView): string[] => {
    const list = draft.enabledModels?.[e.id] ?? e.enabledModels
    const def = chosenFor(e)
    return [def, ...list.filter(m => m !== def)]
  }
  const allEnabled = () => Object.fromEntries(view.engines.map(e => [e.id, enabledFor(e)])) as Record<string, string[]>

  // Models enabled, removed or reordered. The first is the engine's default; on the default engine the company default
  // follows. A fallback that is no longer enabled (or is now the default) moves to the next enabled model.
  const setEnabled = (e: AiEngineView, list: string[]) => {
    if (list.length === 0) return
    const enabled = { ...allEnabled(), [e.id]: list }
    const engineDefault = list[0]!
    const companyDefault = defaultEngine === e.id ? engineDefault : draft.default
    let fallback = draft.fallback
    const fallbackGone = engineOf(fallback) === e.id && !list.includes(fallback)
    if (fallbackGone || fallback === companyDefault) {
      fallback = fallbackChoices(enabled, companyDefault)[0]?.id ?? (fallback === companyDefault ? draft.default : fallback)
    }
    onDraft({ ...draft, default: companyDefault, fallback, engineModels: { ...engineModels, [e.id]: engineDefault }, enabledModels: enabled })
  }
  const makeDefault = (e: AiEngineView) => {
    const model = chosenFor(e)
    if (model === draft.default) return
    onDraft({ ...draft, engineModels, enabledModels: allEnabled(), default: model, fallback: draft.fallback === model ? draft.default : draft.fallback })
  }

  // Fallback: an enabled model of an engine that has a key (or the default's engine), except the default itself.
  function fallbackChoices(enabled: Record<string, string[]>, companyDefault = draft.default) {
    const out: Array<{ id: string; label: string; engine: string }> = []
    for (const e of view.engines) {
      if (!e.key.hasKey && e.id !== engineOf(companyDefault)) continue
      for (const id of enabled[e.id] ?? []) {
        if (id !== companyDefault && !out.some(o => o.id === id)) out.push({ id, label: modelName(id, e.models), engine: e.label })
      }
    }
    return out
  }

  const claude = view.engines.find(e => e.id === 'anthropic')
  const draftingModel = defaultEngine === 'anthropic' ? draft.default : (engineModels.anthropic ?? view.draftingModel)

  const fallbackOptions = fallbackChoices(allEnabled())
  if (draft.fallback && draft.fallback !== draft.default && !fallbackOptions.some(o => o.id === draft.fallback)) {
    fallbackOptions.push({ id: draft.fallback, label: draft.fallback, engine: '' })
  }

  return (
    <section className="flex flex-col gap-3" data-ai-engines data-scope={view.scope}>
      <div>
        <h3 className="text-[14px] font-semibold text-slate-900">{t('page.admin_panel.engines.title')}</h3>
        <p className="mt-0.5 text-[12px] text-slate-600">{t('page.admin_panel.engines.subtitle')}</p>
        <p className="mt-0.5 text-[12px] text-slate-500" data-engines-scope>
          {t(view.scope === 'company' ? 'page.admin_panel.engines.scope_company' : 'page.admin_panel.engines.scope_platform')}
        </p>
      </div>

      <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }} data-engine-grid>
        {view.engines.map(e => (
          <EngineCard
            key={e.id}
            engine={e}
            scope={view.scope}
            chosen={chosenFor(e)}
            enabled={enabledFor(e)}
            isDefault={defaultEngine === e.id}
            changed={defaultEngine === e.id && draft.default !== view.settings.default}
            onEnabled={list => setEnabled(e, list)}
            onMakeDefault={() => makeDefault(e)}
          />
        ))}
      </div>

      <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-700" data-drafting-note>
        {t('page.admin_panel.engines.drafting_note', { model: draftingModel })}
        {claude && !claude.key.hasKey && (
          <span className="mt-1 block font-semibold text-amber-800" data-drafting-needs-claude>{t('page.admin_panel.engines.drafting_needs_claude')}</span>
        )}
      </div>

      <label className="block rounded-lg border border-slate-200 bg-white p-4" data-fallback-row>
        <span className="block font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.fallback_engine')}</span>
        <select
          value={draft.fallback}
          onChange={ev => onDraft({ ...draft, engineModels, enabledModels: allEnabled(), fallback: ev.target.value })}
          data-fallback-select
          className="mt-1 h-9 w-full max-w-md rounded-md border border-slate-300 bg-white px-2 text-[14px] font-semibold text-slate-900"
        >
          {fallbackOptions.map(o => <option key={o.id} value={o.id}>{o.engine ? `${o.label} — ${o.engine}` : o.label}</option>)}
        </select>
        <span className="mt-1 block text-[12px] text-slate-600">{t('page.admin_panel.fallback_hint')}</span>
      </label>
    </section>
  )
}

type ShownTest = AiEngineLastTest & { typed?: boolean }

function EngineCard({ engine, scope, chosen, enabled, isDefault, changed, onEnabled, onMakeDefault }: {
  engine: AiEngineView
  scope: AiEnginesView['scope']
  chosen: string
  enabled: string[]
  isDefault: boolean
  changed: boolean
  onEnabled: (models: string[]) => void
  onMakeDefault: () => void
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [draftKey, setDraftKey] = useState('')
  const [reveal, setReveal] = useState(false)
  const [keyError, setKeyError] = useState<string | null>(null)
  const [shown, setShown] = useState<ShownTest | null>(engine.lastTest)

  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['ai-engines'] }),
    qc.invalidateQueries({ queryKey: ['ai-engine-models', engine.id] }),
    qc.invalidateQueries({ queryKey: ['ai-readiness'] }),
    qc.invalidateQueries({ queryKey: ['external-api-credentials'] }),
  ])
  const closeEditor = () => { setEditing(false); setDraftKey(''); setReveal(false); setKeyError(null) }

  const saveKey = useMutation({
    mutationFn: (apiKey: string) => platformApi.saveExternalApiCredentials(engine.id, { apiKey }),
    onSuccess: async () => { closeEditor(); await refresh() },
    onError: err => setKeyError(describeApiError(err).message),
  })
  const removeKey = useMutation({
    mutationFn: () => platformApi.deleteExternalApiCredentials(engine.id),
    onSuccess: async () => { setShown(null); await refresh() },
    onError: err => setKeyError(describeApiError(err).message),
  })
  const typedKey = editing ? draftKey.trim() : ''
  const test = useMutation({
    mutationFn: () => platformApi.testAiEngine(engine.id, { model: chosen, ...(typedKey && { apiKey: typedKey }) }),
    onSuccess: r => {
      setShown({ status: r.status, model: r.model, latency: r.latency, message: r.message, testedAt: r.testedAt, typed: r.keyTested === 'typed' })
      if (r.status === 'connected') void qc.invalidateQueries({ queryKey: ['ai-readiness'] })
    },
    onError: err => setShown({ status: 'failed', model: chosen, latency: null, message: describeApiError(err).message, testedAt: new Date().toISOString() }),
  })

  const { hasKey, masked, source, updatedAt } = engine.key
  // A company can remove only its own key; the platform key belongs to the platform's IT admin.
  const canRemove = hasKey && (source === 'company' || scope === 'platform')

  return (
    <div
      className="flex flex-col gap-3 rounded-lg bg-white p-4"
      style={{ border: `${isDefault ? 2 : 1}px solid ${isDefault ? PLATFORM_ACCENT.primary : '#E2E8F0'}`, boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}
      data-engine-card={engine.id}
      data-engine-active={isDefault || undefined}
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-[14px] font-bold text-slate-900">{engine.label}</p>
          <p className="mt-0.5 font-mono text-[10px] text-slate-500">{t('page.admin_panel.engines.key_where', { where: engine.keyUrl })}</p>
        </div>
        {isDefault ? (
          <span className="inline-flex flex-none items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium" style={{ backgroundColor: '#F0FDF4', color: '#166534', border: '1px solid #BBF7D0' }} data-engine-default-chip>
            ✓ {t('page.admin_panel.engines.default_chip')}{changed ? t('page.admin_panel.not_saved_yet_suffix') : ''}
          </span>
        ) : (
          <button
            type="button"
            onClick={onMakeDefault}
            disabled={!hasKey}
            title={hasKey ? undefined : t('page.admin_panel.engines.default_needs_key')}
            className="h-7 flex-none rounded-md border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            data-make-default
          >{t('page.admin_panel.engines.make_default')}</button>
        )}
      </div>

      {/* API key + Test connection; the result shows right under the key. */}
      <div data-engine-key>
        <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.engines.api_key')}</p>
        {editing ? (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <input
              type={reveal ? 'text' : 'password'}
              value={draftKey}
              onChange={ev => { setDraftKey(ev.target.value); setKeyError(null) }}
              placeholder={t('page.admin_panel.engines.paste_key', { hint: engine.keyPlaceholder })}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={saveKey.isPending}
              className="h-8 min-w-[160px] flex-1 rounded-md border border-slate-300 bg-white px-2 font-mono text-[12px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100 disabled:opacity-50"
              data-engine-key-input
            />
            <button type="button" onClick={() => setReveal(r => !r)} className="h-8 rounded-md border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-slate-50">
              {reveal ? t('page.admin_panel.engines.hide') : t('page.admin_panel.engines.show')}
            </button>
            <button
              type="button"
              onClick={() => { if (!draftKey.trim()) { setKeyError(t('page.admin_panel.engines.err_key_required')); return } saveKey.mutate(draftKey.trim()) }}
              disabled={saveKey.isPending || !draftKey.trim()}
              className="h-8 rounded-md px-3 text-[12px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              style={{ backgroundColor: PLATFORM_ACCENT.primary }}
              data-engine-key-save
            >{saveKey.isPending ? t('page.admin_panel.engines.saving') : t('page.admin_panel.engines.save_key')}</button>
            <button type="button" onClick={closeEditor} disabled={saveKey.isPending} className="h-8 rounded-md border border-slate-300 bg-white px-2 text-[12px] text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {t('page.admin_panel.engines.cancel')}
            </button>
          </div>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {hasKey ? (
              <>
                <code className="rounded bg-slate-100 px-2 py-1 font-mono text-[11px] text-slate-700" data-engine-key-masked>{masked ?? '••••'}</code>
                <span className="rounded bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600" data-engine-key-source={source ?? undefined}>
                  {t(source === 'company' ? 'page.admin_panel.engines.key_company' : 'page.admin_panel.engines.key_platform')}
                </span>
                {updatedAt && <span className="font-mono text-[10px] text-slate-500">{t('page.admin_panel.engines.key_updated', { time: formatUTC(updatedAt) })}</span>}
              </>
            ) : (
              <span className="rounded bg-amber-50 px-2 py-1 font-mono text-[11px] text-amber-900" data-engine-key-missing>{t('page.admin_panel.engines.key_not_set')}</span>
            )}
            <div className="ml-auto flex items-center gap-2">
              <button type="button" onClick={() => setEditing(true)} className="h-8 rounded-md border border-slate-300 bg-white px-3 text-[12px] font-semibold text-slate-700 hover:bg-slate-50" data-engine-key-edit>
                {hasKey ? t('page.admin_panel.engines.replace_key') : t('page.admin_panel.engines.set_key')}
              </button>
              {canRemove && (
                <button
                  type="button"
                  onClick={() => { if (window.confirm(t('page.admin_panel.engines.confirm_remove', { engine: engine.label }))) removeKey.mutate() }}
                  disabled={removeKey.isPending}
                  className="h-8 rounded-md border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
                  data-engine-key-remove
                >{t('page.admin_panel.engines.remove_key')}</button>
              )}
            </div>
          </div>
        )}
        {source === 'platform' && scope === 'company' && !editing && (
          <p className="mt-1 text-[11px] text-slate-500">{t('page.admin_panel.engines.key_platform_hint')}</p>
        )}
        {keyError && <p className="mt-1 text-[11px] text-red-600" role="alert">{keyError}</p>}

        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => test.mutate()}
            disabled={test.isPending}
            className="h-8 rounded-md px-3 text-[12px] font-semibold text-white disabled:cursor-wait disabled:opacity-60"
            style={{ backgroundColor: PLATFORM_ACCENT.primary }}
            data-engine-test-button
          >{test.isPending ? t('page.admin_panel.testing') : t('page.admin_panel.test_connection')}</button>
          {typedKey && <span className="text-[11px] text-slate-500">{t('page.admin_panel.engines.test_typed_hint')}</span>}
        </div>
        <TestResult shown={shown} pending={test.isPending} model={chosen} />
      </div>

      {hasKey
        ? <EnabledModelsPicker engine={engine} enabled={enabled} onEnabled={onEnabled} />
        : <p className="text-[11px] text-slate-500" data-engine-models-need-key>{t('page.admin_panel.engines.models_need_key')}</p>}
    </div>
  )
}

function TestResult({ shown, pending, model }: { shown: ShownTest | null; pending: boolean; model: string }) {
  const { t } = useTranslation()
  const kind = pending ? 'testing' : shown ? (shown.status === 'connected' ? 'connected' : shown.status === 'not-configured' ? 'not-configured' : 'failed') : 'never-tested'
  const tone = {
    testing:          { fg: '#475569', bg: PLATFORM_ACCENT.bgTint, border: PLATFORM_ACCENT.borderMedium },
    connected:        { fg: '#166534', bg: '#F0FDF4', border: '#BBF7D0' },
    failed:           { fg: '#B91C1C', bg: '#FEF2F2', border: '#FECACA' },
    'not-configured': { fg: '#B45309', bg: '#FFFBEB', border: '#FDE68A' },
    'never-tested':   { fg: '#475569', bg: '#F8FAFC', border: '#E2E8F0' },
  }[kind]
  const testedModel = shown?.model ?? model
  const headline =
    kind === 'testing'          ? t('page.admin_panel.engines.testing', { model })
    : kind === 'connected'      ? (shown!.latency !== null
                                    ? t('page.admin_panel.engines.result_connected', { model: testedModel, latency: shown!.latency })
                                    : t('page.admin_panel.engines.result_connected_no_latency', { model: testedModel }))
    : kind === 'failed'         ? t('page.admin_panel.engines.result_failed', { model: testedModel })
    : kind === 'not-configured' ? t('page.admin_panel.engines.result_not_configured')
    :                             t('page.admin_panel.engines.result_never')
  const detail = !pending && shown
    ? [shown.status !== 'connected' ? shown.message : null, `${t('page.admin_panel.engines.tested_at', { time: formatUTC(shown.testedAt) })}${shown.typed ? t('page.admin_panel.engines.typed_key_suffix') : ''}`].filter(Boolean).join(' · ')
    : ''
  return (
    <div className="mt-2 rounded-md px-3 py-2" style={{ backgroundColor: tone.bg, border: `1px solid ${tone.border}` }} role="status" aria-live="polite" data-engine-test-result data-connection-status={kind}>
      <p className="text-[12px] font-semibold" style={{ color: tone.fg }}>{headline}</p>
      {detail && <p className="mt-0.5 break-words font-mono text-[10px] text-slate-600" data-connection-detail>{detail}</p>}
    </div>
  )
}

interface PickerRow { id: string; label: string; group: 'recommended' | 'available' | 'custom' | 'add' }

/**
 * Enabled models: chips in the field (× removes, drag — or Alt+←/→ on a focused chip — reorders; the first chip is
 * the engine's default) and a list that opens above the field, with a search box. Picking a row turns that model on
 * or off; a model id typed in the search that no list has can be added.
 */
function EnabledModelsPicker({ engine, enabled, onEnabled }: {
  engine: AiEngineView
  enabled: string[]
  onEnabled: (models: string[]) => void
}) {
  const { t } = useTranslation()
  const models = useQuery({
    queryKey: ['ai-engine-models', engine.id],
    queryFn: () => platformApi.listAiEngineModels(engine.id),
    staleTime: 5 * 60_000,
    retry: false,
  })
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [notice, setNotice] = useState<string | null>(null)
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<number | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)

  // Close on a click outside or Escape.
  useEffect(() => {
    if (!open) return
    const onDown = (ev: MouseEvent) => { if (box.current && !box.current.contains(ev.target as Node)) setOpen(false) }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [open])
  useEffect(() => { if (open) search.current?.focus() }, [open])

  // Same shape for every engine: the built-in (recommended) models, then the others the key can use, then ids typed in.
  const recommended = engine.models
  const live = models.data?.source === 'live' ? models.data.models.filter(m => !recommended.some(r => r.id === m.id)) : []
  const known = [...recommended, ...live]
  const labelOf = (id: string) => modelName(id, known)
  const q = query.trim().toLowerCase()
  const matches = (m: AiModelOption) => !q || m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)
  const rows: PickerRow[] = [
    ...recommended.filter(matches).map(m => ({ ...m, group: 'recommended' as const })),
    ...live.filter(matches).map(m => ({ ...m, group: 'available' as const })),
    ...enabled.filter(id => !known.some(m => m.id === id)).map(id => ({ id, label: id })).filter(matches).map(m => ({ ...m, group: 'custom' as const })),
  ]
  const typedId = query.trim()
  if (typedId && engineOf(typedId) === engine.id && !rows.some(r => r.id === typedId) && !known.some(m => m.id === typedId) && !enabled.includes(typedId)) {
    rows.push({ id: typedId, label: typedId, group: 'add' })
  }
  const activeIndex = Math.min(active, Math.max(rows.length - 1, 0))

  const pick = (row: PickerRow) => {
    setNotice(null)
    if (enabled.includes(row.id)) {
      if (enabled.length === 1) { setNotice(t('page.admin_panel.engines.last_model_hint')); return }
      onEnabled(enabled.filter(x => x !== row.id))
    } else {
      onEnabled([...enabled, row.id])
      if (row.group === 'add') setQuery('')
    }
  }
  const remove = (id: string) => {
    if (enabled.length === 1) { setNotice(t('page.admin_panel.engines.last_model_hint')); return }
    setNotice(null)
    onEnabled(enabled.filter(x => x !== id))
  }
  const move = (from: number, to: number) => {
    if (from === to || to < 0 || to >= enabled.length) return
    const next = [...enabled]
    const [m] = next.splice(from, 1)
    next.splice(to, 0, m!)
    onEnabled(next)
  }
  const onSearchKey = (ev: React.KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === 'ArrowDown') { ev.preventDefault(); setActive(i => Math.min(i + 1, rows.length - 1)) }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); setActive(i => Math.max(i - 1, 0)) }
    else if (ev.key === 'Enter') {
      ev.preventDefault()
      const row = rows[activeIndex]
      if (row) pick(row)
      else if (typedId) setNotice(t('page.admin_panel.engines.err_wrong_engine', { model: typedId, engine: engine.label }))
    }
  }

  const groupTitle: Record<PickerRow['group'], string> = {
    recommended: t('page.admin_panel.engines.group_recommended'),
    available:   t('page.admin_panel.engines.group_available'),
    custom:      t('page.admin_panel.engines.group_custom'),
    add:         '',
  }

  return (
    <div ref={box} className="relative" data-engine-models>
      <span className="block font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.engines.enabled_models')}</span>

      {/* The field: one chip per enabled model, in order; the first is the default. */}
      <div
        className="relative mt-1 flex min-h-[40px] flex-wrap items-center gap-1.5 rounded-lg border border-slate-300 bg-white py-1.5 pl-1.5 pr-9"
        onClick={ev => { if (ev.target === ev.currentTarget) setOpen(o => !o) }}
        data-engine-models-field
      >
        {enabled.map((id, i) => (
          <span
            key={id}
            draggable
            tabIndex={0}
            onDragStart={ev => { setDragFrom(i); ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', id) }}
            onDragOver={ev => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'move'; setDragOver(i) }}
            onDragLeave={() => setDragOver(o => (o === i ? null : o))}
            onDrop={ev => { ev.preventDefault(); if (dragFrom !== null) move(dragFrom, i); setDragFrom(null); setDragOver(null) }}
            onDragEnd={() => { setDragFrom(null); setDragOver(null) }}
            onKeyDown={ev => {
              if (ev.altKey && ev.key === 'ArrowLeft') { ev.preventDefault(); move(i, i - 1) }
              else if (ev.altKey && ev.key === 'ArrowRight') { ev.preventDefault(); move(i, i + 1) }
              else if (ev.key === 'Delete' || ev.key === 'Backspace') { ev.preventDefault(); remove(id) }
            }}
            aria-label={t('page.admin_panel.engines.chip_aria', { model: labelOf(id), pos: i + 1, count: enabled.length })}
            title={t('page.admin_panel.engines.drag_hint')}
            className="inline-flex max-w-full cursor-grab select-none items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 text-[12px] font-medium text-slate-800 outline-none focus-visible:ring-2 focus-visible:ring-blue-400 active:cursor-grabbing"
            style={{
              backgroundColor: i === 0 ? PLATFORM_ACCENT.bgTint : '#E2E8F0',
              border: `1px solid ${dragOver === i && dragFrom !== i ? PLATFORM_ACCENT.primary : i === 0 ? PLATFORM_ACCENT.borderMedium : 'transparent'}`,
              opacity: dragFrom === i ? 0.5 : 1,
            }}
            data-engine-model-chip={id}
            data-default={i === 0 || undefined}
          >
            {i === 0 && <span className="rounded-full bg-white px-1.5 text-[9px] font-bold uppercase tracking-wide" style={{ color: PLATFORM_ACCENT.primary }}>{t('page.admin_panel.engines.model_default_chip')}</span>}
            <span className="truncate">{labelOf(id)}</span>
            <button
              type="button"
              onClick={ev => { ev.stopPropagation(); remove(id) }}
              aria-label={t('page.admin_panel.engines.remove_model', { model: labelOf(id) })}
              className="flex h-4 w-4 flex-none items-center justify-center rounded-full bg-slate-400 text-[10px] leading-none text-white hover:bg-slate-600"
              data-engine-model-chip-remove
            >×</button>
          </span>
        ))}
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={t('page.admin_panel.engines.enabled_models')}
          className="absolute right-1.5 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded text-slate-500 hover:bg-slate-100"
          data-engine-models-toggle
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : undefined }}><path d="m6 9 6 6 6-6" /></svg>
        </button>
      </div>
      <p className="mt-1 text-[11px] text-slate-500">{t('page.admin_panel.engines.drag_hint')}</p>
      {notice && <p className="mt-1 text-[11px] text-amber-800" role="status" data-engine-models-notice>{notice}</p>}

      {/* The list opens above the field. */}
      {open && (
        <div className="absolute bottom-full left-0 right-0 z-30 mb-1 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl" data-engine-models-panel>
          <div className="border-b border-slate-100 p-2">
            <input
              ref={search}
              value={query}
              onChange={ev => { setQuery(ev.target.value); setActive(0); setNotice(null) }}
              onKeyDown={onSearchKey}
              placeholder={t('page.admin_panel.engines.search_models')}
              spellCheck={false}
              role="combobox"
              aria-expanded="true"
              aria-controls={`models-${engine.id}`}
              className="h-8 w-full rounded-md border border-slate-300 bg-white px-2 text-[13px] outline-none focus:border-blue-500"
              data-engine-model-search
            />
          </div>
          <ul id={`models-${engine.id}`} role="listbox" aria-multiselectable="true" className="max-h-64 overflow-y-auto py-1">
            {rows.length === 0 && (
              <li className="px-3 py-2 text-[12px] text-slate-500" data-engine-models-empty>
                {typedId && engineOf(typedId) !== engine.id
                  ? t('page.admin_panel.engines.err_wrong_engine', { model: typedId, engine: engine.label })
                  : t('page.admin_panel.engines.no_match')}
              </li>
            )}
            {rows.map((row, i) => {
              const on = enabled.includes(row.id)
              const isActive = i === activeIndex
              const showTitle = row.group !== 'add' && (i === 0 || rows[i - 1]!.group !== row.group)
              return (
                <li key={`${row.group}-${row.id}`} role="presentation">
                  {showTitle && <p className="px-3 pb-1 pt-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-400" data-engine-model-group={row.group}>{groupTitle[row.group]}</p>}
                  <div
                    role="option"
                    aria-selected={on}
                    onMouseEnter={() => setActive(i)}
                    onMouseDown={ev => ev.preventDefault()}
                    onClick={() => pick(row)}
                    className="mx-1 flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5"
                    style={isActive ? { backgroundColor: '#2563EB', color: '#FFFFFF' } : undefined}
                    data-engine-model-option={row.id}
                    data-group={row.group}
                    data-enabled={on || undefined}
                  >
                    <span className="w-4 flex-none text-center text-[13px] font-bold" aria-hidden="true">{on ? '✓' : ''}</span>
                    {row.group === 'add' ? (
                      <span className="text-[13px] font-semibold">{t('page.admin_panel.engines.add_typed', { model: row.id })}</span>
                    ) : (
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{row.label}</span>
                        {row.label !== row.id && <span className="block truncate font-mono text-[10px]" style={{ color: isActive ? '#DBEAFE' : '#64748B' }}>{row.id}</span>}
                      </span>
                    )}
                    {on && enabled[0] === row.id && (
                      <span className="flex-none rounded-full px-1.5 text-[9px] font-bold uppercase tracking-wide" style={{ backgroundColor: isActive ? '#FFFFFF' : PLATFORM_ACCENT.bgTint, color: PLATFORM_ACCENT.primary }}>
                        {t('page.admin_panel.engines.model_default_chip')}
                      </span>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-3 py-2 text-[11px] text-slate-500">
            <span data-engine-models-status={models.data?.source ?? (models.isFetching ? 'loading' : 'catalog')}>
              {models.isFetching ? t('page.admin_panel.engines.loading_models')
                : models.data?.source === 'live' ? t('page.admin_panel.engines.models_live', { count: models.data.models.length })
                : [t('page.admin_panel.engines.models_catalog'), models.data?.message].filter(Boolean).join(' ')}
              {!models.isFetching && (
                <button type="button" onClick={() => void models.refetch()} className="ml-2 underline hover:text-slate-700" data-engine-models-refresh>
                  {t('page.admin_panel.engines.refresh_models')}
                </button>
              )}
            </span>
            <button type="button" onClick={() => setOpen(false)} className="h-7 rounded-md px-3 text-[12px] font-semibold text-white" style={{ backgroundColor: PLATFORM_ACCENT.primary }} data-engine-models-done>
              {t('page.admin_panel.engines.done')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
