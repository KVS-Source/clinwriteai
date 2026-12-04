// The AI engines a company can use (Admin Panel -> AI engine).
//
// Built in: Anthropic (Claude), OpenAI (GPT) and Google (Gemini). Each company keeps its own API key per engine
// (ExternalApiCredential, apiId = the engine id, tenantId = the company). A company without its own key uses the
// platform key (tenantId null), which the platform's IT admin sets.
//
// Added engines (Add engine): any engine that answers OpenAI's chat-completions format at its own web address —
// Mistral, DeepSeek, xAI (Grok), Groq, Together, Fireworks, OpenRouter, a self-hosted model (Ollama, vLLM), or any
// other (custom). Each is one ExternalApiCredential row: apiId 'ai-<name>', username = its display name, baseUrl =
// its address, notes = 'preset:<preset id>'. A company's row is its own engine; a platform row (tenantId null) is
// offered to every company. Their model ids are qualified with the engine, 'ai-mistral::mistral-large-latest', since
// the same model name can be on several engines (OpenRouter, Together and Groq all serve Llama).
//
// Models: a built-in catalog per engine, so the IT admin always has options, plus the live list from the engine's
// own "list models" API once a key is set (newer models appear without a release). An IT admin may also type any
// other model id. Which engine a model id belongs to: its engine prefix ('ai-…::'), else its name (providerOf).

import type { LlmClient } from '../ai-gateway/service.js'
import { AnthropicLlmClient } from '../ai-gateway/anthropic-client.js'
import { OpenAILlmClient } from '../ai-gateway/openai-client.js'
import { GeminiLlmClient } from '../ai-gateway/gemini-client.js'
import { checkEngineUrl } from './engine-url.js'

export type AiProviderId = 'anthropic' | 'openai' | 'gemini'
export const AI_PROVIDER_IDS: readonly AiProviderId[] = ['anthropic', 'openai', 'gemini']

/** An engine the IT admin added: 'ai-' and a short name. */
export type AddedEngineId = `ai-${string}`
/** Any engine: built in, or added. */
export type EngineId = AiProviderId | AddedEngineId
export const ADDED_ENGINE_ID = /^ai-[a-z0-9][a-z0-9-]{0,39}$/
/** Between an added engine and the model name it knows: 'ai-mistral::mistral-large-latest'. */
export const MODEL_SEP = '::'
/** How long a model id may be (an engine prefix and a long OpenRouter / Fireworks name). */
export const MAX_MODEL_ID = 200

export interface AiModelOption { id: string; label: string }

export interface AiProviderInfo {
  id:             AiProviderId
  label:          string
  /** Where the IT admin creates a key. */
  keyUrl:         string
  keyPlaceholder: string
  /** The model used when the IT admin has not picked one. */
  defaultModel:   string
  /** Built-in options; the live list from the engine adds to these. */
  models:         AiModelOption[]
}

export const AI_PROVIDERS: readonly AiProviderInfo[] = [
  {
    id: 'anthropic', label: 'Anthropic (Claude)', keyUrl: 'console.anthropic.com → API keys', keyPlaceholder: 'sk-ant-…',
    defaultModel: 'claude-sonnet-4-6',
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5',  label: 'Claude Haiku 5.5' },
      { id: 'claude-haiku-4-5',  label: 'Claude Haiku 4.5' },
      { id: 'claude-opus-5-5',   label: 'Claude Opus 5.5' },
      { id: 'claude-opus-4-8',   label: 'Claude Opus 4.8' },
      { id: 'claude-fable-5-2',  label: 'Claude Fable 5.2' },
    ],
  },
  {
    id: 'openai', label: 'OpenAI (GPT)', keyUrl: 'platform.openai.com → API keys', keyPlaceholder: 'sk-…',
    defaultModel: 'gpt-4.1',
    models: [
      { id: 'gpt-4.1',      label: 'GPT-4.1' },
      { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini' },
      { id: 'gpt-5',        label: 'GPT-5' },
      { id: 'gpt-5-mini',   label: 'GPT-5 mini' },
      { id: 'gpt-4o',       label: 'GPT-4o' },
      { id: 'gpt-4o-mini',  label: 'GPT-4o mini' },
      { id: 'o3',           label: 'o3' },
      { id: 'o4-mini',      label: 'o4-mini' },
    ],
  },
  {
    id: 'gemini', label: 'Google (Gemini)', keyUrl: 'aistudio.google.com → Get API key', keyPlaceholder: 'AIza…',
    defaultModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-2.5-flash',      label: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-pro',        label: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite' },
      { id: 'gemini-2.0-flash',      label: 'Gemini 2.0 Flash' },
    ],
  },
]

export const isProviderId = (v: unknown): v is AiProviderId => typeof v === 'string' && (AI_PROVIDER_IDS as readonly string[]).includes(v)
export const providerInfo = (id: AiProviderId): AiProviderInfo => AI_PROVIDERS.find(p => p.id === id)!
export const isAddedEngineId = (v: unknown): v is AddedEngineId => typeof v === 'string' && ADDED_ENGINE_ID.test(v)
export const isEngineId = (v: unknown): v is EngineId => isProviderId(v) || isAddedEngineId(v)

// ---------------------------------------------------------------------------------------------------------------
// Presets for Add engine. Every one answers OpenAI's chat-completions format at its address. The models are
// suggestions to start with; once a key is saved, Refresh lists every model the key can use.
// ---------------------------------------------------------------------------------------------------------------

export interface AiEnginePreset {
  id:             string
  label:          string
  /** Prefilled; editable for 'self-hosted' and 'custom'. Empty = the IT admin types it. */
  baseUrl:        string
  keyUrl:         string
  keyPlaceholder: string
  /** A self-hosted engine may need no key. */
  keyOptional?:   boolean
  /** The address may be changed (self-hosted, custom). */
  editableUrl?:   boolean
  defaultModel:   string
  models:         AiModelOption[]
  /** Shown under the preset in Add engine. */
  note?:          string
}

export const CUSTOM_PRESET = 'custom'

export const AI_ENGINE_PRESETS: readonly AiEnginePreset[] = [
  {
    id: 'mistral', label: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1',
    keyUrl: 'console.mistral.ai → API keys', keyPlaceholder: 'Mistral API key', defaultModel: 'mistral-large-latest',
    models: [
      { id: 'mistral-large-latest',  label: 'Mistral Large' },
      { id: 'mistral-medium-latest', label: 'Mistral Medium' },
      { id: 'mistral-small-latest',  label: 'Mistral Small' },
    ],
    note: 'EU-hosted models from Paris.',
  },
  {
    id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1',
    keyUrl: 'platform.deepseek.com → API keys', keyPlaceholder: 'sk-…', defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat',     label: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner' },
    ],
  },
  {
    id: 'xai', label: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1',
    keyUrl: 'console.x.ai → API keys', keyPlaceholder: 'xai-…', defaultModel: 'grok-4',
    models: [
      { id: 'grok-4',      label: 'Grok 4' },
      { id: 'grok-3',      label: 'Grok 3' },
      { id: 'grok-3-mini', label: 'Grok 3 mini' },
    ],
  },
  {
    id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'console.groq.com → API keys', keyPlaceholder: 'gsk_…', defaultModel: 'llama-3.3-70b-versatile',
    models: [
      { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B' },
      { id: 'openai/gpt-oss-120b',     label: 'GPT-OSS 120B' },
    ],
    note: 'Open models (Llama, GPT-OSS, Qwen) on very fast hardware.',
  },
  {
    id: 'together', label: 'Together AI', baseUrl: 'https://api.together.xyz/v1',
    keyUrl: 'api.together.ai → Settings → API keys', keyPlaceholder: 'Together API key', defaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    models: [
      { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', label: 'Llama 3.3 70B Turbo' },
      { id: 'deepseek-ai/DeepSeek-V3',                 label: 'DeepSeek V3' },
      { id: 'Qwen/Qwen2.5-72B-Instruct-Turbo',         label: 'Qwen 2.5 72B Turbo' },
    ],
    note: 'Hosts many open models.',
  },
  {
    id: 'fireworks', label: 'Fireworks AI', baseUrl: 'https://api.fireworks.ai/inference/v1',
    keyUrl: 'fireworks.ai → Account → API keys', keyPlaceholder: 'fw_…', defaultModel: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    models: [
      { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', label: 'Llama 3.3 70B' },
      { id: 'accounts/fireworks/models/deepseek-v3',             label: 'DeepSeek V3' },
    ],
    note: 'Hosts many open models.',
  },
  {
    id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'openrouter.ai → Keys', keyPlaceholder: 'sk-or-…', defaultModel: 'openai/gpt-4.1',
    models: [
      { id: 'openai/gpt-4.1',                   label: 'GPT-4.1 (via OpenRouter)' },
      { id: 'google/gemini-2.5-pro',            label: 'Gemini 2.5 Pro (via OpenRouter)' },
      { id: 'meta-llama/llama-3.3-70b-instruct', label: 'Llama 3.3 70B (via OpenRouter)' },
      { id: 'deepseek/deepseek-chat',           label: 'DeepSeek Chat (via OpenRouter)' },
    ],
    note: 'One key for hundreds of models from many companies.',
  },
  {
    id: 'self-hosted', label: 'Self-hosted (Ollama, vLLM)', baseUrl: 'http://localhost:11434/v1', editableUrl: true,
    keyUrl: 'your own server', keyPlaceholder: 'Key, if your server needs one', keyOptional: true, defaultModel: 'llama3.3',
    models: [
      { id: 'llama3.3',  label: 'Llama 3.3' },
      { id: 'qwen2.5',   label: 'Qwen 2.5' },
      { id: 'mistral-small', label: 'Mistral Small' },
    ],
    note: 'An open model on your own server; documents never leave your network. A company’s server needs a public https address.',
  },
  {
    id: CUSTOM_PRESET, label: 'Other engine (OpenAI-compatible)', baseUrl: '', editableUrl: true,
    keyUrl: 'the engine’s own console', keyPlaceholder: 'if the engine needs one', keyOptional: true, defaultModel: '',
    models: [],
    note: 'Any engine that answers OpenAI’s chat-completions format: enter its address and a model name.',
  },
]

export const presetInfo = (id: string | null | undefined): AiEnginePreset | null => AI_ENGINE_PRESETS.find(p => p.id === id) ?? null

/** A model id of an added engine. */
export const qualifyModel = (engine: AddedEngineId, model: string): string => `${engine}${MODEL_SEP}${model}`

/** The engine of a model id and the model name that engine knows ('ai-x::m' → ai-x, m; 'gpt-4.1' → openai, gpt-4.1). */
export function splitModel(id: string | null | undefined): { engine: EngineId | null; model: string } {
  const raw = (id ?? '').trim()
  const at = raw.indexOf(MODEL_SEP)
  if (at > 0) {
    const engine = raw.slice(0, at)
    const model = raw.slice(at + MODEL_SEP.length)
    return { engine: isAddedEngineId(engine) && model ? engine : null, model }
  }
  return { engine: providerOf(raw), model: raw }
}

/** Which engine a model id belongs to: its 'ai-…::' prefix, else its name; null when no engine claims it. */
export function providerOf(model: string | null | undefined): EngineId | null {
  const raw = (model ?? '').trim()
  if (raw.includes(MODEL_SEP)) return splitModel(raw).engine
  const m = raw.toLowerCase()
  if (m.startsWith('claude-')) return 'anthropic'
  if (/^(gpt-|chatgpt-|o\d)/.test(m)) return 'openai'
  if (m.startsWith('gemini-')) return 'gemini'
  return null
}

/** A readable name for a model id: the catalog label, else the model name itself (without its engine prefix). */
export function modelLabel(id: string): string {
  const { model } = splitModel(id)
  for (const p of [...AI_PROVIDERS, ...AI_ENGINE_PRESETS]) {
    const hit = p.models.find(m => m.id === id || m.id === model)
    if (hit) return hit.label
  }
  return model || id
}

export type KeySource = 'company' | 'platform' | null

interface CredentialLookup {
  externalApiCredential: {
    findFirst(args: { where: { apiId: string; tenantId: string | null }; select: { apiKey: true; updatedAt: true } }): Promise<{ apiKey: string | null; updatedAt?: Date } | null>
  }
}

/**
 * The key a company's AI calls use for one engine: the company's own key, else the platform key. Never throws:
 * an unreadable row is "no key", the same as a missing one.
 */
export async function resolveProviderKey(
  prisma: CredentialLookup, provider: AiProviderId, tenantId?: string | null,
): Promise<{ key: string; source: KeySource; updatedAt: Date | null }> {
  try {
    if (tenantId) {
      const own = await prisma.externalApiCredential.findFirst({ where: { apiId: provider, tenantId }, select: { apiKey: true, updatedAt: true } })
      const key = own?.apiKey?.trim()
      if (key) return { key, source: 'company', updatedAt: own?.updatedAt ?? null }
    }
    const platform = await prisma.externalApiCredential.findFirst({ where: { apiId: provider, tenantId: null }, select: { apiKey: true, updatedAt: true } })
    const key = platform?.apiKey?.trim()
    if (key) return { key, source: 'platform', updatedAt: platform?.updatedAt ?? null }
  } catch { /* "no key" */ }
  return { key: '', source: null, updatedAt: null }
}

/** A client that calls one engine with the given key. */
export function llmClientFor(provider: AiProviderId, key: string, model?: string): LlmClient {
  const fallbackModel = model || providerInfo(provider).defaultModel
  if (provider === 'anthropic') return new AnthropicLlmClient(key, fallbackModel)
  if (provider === 'openai') return new OpenAILlmClient(key, fallbackModel)
  return new GeminiLlmClient(key, fallbackModel)
}

// ---------------------------------------------------------------------------------------------------------------
// Any engine, built in or added
// ---------------------------------------------------------------------------------------------------------------

export type EngineKind = AiProviderId | 'openai_compatible'

export interface ResolvedEngine {
  id:          EngineId
  kind:        EngineKind
  label:       string
  /** '' when there is none (a self-hosted engine may need none). */
  key:         string
  source:      KeySource
  updatedAt:   Date | null
  /** Added engines: where they answer. Built in: null. */
  baseUrl:     string | null
  preset:      string | null
  keyOptional: boolean
  /** Where an added engine was added: by this company, or by the platform for every company. Built in: null. */
  addedBy:     'company' | 'platform' | null
  /** Has what a call needs: a key, or an address that needs none. */
  configured:  boolean
}

interface EngineRow { tenantId: string | null; apiId: string; apiKey: string | null; username: string | null; baseUrl: string | null; notes: string | null; updatedAt: Date }

export interface EngineLookup {
  externalApiCredential: {
    findFirst(args: unknown): Promise<unknown>
    findMany(args: unknown): Promise<unknown>
  }
}

const presetOfNotes = (notes: string | null) => notes?.match(/^preset:([a-z0-9-]+)/)?.[1] ?? CUSTOM_PRESET

function addedEngine(row: EngineRow, tenantId: string | null): ResolvedEngine {
  const preset = presetOfNotes(row.notes)
  const key = row.apiKey?.trim() ?? ''
  const keyOptional = !!presetInfo(preset)?.keyOptional
  return {
    id: row.apiId as AddedEngineId, kind: 'openai_compatible', label: row.username?.trim() || row.apiId,
    key, source: key ? (row.tenantId ? 'company' : 'platform') : null, updatedAt: row.updatedAt,
    baseUrl: row.baseUrl, preset, keyOptional,
    addedBy: row.tenantId && row.tenantId === tenantId ? 'company' : 'platform',
    configured: !!row.baseUrl && (!!key || keyOptional),
  }
}

const ENGINE_ROW_SELECT = { tenantId: true, apiId: true, apiKey: true, username: true, baseUrl: true, notes: true, updatedAt: true }

/** The engines added for a company: its own, and the platform's (a company's own engine of the same id wins). */
export async function listAddedEngines(prisma: EngineLookup, tenantId: string | null): Promise<ResolvedEngine[]> {
  try {
    const rows = await prisma.externalApiCredential.findMany({
      where: { apiId: { startsWith: 'ai-' }, OR: tenantId ? [{ tenantId }, { tenantId: null }] : [{ tenantId: null }] },
      select: ENGINE_ROW_SELECT,
      orderBy: { createdAt: 'asc' },
    }) as EngineRow[]
    const byId = new Map<string, EngineRow>()
    for (const r of rows) {
      if (!isAddedEngineId(r.apiId)) continue
      const seen = byId.get(r.apiId)
      if (!seen || (r.tenantId && !seen.tenantId)) byId.set(r.apiId, r)
    }
    return [...byId.values()].map(r => addedEngine(r, tenantId))
  } catch { return [] }                   // an unreadable row must never break the Admin Panel or AI calls
}

/** One engine for a company, with what a call needs; null for an added engine the company can't see. */
export async function resolveEngine(prisma: EngineLookup, engine: EngineId, tenantId: string | null | undefined): Promise<ResolvedEngine | null> {
  if (isProviderId(engine)) {
    const k = await resolveProviderKey(prisma as unknown as CredentialLookup, engine, tenantId)
    return {
      id: engine, kind: engine, label: providerInfo(engine).label, key: k.key, source: k.source, updatedAt: k.updatedAt,
      baseUrl: null, preset: null, keyOptional: false, addedBy: null, configured: !!k.key,
    }
  }
  return (await listAddedEngines(prisma, tenantId ?? null)).find(e => e.id === engine) ?? null
}

/** The engine's display name: built in, else the added engine's id (callers with the row use its label). */
export const engineName = (id: string): string => (isProviderId(id) ? providerInfo(id).label : id)

/**
 * Why a call to this engine can't be made now, or null. An added engine's address is checked before every call: a
 * company's engine must be a public https address (engine-url.ts).
 */
export async function engineCallProblem(engine: ResolvedEngine, resolve?: (host: string) => Promise<string[]>): Promise<string | null> {
  if (engine.kind !== 'openai_compatible') return null
  if (!engine.baseUrl) return `${engine.label} has no address.`
  const checked = await checkEngineUrl(engine.baseUrl, { allowPrivate: engine.addedBy === 'platform', resolve })
  return 'problem' in checked ? checked.problem : null
}

/** A client for any engine. For an added engine, the model is sent without its 'ai-…::' prefix. */
export function llmClientForEngine(engine: ResolvedEngine, model?: string): LlmClient {
  if (engine.kind !== 'openai_compatible') return llmClientFor(engine.kind, engine.key, model)
  return new OpenAILlmClient(engine.key, splitModel(model).model, { baseURL: engine.baseUrl!, readsPdf: false, label: engine.label })
}

export const MODEL_LIST_TIMEOUT_MS = 8_000

// OpenAI lists every model it has (embeddings, speech, images…); keep the ones that answer text prompts.
const OPENAI_NOT_CHAT = /(audio|realtime|tts|transcribe|whisper|image|dall-e|embedding|search|moderation|instruct|computer-use|codex)/
// Older generations the engines still list but nobody should pick for new work.
const LEGACY = /^(claude-(instant|2|3)|gpt-3\.5|gpt-4-|gpt-4$|babbage|davinci|gemini-(1\.|pro$|pro-vision))/
// A dated snapshot: "claude-haiku-4-5-20251001", "gpt-4o-2024-08-06", "gemini-2.5-pro-001" / "-preview-06-05".
const SNAPSHOT = /-(\d{8}|\d{4}-\d{2}-\d{2}|\d{3}|preview-\d{2}-\d{2})$/

/**
 * The live list, tidied like the built-in one: no older generations, no dated snapshot when the plain name is also
 * listed (the plain name follows the newest snapshot), the engine's own order otherwise (newest first for Claude).
 * Built-in models come first, in their order, so the list opens with the recommended ones.
 */
export function tidyModelList(provider: EngineId, models: AiModelOption[], catalog?: AiModelOption[]): AiModelOption[] {
  const ids = new Set(models.map(m => m.id))
  const kept = models.filter(m => {
    if (LEGACY.test(m.id)) return false
    const plain = m.id.replace(SNAPSHOT, '')
    return plain === m.id || !ids.has(plain)
  })
  const seen = new Set<string>()
  const unique = kept.filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)))
  const order = (catalog ?? (isProviderId(provider) ? providerInfo(provider).models : [])).map(m => m.id)
  const rank = (id: string) => { const i = order.indexOf(id); return i === -1 ? order.length : i }
  return unique
    .map((m, i) => ({ m, i }))
    .sort((a, b) => rank(a.m.id) - rank(b.m.id) || a.i - b.i)
    .map(({ m }) => ({ id: m.id, label: m.label && m.label !== m.id ? m.label : modelLabel(m.id) }))
}

/**
 * The models this key can use, straight from the engine ("list models" API). Throws on a bad key, a network error
 * or no answer within the timeout; the caller then falls back to the built-in catalog.
 */
export async function listProviderModels(provider: AiProviderId, key: string, timeoutMs = MODEL_LIST_TIMEOUT_MS): Promise<AiModelOption[]> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${Math.round(timeoutMs / 1000)} seconds.`)), timeoutMs)
  })
  try {
    return tidyModelList(provider, await Promise.race([fetchModels(provider, key), timeout]))
  } finally {
    clearTimeout(timer)
  }
}

// Model kinds an OpenAI-compatible engine lists that can't write text.
const COMPATIBLE_NOT_CHAT = /(embed|whisper|tts|transcri|rerank|moderation|audio|image|dall-e|speech|guard)/i

/** The models an added engine lists (GET <address>/models), as qualified ids. Throws like listProviderModels. */
export async function listEngineModels(engine: ResolvedEngine, timeoutMs = MODEL_LIST_TIMEOUT_MS): Promise<AiModelOption[]> {
  if (engine.kind !== 'openai_compatible') return listProviderModels(engine.kind, engine.key, timeoutMs)
  const res = await fetch(`${engine.baseUrl}/models`, {
    headers: engine.key ? { authorization: `Bearer ${engine.key}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  }).catch((err: unknown) => {
    throw new Error(err instanceof Error && err.name === 'TimeoutError' ? `No answer within ${Math.round(timeoutMs / 1000)} seconds.` : `Could not reach ${engine.baseUrl}.`)
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: { message?: string } | string; message?: string } | null
    const msg = typeof body?.error === 'string' ? body.error : body?.error?.message ?? body?.message
    throw new Error(msg || `The engine answered ${res.status}.`)
  }
  const body = await res.json().catch(() => null) as { data?: Array<{ id?: string; name?: string }>; models?: Array<{ id?: string; name?: string }> } | null
  const id = engine.id as AddedEngineId
  const catalog = (presetInfo(engine.preset)?.models ?? []).map(m => ({ id: qualifyModel(id, m.id), label: m.label }))
  const listed = (body?.data ?? body?.models ?? [])
    .map(m => m.id ?? m.name ?? '')
    .filter(m => m && m.length + id.length + MODEL_SEP.length <= MAX_MODEL_ID && !COMPATIBLE_NOT_CHAT.test(m))
    .slice(0, 500)
    .map(m => ({ id: qualifyModel(id, m), label: modelLabel(qualifyModel(id, m)) }))
  const order = catalog.map(m => m.id)
  const rank = (mid: string) => { const i = order.indexOf(mid); return i === -1 ? order.length : i }
  return listed.map((m, i) => ({ m, i })).sort((a, b) => rank(a.m.id) - rank(b.m.id) || a.i - b.i).map(({ m }) => m)
}

async function fetchModels(provider: AiProviderId, key: string): Promise<AiModelOption[]> {
  if (provider === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    const client = new Anthropic({ apiKey: key })
    const out: AiModelOption[] = []
    for await (const m of client.models.list({ limit: 100 })) {
      out.push({ id: m.id, label: m.display_name || m.id })
      if (out.length >= 200) break
    }
    return out
  }
  if (provider === 'openai') {
    const { default: OpenAI } = await import('openai')
    const client = new OpenAI({ apiKey: key })
    const out: AiModelOption[] = []
    for await (const m of client.models.list()) {
      const id = m.id
      if (providerOf(id) === 'openai' && !OPENAI_NOT_CHAT.test(id)) out.push({ id, label: modelLabel(id) })
      if (out.length >= 200) break
    }
    return out.sort((a, b) => b.id.localeCompare(a.id))    // newest names first (gpt-5 before gpt-4.1)
  }
  // Gemini: the REST list (the SDK in use has no list call). The key goes in a header, never the URL.
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', { headers: { 'x-goog-api-key': key } })
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message || `The engine answered ${res.status}.`)
  }
  const body = await res.json() as { models?: Array<{ name?: string; displayName?: string; supportedGenerationMethods?: string[] }> }
  return (body.models ?? [])
    .filter(m => (m.supportedGenerationMethods ?? []).includes('generateContent'))
    .map(m => ({ id: (m.name ?? '').replace(/^models\//, ''), label: m.displayName || (m.name ?? '') }))
    .filter(m => providerOf(m.id) === 'gemini')
}
