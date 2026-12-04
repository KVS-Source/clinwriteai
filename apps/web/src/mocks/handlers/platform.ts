// Platform & Admin Module (sPM04–sPM18) + Scientific Writing Slide Deck (sB10) — MSW handlers.
// Registered in browser.ts as ...platformHandlers.
import { http, HttpResponse, delay } from 'msw'
import platformConfig  from '../../data/platformConfig.json'
import users           from '../../data/users.json'
import masterLibrary   from '../../data/masterLibraryItems.json'
import bestPractices   from '../../data/bestPractices.json'
import auditTrail      from '../../data/auditTrail.json'
import ratecards       from '../../data/ratecards.json'
import subscription    from '../../data/subscription.json'
import reports         from '../../data/reports.json'
import healthScores    from '../../data/moduleHealthScores.json'
import taTags          from '../../data/taTags.json'
import regFrameworks   from '../../data/regulatoryFrameworks.json'
import slidedeckJob    from '../../data/slidedeckJob.json'

const BASE = import.meta.env.VITE_API_URL ?? '/api'

// In-memory state so mutations (mark-read, invites, gate acknowledgements, etc.)
// persist for the duration of a session.
let usersState         = users            as Array<Record<string, unknown>>
let ratecardsState     = ratecards        as Array<Record<string, unknown>>
let taTagsState        = taTags           as Array<Record<string, unknown>>

// TATag fixture row → therapeutic-areas API row (see platformApi.taTagShape).
const taRow = (t: Record<string, unknown>) => ({
  code:          t.abbreviation,
  label:         t.name,
  parentCode:    null,
  status:        t.status,
  description:   null,
  createdBy:     t.createdBy ?? 'system',
  createdAt:     t.createdAt,
  updatedAt:     t.createdAt,
  archivedAt:    t.archivedAt ?? null,
  projectCount:  t.projectCount ?? 0,
  documentCount: t.documentCount ?? 0,
})
let regFrameworksState = regFrameworks    as Array<Record<string, unknown>>
const auditTrailState  = auditTrail       as Array<Record<string, unknown>>
let slidedeckJobState  = slidedeckJob     as Record<string, unknown>

const AI_ENGINE_KEY = 'clinwrite.mock.aiEngine.v1'
function loadAiEngine(): { default: string; fallback: string; perModuleOverrideEnabled: boolean } | null {
  try { const raw = localStorage.getItem(AI_ENGINE_KEY); return raw ? JSON.parse(raw) : null } catch { return null }
}

// Mock mode only: the fixture, in the shape the API returns (usage.ts).
const mockSubscriptionView = {
  ...subscription,
  clientName: 'Sample client (mock data)',
  scope: 'tenant',
  hasSubscription: true,
  monthlyCapUsd: subscription.monthlyFee,
}

const MOCK_ENGINES = [
  {
    id: 'anthropic', prefix: 'claude-', label: 'Anthropic (Claude)', keyUrl: 'console.anthropic.com → API keys', keyPlaceholder: 'sk-ant-…',
    key: { hasKey: true, masked: '••••a1b2', source: 'platform', updatedAt: '2026-11-20T05:39:00Z' }, defaultModel: 'claude-sonnet-4-6',
    models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }, { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }, { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' }],
  },
  {
    id: 'openai', prefix: 'gpt-', label: 'OpenAI (GPT)', keyUrl: 'platform.openai.com → API keys', keyPlaceholder: 'sk-…',
    key: { hasKey: false, masked: null, source: null, updatedAt: null }, defaultModel: 'gpt-4.1',
    models: [{ id: 'gpt-4.1', label: 'GPT-4.1' }, { id: 'gpt-5', label: 'GPT-5' }, { id: 'gpt-4o', label: 'GPT-4o' }],
  },
  {
    id: 'gemini', prefix: 'gemini-', label: 'Google (Gemini)', keyUrl: 'aistudio.google.com → Get API key', keyPlaceholder: 'AIza…',
    key: { hasKey: false, masked: null, source: null, updatedAt: null }, defaultModel: 'gemini-2.5-flash',
    models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }],
  },
]

// Add engine (ai-engines-routes.ts): a few of the presets, and the engines added in this session (kept in memory).
const MOCK_PRESETS = [
  { id: 'mistral', label: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', keyUrl: 'console.mistral.ai → API keys', keyPlaceholder: 'Mistral API key', keyOptional: false, editableUrl: false, defaultModel: 'mistral-large-latest',
    models: [{ id: 'mistral-large-latest', label: 'Mistral Large' }, { id: 'mistral-small-latest', label: 'Mistral Small' }], note: 'EU-hosted models from Paris.' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', keyUrl: 'platform.deepseek.com → API keys', keyPlaceholder: 'sk-…', keyOptional: false, editableUrl: false, defaultModel: 'deepseek-chat',
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }], note: null },
  { id: 'self-hosted', label: 'Self-hosted (Ollama, vLLM)', baseUrl: 'http://localhost:11434/v1', keyUrl: 'your own server', keyPlaceholder: 'Key, if your server needs one', keyOptional: true, editableUrl: true, defaultModel: 'llama3.3',
    models: [{ id: 'llama3.3', label: 'Llama 3.3' }], note: 'An open model on your own server.' },
  { id: 'custom', label: 'Other engine (OpenAI-compatible)', baseUrl: '', keyUrl: 'the engine’s own console', keyPlaceholder: 'if the engine needs one', keyOptional: true, editableUrl: true, defaultModel: '',
    models: [], note: 'Any engine that answers OpenAI’s chat-completions format.' },
]
interface MockAdded { id: string; label: string; preset: string; baseUrl: string; hasKey: boolean }
const mockAddedEngines: MockAdded[] = []
// Built-in engines deleted in this session (Delete on the card; Add engine brings them back).
const mockDeletedBuiltIns = new Set<string>()
function addedView(a: MockAdded) {
  const preset = MOCK_PRESETS.find(p => p.id === a.preset)!
  return {
    id: a.id, prefix: `${a.id}::`, label: a.label, keyUrl: preset.keyUrl, keyPlaceholder: preset.keyPlaceholder,
    key: a.hasKey ? { hasKey: true, masked: '••••9z9z', source: 'platform', updatedAt: new Date().toISOString() } : { hasKey: false, masked: null, source: null, updatedAt: null },
    configured: a.hasKey || preset.keyOptional, readsPdf: false,
    defaultModel: preset.defaultModel ? `${a.id}::${preset.defaultModel}` : '',
    models: preset.models.map(m => ({ id: `${a.id}::${m.id}`, label: m.label })),
    added: { preset: a.preset, baseUrl: a.baseUrl, addedBy: 'platform', keyOptional: preset.keyOptional, removable: true },
  }
}

export const platformHandlers = [
  // --- sPM04 / sPM05 Admin + Super Admin config ---
  http.get(`${BASE}/admin/config`, async () => {
    await delay(100)
    const saved = loadAiEngine()
    if (!saved) return HttpResponse.json(platformConfig)
    const cfg = platformConfig as unknown as { aiEngine: { availableEngines: Array<{ id: string }> } }
    return HttpResponse.json({
      ...platformConfig,
      aiEngine: {
        ...platformConfig.aiEngine, ...saved,
        availableEngines: cfg.aiEngine.availableEngines.map(e => ({ ...e, status: e.id === saved.default ? 'active' : 'available' })),
      },
    })
  }),
  // Save the AI engine choice: kept in localStorage so it survives a reload, like the real API would.
  http.put(`${BASE}/admin/config/ai-engine`, async ({ request }) => {
    const sent = await request.json() as { default: string; fallback?: string; perModuleOverrideEnabled: boolean }
    await delay(300)
    // No separate fallback model (the next engine with a key takes over): stored as the default, like the API.
    const body = { ...sent, fallback: sent.default }
    try { localStorage.setItem(AI_ENGINE_KEY, JSON.stringify(body)) } catch { /* storage blocked: not persisted */ }
    return HttpResponse.json(body)
  }),

  // Test connection: a healthy engine answering in ~340 ms (docs/PM/CC session-PM01).
  http.post(`${BASE}/admin/test-connection`, async () => {
    await delay(900)
    return HttpResponse.json({
      status: 'connected', model: 'claude-sonnet-4-6', latency: 340, message: null, testedAt: new Date().toISOString(),
    })
  }),

  // Admin Panel -> AI engine, per engine (ai-engines-routes.ts): Claude has a key and is the default; GPT and
  // Gemini have none yet. Tests answer "connected" for Claude, "not configured" for the others.
  http.get(`${BASE}/admin/ai-engines`, async () => {
    await delay(150)
    const saved = loadAiEngine()
    const settings = {
      default: saved?.default ?? 'claude-sonnet-4-6', fallback: saved?.fallback ?? 'claude-haiku-4-5',
      perModuleOverrideEnabled: saved?.perModuleOverrideEnabled ?? true,
      engineModels: { anthropic: 'claude-sonnet-4-6', ...(saved as { engineModels?: Record<string, string> } | null)?.engineModels },
    }
    const enabled = (saved as { enabledModels?: Record<string, string[]> } | null)?.enabledModels ?? {}
    const builtIn = MOCK_ENGINES.filter(e => !mockDeletedBuiltIns.has(e.id)).map(e => ({ ...e, configured: e.key.hasKey, readsPdf: true, added: null }))
    const engines = [...builtIn, ...mockAddedEngines.map(addedView)].map(e => {
      const defaultModel = (settings.engineModels as Record<string, string>)[e.id] ?? e.defaultModel
      return { ...e, defaultModel, enabledModels: enabled[e.id] ?? (defaultModel ? [defaultModel] : []), isDefault: settings.default.startsWith(e.prefix), lastTest: null, removable: true }
    })
    const deletedEngines = MOCK_ENGINES.filter(e => mockDeletedBuiltIns.has(e.id)).map(e => ({ id: e.id, label: e.label }))
    return HttpResponse.json({ scope: 'platform', settings, draftingModel: settings.default, engines, deletedEngines, presets: MOCK_PRESETS })
  }),
  http.post(`${BASE}/admin/ai-engines`, async ({ request }) => {
    const body = await request.json() as { preset: string; label?: string; baseUrl?: string; apiKey?: string }
    await delay(300)
    const builtIn = MOCK_ENGINES.find(e => e.id === body.preset)
    if (builtIn) {
      if (!mockDeletedBuiltIns.delete(builtIn.id)) return HttpResponse.json({ error: 'engine_exists', message: `${builtIn.label} is already on the list.` }, { status: 409 })
      return HttpResponse.json({ id: builtIn.id, label: builtIn.label }, { status: 201 })
    }
    const preset = MOCK_PRESETS.find(p => p.id === body.preset)
    if (!preset) return HttpResponse.json({ error: 'validation', message: `"${body.preset}" is not an engine ClinWriteAI offers.` }, { status: 400 })
    const label = body.label || (preset.id === 'custom' ? '' : preset.label)
    if (!label) return HttpResponse.json({ error: 'validation', message: 'Give the engine a name.' }, { status: 400 })
    const baseUrl = preset.editableUrl ? (body.baseUrl || preset.baseUrl) : preset.baseUrl
    if (!/^https?:\/\//.test(baseUrl)) return HttpResponse.json({ error: 'validation', message: 'The engine’s address must start with https://.' }, { status: 400 })
    if (!body.apiKey && !preset.keyOptional) return HttpResponse.json({ error: 'validation', message: `Paste the ${preset.label} API key.` }, { status: 400 })
    if (mockAddedEngines.some(a => a.label.toLowerCase() === label.toLowerCase())) {
      return HttpResponse.json({ error: 'engine_exists', message: `An engine named “${label}” is already added.` }, { status: 409 })
    }
    const id = `ai-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'engine'}`
    mockAddedEngines.push({ id, label, preset: preset.id, baseUrl, hasKey: !!body.apiKey })
    return HttpResponse.json({ id, label }, { status: 201 })
  }),
  http.delete(`${BASE}/admin/ai-engines/:engine`, async ({ params }) => {
    await delay(200)
    const builtIn = MOCK_ENGINES.find(e => e.id === params.engine)
    if (builtIn && !mockDeletedBuiltIns.has(builtIn.id)) {
      const saved = loadAiEngine()
      if ((saved?.default ?? 'claude-sonnet-4-6').startsWith(builtIn.prefix)) {
        return HttpResponse.json({ error: 'engine_in_use', message: `${builtIn.label} holds the default model. Make another engine the default and save first.` }, { status: 409 })
      }
      mockDeletedBuiltIns.add(builtIn.id)
      return new HttpResponse(null, { status: 204 })
    }
    const i = mockAddedEngines.findIndex(a => a.id === params.engine)
    if (i === -1) return HttpResponse.json({ error: 'unknown_engine' }, { status: 404 })
    mockAddedEngines.splice(i, 1)
    return new HttpResponse(null, { status: 204 })
  }),
  http.post(`${BASE}/admin/ai-engines/:engine/test`, async ({ params, request }) => {
    const body = await request.json() as { apiKey?: string; model?: string }
    await delay(700)
    const added = mockAddedEngines.find(x => x.id === params.engine)
    const e = MOCK_ENGINES.find(x => x.id === params.engine) ?? (added ? addedView(added) : undefined)
    const model = body.model ?? e?.defaultModel ?? ''
    const hasKey = !!body.apiKey || !!e?.key.hasKey || !!(added && addedView(added).configured)
    return HttpResponse.json(hasKey
      ? { status: 'connected', model, latency: 340, message: null, testedAt: new Date().toISOString(), provider: params.engine, keyTested: body.apiKey ? 'typed' : 'saved' }
      : { status: 'not-configured', model, latency: null, message: `No ${e?.label ?? ''} API key is set. Paste the key, then Test connection.`, testedAt: new Date().toISOString(), provider: params.engine, keyTested: 'none' })
  }),
  http.get(`${BASE}/admin/ai-engines/:engine/models`, async ({ params }) => {
    await delay(200)
    const added = mockAddedEngines.find(x => x.id === params.engine)
    const e = MOCK_ENGINES.find(x => x.id === params.engine) ?? (added ? addedView(added) : undefined)
    return HttpResponse.json({ source: 'catalog', models: e?.models ?? [], message: 'Save a key to see every model it can use.' })
  }),

  // --- sPM06 User Management ---
  http.get(`${BASE}/admin/users`, async () => {
    await delay(120)
    return HttpResponse.json(usersState)
  }),
  http.post(`${BASE}/admin/users/invite`, async ({ request }) => {
    await delay(200)
    const body = await request.json() as Record<string, unknown>
    const invited = {
      id:         `user-inv-${Date.now()}`,
      name:       body.name ?? 'New User',
      email:      body.email ?? '',
      role:       body.role ?? 'author',
      modules:    body.modules ?? [],
      status:     'invited',
      lastActive: null,
    }
    usersState = [...usersState, invited as Record<string, unknown>]
    return HttpResponse.json(invited, { status: 201 })
  }),
  http.patch(`${BASE}/admin/users/:userId`, async ({ params, request }) => {
    await delay(120)
    const patch = await request.json() as Record<string, unknown>
    usersState = usersState.map(u => u.id === params.userId ? { ...u, ...patch } : u)
    return HttpResponse.json(usersState.find(u => u.id === params.userId))
  }),


  // --- sPM08 Master Library ---
  http.get(`${BASE}/library`, async () => {
    await delay(150)
    return HttpResponse.json(masterLibrary)
  }),

  // --- sPM09 Best Practices ---
  // Static routes MUST be registered before `${BASE}/library/:itemId` so MSW
  // does not swallow /library/best-practices as an itemId=best-practices lookup.
  http.get(`${BASE}/library/best-practices`, async () => {
    await delay(120)
    return HttpResponse.json(bestPractices)
  }),
  http.post(`${BASE}/library/best-practices`, async ({ request }) => {
    await delay(200)
    const body = await request.json() as Record<string, unknown>
    return HttpResponse.json({ ...body, id: `bp-${Date.now()}`, publishedAt: new Date().toISOString() }, { status: 201 })
  }),

  // sPM08 Master Library — item-by-id (parameterised, registered last of the /library/* GETs)
  http.get(`${BASE}/library/:itemId`, async ({ params }) => {
    await delay(120)
    const item = (masterLibrary as Array<Record<string, unknown>>).find(x => x.id === params.itemId)
    return item
      ? HttpResponse.json(item)
      : HttpResponse.json({ error: 'not-found' }, { status: 404 })
  }),

  // --- sPM15 Audit Trail ---
  http.get(`${BASE}/audit`, async () => {
    await delay(150)
    return HttpResponse.json(auditTrailState)
  }),
  http.get(`${BASE}/audit/:id`, async ({ params }) => {
    await delay(100)
    const entry = auditTrailState.find(a => a.id === params.id)
    return entry
      ? HttpResponse.json(entry)
      : HttpResponse.json({ error: 'not-found' }, { status: 404 })
  }),
  // Immutability — no PATCH / DELETE allowed. Any attempt logs an audit event.
  http.patch(`${BASE}/audit/:id`, async () => {
    await delay(30)
    return HttpResponse.json({ error: 'immutable', message: 'Audit records are immutable. This attempt has been logged.' }, { status: 403 })
  }),
  http.delete(`${BASE}/audit/:id`, async () => {
    await delay(30)
    return HttpResponse.json({ error: 'immutable', message: 'Audit records are immutable. This attempt has been logged.' }, { status: 403 })
  }),
  // Same as the live API: the response is the CSV file itself.
  http.get(`${BASE}/admin/audit/export`, async () => {
    await delay(200)
    const cell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = ['id,timestamp,action', ...auditTrailState.map(e => [e.id, e.timestamp, e.action].map(cell).join(','))].join('\n')
    return new HttpResponse(csv, { headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="audit.csv"' } })
  }),

  // --- sPM05 Super Admin — clients + analytics ---
  http.get(`${BASE}/super-admin/clients`, async () => {
    await delay(150)
    return HttpResponse.json([
      { id: 'client-genbioca-001', name: 'GenBioCa Sciences',   note: '(internal)', plan: 'Enterprise',   status: 'active',    adminContactName: 'Dr James Hartley', createdAt: '2026-01-01', revenueToDateGBP: 0     },
      { id: 'client-medpharma',    name: 'MedPharma Ltd',       plan: 'Professional', status: 'active',    adminContactName: 'Sarah Okonkwo',    createdAt: '2026-03-15', revenueToDateGBP: 24800 },
      { id: 'client-globalclin',   name: 'GlobalClinicals Inc', plan: 'Starter',      status: 'active',    adminContactName: 'Mark Reeves',      createdAt: '2026-06-01', revenueToDateGBP: 6200  },
      { id: 'client-biothera',     name: 'BioTherapeutics AG',  plan: 'Enterprise',   status: 'suspended', adminContactName: 'Hans Müller',      createdAt: '2026-02-12', revenueToDateGBP: 41000 },
      { id: 'client-datarx',       name: 'DataRx Corp',         plan: 'Professional', status: 'churned',   adminContactName: null,               createdAt: '2026-04-10', revenueToDateGBP: 8400  },
    ])
  }),
  http.get(`${BASE}/super-admin/analytics`, async () => {
    await delay(120)
    return HttpResponse.json({
      totalActiveUsers:          247,
      activeProjects:            34,
      documentsCreatedRolling30: 1847,
      aiTokensRolling30:         4_200_000,
      mrrGBP:                    18400,
      arrGBP:                    220800,
      churnThisQuarter:          1,
      avgTokensPerClientMonth:   600000,
      clientCounts: { active: 7, suspended: 1, churned: 1 },
    })
  }),

  // --- sPM12 Rate Cards (Super Admin) ---
  http.get(`${BASE}/super-admin/rate-cards`, async () => {
    await delay(150)
    return HttpResponse.json(ratecardsState)
  }),
  http.post(`${BASE}/super-admin/rate-cards`, async ({ request }) => {
    await delay(250)
    const body = await request.json() as Record<string, unknown>
    // Enforce "cannot be backdated" — reject effectiveFrom in the past.
    const effectiveFrom = String(body.effectiveFrom ?? '')
    if (effectiveFrom && new Date(effectiveFrom) < new Date(new Date().toISOString().slice(0, 10))) {
      return HttpResponse.json(
        { error: 'backdating-not-allowed', message: 'Rate cards cannot be backdated. effectiveFrom must be today or later.' },
        { status: 422 },
      )
    }
    const created = { ...body, id: `ratecard-${Date.now()}`, status: 'active', archivedAt: null }
    ratecardsState = [...ratecardsState, created as Record<string, unknown>]
    return HttpResponse.json(created, { status: 201 })
  }),

  // Live-API shape of the rate-card list (GET /ai/rate-cards), derived from
  // the same fixture so mock mode and the sPM12 screen stay in step.
  http.get(`${BASE}/ai/rate-cards`, async () => {
    await delay(100)
    return HttpResponse.json(ratecardsState.map(r => ({
      id:          r.id,
      version:     r.version,
      isActive:    r.status === 'active',
      publishedAt: r.effectiveFrom,
      notes:       r.label ?? null,
      validUntil:  r.validUntil,
    })))
  }),

  // --- sPM11 Services Dashboard (subscription payment surface retired) ---
  http.get(`${BASE}/services/dashboard`, async () => {
    await delay(150)
    return HttpResponse.json(mockSubscriptionView)
  }),

  // --- sPM16 Reports & Analytics ---
  http.get(`${BASE}/reports/available`, async () => {
    await delay(100)
    // Reports are the PM's and cover Clinical Writing only (catalogue-routes.ts).
    return HttpResponse.json(reports.filter(r => ['project-summary', 'module-activity', 'ai-usage'].includes(r.type)))
  }),
  http.get(`${BASE}/reports/health-scores`, async () => {
    await delay(120)
    return HttpResponse.json(healthScores.filter(h => h.module === 'A'))
  }),
  http.get(`${BASE}/reports/:reportType/preview`, async ({ params }) => {
    await delay(120)
    return HttpResponse.json({
      reportType: params.reportType,
      header:     ['Project', 'Status', 'Documents', 'Signed', 'Overdue'],
      rows:       [['Demo Project', 'ongoing', 3, 1, 0]],
      totalRows:  1,
      summary:    [{ label: 'Projects', value: 1 }, { label: 'Documents', value: 3 }],
    })
  }),
  http.get(`${BASE}/reports/cost-summary`, async () => {
    await delay(100)
    return HttpResponse.json({ periodStart: '2026-11-01', projects: 3, tokensConsumed: 60251, estimatedSpend: 0.45, tenantName: null })
  }),
  http.post(`${BASE}/reports/:reportType/generate`, async ({ params, request }) => {
    await delay(500)
    const body = await request.json().catch(() => ({})) as Record<string, unknown>
    return HttpResponse.json({
      reportType:   params.reportType,
      format:       body.format ?? 'pdf',
      generatedAt:  new Date().toISOString(),
      downloadUrl:  `/downloads/report-${params.reportType}-${Date.now()}.${body.format ?? 'pdf'}`,
    })
  }),

  // --- sPM17 TA Tag Configuration ---
  // Mirrors apps/api/src/modules/platform/taxonomy/routes.ts. Mock state is
  // kept in the TATag fixture shape and keyed by abbreviation (= TA code).
  http.get(`${BASE}/taxonomy/therapeutic-areas`, async ({ request }) => {
    await delay(100)
    const includeArchived = new URL(request.url).searchParams.get('includeArchived') === 'true'
    return HttpResponse.json(taTagsState.filter(t => includeArchived || t.status === 'active').map(taRow))
  }),
  http.post(`${BASE}/admin/taxonomy/therapeutic-areas`, async ({ request }) => {
    await delay(150)
    const body = await request.json() as { code: string; label: string }
    if (taTagsState.some(t => t.abbreviation === body.code)) {
      return HttpResponse.json({ error: 'code_exists', message: `Abbreviation ${body.code} is already in use` }, { status: 409 })
    }
    const created = {
      id:            `tag-${body.code.toLowerCase()}`,
      name:          body.label,
      abbreviation:  body.code,
      status:        'active',
      projectCount:  0,
      documentCount: 0,
      createdAt:     new Date().toISOString().slice(0, 10),
      createdBy:     'user-admin',
    }
    taTagsState = [...taTagsState, created]
    return HttpResponse.json(taRow(created), { status: 201 })
  }),
  http.patch(`${BASE}/admin/taxonomy/therapeutic-areas/:code`, async ({ params, request }) => {
    await delay(100)
    const patch = await request.json() as { label?: string; status?: 'active' | 'archived' }
    taTagsState = taTagsState.map(t => t.abbreviation !== params.code ? t : {
      ...t,
      ...(patch.label !== undefined && { name: patch.label }),
      ...(patch.status !== undefined && {
        status: patch.status,
        archivedAt: patch.status === 'archived' ? new Date().toISOString().slice(0, 10) : undefined,
      }),
    })
    const row = taTagsState.find(t => t.abbreviation === params.code)
    return row ? HttpResponse.json(taRow(row)) : HttpResponse.json({ error: 'not_found' }, { status: 404 })
  }),
  http.delete(`${BASE}/admin/taxonomy/therapeutic-areas/:code`, async ({ params }) => {
    await delay(100)
    const t = taTagsState.find(x => x.abbreviation === params.code)
    if (t && Number(t.projectCount) + Number(t.documentCount) > 0) {
      return HttpResponse.json({
        error: 'in_use',
        message: `This tag is in use by ${t.projectCount} projects and ${t.documentCount} documents and cannot be deleted. You may archive it instead.`,
      }, { status: 409 })
    }
    taTagsState = taTagsState.filter(x => x.abbreviation !== params.code)
    return HttpResponse.json({ ok: true })
  }),

  // --- sPM18 Regulatory Framework Registry (Super Admin) ---
  http.get(`${BASE}/regulatory-frameworks`, async () => {
    await delay(120)
    return HttpResponse.json(regFrameworksState)
  }),
  http.patch(`${BASE}/regulatory-frameworks/:frameworkId`, async ({ params, request }) => {
    await delay(200)
    const patch = await request.json() as Record<string, unknown>
    regFrameworksState = regFrameworksState.map(f => f.id === params.frameworkId ? { ...f, ...patch, lastUpdated: new Date().toISOString().slice(0, 10) } : f)
    return HttpResponse.json(regFrameworksState.find(f => f.id === params.frameworkId))
  }),
  http.delete(`${BASE}/regulatory-frameworks/:frameworkId`, async () => {
    await delay(30)
    return HttpResponse.json(
      { error: 'method-not-allowed', message: 'Frameworks are never deleted. Mark superseded instead.' },
      { status: 405 },
    )
  }),

  // --- sB10 Slide Deck Generator (Scientific Writing) ---
  http.get(`${BASE}/publications/:pubId/slides/:jobId`, async () => {
    await delay(150)
    return HttpResponse.json(slidedeckJobState)
  }),
  http.patch(`${BASE}/publications/:pubId/slides/:jobId/slides/:slideId`, async ({ params, request }) => {
    await delay(150)
    const patch = await request.json() as Record<string, unknown>
    const slides = (slidedeckJobState.slides as Array<Record<string, unknown>>) ?? []
    slidedeckJobState = {
      ...slidedeckJobState,
      slides: slides.map(s => s.id === params.slideId ? { ...s, ...patch } : s),
    }
    return HttpResponse.json((slidedeckJobState.slides as Array<Record<string, unknown>>).find(s => s.id === params.slideId))
  }),
  http.post(`${BASE}/publications/:pubId/slides/:jobId/export`, async () => {
    await delay(300)
    const gateActive = slidedeckJobState.congressGateActive === true
    if (gateActive) {
      return HttpResponse.json(
        { error: 'congress-gate-active', message: slidedeckJobState.congressGateMessage },
        { status: 422 },
      )
    }
    return HttpResponse.json({
      exportedAt:  new Date().toISOString(),
      downloadUrl: `/downloads/slidedeck-${Date.now()}.pptx`,
    })
  }),
]
