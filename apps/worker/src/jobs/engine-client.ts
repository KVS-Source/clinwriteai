// The engine documents are drafted with (Admin Panel -> AI engine: the company's default model), and a client for it
// that takes the drafter's requests in Claude's Messages format and answers in that format, whatever the engine.
//
// The drafter and the validator build Claude requests (system prompt, source documents, the section's brief) and read
// Claude answers (text blocks, usage, stop_reason). With this adapter they run unchanged on:
//   - Anthropic (Claude): the Anthropic SDK itself; reads the source PDFs, caches them between sections.
//   - OpenAI (GPT): chat completions; reads the source PDFs (file parts).
//   - Google (Gemini): generateContent; reads the source PDFs (inline data). The key goes in a header, never the URL.
//   - An added engine (Mistral, DeepSeek, Groq, a self-hosted model …): chat completions at its own address; it reads
//     text only, so buildSourceBlocks sends every PDF as its text (pdfInput: false).
// Usage is mapped to Claude's fields, so the cost tracker (claude-tracked.ts), the cost limit and the step log work
// the same for every engine. Engine ids, model ids and key lookup mirror apps/api/.../config/ai-providers.ts.

import type { PrismaClient } from '@prisma/client'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { apiModelName, BUILT_IN_DEFAULT_MODELS, engineOfModel, PRESET_DEFAULT_MODELS } from './engine-models.js'
import { checkEngineUrl } from './engine-url.js'
import { pageTexts } from './source-blocks.js'

export type EngineKind = 'anthropic' | 'openai' | 'gemini' | 'openai_compatible'

export interface DraftEngine {
  /** 'anthropic' | 'openai' | 'gemini' | an added engine 'ai-…'. */
  id:            string
  kind:          EngineKind
  label:         string
  /** '' when there is none (a self-hosted engine may need none). */
  key:           string
  /** Added engines: where they answer. */
  baseUrl:       string | null
  /** An added engine of the platform (may be on the platform's own network) or of the company (public https only). */
  addedBy:       'company' | 'platform' | null
  /** The model id as stored (records, cost): 'claude-sonnet-4-6', 'gpt-4.1', 'ai-mistral::mistral-large-latest'. */
  model:         string
  /** Has what a call needs: a key, or an address that needs none. */
  configured:    boolean
  /** Reads PDFs (Claude, GPT, Gemini); an added engine reads their text. */
  readsPdf:      boolean
  /** How much the model reads at once, for the "sources too long" check. */
  contextTokens: number
}

const ADDED_ENGINE_ID = /^ai-[a-z0-9][a-z0-9-]{0,39}$/
const KEY_OPTIONAL_PRESETS = new Set(['self-hosted', 'custom'])

export { apiModelName, engineOfModel }

function contextTokensOf(kind: EngineKind, model: string): number {
  const m = apiModelName(model).toLowerCase()
  if (kind === 'anthropic') return /haiku-4|sonnet-4-[05]|opus-4-[015]|claude-3/.test(m) ? 200_000 : 1_000_000
  if (kind === 'gemini') return 1_000_000
  if (kind === 'openai') return /^gpt-4\.1/.test(m) ? 1_000_000 : /^gpt-5/.test(m) ? 400_000 : /^(o3|o4)/.test(m) ? 200_000 : 128_000
  return 128_000      // an added engine: most open models read 128k; a smaller one answers with a clear error
}

interface CredRow { apiKey: string | null; baseUrl?: string | null; username?: string | null; notes?: string | null; tenantId?: string | null }
interface CredLookup {
  externalApiCredential: { findFirst(args: unknown): Promise<unknown>; findMany?(args: unknown): Promise<unknown> }
  $queryRaw?: unknown
}

/** The company's row for an engine, else the platform's. */
async function credentialRow(prisma: CredLookup, apiId: string, tenantId: string | null): Promise<CredRow | null> {
  const select = { apiKey: true, baseUrl: true, username: true, notes: true, tenantId: true }
  try {
    if (tenantId) {
      const own = await prisma.externalApiCredential.findFirst({ where: { apiId, tenantId }, select }) as CredRow | null
      // A built-in engine falls back to the platform key when the company's is blank; an added engine is its row.
      if (own && (own.apiKey?.trim() || ADDED_ENGINE_ID.test(apiId))) return own
    }
    return await prisma.externalApiCredential.findFirst({ where: { apiId, tenantId: null }, select }) as CredRow | null
  } catch {
    return null           // a missing table or a DB error is "not configured", never a crashed worker
  }
}

/** One engine for one model, with what a call needs. */
export async function engineForModel(prisma: CredLookup, model: string, tenantId: string | null): Promise<DraftEngine | null> {
  const id = engineOfModel(model)
  if (!id) return null
  const row = await credentialRow(prisma, id, tenantId)
  const key = row?.apiKey?.trim() ?? ''
  if (ADDED_ENGINE_ID.test(id)) {
    if (!row) return null
    const preset = row.notes?.match(/^preset:([a-z0-9-]+)/)?.[1] ?? 'custom'
    return {
      id, kind: 'openai_compatible', label: row.username?.trim() || id, key, baseUrl: row.baseUrl ?? null,
      addedBy: row.tenantId ? 'company' : 'platform', model,
      configured: !!row.baseUrl && (!!key || KEY_OPTIONAL_PRESETS.has(preset)),
      readsPdf: false, contextTokens: contextTokensOf('openai_compatible', model),
    }
  }
  const kind = id as EngineKind
  // Env-var fallback for OpenAI / Gemini keys retired 2026-12-07:
  // every provider's key now lives only in external_api_credentials
  // (Admin -> AI engine). Removing the env read keeps "configured"
  // honest: if the admin didn't paste the key in Settings, workers
  // can't call the provider, period.
  const k = key || ''
  return {
    id, kind, label: kind === 'anthropic' ? 'Anthropic (Claude)' : kind === 'openai' ? 'OpenAI (GPT)' : 'Google (Gemini)',
    key: k, baseUrl: null, addedBy: null, model, configured: !!k, readsPdf: true, contextTokens: contextTokensOf(kind, model),
  }
}

// --- When an engine fails, the next one takes over --------------------------------------------------------------
// Mirrors apps/api/src/modules/platform/config/engine-failover.ts: the engines of the AI engine page in its order
// (Claude, GPT, Gemini, then the added engines in the order added), deleted built-in engines left out, each with its
// own default model. The saved default stays as it is.

type Raw = <T>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>

async function savedEngineModels(prisma: { $queryRaw?: unknown }, tenantId: string | null): Promise<Record<string, string>> {
  const raw = prisma.$queryRaw as Raw | undefined
  if (!raw) return {}
  const read = async (t: string | null) => (await raw<Array<{ details: Record<string, unknown> | null }>>`
    SELECT details FROM audit_events
    WHERE action = 'ai_engine_config_saved' AND (details->>'tenantId') IS NOT DISTINCT FROM ${t}::text
    ORDER BY id DESC LIMIT 1
  `)?.[0]?.details ?? null
  try {
    const d = (tenantId ? await read(tenantId) : null) ?? await read(null)
    const m = d?.engineModels
    if (!m || typeof m !== 'object') return {}
    return Object.fromEntries(Object.entries(m as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string' && engineOfModel(e[1]) === e[0]))
  } catch { return {} }
}

async function deletedBuiltIns(prisma: { $queryRaw?: unknown }, tenantId: string | null): Promise<Set<string>> {
  const raw = prisma.$queryRaw as Raw | undefined
  if (!raw) return new Set()
  try {
    const rows = await raw<Array<{ engine: string; action: string }>>`
      SELECT DISTINCT ON (details->>'engine') details->>'engine' AS engine, action FROM audit_events
      WHERE action IN ('ai_engine_added', 'ai_engine_removed') AND details->>'builtIn' = 'true'
        AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
      ORDER BY details->>'engine', id DESC
    `
    return new Set((rows ?? []).filter(r => r.action === 'ai_engine_removed').map(r => r.engine))
  } catch { return new Set() }
}

async function addedEngineRows(prisma: CredLookup, tenantId: string | null): Promise<Array<{ apiId: string; notes: string | null }>> {
  if (!prisma.externalApiCredential.findMany) return []
  try {
    const rows = await prisma.externalApiCredential.findMany({
      where: { apiId: { startsWith: 'ai-' }, OR: tenantId ? [{ tenantId }, { tenantId: null }] : [{ tenantId: null }] },
      select: { apiId: true, notes: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
    }) as Array<{ apiId: string; notes: string | null; tenantId: string | null }>
    // In the order added; the company's row of an id hides the platform's.
    const byId = new Map<string, { apiId: string; notes: string | null; tenantId: string | null }>()
    for (const r of rows ?? []) { const cur = byId.get(r.apiId); if (!cur || (!cur.tenantId && r.tenantId)) byId.set(r.apiId, r) }
    return [...byId.values()]
  } catch { return [] }
}

/**
 * The engines that take over when the drafting engine fails, in order: every engine on the company's list not in
 * `skip` that can be called now, with its default model. Never throws.
 */
export async function failoverEngines(prisma: CredLookup, tenantId: string | null, skip: ReadonlySet<string>): Promise<DraftEngine[]> {
  try {
    const [models, deleted, added] = await Promise.all([savedEngineModels(prisma, tenantId), deletedBuiltIns(prisma, tenantId), addedEngineRows(prisma, tenantId)])
    const candidates: string[] = [
      ...BUILT_IN_DEFAULT_MODELS.filter(([id]) => !deleted.has(id)).map(([id, m]) => models[id] ?? m),
      ...added.map(r => {
        const preset = r.notes?.match(/^preset:([a-z0-9-]+)/)?.[1] ?? 'custom'
        return models[r.apiId] ?? (PRESET_DEFAULT_MODELS[preset] ? `${r.apiId}::${PRESET_DEFAULT_MODELS[preset]}` : '')
      }),
    ]
    const out: DraftEngine[] = []
    for (const model of candidates) {
      const id = model ? engineOfModel(model) : null
      if (!id || skip.has(id)) continue
      const e = await engineForModel(prisma, model, tenantId)
      if (!e?.configured || await engineCallProblem(e)) continue
      out.push(e)
    }
    return out
  } catch { return [] }
}

/**
 * The engine this company's documents are drafted with: its default model's engine; when that engine has no key, the
 * first engine that takes over (failoverEngines). Unconfigured (configured: false) when none can be called — the
 * drafter then says "AI not configured".
 */
export async function resolveDraftEngine(prisma: PrismaClient, tenantId: string | null): Promise<DraftEngine> {
  const model = await resolveDraftModel(prisma, tenantId)
  const primary = await engineForModel(prisma, model, tenantId)
  if (primary?.configured) return primary
  const next = (await failoverEngines(prisma, tenantId, new Set(primary ? [primary.id] : [])))[0]
  if (next) return next
  return primary ?? {
    id: 'anthropic', kind: 'anthropic', label: 'Anthropic (Claude)', key: '', baseUrl: null, addedBy: null, model,
    configured: false, readsPdf: true, contextTokens: contextTokensOf('anthropic', model),
  }
}

/** Why a call to this engine can't be made now (an added engine's address), or null. */
export async function engineCallProblem(engine: DraftEngine, resolve?: (host: string) => Promise<string[]>): Promise<string | null> {
  if (engine.kind !== 'openai_compatible') return null
  if (!engine.baseUrl) return `${engine.label} has no address.`
  const checked = await checkEngineUrl(engine.baseUrl, { allowPrivate: engine.addedBy === 'platform', resolve })
  return 'problem' in checked ? checked.problem : null
}

// ---------------------------------------------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------------------------------------------

type TextBlock = { type: 'text'; text: string }
type DocBlock = {
  type: 'document'
  title?: string
  source: { type: 'base64'; media_type: string; data: string } | { type: 'text'; media_type?: string; data: string }
}
type InBlock = TextBlock | DocBlock | { type: string; [k: string]: unknown }
export interface MessagesParams {
  model:      string
  max_tokens: number
  system?:    string
  messages:   Array<{ role: 'user' | 'assistant'; content: string | InBlock[] }>
}
/** Claude's answer shape: what the drafter, the tracker and inputUsage read. */
export interface MessagesAnswer {
  content:     Array<{ type: 'text'; text: string }>
  stop_reason: string | null
  usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number }
}
export interface MessagesClient {
  messages: { create(params: MessagesParams, opts?: { signal?: AbortSignal }): Promise<MessagesAnswer> }
}

/** An engine's refusal, with its HTTP status (providerAccountProblem reads it). */
export class EngineCallError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = 'EngineCallError' }
}

/**
 * How long one AI call may take before it is given up (AI_CALL_TIMEOUT_MS, default 6 minutes): a long section of 8000
 * tokens takes 3-4 minutes on the slowest model. Without it a connection that stalls left the draft waiting for good.
 * Claude retries once after a timeout, so a section is never silent for more than about 12 minutes; the API's
 * stalled-draft check (STALLED_DRAFT_MINUTES) waits longer than that.
 */
export function aiCallTimeoutMs(): number {
  const n = Number(process.env.AI_CALL_TIMEOUT_MS)
  return Number.isInteger(n) && n > 0 ? n : 6 * 60_000
}
/** Retries after a failed or timed-out Claude call (the SDK's default is 2: 3 tries of up to 10 minutes each). */
export const CLAUDE_MAX_RETRIES = 1

/** The writer's Stop (when given) or the time limit, whichever comes first. */
export function withCallTimeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

const docTitle = (b: DocBlock, i: number) => (b.title || `Source ${i + 1}`).replace(/"/g, "'")
const asDocText = (title: string, text: string) => `<document title="${title}">\n${text}\n</document>`

async function pdfText(title: string, base64: string): Promise<string> {
  const pages = await pageTexts(Buffer.from(base64, 'base64')).catch(() => null)
  if (!pages) return asDocText(title, '(This PDF could not be read as text. The AI engine in use reads text only.)')
  return asDocText(title, pages.map((p, n) => `[Page ${n + 1}]\n${p.length >= 20 ? p : '(no text on this page: a scan or a figure)'}`).join('\n\n'))
}

async function errorOf(res: Response, label: string): Promise<EngineCallError> {
  const body = await res.json().catch(() => null) as { error?: { message?: string } | string; message?: string } | null
  const msg = typeof body?.error === 'string' ? body.error : body?.error?.message ?? body?.message
  return new EngineCallError(`${res.status} ${label}: ${msg || res.statusText || 'the engine refused the call'}`, res.status)
}

/** OpenAI's chat completions: OpenAI itself (reads PDFs) or an added engine at its own address (text only). */
function chatCompletionsClient(engine: DraftEngine): MessagesClient {
  const base = engine.kind === 'openai' ? 'https://api.openai.com/v1' : engine.baseUrl!
  return {
    messages: {
      async create(params, opts) {
        const messages: Array<{ role: string; content: unknown }> = []
        if (params.system) messages.push({ role: 'system', content: params.system })
        for (const m of params.messages) {
          if (typeof m.content === 'string') { messages.push({ role: m.role, content: m.content }); continue }
          const parts: Array<Record<string, unknown>> = []
          for (const [i, b] of m.content.entries()) {
            if (b.type === 'text') parts.push({ type: 'text', text: (b as TextBlock).text })
            else if (b.type === 'document') {
              const d = b as DocBlock
              if (d.source.type === 'text') parts.push({ type: 'text', text: asDocText(docTitle(d, i), d.source.data) })
              else if (engine.readsPdf) parts.push({ type: 'file', file: { filename: `${docTitle(d, i)}.pdf`.slice(0, 200), file_data: `data:application/pdf;base64,${d.source.data}` } })
              else parts.push({ type: 'text', text: await pdfText(docTitle(d, i), d.source.data) })
            }
          }
          // Text-only engines get one string: some self-hosted servers accept no content parts.
          messages.push({ role: m.role, content: engine.readsPdf ? parts : parts.map(p => p.text as string).join('\n\n') })
        }
        const res = await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(engine.key && { authorization: `Bearer ${engine.key}` }) },
          body: JSON.stringify({
            model: apiModelName(params.model),
            messages,
            // OpenAI's reasoning models (o-series, GPT-5) reject max_tokens; other engines know only max_tokens.
            ...(engine.kind === 'openai' ? { max_completion_tokens: params.max_tokens } : { max_tokens: params.max_tokens }),
          }),
          signal: opts?.signal,
        })
        if (!res.ok) throw await errorOf(res, engine.label)
        const body = await res.json() as {
          choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>
          usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } }
        }
        const choice = body.choices?.[0]
        const prompt = body.usage?.prompt_tokens ?? 0
        const cached = Math.min(prompt, body.usage?.prompt_tokens_details?.cached_tokens ?? 0)
        return {
          content: [{ type: 'text', text: choice?.message?.content ?? '' }],
          stop_reason: choice?.finish_reason === 'length' ? 'max_tokens' : 'end_turn',
          usage: { input_tokens: prompt - cached, output_tokens: body.usage?.completion_tokens ?? 0, cache_creation_input_tokens: 0, cache_read_input_tokens: cached },
        }
      },
    },
  }
}

/** Gemini's generateContent (REST). */
function geminiClient(engine: DraftEngine): MessagesClient {
  return {
    messages: {
      async create(params, opts) {
        const contents = params.messages.map(m => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: typeof m.content === 'string'
            ? [{ text: m.content }]
            : m.content.flatMap((b, i) => {
                if (b.type === 'text') return [{ text: (b as TextBlock).text }]
                if (b.type !== 'document') return []
                const d = b as DocBlock
                return d.source.type === 'text'
                  ? [{ text: asDocText(docTitle(d, i), d.source.data) }]
                  : [{ text: `Attached source: ${docTitle(d, i)}` }, { inlineData: { mimeType: 'application/pdf', data: d.source.data } }]
              }),
        }))
        const model = encodeURIComponent(apiModelName(params.model))
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': engine.key },
          body: JSON.stringify({
            ...(params.system && { systemInstruction: { parts: [{ text: params.system }] } }),
            contents,
            generationConfig: { maxOutputTokens: params.max_tokens },
          }),
          signal: opts?.signal,
        })
        if (!res.ok) throw await errorOf(res, engine.label)
        const body = await res.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number; thoughtsTokenCount?: number }
        }
        const cand = body.candidates?.[0]
        const text = (cand?.content?.parts ?? []).filter(p => !p.thought).map(p => p.text ?? '').join('')
        const u = body.usageMetadata ?? {}
        const prompt = u.promptTokenCount ?? 0
        const cached = Math.min(prompt, u.cachedContentTokenCount ?? 0)
        return {
          content: [{ type: 'text', text }],
          stop_reason: cand?.finishReason === 'MAX_TOKENS' ? 'max_tokens' : 'end_turn',
          // Gemini bills its thinking as output.
          usage: { input_tokens: prompt - cached, output_tokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), cache_creation_input_tokens: 0, cache_read_input_tokens: cached },
        }
      },
    },
  }
}

/**
 * A client for the engine. Claude: the Anthropic SDK itself (with the key given — the drafter's own key lookup).
 * Any other engine: the adapter, which also checks an added engine's address before each call.
 */
export async function messagesClientFor(engine: DraftEngine | null | undefined, anthropicKey: string): Promise<MessagesClient> {
  if (!engine || engine.kind === 'anthropic') {
    const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
      throw new Error('@anthropic-ai/sdk is not installed in apps/worker.')
    })
    return new Anthropic({ apiKey: engine?.key || anthropicKey, timeout: aiCallTimeoutMs(), maxRetries: CLAUDE_MAX_RETRIES }) as unknown as MessagesClient
  }
  const inner = engine.kind === 'gemini' ? geminiClient(engine) : chatCompletionsClient(engine)
  return {
    messages: {
      async create(params, opts) {
        const problem = await engineCallProblem(engine)
        if (problem) throw new EngineCallError(problem, 400)
        const ms = aiCallTimeoutMs()
        const signal = withCallTimeout(opts?.signal, ms)
        try {
          return await inner.messages.create(params, { signal })
        } catch (err) {
          // Timed out, not stopped by the writer: say so (the next engine takes over, or the section is reported failed).
          if (signal.aborted && !opts?.signal?.aborted) {
            throw new EngineCallError(`${engine.label} did not answer within ${Math.round(ms / 60_000)} minutes`, 504)
          }
          throw err
        }
      },
    },
  }
}
