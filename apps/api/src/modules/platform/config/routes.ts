// Admin Panel config (sPM04) — GET /admin/config.
//
// The web Admin Panel was only ever served by an MSW mock, so any build with
// mocks off (e.g. the demo) sat on "Loading configuration…" forever. This
// returns the UI's PlatformConfig shape, using real values where the API
// knows them (configured AI models + key presence, SMTP presence, active seat
// count, tenant name) and static defaults for integrations that aren't wired
// yet. `stub: true` flags the defaults, mirroring GET /admin/subscription.
// Persisting edits (Save changes) needs a config table — deferred.
//
// POST /admin/test-connection fires a real test prompt at the AI engine (see
// test-connection.ts); the last result is read back from the audit trail, so
// "last tested" survives restarts and shows who/when.

import type { FastifyPluginAsync } from 'fastify'
import { requireAuth } from '../../../auth/rbac.js'
import { billingPeriod } from '../subscriptions/usage.js'
import {
  AI_ENGINE_SAVED, availableEngineOptions, engineOfModel, resolveAiEngineSettings, validateAiEngineSettings, withRequiredModels,
  type AiEngineSettings,
} from './ai-engine-settings.js'
import { engineName, MAX_MODEL_ID, resolveEngine, type AiProviderId } from './ai-providers.js'
import { failoverEngines } from './engine-failover.js'
import { AI_TEST_ACTION, deletedBuiltInEngines, testEngineConnection } from './ai-engines-routes.js'
import { z } from 'zod'

const saveAiEngineSchema = z.object({
  default:                  z.string().min(1).max(MAX_MODEL_ID),
  // No longer used: when the default engine fails, the next engine with a key takes over (engine-failover.ts).
  // Accepted (and ignored) from older clients.
  fallback:                 z.string().max(MAX_MODEL_ID).optional(),
  perModuleOverrideEnabled: z.boolean(),
  // Each engine's default model (Admin Panel -> AI engine). Optional: older clients send only the three above.
  engineModels:             z.record(z.string().min(1).max(MAX_MODEL_ID)).optional(),
  // Each engine's enabled models (Admin Panel -> AI engine -> Enabled models). Optional for older clients.
  enabledModels:            z.record(z.array(z.string().min(1).max(MAX_MODEL_ID)).max(50)).optional(),
})

const SEAT_LIMIT = 50

// Env-var fallback for AI provider keys retired 2026-12-07 — the AI engine
// admin page is now the sole source of truth. Routes resolve the key via
// resolveEngine() / resolveProviderKey() against external_api_credentials.

export const adminConfigRoutes: FastifyPluginAsync = async (app) => {
  // The company's most recent Test-connection result, from the audit trail (never another company's).
  async function lastConnectionTest(tenantId: string | null) {
    try {
      const rows = await app.prisma.$queryRaw<Array<{ timestamp: Date; details: Record<string, unknown> | null }>>`
        SELECT "timestamp", details FROM audit_events
        WHERE action = ${AI_TEST_ACTION} AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
        ORDER BY id DESC LIMIT 1
      `
      return rows[0] ?? null
    } catch { return null }                  // an unreadable audit row must not break the Admin Panel
  }

  // GET /ai/readiness — one source of truth for "is AI set up?". Any
  // authenticated user may read it (the New Document wizard disables
  // the "Draft with AI" opt-in for non-admins when it says no, and the
  // admin screens surface a banner + setup CTA). Returns the default
  // model + whether its provider has credentials, plus the list of
  // missing env fields so the setup-now screen can name them.
  //
  // Consulting this endpoint is cheap: the gateway's isConfigured()
  // walks in-memory client state only (no network call). It's safe for
  // every page render without rate-limit concerns.
  app.get('/ai/readiness', { preHandler: requireAuth({ modules: [] }) }, async (request) => {
    // The caller's company: its own engine settings and keys, else the platform's.
    const tenantId = request.user?.tenantId ?? null
    const engine   = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const provider = engineOfModel(engine.default) ?? 'unknown'
    // The key saved in Admin Panel -> AI engine for the default engine (company, else platform); an added engine
    // that needs no key (self-hosted) counts once it has an address.
    const resolved = provider === 'unknown' ? null : await resolveEngine(app.prisma, provider, tenantId)
    const ownKey = !!resolved?.configured
    // Without one, another engine with a key takes over (engine-failover.ts): AI still works.
    const takeOver = ownKey ? [] : await failoverEngines(app.prisma, tenantId, new Set(provider === 'unknown' ? [] : [provider]))
    const configured = ownKey || takeOver.length > 0
    const blockers: string[] = []
    if (!configured) {
      blockers.push(`${provider}-credentials`)                                   // Set the key in Admin Panel -> AI engine.
    }
    return {
      configured,
      defaultModel: engine.default,
      // The model that answers while the default engine has no key (no separate fallback setting any more).
      fallbackModel: takeOver[0]?.model ?? engine.default,
      provider,
      blockers,
      // The web uses this to build the "Set up AI" CTA link. Centralised
      // so a future admin reorg (e.g. /admin → /super-admin) only
      // touches one place.
      setupPath: '/admin',
    }
  })

  // Tests the company's default engine with its saved key. Each engine also has its own test
  // (POST /admin/ai-engines/:engine/test, ai-engines-routes.ts), shown under that engine's key.
  app.post('/admin/test-connection', { preHandler: requireAuth({ roles: ['admin'] }) }, async (request) => {
    const tenantId = request.user!.tenantId ?? null
    const { default: model } = await resolveAiEngineSettings(app.prisma, process.env, tenantId)   // the engine AI calls will actually use
    const provider = engineOfModel(model) ?? 'anthropic'
    return testEngineConnection(app, request, { provider, model, tenantId })
  })

  // Save the AI engine choice (PRD AC-PM-001). Written to the audit trail with the
  // value it replaces; AI calls pick it up immediately (chooseModel).
  app.put('/admin/config/ai-engine', { preHandler: requireAuth({ roles: ['admin'] }) }, async (request, reply) => {
    const parsed = saveAiEngineSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const problem = validateAiEngineSettings(parsed.data)
    if (problem) return reply.code(400).send({ error: 'validation', message: problem })

    // Saved for the IT admin's company (the platform's when they have none). The default engine's model is the default.
    const tenantId = request.user!.tenantId ?? null
    // A deleted engine (Admin Panel -> AI engine -> Delete) can't hold the default model.
    const deleted = await deletedBuiltInEngines(app.prisma, tenantId)
    const defaultEngine = engineOfModel(parsed.data.default)
    if (defaultEngine && deleted.has(defaultEngine as AiProviderId)) {
      return reply.code(400).send({ error: 'validation', message: `${engineName(defaultEngine)} was deleted. Bring it back with Add engine first.` })
    }
    // Stored as the default (the field stays for older readers): there is no separate fallback model.
    const fallback = parsed.data.default
    const previous = await resolveAiEngineSettings(app.prisma, process.env, tenantId)
    const engineModels = { ...previous.engineModels, ...(parsed.data.engineModels ?? {}), [engineOfModel(parsed.data.default)!]: parsed.data.default }
    const enabledModels = withRequiredModels({
      default: parsed.data.default, fallback, engineModels,
      enabledModels: { ...previous.enabledModels, ...(parsed.data.enabledModels ?? {}) },
    })
    const next: AiEngineSettings = { ...parsed.data, fallback, engineModels, enabledModels }
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: AI_ENGINE_SAVED,
      entityType: 'ai_engine',
      entityId: next.default,
      details: { ...next, ...(tenantId && { tenantId }), previous },
      ipAddress: request.ip ?? null,
    })
    return { ...next, availableEngines: availableEngineOptions().map(e => ({ ...e, status: e.id === next.default ? 'active' : 'available' })) }
  })

  app.get('/admin/config', { preHandler: requireAuth({ roles: ['admin'] }) }, async (request) => {
    const user = request.user!
    const env = process.env

    const [tenant, activeSeats, subscription, lastTest, engine] = await Promise.all([
      user.tenantId ? app.prisma.tenant.findUnique({ where: { id: user.tenantId } }) : null,
      app.prisma.user.count({
        where: { status: 'active', ...(user.tenantId ? { tenantId: user.tenantId } : {}) },
      }),
      // This tenant's own plan; a platform admin has none.
      user.tenantId
        ? app.prisma.subscription.findFirst({ where: { tenantId: user.tenantId, endedAt: null }, orderBy: { startedAt: 'desc' } })
        : null,
      lastConnectionTest(user.tenantId ?? null),
      resolveAiEngineSettings(app.prisma, process.env, user.tenantId ?? null),
    ])

    const now = new Date()
    const renewalDate = subscription ? billingPeriod(subscription.rolloverDay, now).next.toISOString().slice(0, 10) : null

    // DB-first key check so the Admin Panel reflects a key the admin
    // just pasted via Settings → AI engine, not only the server env.
    const aiConnected   = !!(await resolveEngine(app.prisma, engineOfModel(engine.default) ?? 'anthropic', user.tenantId ?? null))?.configured
    // SMTP is reported connected when EITHER the IT admin saved a credential
    // row via Settings → External APIs → Email SMTP, OR env vars are set.
    // The admin UI then stamps the row as the authoritative source.
    const smtpRow = await app.prisma.externalApiCredential.findFirst({
      where:  { apiId: 'smtp' },
      select: { apiKey: true, username: true, baseUrl: true },
    }).catch(() => null)
    const smtpConnectedDb  = !!(smtpRow?.apiKey && smtpRow.username && smtpRow.baseUrl)
    const smtpConnectedEnv = (env.EMAIL_PROVIDER ?? '').toLowerCase() === 'smtp' && !!env.SMTP_HOST
    const smtpConnected    = smtpConnectedDb || smtpConnectedEnv

    const notConfigured = (id: string, label: string, extra: Record<string, string> = {}) =>
      ({ id, label, status: 'not-configured', lastTested: null, ...extra })

    return {
      clientId:                 tenant?.id ?? 'platform',
      clientName:               tenant?.name ?? 'ClinWrite Platform',
      plan:                     subscription?.plan ?? null,
      planStartDate:            subscription?.startedAt.toISOString().slice(0, 10) ?? null,
      renewalDate,
      contractedTokensPerMonth: null,      // not stored anywhere yet
      currency:                 'USD',
      aiEngine: {
        default:                  engine.default,
        fallback:                 engine.fallback,
        perModuleOverrideEnabled: engine.perModuleOverrideEnabled,
        engineModels:             engine.engineModels,
        enabledModels:            engine.enabledModels,
        availableEngines: availableEngineOptions().map(e => ({ ...e, status: e.id === engine.default ? 'active' : 'available' })),
        lastTested:          lastTest?.timestamp.toISOString() ?? null,
        lastTestedLatencyMs: typeof lastTest?.details?.latencyMs === 'number' ? lastTest.details.latencyMs : null,
        // What the last test found; with none yet, whether a key is even present.
        lastTestedStatus:    (lastTest?.details?.status as string | undefined) ?? (aiConnected ? 'never-tested' : 'not-configured'),
      },
      voiceTranscription: {
        engine: 'whisper',
        availableEngines: [
          { id: 'whisper',      label: 'Whisper (OpenAI)', status: 'active' },
          { id: 'assemblyai',   label: 'AssemblyAI',       status: 'available' },
          { id: 'azure-speech', label: 'Azure Speech',     status: 'available' },
        ],
        gdprJurisdiction:     'APAC',
        audioRetentionPolicy: 'delete-immediately',
        auditDeletionLogged:  true,
      },
      ectd: {
        defaultVersion:                     'v3.2.2',
        validationTool:                     'EXTEDO EXTEDOpulse',
        validationCredentialsLastValidated: null,
      },
      paymentGateways: [
        { id: 'stripe',      label: 'Stripe',      status: 'inactive', lastTested: null },
        { id: 'razorpay',    label: 'RazorPay',    status: 'inactive', lastTested: null },
        { id: 'payu',        label: 'PayU',        status: 'inactive', lastTested: null },
        { id: 'ccavenue',    label: 'CCAvenue',    status: 'inactive', lastTested: null },
        { id: 'upi',         label: 'UPI',         status: 'inactive', lastTested: null },
        { id: 'net-banking', label: 'Net Banking', status: 'inactive', lastTested: null },
      ],
      // External integrations await vendor procurement (see module deferrals),
      // so only what this deployment can actually reach is "connected".
      externalApis: [
        notConfigured('fda-esg', 'FDA ESG'),
        notConfigured('ema-cesp', 'EMA CESP'),
        notConfigured('mhra', 'MHRA'),
        notConfigured('extedo', 'EXTEDO EXTEDOpulse'),
        notConfigured('crossref-orcid', 'CrossRef / ORCID', { owner: 'Ideation & Publishing' }),
        notConfigured('pubmed', 'PubMed'),
        notConfigured('cdsco', 'CDSCO'),
        notConfigured('sms-gateway', 'SMS Gateway'),
        smtpConnected
          ? { id: 'smtp', label: 'Email SMTP', status: 'connected', lastTested: now.toISOString() }
          : notConfigured('smtp', 'Email SMTP'),
        notConfigured('pmda', 'PMDA'),
      ],
      featureFlags: [
        { id: 'module-e-localisation', label: 'Ideation & Publishing Localisation', status: 'enabled' },
        { id: 'voice-notes',           label: 'Voice Notes',                        status: 'enabled' },
        { id: 'slide-deck-generator',  label: 'Slide Deck Generator',               status: 'enabled' },
        { id: 'best-practices-api',    label: 'Best Practices API',                 status: 'beta' },
      ],
      seats: { used: activeSeats, total: SEAT_LIMIT },
      stub: true,
    }
  })
}
