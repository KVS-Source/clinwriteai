// AI engine settings (Admin Panel -> AI engine, PRD sPM04 / AC-PM-001), per company:
//   - the default model (and so the default engine) every AI call uses,
//   - the fallback model,
//   - each engine's default model (engineModels: Anthropic → claude-…, OpenAI → gpt-…, Gemini → gemini-…),
//   - each engine's enabled models (enabledModels): the models the IT admin turned on; an AI call may only use one
//     of them. An engine with no saved list (settings saved before this existed) is not restricted.
//   - whether modules may override the engine.
//
// Storage: there is no settings table yet, so each Save is written to the tamper-evident audit trail as an
// `ai_engine_config_saved` event (with the value it replaced and the company, details.tenantId) and the current
// setting is the most recent such event for the company — or, for a company that never saved its own, the
// platform's (tenantId null). That keeps the PRD's "every change is written to the audit trail" true by
// construction. When a settings table exists, only load/save here need to change.
//
// Section drafting runs on Claude only (draftingModel): with GPT or Gemini as the default it uses the company's
// Claude model. The worker mirrors this in apps/worker/src/ai-engine-settings.ts.

import type { PrismaClient } from '@prisma/client'
import { isProviderId, providerInfo, providerOf, type AiProviderId } from './ai-providers.js'

export const AI_ENGINE_SAVED = 'ai_engine_config_saved'

export type EngineModels = Partial<Record<AiProviderId, string>>
export type EnabledModels = Partial<Record<AiProviderId, string[]>>
export const MAX_ENABLED_MODELS = 50

export interface AiEngineSettings {
  default:                  string
  fallback:                 string
  perModuleOverrideEnabled: boolean
  /** Each engine's default model. The default engine's entry is always `default`. */
  engineModels:             EngineModels
  /** Each engine's enabled models; its default model is always one of them. No entry = not restricted. */
  enabledModels:            EnabledModels
}

export interface AiEngineOption { id: string; label: string; provider: string }

/**
 * The Claude models this deployment names in its environment (ANTHROPIC_MODEL_*), plus GPT / Gemini models when
 * their env keys are set. Kept for the Admin Panel's older "available engines" list; the full per-engine catalog
 * and the live model lists are in ai-providers.ts.
 */
export function availableEngineOptions(env: NodeJS.ProcessEnv = process.env): AiEngineOption[] {
  const options: AiEngineOption[] = []

  // Anthropic — always listed.
  const sonnet = env.ANTHROPIC_MODEL_SONNET || 'claude-sonnet-4-6'
  const opus   = env.ANTHROPIC_MODEL_OPUS   || 'claude-opus-4-7'
  const haiku  = env.ANTHROPIC_MODEL_HAIKU  || 'claude-haiku-4-5'
  options.push(
    { id: sonnet, label: sonnet, provider: 'Anthropic' },
    { id: opus,   label: opus,   provider: 'Anthropic' },
    { id: haiku,  label: haiku,  provider: 'Anthropic' },
  )

  // OpenAI — only when OPENAI_API_KEY is configured.
  if (env.OPENAI_API_KEY?.trim()) {
    const gpt4o     = env.OPENAI_MODEL_GPT4O     || 'gpt-4o'
    const gpt4oMini = env.OPENAI_MODEL_GPT4O_MINI || 'gpt-4o-mini'
    options.push(
      { id: gpt4o,     label: gpt4o,     provider: 'OpenAI' },
      { id: gpt4oMini, label: gpt4oMini, provider: 'OpenAI' },
    )
  }

  // Gemini — only when GOOGLE_API_KEY or GEMINI_API_KEY is configured.
  if (env.GOOGLE_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()) {
    const gPro   = env.GEMINI_MODEL_PRO   || 'gemini-2.5-pro'
    const gFlash = env.GEMINI_MODEL_FLASH || 'gemini-2.5-flash'
    options.push(
      { id: gPro,   label: gPro,   provider: 'Google' },
      { id: gFlash, label: gFlash, provider: 'Google' },
    )
  }

  return options
}

/** The engine a model belongs to: by its prefix, or Anthropic for a Claude model renamed in the environment. */
export function engineOfModel(model: string, env: NodeJS.ProcessEnv = process.env): AiProviderId | null {
  const byPrefix = providerOf(model)
  if (byPrefix) return byPrefix
  const named = availableEngineOptions(env).find(e => e.id === model)
  if (!named) return null
  return named.provider === 'OpenAI' ? 'openai' : named.provider === 'Google' ? 'gemini' : 'anthropic'
}

const isKnownModel = (v: unknown, env: NodeJS.ProcessEnv): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= 128 && engineOfModel(v, env) !== null

/** What applies when nothing has been saved: the env-configured Claude models. */
export function defaultEngineSettings(env: NodeJS.ProcessEnv = process.env): AiEngineSettings {
  const [sonnet, , haiku] = availableEngineOptions(env)
  return { default: sonnet!.id, fallback: haiku!.id, perModuleOverrideEnabled: true, engineModels: { anthropic: sonnet!.id }, enabledModels: {} }
}

const isSettings = (v: unknown): v is Omit<AiEngineSettings, 'engineModels' | 'enabledModels'> =>
  !!v && typeof v === 'object'
  && typeof (v as AiEngineSettings).default === 'string'
  && typeof (v as AiEngineSettings).fallback === 'string'
  && typeof (v as AiEngineSettings).perModuleOverrideEnabled === 'boolean'

function cleanEngineModels(raw: unknown, env: NodeJS.ProcessEnv): EngineModels {
  const out: EngineModels = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [engine, model] of Object.entries(raw as Record<string, unknown>)) {
    if (isProviderId(engine) && isKnownModel(model, env) && engineOfModel(model, env) === engine) out[engine] = model
  }
  return out
}

function cleanEnabledModels(raw: unknown, env: NodeJS.ProcessEnv): EnabledModels {
  const out: EnabledModels = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [engine, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!isProviderId(engine) || !Array.isArray(list)) continue
    out[engine] = [...new Set(list.filter((m): m is string => isKnownModel(m, env) && engineOfModel(m, env) === engine))].slice(0, MAX_ENABLED_MODELS)
  }
  return out
}

/**
 * Every engine's enabled list includes its default model, and the company default and fallback are enabled on their
 * engines — so turning a model on as a default can never leave it switched off.
 */
export function withRequiredModels(s: Pick<AiEngineSettings, 'default' | 'fallback' | 'engineModels' | 'enabledModels'>, env: NodeJS.ProcessEnv = process.env): EnabledModels {
  const out: EnabledModels = {}
  for (const [engine, list] of Object.entries(s.enabledModels) as Array<[AiProviderId, string[]]>) out[engine] = [...list]
  const ensure = (model: string | undefined) => {
    const engine = model ? engineOfModel(model, env) : null
    if (!model || !engine) return
    const list = out[engine]
    if (list && !list.includes(model)) list.unshift(model)
  }
  for (const m of Object.values(s.engineModels)) ensure(m)
  ensure(s.default)
  ensure(s.fallback)
  return out
}

async function latestSaved(prisma: PrismaClient, tenantId: string | null): Promise<Record<string, unknown> | null> {
  const rows = await prisma.$queryRaw<Array<{ details: Record<string, unknown> | null }>>`
    SELECT details FROM audit_events
    WHERE action = ${AI_ENGINE_SAVED} AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
    ORDER BY id DESC LIMIT 1
  `
  return rows[0]?.details ?? null
}

/**
 * The most recently saved settings for the company (or the platform's, for a company that never saved its own),
 * or null if none were ever saved.
 */
export async function loadSavedAiEngineSettings(prisma: PrismaClient, tenantId: string | null = null, env: NodeJS.ProcessEnv = process.env): Promise<AiEngineSettings | null> {
  try {
    const d = (tenantId ? await latestSaved(prisma, tenantId) : null) ?? await latestSaved(prisma, null)
    if (!d) return null
    const saved = { default: d.default, fallback: d.fallback, perModuleOverrideEnabled: d.perModuleOverrideEnabled }
    return isSettings(saved) ? { ...saved, engineModels: cleanEngineModels(d.engineModels, env), enabledModels: cleanEnabledModels(d.enabledModels, env) } : null
  } catch { return null }          // an unreadable audit row must never break AI calls or the Admin Panel
}

/** Effective settings: the saved ones if they still name a model of a known engine, else the env defaults. */
export async function resolveAiEngineSettings(prisma: PrismaClient, env: NodeJS.ProcessEnv = process.env, tenantId: string | null = null): Promise<AiEngineSettings> {
  const base = defaultEngineSettings(env)
  const saved = await loadSavedAiEngineSettings(prisma, tenantId, env)
  if (!saved) return base
  const def = isKnownModel(saved.default, env) ? saved.default : base.default
  const engineModels: EngineModels = { ...base.engineModels, ...saved.engineModels }
  engineModels[engineOfModel(def, env)!] = def
  const fallback = isKnownModel(saved.fallback, env) ? saved.fallback : base.fallback
  return {
    default:  def,
    fallback,
    perModuleOverrideEnabled: saved.perModuleOverrideEnabled,
    engineModels,
    enabledModels: withRequiredModels({ default: def, fallback, engineModels, enabledModels: saved.enabledModels }, env),
  }
}

/** May an AI call use this model? Only an enabled one, on an engine whose enabled models were chosen. */
export function isModelEnabled(settings: Pick<AiEngineSettings, 'enabledModels'>, model: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const engine = engineOfModel(model, env)
  if (!engine) return false
  const list = settings.enabledModels[engine]
  return !list || list.includes(model)
}

/**
 * The model an AI call should use. With per-module override on, a caller may ask for a specific engine; with it
 * off (or no request), the company's saved default applies. "All subsequent AI calls use the selected engine until
 * changed" (AC-PM-001).
 */
export async function chooseModel(prisma: PrismaClient, requested?: string | null, env: NodeJS.ProcessEnv = process.env, tenantId: string | null = null): Promise<string> {
  const settings = await resolveAiEngineSettings(prisma, env, tenantId)
  // A module may pick another model only while overrides are allowed, and only one the IT admin enabled.
  return requested && settings.perModuleOverrideEnabled && isModelEnabled(settings, requested, env) ? requested : settings.default
}

/** chooseModel for a company: its own settings, else the platform's. */
export const chooseModelFor = (prisma: PrismaClient, tenantId: string | null | undefined, requested?: string | null) =>
  chooseModel(prisma, requested, process.env, tenantId ?? null)

/**
 * The Claude model section drafting uses: the default when it is a Claude model, else the company's Claude model,
 * else a Claude fallback, else the env default. (Drafting runs on Claude only.)
 */
export function draftingModel(settings: AiEngineSettings, env: NodeJS.ProcessEnv = process.env): string {
  for (const m of [settings.default, settings.engineModels.anthropic, settings.fallback]) {
    if (m && engineOfModel(m, env) === 'anthropic') return m
  }
  return env.ANTHROPIC_DRAFT_MODEL?.trim() || defaultEngineSettings(env).default
}

/**
 * Validation for a Save: the default and fallback must be models of a known engine and differ, and each engine's
 * default model must belong to that engine.
 */
export function validateAiEngineSettings(
  input: Omit<AiEngineSettings, 'engineModels' | 'enabledModels'> & { engineModels?: EngineModels; enabledModels?: EnabledModels },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!isKnownModel(input.default, env))  return `"${input.default}" is not a model of a known AI engine (Anthropic, OpenAI or Gemini).`
  if (!isKnownModel(input.fallback, env)) return `"${input.fallback}" is not a model of a known AI engine (Anthropic, OpenAI or Gemini).`
  if (input.default === input.fallback) return 'The fallback engine must be different from the default engine.'
  for (const [engine, model] of Object.entries(input.engineModels ?? {})) {
    if (!isProviderId(engine)) return `"${engine}" is not a known AI engine.`
    if (!isKnownModel(model, env) || engineOfModel(model, env) !== engine) return `"${model}" is not a model of ${providerInfo(engine).label}.`
  }
  for (const [engine, list] of Object.entries(input.enabledModels ?? {})) {
    if (!isProviderId(engine)) return `"${engine}" is not a known AI engine.`
    if (!Array.isArray(list)) return `The enabled models of ${providerInfo(engine).label} must be a list.`
    if (list.length > MAX_ENABLED_MODELS) return `At most ${MAX_ENABLED_MODELS} models can be enabled per engine.`
    for (const model of list) {
      if (!isKnownModel(model, env) || engineOfModel(model, env) !== engine) return `"${model}" is not a model of ${providerInfo(engine).label}.`
    }
  }
  return null
}

