// Admin Panel -> AI engine: the engines a company can use, each with its own key, Test connection and models.
//
//   GET    /admin/ai-engines                — every engine (built in, then added): key status (masked), its default
//                                             model, the model catalog, whether it is the company default, its last
//                                             test; and the presets Add engine offers
//   POST   /admin/ai-engines                — add an engine (a preset or a custom OpenAI-compatible one), audited
//                                             (ai_engine_added)
//   DELETE /admin/ai-engines/:engine         — remove an added engine (not while it holds the default or fallback),
//                                             audited (ai_engine_removed)
//   POST   /admin/ai-engines/:engine/test    — send a tiny test prompt with the saved key, or with a key the IT
//                                             admin has typed but not saved yet; audited (ai_connection_tested)
//   GET    /admin/ai-engines/:engine/models  — the models this key can use, live from the engine; the built-in
//                                             catalog when there is no key or the engine can't be reached
//
// Keys are saved through PUT /admin/external-apis/:apiId/credentials (apiId = engine id), scoped to the IT admin's
// company; settings (default / fallback / each engine's model) through PUT /admin/config/ai-engine. A company with
// no key of its own uses the platform key. Keys never leave the server: only the last 4 characters are shown, and
// every message is scrubbed of the key before it is returned or audited.
//
// An added engine is one ExternalApiCredential row (ai-providers.ts). A company's IT admin adds engines for the
// company; the platform's IT admin adds engines every company can use. A company's engine must be at a public https
// address (engine-url.ts) — the server sends it the company's documents.

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { runConnectionTest, type ConnectionResult } from './test-connection.js'
import { draftingModel, engineOfModel, resolveAiEngineSettings } from './ai-engine-settings.js'
import { checkEngineUrl } from './engine-url.js'
import {
  AI_ENGINE_PRESETS, AI_PROVIDERS, CUSTOM_PRESET, engineCallProblem, isAddedEngineId, isEngineId, listAddedEngines, listEngineModels,
  llmClientForEngine, MAX_MODEL_ID, presetInfo, providerInfo, qualifyModel, resolveEngine,
  type AddedEngineId, type AiModelOption, type EngineId, type ResolvedEngine,
} from './ai-providers.js'

export const AI_TEST_ACTION = 'ai_connection_tested'
export const AI_ENGINE_ADDED = 'ai_engine_added'
export const AI_ENGINE_REMOVED = 'ai_engine_removed'
/** Added engines per company (and on the platform). */
export const MAX_ADDED_ENGINES = 20

const testSchema = z.object({
  apiKey: z.string().max(1024).optional(),
  model:  z.string().min(1).max(MAX_MODEL_ID).optional(),
})

const addSchema = z.object({
  preset:  z.string().min(1).max(40),
  label:   z.string().trim().min(1).max(60).optional(),
  baseUrl: z.string().trim().max(512).optional(),
  apiKey:  z.string().trim().max(1024).optional(),
})

const masked = (key: string) => (key ? (key.length <= 4 ? '••••' : `••••${key.slice(-4)}`) : null)
const scrub = (msg: string, key: string) => (key ? msg.split(key).join('***') : msg).replace(/\s+/g, ' ').trim().slice(0, 240)

/** An added engine's catalog: its preset's models, as qualified ids. */
const addedCatalog = (e: ResolvedEngine): AiModelOption[] =>
  (presetInfo(e.preset)?.models ?? []).map(m => ({ id: qualifyModel(e.id as AddedEngineId, m.id), label: m.label }))
const catalogOf = (e: ResolvedEngine): AiModelOption[] => (e.kind === 'openai_compatible' ? addedCatalog(e) : providerInfo(e.kind).models)
/** The model an engine uses when none was picked: the preset's default; '' for a custom engine (the admin types one). */
function engineDefaultModel(e: ResolvedEngine): string {
  if (e.kind !== 'openai_compatible') return providerInfo(e.kind).defaultModel
  const m = presetInfo(e.preset)?.defaultModel
  return m ? qualifyModel(e.id as AddedEngineId, m) : ''
}

/** 'ai-' + a short name from the label, unique among the ids given. */
export function newEngineId(label: string, taken: ReadonlySet<string>): AddedEngineId {
  const base = `ai-${label.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'engine'}`
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  return id as AddedEngineId
}

/**
 * Send the test prompt to one engine and audit the result. Used by the per-engine button and by the older
 * POST /admin/test-connection (the default engine).
 */
export async function testEngineConnection(
  app: FastifyInstance,
  request: FastifyRequest,
  opts: { provider: EngineId; model: string; tenantId: string | null; apiKey?: string },
): Promise<ConnectionResult & { provider: EngineId; keyTested: 'typed' | 'saved' | 'none' }> {
  const typed = opts.apiKey?.trim() ?? ''
  const engine = await resolveEngine(app.prisma, opts.provider, opts.tenantId)
  const key = typed || engine?.key || ''
  const usable = !!engine && (!!key || engine.keyOptional)
  const urlProblem = engine && usable ? await engineCallProblem(engine) : null
  const result: ConnectionResult = urlProblem
    ? { status: 'failed', model: opts.model, latency: null, message: urlProblem, testedAt: new Date().toISOString() }
    : await runConnectionTest({
        client: engine && usable ? llmClientForEngine({ ...engine, key }, opts.model) : null,   // null without a key — never the offline stub
        model: opts.model,
        secrets: [key],
      })
  if (result.status === 'not-configured') {
    result.message = `No ${engine?.label ?? opts.provider} API key is set. Paste the key, then Test connection.`
  }
  const keyTested = typed ? 'typed' : key ? 'saved' : 'none'
  await app.audit.append({
    timestamp: new Date().toISOString(),
    actorId: request.user!.id,
    action: AI_TEST_ACTION,
    entityType: 'ai_engine',
    entityId: opts.model,
    details: {
      provider: opts.provider, ...(opts.tenantId && { tenantId: opts.tenantId }), keyTested,
      status: result.status, model: opts.model, latencyMs: result.latency, message: result.message,
    },
    ipAddress: request.ip ?? null,
  })
  return { ...result, provider: opts.provider, keyTested }
}

export const aiEnginesRoutes: FastifyPluginAsync = async (app) => {
  const adminOnly = requireAuth({ roles: ['admin'] })

  // The latest test of one engine for this company (older tests carry no engine: they were Anthropic).
  async function lastTest(provider: EngineId, tenantId: string | null) {
    try {
      const rows = await app.prisma.$queryRaw<Array<{ timestamp: Date; details: Record<string, unknown> | null }>>`
        SELECT "timestamp", details FROM audit_events
        WHERE action = ${AI_TEST_ACTION}
          AND COALESCE(details->>'provider', 'anthropic') = ${provider}
          AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
        ORDER BY id DESC LIMIT 1
      `
      const row = rows[0]
      if (!row?.details) return null
      const d = row.details
      return {
        status:   String(d.status ?? 'failed'),
        model:    typeof d.model === 'string' ? d.model : null,
        latency:  typeof d.latencyMs === 'number' ? d.latencyMs : null,
        message:  typeof d.message === 'string' ? d.message : null,
        testedAt: row.timestamp.toISOString(),
      }
    } catch { return null }               // an unreadable audit row must not break the Admin Panel
  }

  app.get('/admin/ai-engines', { preHandler: adminOnly }, async (request) => {
    const tenantId = request.user!.tenantId ?? null
    const settings = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const defaultEngine = engineOfModel(settings.default)
    const builtIn = await Promise.all(AI_PROVIDERS.map(p => resolveEngine(app.prisma, p.id, tenantId)))
    const all = [...builtIn.filter((e): e is ResolvedEngine => !!e), ...await listAddedEngines(app.prisma, tenantId)]
    const engines = await Promise.all(all.map(async e => {
      const preset = e.kind === 'openai_compatible' ? presetInfo(e.preset) : null
      const fallbackModel = engineDefaultModel(e)
      const defaultModel = settings.engineModels[e.id] ?? fallbackModel
      return {
        id:             e.id,
        label:          e.label,
        keyUrl:         preset?.keyUrl ?? (e.kind !== 'openai_compatible' ? providerInfo(e.kind).keyUrl : ''),
        keyPlaceholder: preset?.keyPlaceholder ?? (e.kind !== 'openai_compatible' ? providerInfo(e.kind).keyPlaceholder : 'API key'),
        key: {
          hasKey:    !!e.key,
          // A company sees only that the platform key exists, not any of its characters.
          masked:    e.source === 'platform' && tenantId ? '••••' : masked(e.key),
          // 'company' = this company's own key; 'platform' = the platform key, used because the company has none.
          source:    e.source,
          updatedAt: e.updatedAt?.toISOString() ?? null,
        },
        // Has what a call needs: a key, or (a self-hosted engine) an address that needs none.
        configured:   e.configured,
        // Claude, GPT and Gemini read the source PDFs; an added engine drafts from their text.
        readsPdf:     e.kind !== 'openai_compatible',
        defaultModel,
        // The models the IT admin turned on (always including the default). Never chosen yet: just the default.
        enabledModels: settings.enabledModels[e.id] ?? (defaultModel ? [defaultModel] : []),
        models:       catalogOf(e),
        isDefault:    defaultEngine === e.id,
        lastTest:     await lastTest(e.id, tenantId),
        added: e.kind === 'openai_compatible'
          ? {
              preset:      e.preset ?? CUSTOM_PRESET,
              baseUrl:     e.baseUrl,
              addedBy:     e.addedBy ?? 'platform',
              keyOptional: e.keyOptional,
              // A company removes only its own engines; the platform's IT admin, the platform's.
              removable:   e.addedBy === (tenantId ? 'company' : 'platform'),
            }
          : null,
      }
    }))
    return {
      scope:         tenantId ? 'company' : 'platform',
      settings,
      // Documents are drafted with the default model, on any engine.
      draftingModel: draftingModel(settings),
      engines,
      presets: AI_ENGINE_PRESETS.map(p => ({
        id: p.id, label: p.label, baseUrl: p.baseUrl, keyUrl: p.keyUrl, keyPlaceholder: p.keyPlaceholder,
        keyOptional: !!p.keyOptional, editableUrl: !!p.editableUrl, defaultModel: p.defaultModel, models: p.models, note: p.note ?? null,
      })),
    }
  })

  app.post('/admin/ai-engines', { preHandler: adminOnly }, async (request, reply) => {
    const body = addSchema.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'validation', issues: body.error.issues })
    const preset = presetInfo(body.data.preset)
    if (!preset) return reply.code(400).send({ error: 'validation', message: `"${body.data.preset}" is not an engine ClinWriteAI offers.` })
    const tenantId = request.user!.tenantId ?? null
    const label = body.data.label || (preset.id === CUSTOM_PRESET ? '' : preset.label)
    if (!label) return reply.code(400).send({ error: 'validation', message: 'Give the engine a name.' })
    const rawUrl = preset.editableUrl ? (body.data.baseUrl || preset.baseUrl) : preset.baseUrl
    if (!rawUrl) return reply.code(400).send({ error: 'validation', message: 'Enter the engine’s address.' })
    const checked = await checkEngineUrl(rawUrl, { allowPrivate: !tenantId })
    if ('problem' in checked) return reply.code(400).send({ error: 'validation', message: checked.problem })
    const apiKey = body.data.apiKey || null
    if (!apiKey && !preset.keyOptional) return reply.code(400).send({ error: 'validation', message: `Paste the ${preset.label} API key.` })

    const existing = await listAddedEngines(app.prisma, tenantId)
    const own = existing.filter(e => e.addedBy === (tenantId ? 'company' : 'platform'))
    if (own.length >= MAX_ADDED_ENGINES) return reply.code(409).send({ error: 'too_many_engines', message: `At most ${MAX_ADDED_ENGINES} engines can be added.` })
    if (existing.some(e => e.label.toLowerCase() === label.toLowerCase())) {
      return reply.code(409).send({ error: 'engine_exists', message: `An engine named “${label}” is already added.` })
    }
    // Unique among every engine the company sees, and among rows of other companies' ids it can't see (the platform
    // row of the same id would otherwise be hidden behind the company's).
    const taken = new Set<string>([...existing.map(e => e.id), 'ai-engine'])
    const id = newEngineId(label, taken)
    const row = await app.prisma.externalApiCredential.create({
      data: { tenantId, apiId: id, apiKey, username: label, baseUrl: checked.url, notes: `preset:${preset.id}`, updatedBy: request.user!.id },
      select: { id: true },
    })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     AI_ENGINE_ADDED,
      entityType: 'ai_engine',
      entityId:   id,
      details:    { engine: id, label, preset: preset.id, baseUrl: checked.url, hasApiKey: !!apiKey, ...(tenantId && { tenantId }), credentialId: row.id },
      ipAddress:  request.ip ?? null,
    })
    return reply.code(201).send({ id, label })
  })

  app.delete('/admin/ai-engines/:engine', { preHandler: adminOnly }, async (request, reply) => {
    const { engine } = request.params as { engine: string }
    if (!isAddedEngineId(engine)) return reply.code(400).send({ error: 'validation', message: 'Only an added engine can be removed.' })
    const tenantId = request.user!.tenantId ?? null
    const row = await app.prisma.externalApiCredential.findFirst({ where: { apiId: engine, tenantId }, select: { id: true, username: true } })
    if (!row) return reply.code(404).send({ error: 'unknown_engine' })
    const settings = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const label = row.username || engine
    if (engineOfModel(settings.default) === engine || engineOfModel(settings.fallback) === engine) {
      return reply.code(409).send({ error: 'engine_in_use', message: `${label} holds the default or the fallback model. Choose another engine for them and save first.` })
    }
    await app.prisma.externalApiCredential.delete({ where: { id: row.id } })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     AI_ENGINE_REMOVED,
      entityType: 'ai_engine',
      entityId:   engine,
      details:    { engine, label, ...(tenantId && { tenantId }) },
      ipAddress:  request.ip ?? null,
    })
    return reply.code(204).send()
  })

  app.post('/admin/ai-engines/:engine/test', { preHandler: adminOnly }, async (request, reply) => {
    const { engine } = request.params as { engine: string }
    if (!isEngineId(engine)) return reply.code(404).send({ error: 'unknown_engine' })
    const body = testSchema.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'validation', issues: body.error.issues })
    const tenantId = request.user!.tenantId ?? null
    const resolved = await resolveEngine(app.prisma, engine, tenantId)
    if (!resolved) return reply.code(404).send({ error: 'unknown_engine' })
    const settings = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const model = body.data.model ?? settings.engineModels[engine] ?? engineDefaultModel(resolved)
    if (!model) return reply.code(400).send({ error: 'validation', message: `Add a model to ${resolved.label} first.` })
    if (engineOfModel(model) !== engine) {
      return reply.code(400).send({ error: 'validation', message: `"${model}" is not a model of ${resolved.label}.` })
    }
    return testEngineConnection(app, request, { provider: engine, model, tenantId, apiKey: body.data.apiKey })
  })

  app.get('/admin/ai-engines/:engine/models', { preHandler: adminOnly }, async (request, reply) => {
    const { engine } = request.params as { engine: string }
    if (!isEngineId(engine)) return reply.code(404).send({ error: 'unknown_engine' })
    const resolved = await resolveEngine(app.prisma, engine, request.user!.tenantId ?? null)
    if (!resolved) return reply.code(404).send({ error: 'unknown_engine' })
    const catalog = catalogOf(resolved)
    if (!resolved.configured) {
      return { source: 'catalog', models: catalog, message: 'Save a key to see every model it can use.' }
    }
    const problem = await engineCallProblem(resolved)
    if (problem) return { source: 'catalog', models: catalog, message: problem }
    try {
      const live = await listEngineModels(resolved)
      return live.length > 0
        ? { source: 'live', models: live, message: null }
        : { source: 'catalog', models: catalog, message: 'The engine listed no text models for this key.' }
    } catch (err) {
      return { source: 'catalog', models: catalog, message: `Could not load the model list: ${scrub(err instanceof Error ? err.message : String(err), resolved.key)}` }
    }
  })
}
