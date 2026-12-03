// Shared Claude-call tracker for the worker (Commit A, cost-optimisation plan).
//
// Fixes the root cause of the DB-vs-Anthropic bill mismatch: ~20 worker call
// sites never wrote an AiCallRecord, so 80%+ of real AI spend was invisible
// to the cost dashboard. This helper records every AI call with:
//   - the real token split (cache_write vs cache_read separately — 12x cost gap)
//   - the context-window tier (≤200k vs 200k-1M — 2x price gap on Sonnet)
//   - the entity being operated on (so you can slice cost by Template vs
//     Section vs AI-prompt vs Checklist etc.)
//
// Design choice: the tracker RECORDS a call given the message the caller
// already got back from Anthropic. It does NOT make the call itself. This
// keeps the helper SDK-agnostic + minimises diff at each call site (one line
// added after the existing `client.messages.create`). It also means a tracker
// failure (DB write error) can never break a working AI call — the record
// write is wrapped in try/catch and logged.
//
// Tests live in apps/api/src/.../claude-tracked.test.ts (cross-package test
// pattern matching other worker-source tests).

import { Prisma, type PrismaClient } from '@prisma/client'
import type pino from 'pino'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E' | 'platform'

/** What this AI call was operating on. Add new values here as new entity
 *  families gain AI integration. The column is TEXT, so unknown values
 *  don't break the DB — but they'll miss the per-entity slice on dashboards. */
export type EntityType =
  | 'document_section'
  | 'document'
  | 'template'
  | 'ai_prompt'
  | 'checklist'
  | 'ich_framework'
  | 'example_distillation'
  | 'source_classifier'
  | 'fact_sheet'
  | 'validation_pass'
  | 'master_document'
  | 'publication'
  | 'med_content'
  | 'regulatory_document'
  | 'ideation_artefact'
  | 'slide'
  | 'other'

/** Just the shape we need from Anthropic's Message — keeps this file
 *  importable without an SDK dependency. */
export interface AnthropicMessageShape {
  usage?: {
    input_tokens?:                 number | null
    output_tokens?:                number | null
    cache_creation_input_tokens?:  number | null
    cache_read_input_tokens?:      number | null
  } | null
}

/** Fields set ONCE per job, re-used for every call that job makes. */
export interface TrackerContext {
  prisma:      PrismaClient
  log?:        pino.Logger
  actorId:     string
  module:      ModuleKey
  intent:      string                                  // default per-call intent; overridable per-call
  tenantId:    string | null
  projectId?:  string | null
  documentId?: string | null
  sectionId?:  string | null
}

/** Per-call fields. */
export interface RecordArgs {
  model:       string
  message:     AnthropicMessageShape                   // from Anthropic SDK
  latencyMs:   number                                  // Date.now() - callStart
  entity:      { type: EntityType; id: string | null }
  /** Per-call intent override. Defaults to TrackerContext.intent. */
  intent?:     string
  /** Per-call error code (propagated from a caught exception). */
  errorCode?:  string | null
  /** Per-call rate-limit outcome; defaults to 'allowed'. */
  limitDecision?: string
}

export interface RecordResult {
  id:              string                              // '' when the DB write failed (logged)
  inputTokens:     number
  outputTokens:    number
  cacheWriteTokens: number
  cacheReadTokens:  number
  contextTier:     ContextTier
  costUsd:         number
}

export interface ClaudeTracker {
  record(args: RecordArgs): Promise<RecordResult>
}

export type ContextTier = 'le200k' | 'gt200k'

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/** Anthropic bills extended-context (>200k input on one call) at a higher
 *  tier on Sonnet 4.x. The threshold is per-request total input tokens —
 *  including cache_write + cache_read. Approximate with the sum we get back
 *  in usage; slightly over-counts cache_read (which doesn't technically
 *  count toward the tier gate on every model) but errs on the safe side. */
export function detectContextTier(u: { inputTokens: number; cacheWriteTokens: number; cacheReadTokens: number }): ContextTier {
  const total = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens
  return total > 200_000 ? 'gt200k' : 'le200k'
}

export interface Usage {
  inputTokens:      number
  outputTokens:     number
  cacheWriteTokens: number
  cacheReadTokens:  number
  contextTier:      ContextTier
}

/** Extract + normalise the usage block from an Anthropic Message response. */
export function extractUsage(message: AnthropicMessageShape): Usage {
  const u = message.usage ?? {}
  const inputTokens      = Math.max(0, Number(u.input_tokens                 ?? 0) || 0)
  const outputTokens     = Math.max(0, Number(u.output_tokens                ?? 0) || 0)
  const cacheWriteTokens = Math.max(0, Number(u.cache_creation_input_tokens  ?? 0) || 0)
  const cacheReadTokens  = Math.max(0, Number(u.cache_read_input_tokens      ?? 0) || 0)
  return {
    inputTokens, outputTokens, cacheWriteTokens, cacheReadTokens,
    contextTier: detectContextTier({ inputTokens, cacheWriteTokens, cacheReadTokens }),
  }
}

export interface RateCardView {
  model:                     string
  inputPer1M:                number    // standard tier (≤200k)
  outputPer1M:               number    // standard tier (≤200k)
  cacheWritePer1M:           number | null   // falls back to cachedInputPer1M when null
  cacheReadPer1M:            number | null   // falls back to cachedInputPer1M when null
  cachedInputPer1M:          number    // legacy single-cache-rate fallback
  extendedContextMultiplier: number    // 1.0 for models without a tier; 2.0 for Sonnet 4.x
}

/** USD cost of one call, honouring cache split + context tier. */
export function computeCost(usage: Usage, rate: RateCardView): number {
  const mult = usage.contextTier === 'gt200k' ? (rate.extendedContextMultiplier || 1.0) : 1.0
  const cacheWriteRate = rate.cacheWritePer1M ?? rate.cachedInputPer1M
  const cacheReadRate  = rate.cacheReadPer1M  ?? rate.cachedInputPer1M
  const cost =
    (usage.inputTokens      / 1_000_000) * rate.inputPer1M  * mult +
    (usage.outputTokens     / 1_000_000) * rate.outputPer1M * mult +
    (usage.cacheWriteTokens / 1_000_000) * cacheWriteRate +
    (usage.cacheReadTokens  / 1_000_000) * cacheReadRate
  return Math.round(cost * 1_000_000) / 1_000_000
}

// ---------------------------------------------------------------------------
// Rate-card lookup (worker-local; mirrors apps/api/.../rate-card.ts cache)
// ---------------------------------------------------------------------------

// Worker-side fallback rate table. Matches apps/api/src/modules/platform/
// ai-gateway/rate-card.ts FALLBACK_RATES, extended with the migration-117
// columns. Used only when the DB rate card can't be read (fresh DB / Prisma
// not ready); production hits DB-backed rates.
const FALLBACK_RATES: Record<string, Omit<RateCardView, 'model'>> = {
  'claude-opus-4-7':           { inputPer1M: 15.0, outputPer1M: 75.0, cacheWritePer1M: 18.75, cacheReadPer1M: 1.5,  cachedInputPer1M: 1.5,  extendedContextMultiplier: 1.0 },
  'claude-sonnet-4-6':         { inputPer1M: 3.0,  outputPer1M: 15.0, cacheWritePer1M: 3.75,  cacheReadPer1M: 0.3,  cachedInputPer1M: 0.3,  extendedContextMultiplier: 2.0 },
  'claude-haiku-4-5-20251001': { inputPer1M: 0.8,  outputPer1M: 4.0,  cacheWritePer1M: 1.0,   cacheReadPer1M: 0.08, cachedInputPer1M: 0.08, extendedContextMultiplier: 1.0 },
  'unknown':                   { inputPer1M: 5.0,  outputPer1M: 25.0, cacheWritePer1M: 6.25,  cacheReadPer1M: 0.5,  cachedInputPer1M: 0.5,  extendedContextMultiplier: 1.0 },
}

interface CachedRateCard { versionId: string | null; rates: Map<string, RateCardView>; at: number }
let cache: CachedRateCard = { versionId: null, rates: makeFallbackMap(), at: 0 }
const CACHE_TTL_MS = 60_000

function makeFallbackMap(): Map<string, RateCardView> {
  const m = new Map<string, RateCardView>()
  for (const [model, r] of Object.entries(FALLBACK_RATES)) m.set(model, { model, ...r })
  return m
}

async function getActiveRateCard(prisma: PrismaClient): Promise<CachedRateCard> {
  if (Date.now() - cache.at < CACHE_TTL_MS && cache.versionId) return cache
  try {
    const row = await prisma.rateCardVersion.findFirst({ where: { isActive: true }, include: { entries: true } })
    if (row) {
      const rates = new Map<string, RateCardView>()
      for (const e of row.entries) {
        rates.set(e.model, {
          model: e.model,
          inputPer1M:                Number(e.inputPer1M),
          outputPer1M:               Number(e.outputPer1M),
          cacheWritePer1M:           e.cacheWritePer1M != null ? Number(e.cacheWritePer1M) : null,
          cacheReadPer1M:            e.cacheReadPer1M  != null ? Number(e.cacheReadPer1M)  : null,
          cachedInputPer1M:          Number(e.cachedInputPer1M),
          extendedContextMultiplier: Number(e.extendedContextMultiplier ?? 1.0),
        })
      }
      if (!rates.has('unknown')) rates.set('unknown', { model: 'unknown', ...FALLBACK_RATES.unknown })
      cache = { versionId: row.id, rates, at: Date.now() }
    }
  } catch {
    // Keep fallback cache; next call retries.
  }
  return cache
}

function getRate(rates: Map<string, RateCardView>, model: string): RateCardView {
  return rates.get(model) ?? rates.get('unknown') ?? { model: 'unknown', ...FALLBACK_RATES.unknown }
}

/** Test-only: reset the in-process cache so each test starts fresh. */
export function __resetRateCardCache(): void {
  cache = { versionId: null, rates: makeFallbackMap(), at: 0 }
}

// ---------------------------------------------------------------------------
// The tracker itself
// ---------------------------------------------------------------------------

export function createClaudeTracker(ctx: TrackerContext): ClaudeTracker {
  return {
    async record(args: RecordArgs): Promise<RecordResult> {
      const usage = extractUsage(args.message)
      const card  = await getActiveRateCard(ctx.prisma)
      const rate  = getRate(card.rates, args.model)
      const costUsd = computeCost(usage, rate)
      let id = ''
      try {
        const rec = await ctx.prisma.aiCallRecord.create({
          data: {
            tenantId:         ctx.tenantId,
            projectId:        ctx.projectId ?? null,
            actorId:          ctx.actorId,
            module:           ctx.module,
            intent:           args.intent ?? ctx.intent,
            model:            args.model,
            inputTokens:      usage.inputTokens,
            outputTokens:     usage.outputTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
            cacheReadTokens:  usage.cacheReadTokens,
            // Backward-compat with the pre-117 column: sum of both cache sides.
            cachedTokens:     usage.cacheWriteTokens + usage.cacheReadTokens,
            contextTier:      usage.contextTier,
            entityType:       args.entity.type,
            entityId:         args.entity.id,
            costUsd:          new Prisma.Decimal(costUsd),
            latencyMs:        args.latencyMs,
            limitDecision:    args.limitDecision ?? 'allowed',
            piiScrubbed:      false,
            errorCode:        args.errorCode ?? null,
            rateCardVersionId: card.versionId,
            documentId:       ctx.documentId ?? null,
            // One tracker serves every section of a draft, so a section call carries its own id.
            sectionId:        ctx.sectionId ?? (args.entity.type === 'document_section' ? args.entity.id : null),
          },
        })
        id = rec.id
      } catch (err) {
        // Non-fatal: the AI call already succeeded. A tracking write failure
        // must never break drafting. Log and move on.
        ctx.log?.warn({
          err: err instanceof Error ? err.message : String(err),
          intent: args.intent ?? ctx.intent,
          model: args.model,
          entity: args.entity,
        }, 'claude-tracked: record write failed')
      }
      return {
        id,
        inputTokens:      usage.inputTokens,
        outputTokens:     usage.outputTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        cacheReadTokens:  usage.cacheReadTokens,
        contextTier:      usage.contextTier,
        costUsd,
      }
    },
  }
}
