// Admin Panel -> AI engine: one card per engine for the IT admin's company — Anthropic, OpenAI and Gemini, then the
// engines the IT admin added with Add engine (Mistral, DeepSeek, Grok, Groq, Together, Fireworks, OpenRouter, a
// self-hosted model, or any other OpenAI-compatible engine at its own address).
//
// Each card: the engine's API key (masked; saved at once, scoped to the company — a company without its own key uses
// the platform key), a Test connection button whose result shows right under the key, and — once the engine has a
// key — its Enabled models: a multi-select field of chips (drag to reorder; the first chip is the engine's default)
// with a searchable list that opens above it, over the built-in options, the models the key can use (live from the
// engine, tidied the same way for every engine) and any other model id typed in the search.
// AI calls may only use enabled models. "Use as default" makes the engine the company default. Model and default changes are part of the page's
// "Save changes" (PUT /admin/config/ai-engine); keys are saved on their own (PUT /admin/external-apis/:engine/credentials).
//
// Documents are drafted with the default model, on any engine; the note under the cards says which. An added engine
// reads the sources' text (not the PDFs themselves), and its model ids carry the engine: 'ai-mistral::mistral-large-latest'.

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { AiEngineLastTest, AiEngineModelList, AiEnginePreset, AiEngineSaveBody, AiEngineView, AiEnginesView, AiModelOption } from '@platform/types'
import { PLATFORM_ACCENT } from '@platform/types'
import { platformApi } from '../api/platformApi'
import { describeApiError } from '../../api'

type Draft = AiEngineSaveBody

const MODEL_SEP = '::'

/** Which engine a model id belongs to (mirrors providerOf in the API's config/ai-providers.ts). */
export function engineOf(model: string | null | undefined): string | null {
  const raw = (model ?? '').trim()
  const at = raw.indexOf(MODEL_SEP)
  if (at > 0) return /^ai-[a-z0-9][a-z0-9-]{0,39}$/.test(raw.slice(0, at)) && raw.length > at + MODEL_SEP.length ? raw.slice(0, at) : null
  const m = raw.toLowerCase()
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

/** The model name without an added engine's prefix. */
const bareModel = (id: string) => (id.includes(MODEL_SEP) ? id.slice(id.indexOf(MODEL_SEP) + MODEL_SEP.length) : id)
const modelName = (id: string, options: AiModelOption[]) => options.find(o => o.id === id)?.label ?? bareModel(id)
/** A model id typed for an engine: an added engine's gets its prefix ('mistral-large-2411' → 'ai-mistral::mistral-large-2411'). */
const typedModelId = (typed: string, engineId: string) => (engineId.startsWith('ai-') && !typed.includes(MODEL_SEP) ? `${engineId}${MODEL_SEP}${typed}` : typed)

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
  const qc = useQueryClient()
  const [adding, setAdding] = useState(false)
  const [added, setAdded] = useState<string | null>(null)
  // A card being dragged by its handle onto the first place (the default engine's), and whether it is over it.
  const [dragging, setDragging] = useState<string | null>(null)
  const [overDefault, setOverDefault] = useState(false)
  // An engine's built-in models and, once loaded, the ones its key can use (for readable names).
  const knownModels = (e: AiEngineView) => [...e.models, ...(qc.getQueryData<AiEngineModelList>(['ai-engine-models', e.id])?.models ?? [])]
  const engineModels: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...view.settings.engineModels, ...(draft.engineModels ?? {}) })) if (v) engineModels[k] = v
  const chosenFor = (e: AiEngineView) => engineModels[e.id] ?? e.defaultModel
  const defaultEngine = engineOf(draft.default)
  // Each engine's enabled models (the draft's, else the saved ones), its default model first.
  const enabledFor = (e: AiEngineView): string[] => {
    const list = draft.enabledModels?.[e.id] ?? e.enabledModels
    const def = chosenFor(e)
    return def ? [def, ...list.filter(m => m !== def)] : list.filter(Boolean)
  }
  const allEnabled = () => Object.fromEntries(view.engines.map(e => [e.id, enabledFor(e)])) as Record<string, string[]>

  // Models enabled, removed or reordered. The first is the engine's default; on the default engine the company default
  // follows. There is no separate fallback model: it is saved as the default (older readers still read the field).
  const setEnabled = (e: AiEngineView, list: string[]) => {
    if (list.length === 0) return
    const enabled = { ...allEnabled(), [e.id]: list }
    const engineDefault = list[0]!
    const companyDefault = defaultEngine === e.id ? engineDefault : draft.default
    onDraft({ ...draft, default: companyDefault, fallback: companyDefault, engineModels: { ...engineModels, [e.id]: engineDefault }, enabledModels: enabled })
  }
  const makeDefault = (e: AiEngineView) => {
    const model = chosenFor(e)
    if (model === draft.default) return
    onDraft({ ...draft, engineModels: { ...engineModels, [e.id]: model }, enabledModels: allEnabled(), default: model, fallback: model })
  }

  // Documents are drafted with the default model, on whichever engine it is.
  const draftingEngine = view.engines.find(e => e.id === defaultEngine)
  const draftingLabel = draftingEngine ? `${modelName(draft.default, knownModels(draftingEngine))} — ${draftingEngine.label}` : draft.default
  // When it fails (or has no key), the next engine with a key takes over, in the order of this page; the default stays.
  const takeOverEngines = view.engines.filter(e => e.configured && e.id !== defaultEngine).map(e => e.label)
  // The default engine's card comes first; the others keep their order (the order they take over in).
  const ordered = [...view.engines.filter(e => e.id === defaultEngine), ...view.engines.filter(e => e.id !== defaultEngine)]
  // Can be made the default: a key (or no key needed) and a model.
  const canBeDefault = (e: AiEngineView) => e.configured && !!chosenFor(e)
  const endDrag = () => { setDragging(null); setOverDefault(false) }
  // However a drag ends (dropped anywhere, Esc, the dragged card turned into the default), nothing stays faded.
  useEffect(() => {
    if (!dragging) return
    const end = () => endDrag()
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => { window.removeEventListener('dragend', end); window.removeEventListener('drop', end) }
  }, [dragging])
  const dropOnDefault = () => {
    const e = view.engines.find(x => x.id === dragging)
    if (e && canBeDefault(e)) makeDefault(e)
    endDrag()
  }

  return (
    <section className="flex flex-col gap-3" data-ai-engines data-scope={view.scope}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[14px] font-semibold text-slate-900">{t('page.admin_panel.engines.title')}</h3>
          <p className="mt-0.5 text-[12px] text-slate-600">{t('page.admin_panel.engines.subtitle')}</p>
          <p className="mt-0.5 text-[12px] text-slate-500" data-engines-scope>
            {t(view.scope === 'company' ? 'page.admin_panel.engines.scope_company' : 'page.admin_panel.engines.scope_platform')}
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1" data-add-engine>
          <button
            type="button"
            onClick={() => { setAdding(true); setAdded(null) }}
            disabled={adding}
            className="inline-flex h-9 items-center gap-1.5 rounded-md border border-dashed px-3 text-[13px] font-semibold hover:bg-slate-50 disabled:opacity-50"
            style={{ borderColor: PLATFORM_ACCENT.primary, color: PLATFORM_ACCENT.primary }}
            data-add-engine-button
          ><span aria-hidden="true" className="text-[16px] leading-none">+</span>{t('page.admin_panel.engines.add_engine')}</button>
          {added && <span className="text-[12px] text-green-700" role="status" data-add-engine-done>{t('page.admin_panel.engines.add_done', { engine: added })}</span>}
        </div>
      </div>

      {adding && <AddEngine view={view} onClose={() => setAdding(false)} onAdded={label => { setAdding(false); setAdded(label) }} />}

      <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }} data-engine-grid>
        {ordered.map(e => (
          <EngineCard
            key={e.id}
            engine={e}
            scope={view.scope}
            chosen={chosenFor(e)}
            enabled={enabledFor(e)}
            isDefault={defaultEngine === e.id}
            onEnabled={list => setEnabled(e, list)}
            onMakeDefault={() => makeDefault(e)}
            drag={defaultEngine === e.id
              ? {
                  // The default card is where a dragged card is dropped to become the default.
                  dropping: !!dragging && dragging !== e.id,
                  over: overDefault,
                  allowed: !!dragging && canBeDefault(view.engines.find(x => x.id === dragging) ?? e),
                  onOver: setOverDefault,
                  onDrop: dropOnDefault,
                }
              : {
                  canDrag: canBeDefault(e),
                  lifted: dragging === e.id,
                  onStart: () => setDragging(e.id),
                  onEnd: endDrag,
                }}
          />
        ))}
      </div>


      <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-700" data-drafting-note data-drafting-engine={defaultEngine ?? undefined}>
        {t('page.admin_panel.engines.drafting_note', { model: draftingLabel })}
        {draftingEngine && !draftingEngine.readsPdf && (
          <span className="mt-1 block text-slate-600" data-drafting-text-only>{t('page.admin_panel.engines.drafting_text_only', { engine: draftingEngine.label })}</span>
        )}
        {draftingEngine && !draftingEngine.configured && (
          <span className="mt-1 block font-semibold text-amber-800" data-drafting-needs-key>
            {takeOverEngines.length > 0
              ? t('page.admin_panel.engines.drafting_no_key_next', { engine: draftingEngine.label, next: takeOverEngines[0] })
              : t('page.admin_panel.engines.drafting_needs_key', { engine: draftingEngine.label })}
          </span>
        )}
        <span className="mt-1 block text-slate-600" data-drafting-failover>
          {takeOverEngines.length > 0
            ? t('page.admin_panel.engines.drafting_failover', { engine: draftingEngine?.label ?? draft.default, engines: takeOverEngines.join(' → ') })
            : t('page.admin_panel.engines.drafting_failover_none', { engine: draftingEngine?.label ?? draft.default })}
        </span>
      </div>
    </section>
  )
}

type ShownTest = AiEngineLastTest & { typed?: boolean }
/** Drag a card by its handle onto the first place to make it the default; the default card is the drop target. */
type CardDrag =
  | { canDrag: boolean; lifted: boolean; onStart: () => void; onEnd: () => void }
  | { dropping: boolean; over: boolean; allowed: boolean; onOver: (over: boolean) => void; onDrop: () => void }

function EngineCard({ engine, scope, chosen, enabled, isDefault, onEnabled, onMakeDefault, drag }: {
  engine: AiEngineView
  scope: AiEnginesView['scope']
  chosen: string
  enabled: string[]
  isDefault: boolean
  onEnabled: (models: string[]) => void
  onMakeDefault: () => void
  drag?: CardDrag
}) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [editing, setEditing] = useState(false)
  const [draftKey, setDraftKey] = useState('')
  const [reveal, setReveal] = useState(false)
  const [keyError, setKeyError] = useState<string | null>(null)
  const [shown, setShown] = useState<ShownTest | null>(engine.lastTest)
  // The server's last test follows the key: a new key drops the old key's result (ai-engines-routes.ts).
  useEffect(() => { setShown(engine.lastTest) }, [engine.lastTest?.testedAt, engine.key.updatedAt])   // eslint-disable-line react-hooks/exhaustive-deps
  // A key just saved is tested straight away, so the card says whether it works.
  const [testSaved, setTestSaved] = useState(false)

  const refresh = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['ai-engines'] }),
    qc.invalidateQueries({ queryKey: ['ai-engine-models', engine.id] }),
    qc.invalidateQueries({ queryKey: ['ai-readiness'] }),
    qc.invalidateQueries({ queryKey: ['external-api-credentials'] }),
  ])
  const closeEditor = () => { setEditing(false); setDraftKey(''); setReveal(false); setKeyError(null) }

  const saveKey = useMutation({
    mutationFn: (apiKey: string) => platformApi.saveExternalApiCredentials(engine.id, { apiKey }),
    onSuccess: async () => { closeEditor(); setShown(null); await refresh(); setTestSaved(true) },
    onError: err => setKeyError(describeApiError(err).message),
  })
  const removeKey = useMutation({
    mutationFn: () => platformApi.deleteExternalApiCredentials(engine.id),
    onSuccess: async () => { setShown(null); await refresh() },
    onError: err => setKeyError(describeApiError(err).message),
  })
  const removeEngine = useMutation({
    mutationFn: () => platformApi.removeAiEngine(engine.id),
    onSuccess: refresh,
    onError: err => setKeyError(describeApiError(err).message),
  })
  const typedKey = editing ? draftKey.trim() : ''
  const test = useMutation({
    mutationFn: () => platformApi.testAiEngine(engine.id, { ...(chosen && { model: chosen }), ...(typedKey && { apiKey: typedKey }) }),
    onSuccess: r => {
      setShown({ status: r.status, model: r.model, latency: r.latency, message: r.message, testedAt: r.testedAt, typed: r.keyTested === 'typed' })
      // It works: the readiness banner, and a "last AI call failed" notice on this card, catch up.
      if (r.status === 'connected') void Promise.all([qc.invalidateQueries({ queryKey: ['ai-readiness'] }), qc.invalidateQueries({ queryKey: ['ai-engines'] })])
    },
    onError: err => setShown({ status: 'failed', model: chosen, latency: null, message: describeApiError(err).message, testedAt: new Date().toISOString() }),
  })

  useEffect(() => {
    if (!testSaved) return
    setTestSaved(false)
    if (chosen) test.mutate()
  }, [testSaved])   // eslint-disable-line react-hooks/exhaustive-deps

  const { hasKey, masked, source, updatedAt } = engine.key
  // A company can remove only its own key; the platform key belongs to the platform's IT admin.
  const canRemove = hasKey && (source === 'company' || scope === 'platform')
  // Ready for AI calls: a key, or (a self-hosted engine) an address that needs none.
  const ready = engine.configured
  const added = engine.added
  // The default can't be deleted: make another engine the default (and save) first.
  const blockDelete = isDefault || engine.isDefault
  const testButton = (
    <button
      type="button"
      onClick={() => test.mutate()}
      disabled={test.isPending || !chosen}
      title={chosen ? undefined : t('page.admin_panel.engines.needs_model')}
      className="h-7 rounded-md px-2.5 text-[11px] font-semibold text-white disabled:cursor-wait disabled:opacity-60"
      style={{ backgroundColor: PLATFORM_ACCENT.primary }}
      data-engine-test-button
    >{test.isPending ? t('page.admin_panel.testing') : t('page.admin_panel.test_connection')}</button>
  )

  const target = drag && 'dropping' in drag ? drag : null
  const handle = drag && 'canDrag' in drag ? drag : null
  // Faded while it is being dragged: the list's state, so it can never be left on.
  const lifted = !!handle?.lifted

  return (
    <div
      className="relative flex flex-col gap-2 rounded-lg bg-white px-3 py-2.5 transition-shadow"
      style={{
        border: `${isDefault ? 2 : 1}px ${target?.dropping ? 'dashed' : 'solid'} ${isDefault ? PLATFORM_ACCENT.primary : '#E2E8F0'}`,
        boxShadow: target?.over && target.allowed ? `0 0 0 3px ${PLATFORM_ACCENT.borderMedium}` : '0 1px 3px rgba(0,0,0,0.08)',
        opacity: lifted ? 0.5 : 1,
      }}
      data-engine-card={engine.id}
      data-engine-active={isDefault || undefined}
      // The whole card is dragged (not while a key is typed in it); the ⠿ only shows that it can be.
      {...(handle && {
        draggable: handle.canDrag && !editing,
        onDragStart: (ev: React.DragEvent) => {
          if (ev.target !== ev.currentTarget) return          // a model chip being reordered inside the card
          ev.dataTransfer.effectAllowed = 'move'
          ev.dataTransfer.setData('application/x-clinwrite-engine', engine.id)
          // Changing the page while the drag starts can cancel it (Chrome): show it a moment later.
          setTimeout(() => handle.onStart(), 0)
        },
        onDragEnd: (ev: React.DragEvent) => { if (ev.target !== ev.currentTarget) return; handle.onEnd() },
      })}
      {...(target && {
        onDragOver: (ev: React.DragEvent) => { if (!target.dropping) return; ev.preventDefault(); ev.dataTransfer.dropEffect = target.allowed ? 'move' : 'none'; if (!target.over) target.onOver(true) },
        onDragLeave: (ev: React.DragEvent) => { if (!ev.currentTarget.contains(ev.relatedTarget as Node | null)) target.onOver(false) },
        onDrop: (ev: React.DragEvent) => { if (!target.dropping) return; ev.preventDefault(); target.onDrop() },
      })}
    >
      {target?.dropping && (
        <div
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg text-[12px] font-semibold"
          style={{ backgroundColor: 'rgba(255,255,255,0.85)', color: target.allowed ? PLATFORM_ACCENT.primary : '#B91C1C' }}
          data-engine-drop-default
        >
          {t(target.allowed ? 'page.admin_panel.engines.drop_to_default' : 'page.admin_panel.engines.default_needs_key')}
        </div>
      )}
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <div className="flex min-w-[9rem] flex-1 items-start gap-1.5">
          {handle && (
            <span
              title={handle.canDrag ? t('page.admin_panel.engines.drag_to_default') : t('page.admin_panel.engines.default_needs_key')}
              aria-hidden="true"
              className={`mt-0.5 flex-none select-none rounded px-0.5 text-[13px] leading-none ${handle.canDrag ? 'cursor-grab text-slate-400 hover:bg-slate-100 hover:text-slate-600 active:cursor-grabbing' : 'cursor-not-allowed text-slate-200'}`}
              data-engine-drag-handle
            >⠿</span>
          )}
          <div className="min-w-0 flex-1">
          <p className="text-[13px] font-bold leading-tight text-slate-900">{engine.label}</p>
          {engine.keyUrl && <p className="mt-0.5 font-mono text-[10px] text-slate-500">{t('page.admin_panel.engines.key_where', { where: engine.keyUrl })}</p>}
          {added && (
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500" data-engine-added={added.preset}>
              <code className="truncate rounded bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700" data-engine-base-url>{added.baseUrl}</code>
              <span className="rounded bg-slate-50 px-1.5 py-0.5 font-semibold text-slate-600" data-engine-added-by={added.addedBy}>
                {t(added.addedBy === 'company' ? 'page.admin_panel.engines.added_by_company' : 'page.admin_panel.engines.added_by_platform')}
              </span>
            </p>
          )}
          {!engine.readsPdf && (
            <p className="mt-0.5 text-[10px] text-slate-500" data-engine-text-only>{t('page.admin_panel.engines.reads_text_only')}</p>
          )}
          </div>
        </div>
        <div className="ml-auto flex flex-none items-center gap-1.5">
        {isDefault ? (
          <span className="inline-flex flex-none items-center rounded-full px-2 py-0.5 text-[10px] font-medium" style={{ backgroundColor: '#F0FDF4', color: '#166534', border: '1px solid #BBF7D0' }} data-engine-default-chip>
            ✓ {t('page.admin_panel.engines.default_chip')}
          </span>
        ) : (
          <button
            type="button"
            onClick={onMakeDefault}
            disabled={!ready || !chosen}
            title={!ready ? t('page.admin_panel.engines.default_needs_key') : !chosen ? t('page.admin_panel.engines.needs_model') : undefined}
            className="h-6 flex-none rounded-md border border-slate-300 bg-white px-2 text-[10px] font-semibold text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
            data-make-default
          >{t('page.admin_panel.engines.make_default')}</button>
        )}
        {engine.removable && (
          <button
            type="button"
            onClick={() => {
              if (blockDelete) { setKeyError(t('page.admin_panel.engines.remove_engine_default')); return }
              const confirmKey = added ? 'confirm_remove_engine' : scope === 'platform' ? 'confirm_delete_builtin_platform' : 'confirm_delete_builtin'
              if (window.confirm(t(`page.admin_panel.engines.${confirmKey}`, { engine: engine.label }))) removeEngine.mutate()
            }}
            disabled={removeEngine.isPending}
            aria-disabled={blockDelete || undefined}
            title={blockDelete ? t('page.admin_panel.engines.remove_engine_default') : t('page.admin_panel.engines.delete_engine_title', { engine: engine.label })}
            aria-label={t('page.admin_panel.engines.delete_engine_title', { engine: engine.label })}
            className={`inline-flex h-6 flex-none items-center gap-1 rounded-md border px-1.5 text-[10px] font-semibold ${blockDelete ? 'cursor-not-allowed border-slate-200 text-slate-400' : 'border-red-200 text-red-700 hover:bg-red-50'} bg-white disabled:opacity-50`}
            data-engine-delete
            data-blocked={blockDelete || undefined}
          >
            <svg aria-hidden="true" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v5M9.2 6.5v5" />
            </svg>
            {t('page.admin_panel.engines.delete_engine')}
          </button>
        )}
        </div>
      </div>

      {engine.lastFailedAt && (
        <p className="rounded-md border border-warning-200 bg-warning-50 px-2.5 py-1 text-[11px] text-warning-900" role="status" data-engine-last-failed>
          {t('page.admin_panel.engines.last_failed', { time: formatUTC(engine.lastFailedAt) })}
        </p>
      )}

      {/* API key + Test connection; the result shows right under the key. */}
      <div data-engine-key>
        <div className="flex items-baseline justify-between gap-2">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.engines.api_key')}</p>
          {hasKey && updatedAt && !editing && <span className="truncate font-mono text-[10px] text-slate-500">{t('page.admin_panel.engines.key_updated', { time: formatUTC(updatedAt) })}</span>}
        </div>
        {editing ? (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <input
              type={reveal ? 'text' : 'password'}
              value={draftKey}
              onChange={ev => { setDraftKey(ev.target.value); setKeyError(null) }}
              placeholder={t('page.admin_panel.engines.paste_key', { hint: engine.keyPlaceholder })}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              disabled={saveKey.isPending}
              className="h-7 min-w-[140px] flex-1 rounded-md border border-slate-300 bg-white px-2 font-mono text-[11px] outline-none focus:border-blue-500 focus:ring-1 focus:ring-blue-100 disabled:opacity-50"
              data-engine-key-input
            />
            <button type="button" onClick={() => setReveal(r => !r)} className="h-7 rounded-md border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-slate-50">
              {reveal ? t('page.admin_panel.engines.hide') : t('page.admin_panel.engines.show')}
            </button>
            <button
              type="button"
              onClick={() => { if (!draftKey.trim()) { setKeyError(t('page.admin_panel.engines.err_key_required')); return } saveKey.mutate(draftKey.trim()) }}
              disabled={saveKey.isPending || !draftKey.trim()}
              className="h-7 rounded-md px-2.5 text-[11px] font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
              style={{ backgroundColor: PLATFORM_ACCENT.primary }}
              data-engine-key-save
            >{saveKey.isPending ? t('page.admin_panel.engines.saving') : t('page.admin_panel.engines.save_key')}</button>
            <button type="button" onClick={closeEditor} disabled={saveKey.isPending} className="h-7 rounded-md border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {t('page.admin_panel.engines.cancel')}
            </button>
            {testButton}
          </div>
        ) : (
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {hasKey ? (
              <>
                <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[11px] text-slate-700" data-engine-key-masked>{masked ?? '••••'}</code>
                <span className="rounded bg-slate-50 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600" data-engine-key-source={source ?? undefined}>
                  {t(source === 'company' ? 'page.admin_panel.engines.key_company' : 'page.admin_panel.engines.key_platform')}
                </span>
              </>
            ) : added?.keyOptional && ready ? (
              <span className="rounded bg-slate-50 px-1.5 py-0.5 font-mono text-[11px] text-slate-600" data-engine-key-not-needed>{t('page.admin_panel.engines.key_not_needed')}</span>
            ) : (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] text-amber-900" data-engine-key-missing>{t('page.admin_panel.engines.key_not_set')}</span>
            )}
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              <button type="button" onClick={() => setEditing(true)} className="h-7 rounded-md border border-slate-300 bg-white px-2.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50" data-engine-key-edit>
                {hasKey ? t('page.admin_panel.engines.replace_key') : t('page.admin_panel.engines.set_key')}
              </button>
              {canRemove && (
                <button
                  type="button"
                  onClick={() => { if (window.confirm(t('page.admin_panel.engines.confirm_remove', { engine: engine.label }))) removeKey.mutate() }}
                  disabled={removeKey.isPending}
                  className="h-7 rounded-md border border-slate-300 bg-white px-2 text-[11px] text-slate-700 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
                  data-engine-key-remove
                >{t('page.admin_panel.engines.remove_key')}</button>
              )}
              {testButton}
            </div>
          </div>
        )}
        {source === 'platform' && scope === 'company' && !editing && (
          <p className="mt-1 text-[11px] text-slate-500">{t('page.admin_panel.engines.key_platform_hint')}</p>
        )}
        {keyError && <p className="mt-1 text-[11px] text-red-600" role="alert">{keyError}</p>}

        {typedKey && <p className="mt-1 text-[10px] text-slate-500">{t('page.admin_panel.engines.test_typed_hint')}</p>}
        <TestResult shown={shown} pending={test.isPending} model={chosen} />
      </div>

      {ready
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
    <div className="mt-1.5 rounded-md px-2.5 py-1" style={{ backgroundColor: tone.bg, border: `1px solid ${tone.border}` }} role="status" aria-live="polite" data-engine-test-result data-connection-status={kind}>
      <p className="text-[11px] font-semibold" style={{ color: tone.fg }}>{headline}</p>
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
  const typedId = query.trim() ? typedModelId(query.trim(), engine.id) : ''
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
        className="relative mt-1 flex min-h-[32px] flex-wrap items-center gap-1 rounded-md border border-slate-300 bg-white py-1 pl-1 pr-8"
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
      <p className="mt-0.5 text-[10px] text-slate-500">{t('page.admin_panel.engines.drag_hint')}</p>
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
                      <span className="text-[13px] font-semibold">{t('page.admin_panel.engines.add_typed', { model: bareModel(row.id) })}</span>
                    ) : (
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{row.label}</span>
                        {row.label !== bareModel(row.id) && <span className="block truncate font-mono text-[10px]" style={{ color: isActive ? '#DBEAFE' : '#64748B' }}>{bareModel(row.id)}</span>}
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

/**
 * Add engine: pick one of the engines ClinWriteAI knows (its address is filled in) or "Other engine" (any engine that
 * answers OpenAI's chat-completions format: enter its address), paste the key, Add. The new engine gets its own card
 * — key, Test connection, Enabled models — like the built-in ones. A company's engine must be at a public https
 * address; the platform's IT admin may add one on the platform's own network (a self-hosted model).
 */
function AddEngine({ view, onClose, onAdded }: { view: AiEnginesView; onClose: () => void; onAdded: (label: string) => void }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [presetId, setPresetId] = useState<string | null>(null)
  const [label, setLabel] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const preset: AiEnginePreset | null = view.presets.find(p => p.id === presetId) ?? null
  // A deleted Claude, GPT or Gemini, picked to bring back.
  const deletedEngines = view.deletedEngines ?? []
  const restoring = deletedEngines.find(d => d.id === presetId) ?? null

  const choose = (p: AiEnginePreset) => {
    setPresetId(p.id)
    setLabel(p.id === 'custom' ? '' : p.label)
    // A company's self-hosted engine needs a public address, so the platform's localhost default isn't offered.
    setBaseUrl(p.editableUrl && view.scope === 'company' && p.baseUrl.startsWith('http://') ? '' : p.baseUrl)
    setError(null)
  }
  const close = onClose

  const add = useMutation({
    mutationFn: () => platformApi.addAiEngine(restoring ? { preset: restoring.id } : {
      preset: preset!.id,
      ...(label.trim() && { label: label.trim() }),
      ...(preset!.editableUrl && baseUrl.trim() && { baseUrl: baseUrl.trim() }),
      ...(apiKey.trim() && { apiKey: apiKey.trim() }),
    }),
    onSuccess: async r => {
      onAdded(r.label)
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['ai-engines'] }),
        qc.invalidateQueries({ queryKey: ['external-api-credentials'] }),
      ])
    },
    onError: err => setError(describeApiError(err).message),
  })
  const submit = () => {
    if (restoring) { add.mutate(); return }
    if (!preset) return
    if (preset.id === 'custom' && !label.trim()) { setError(t('page.admin_panel.engines.add_err_name')); return }
    if (preset.editableUrl && !baseUrl.trim()) { setError(t('page.admin_panel.engines.add_err_url')); return }
    if (!preset.keyOptional && !apiKey.trim()) { setError(t('page.admin_panel.engines.err_key_required')); return }
    add.mutate()
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white p-4" style={{ boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }} data-add-engine-panel>
      <div className="flex items-start justify-between gap-2">
        <div>
          <p className="text-[14px] font-bold text-slate-900">{t('page.admin_panel.engines.add_engine')}</p>
          <p className="mt-0.5 text-[12px] text-slate-600">{t('page.admin_panel.engines.add_intro')}</p>
        </div>
        <button type="button" onClick={close} className="h-7 rounded-md border border-slate-300 bg-white px-2 text-[12px] text-slate-700 hover:bg-slate-50" data-add-engine-cancel>
          {t('page.admin_panel.engines.cancel')}
        </button>
      </div>

      <div className="mt-3 grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }} role="radiogroup" aria-label={t('page.admin_panel.engines.add_engine')}>
        {deletedEngines.map(d => {
          const on = d.id === presetId
          return (
            <button
              key={d.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => { setPresetId(d.id); setError(null) }}
              className="rounded-md px-3 py-2 text-left hover:bg-slate-50"
              style={{ border: `${on ? 2 : 1}px solid ${on ? PLATFORM_ACCENT.primary : '#E2E8F0'}`, backgroundColor: on ? PLATFORM_ACCENT.bgTint : undefined }}
              data-add-engine-restore={d.id}
            >
              <span className="block text-[13px] font-semibold text-slate-900">{d.label}</span>
              <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">{t('page.admin_panel.engines.restore_note')}</span>
            </button>
          )
        })}
        {view.presets.map(p => {
          const on = p.id === presetId
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => choose(p)}
              className="rounded-md px-3 py-2 text-left hover:bg-slate-50"
              style={{ border: `${on ? 2 : 1}px solid ${on ? PLATFORM_ACCENT.primary : '#E2E8F0'}`, backgroundColor: on ? PLATFORM_ACCENT.bgTint : undefined }}
              data-add-engine-preset={p.id}
            >
              <span className="block text-[13px] font-semibold text-slate-900">{p.label}</span>
              {p.note && <span className="mt-0.5 block text-[11px] leading-snug text-slate-500">{p.note}</span>}
            </button>
          )
        })}
      </div>

      {restoring && (
        <div className="mt-4 grid gap-3" data-add-engine-form={restoring.id}>
          <p className="text-[12px] text-slate-600">{t('page.admin_panel.engines.restore_intro', { engine: restoring.label })}</p>
          {error && <p className="text-[12px] text-red-600" role="alert" data-add-engine-error>{error}</p>}
          <div>
            <button
              type="button"
              onClick={submit}
              disabled={add.isPending}
              className="h-9 rounded-md px-4 text-[13px] font-semibold text-white disabled:cursor-wait disabled:opacity-60"
              style={{ backgroundColor: PLATFORM_ACCENT.primary }}
              data-add-engine-submit
            >{add.isPending ? t('page.admin_panel.engines.adding') : t('page.admin_panel.engines.restore_submit')}</button>
          </div>
        </div>
      )}

      {preset && (
        <div className="mt-4 grid gap-3" data-add-engine-form={preset.id}>
          <label className="block">
            <span className="block font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.engines.add_name')}</span>
            <input
              value={label}
              onChange={ev => { setLabel(ev.target.value); setError(null) }}
              maxLength={60}
              placeholder={preset.id === 'custom' ? t('page.admin_panel.engines.add_name_placeholder') : preset.label}
              className="mt-1 h-8 w-full max-w-md rounded-md border border-slate-300 bg-white px-2 text-[13px] outline-none focus:border-blue-500"
              data-add-engine-name
            />
          </label>
          <label className="block">
            <span className="block font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.admin_panel.engines.add_url')}</span>
            {preset.editableUrl ? (
              <input
                value={baseUrl}
                onChange={ev => { setBaseUrl(ev.target.value); setError(null) }}
                placeholder={view.scope === 'company' ? 'https://llm.example.com/v1' : preset.baseUrl || 'https://llm.example.com/v1'}
                spellCheck={false}
                className="mt-1 h-8 w-full max-w-md rounded-md border border-slate-300 bg-white px-2 font-mono text-[12px] outline-none focus:border-blue-500"
                data-add-engine-url
              />
            ) : (
              <code className="mt-1 block w-fit rounded bg-slate-100 px-2 py-1 font-mono text-[12px] text-slate-700" data-add-engine-url-fixed>{preset.baseUrl}</code>
            )}
            {preset.editableUrl && (
              <span className="mt-1 block text-[11px] text-slate-500">
                {t(view.scope === 'company' ? 'page.admin_panel.engines.add_url_hint_company' : 'page.admin_panel.engines.add_url_hint_platform')}
              </span>
            )}
          </label>
          <label className="block">
            <span className="block font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
              {t('page.admin_panel.engines.api_key')}{preset.keyOptional ? ` ${t('page.admin_panel.engines.add_optional')}` : ''}
            </span>
            <input
              type="password"
              value={apiKey}
              onChange={ev => { setApiKey(ev.target.value); setError(null) }}
              placeholder={t('page.admin_panel.engines.paste_key', { hint: preset.keyPlaceholder })}
              autoComplete="off"
              spellCheck={false}
              className="mt-1 h-8 w-full max-w-md rounded-md border border-slate-300 bg-white px-2 font-mono text-[12px] outline-none focus:border-blue-500"
              data-add-engine-key
            />
            {preset.keyUrl && <span className="mt-1 block font-mono text-[10px] text-slate-500">{t('page.admin_panel.engines.key_where', { where: preset.keyUrl })}</span>}
          </label>
          {error && <p className="text-[12px] text-red-600" role="alert" data-add-engine-error>{error}</p>}
          <div>
            <button
              type="button"
              onClick={submit}
              disabled={add.isPending}
              className="h-9 rounded-md px-4 text-[13px] font-semibold text-white disabled:cursor-wait disabled:opacity-60"
              style={{ backgroundColor: PLATFORM_ACCENT.primary }}
              data-add-engine-submit
            >{add.isPending ? t('page.admin_panel.engines.adding') : t('page.admin_panel.engines.add_submit')}</button>
          </div>
        </div>
      )}
    </div>
  )
}
