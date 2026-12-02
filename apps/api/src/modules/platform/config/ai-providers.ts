// The AI engines a company can use (Admin Panel -> AI engine): Anthropic (Claude), OpenAI (GPT) and Google (Gemini).
//
// Each company keeps its own API key per engine (ExternalApiCredential, apiId = the engine id, tenantId = the
// company). A company without its own key uses the platform key (tenantId null), which the platform's IT admin sets.
//
// Models: a built-in catalog per engine, so the IT admin always has options, plus the live list from the engine's
// own "list models" API once a key is set (newer models appear without a release). An IT admin may also type any
// other model id. Which engine a model id belongs to is decided by its prefix (providerOf).

import type { LlmClient } from '../ai-gateway/service.js'
import { AnthropicLlmClient } from '../ai-gateway/anthropic-client.js'
import { OpenAILlmClient } from '../ai-gateway/openai-client.js'
import { GeminiLlmClient } from '../ai-gateway/gemini-client.js'

export type AiProviderId = 'anthropic' | 'openai' | 'gemini'
export const AI_PROVIDER_IDS: readonly AiProviderId[] = ['anthropic', 'openai', 'gemini']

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

/** Which engine a model id belongs to, by its prefix; null when no engine claims it. */
export function providerOf(model: string | null | undefined): AiProviderId | null {
  const m = (model ?? '').trim().toLowerCase()
  if (m.startsWith('claude-')) return 'anthropic'
  if (/^(gpt-|chatgpt-|o\d)/.test(m)) return 'openai'
  if (m.startsWith('gemini-')) return 'gemini'
  return null
}

/** A readable name for a model id: the catalog label, else the id itself. */
export function modelLabel(id: string): string {
  for (const p of AI_PROVIDERS) {
    const hit = p.models.find(m => m.id === id)
    if (hit) return hit.label
  }
  return id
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
export function tidyModelList(provider: AiProviderId, models: AiModelOption[]): AiModelOption[] {
  const ids = new Set(models.map(m => m.id))
  const kept = models.filter(m => {
    if (LEGACY.test(m.id)) return false
    const plain = m.id.replace(SNAPSHOT, '')
    return plain === m.id || !ids.has(plain)
  })
  const seen = new Set<string>()
  const unique = kept.filter(m => (seen.has(m.id) ? false : (seen.add(m.id), true)))
  const order = providerInfo(provider).models.map(m => m.id)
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
