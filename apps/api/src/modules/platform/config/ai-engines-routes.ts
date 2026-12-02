// Admin Panel -> AI engine: the engines a company can use, each with its own key, Test connection and models.
//
//   GET  /admin/ai-engines                 — every engine: key status (masked), its default model, the model
//                                             catalog, whether it is the company default, and its last test
//   POST /admin/ai-engines/:engine/test     — send a tiny test prompt with the saved key, or with a key the IT
//                                             admin has typed but not saved yet; audited (ai_connection_tested)
//   GET  /admin/ai-engines/:engine/models   — the models this key can use, live from the engine; the built-in
//                                             catalog when there is no key or the engine can't be reached
//
// Keys are saved through PUT /admin/external-apis/:apiId/credentials (apiId = engine id), scoped to the IT admin's
// company; settings (default / fallback / each engine's model) through PUT /admin/config/ai-engine. A company with
// no key of its own uses the platform key. Keys never leave the server: only the last 4 characters are shown, and
// every message is scrubbed of the key before it is returned or audited.

import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { runConnectionTest, type ConnectionResult } from './test-connection.js'
import { draftingModel, engineOfModel, resolveAiEngineSettings } from './ai-engine-settings.js'
import {
  AI_PROVIDERS, isProviderId, listProviderModels, llmClientFor, providerInfo, resolveProviderKey,
  type AiModelOption, type AiProviderId,
} from './ai-providers.js'

export const AI_TEST_ACTION = 'ai_connection_tested'

const testSchema = z.object({
  apiKey: z.string().max(1024).optional(),
  model:  z.string().min(1).max(128).optional(),
})

const masked = (key: string) => (key ? (key.length <= 4 ? '••••' : `••••${key.slice(-4)}`) : null)
const scrub = (msg: string, key: string) => (key ? msg.split(key).join('***') : msg).replace(/\s+/g, ' ').trim().slice(0, 240)

/**
 * Send the test prompt to one engine and audit the result. Used by the per-engine button and by the older
 * POST /admin/test-connection (the default engine).
 */
export async function testEngineConnection(
  app: FastifyInstance,
  request: FastifyRequest,
  opts: { provider: AiProviderId; model: string; tenantId: string | null; apiKey?: string },
): Promise<ConnectionResult & { provider: AiProviderId; keyTested: 'typed' | 'saved' | 'none' }> {
  const typed = opts.apiKey?.trim() ?? ''
  const key = typed || (await resolveProviderKey(app.prisma, opts.provider, opts.tenantId)).key
  const result = await runConnectionTest({
    client: key ? llmClientFor(opts.provider, key, opts.model) : null,   // null without a key — never the offline stub
    model: opts.model,
    secrets: [key],
  })
  if (result.status === 'not-configured') {
    result.message = `No ${providerInfo(opts.provider).label} API key is set. Paste the key, then Test connection.`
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
  async function lastTest(provider: AiProviderId, tenantId: string | null) {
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
    const engines = await Promise.all(AI_PROVIDERS.map(async p => {
      const [key, test] = await Promise.all([resolveProviderKey(app.prisma, p.id, tenantId), lastTest(p.id, tenantId)])
      return {
        id:             p.id,
        label:          p.label,
        keyUrl:         p.keyUrl,
        keyPlaceholder: p.keyPlaceholder,
        key: {
          hasKey:    !!key.key,
          // A company sees only that the platform key exists, not any of its characters.
          masked:    key.source === 'platform' && tenantId ? '••••' : masked(key.key),
          // 'company' = this company's own key; 'platform' = the platform key, used because the company has none.
          source:    key.source,
          updatedAt: key.updatedAt?.toISOString() ?? null,
        },
        defaultModel: settings.engineModels[p.id] ?? p.defaultModel,
        // The models the IT admin turned on (always including the default). Never chosen yet: just the default.
        enabledModels: settings.enabledModels[p.id] ?? [settings.engineModels[p.id] ?? p.defaultModel],
        models:       p.models,
        isDefault:    defaultEngine === p.id,
        lastTest:     test,
      }
    }))
    return {
      scope:         tenantId ? 'company' : 'platform',
      settings,
      // Section drafting runs on Claude only; with GPT or Gemini as the default it uses this Claude model.
      draftingModel: draftingModel(settings),
      engines,
    }
  })

  app.post('/admin/ai-engines/:engine/test', { preHandler: adminOnly }, async (request, reply) => {
    const { engine } = request.params as { engine: string }
    if (!isProviderId(engine)) return reply.code(404).send({ error: 'unknown_engine' })
    const body = testSchema.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'validation', issues: body.error.issues })
    const tenantId = request.user!.tenantId ?? null
    const settings = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const model = body.data.model ?? settings.engineModels[engine] ?? providerInfo(engine).defaultModel
    if (engineOfModel(model) !== engine) {
      return reply.code(400).send({ error: 'validation', message: `"${model}" is not a model of ${providerInfo(engine).label}.` })
    }
    return testEngineConnection(app, request, { provider: engine, model, tenantId, apiKey: body.data.apiKey })
  })

  app.get('/admin/ai-engines/:engine/models', { preHandler: adminOnly }, async (request, reply) => {
    const { engine } = request.params as { engine: string }
    if (!isProviderId(engine)) return reply.code(404).send({ error: 'unknown_engine' })
    const catalog: AiModelOption[] = providerInfo(engine).models
    const { key } = await resolveProviderKey(app.prisma, engine, request.user!.tenantId ?? null)
    if (!key) {
      return { source: 'catalog', models: catalog, message: 'Save a key to see every model it can use.' }
    }
    try {
      const live = await listProviderModels(engine, key)
      return live.length > 0
        ? { source: 'live', models: live, message: null }
        : { source: 'catalog', models: catalog, message: 'The engine listed no text models for this key.' }
    } catch (err) {
      return { source: 'catalog', models: catalog, message: `Could not load the model list: ${scrub(err instanceof Error ? err.message : String(err), key)}` }
    }
  })
}
