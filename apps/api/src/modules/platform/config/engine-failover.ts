// When an AI engine fails, the next one takes over (Admin Panel -> AI engine).
//
// The company's default model is used first. When its engine fails (key refused, out of credit, the provider down or
// unreachable), the call is retried on the next engine that can answer, in the order of the AI engine page: Claude,
// GPT, Gemini, then the added engines in the order they were added — each with its own default model (its first
// chip). The saved default does not change: the next call tries it first again. There is no separate fallback model.
//
// The worker's drafter does the same (apps/worker/src/jobs/engine-client.ts, failoverEngines).

import type { PrismaClient } from '@prisma/client'
import { resolveAiEngineSettings } from './ai-engine-settings.js'
import {
  AI_PROVIDERS, engineCallProblem, isProviderId, listAddedEngines, presetInfo, providerInfo, qualifyModel, resolveEngine,
  type AddedEngineId, type AiProviderId, type EngineLookup, type ResolvedEngine,
} from './ai-providers.js'

export const AI_ENGINE_ADDED = 'ai_engine_added'
export const AI_ENGINE_REMOVED = 'ai_engine_removed'

/**
 * The built-in engines (Claude, GPT, Gemini) deleted for this company — or, for null, on the platform: the latest
 * ai_engine_added / ai_engine_removed of each, from the audit chain. A company's list doesn't follow the platform's.
 */
export async function deletedBuiltInEngines(prisma: Pick<PrismaClient, '$queryRaw'>, tenantId: string | null): Promise<Set<AiProviderId>> {
  try {
    const rows = await prisma.$queryRaw<Array<{ engine: string; action: string }>>`
      SELECT DISTINCT ON (details->>'engine') details->>'engine' AS engine, action FROM audit_events
      WHERE action IN (${AI_ENGINE_ADDED}, ${AI_ENGINE_REMOVED}) AND details->>'builtIn' = 'true'
        AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
      ORDER BY details->>'engine', id DESC
    `
    return new Set((rows ?? []).filter(r => r.action === AI_ENGINE_REMOVED && isProviderId(r.engine)).map(r => r.engine as AiProviderId))
  } catch { return new Set() }          // an unreadable audit row must not hide engines or break the Admin Panel
}

/** The model an engine uses when none was picked: the preset's default; '' for a custom engine (the admin types one). */
export function engineDefaultModel(e: ResolvedEngine): string {
  if (e.kind !== 'openai_compatible') return providerInfo(e.kind).defaultModel
  const m = presetInfo(e.preset)?.defaultModel
  return m ? qualifyModel(e.id as AddedEngineId, m) : ''
}

/** Every engine on the company's list, in the order of the AI engine page (deleted built-in engines left out). */
export async function listedEngines(prisma: EngineLookup & Pick<PrismaClient, '$queryRaw'>, tenantId: string | null): Promise<ResolvedEngine[]> {
  const deleted = await deletedBuiltInEngines(prisma, tenantId)
  const builtIn = await Promise.all(AI_PROVIDERS.filter(p => !deleted.has(p.id)).map(p => resolveEngine(prisma, p.id, tenantId)))
  return [...builtIn.filter((e): e is ResolvedEngine => !!e), ...await listAddedEngines(prisma, tenantId)]
}

export interface FailoverStep { engine: ResolvedEngine; model: string }

/**
 * The engines that take over, in order: every listed engine not in `skip` that can be called now (a key, or an
 * address that needs none, and an address that passes engine-url.ts), with its default model. Never throws.
 */
export async function failoverEngines(prisma: PrismaClient, tenantId: string | null, skip: ReadonlySet<string>): Promise<FailoverStep[]> {
  try {
    const settings = await resolveAiEngineSettings(prisma, process.env, tenantId)
    const out: FailoverStep[] = []
    for (const engine of await listedEngines(prisma, tenantId)) {
      if (skip.has(engine.id) || !engine.configured) continue
      const model = settings.engineModels[engine.id] ?? engineDefaultModel(engine)
      if (!model) continue
      if (await engineCallProblem(engine)) continue
      out.push({ engine, model })
    }
    return out
  } catch { return [] }
}
