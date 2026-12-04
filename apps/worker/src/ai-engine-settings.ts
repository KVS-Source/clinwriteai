// Resolve the model id the AI draft/validation jobs use.
//
// Source of truth: the company's AI engine settings (Admin Panel -> AI engine), saved as `ai_engine_config_saved`
// audit events — the same rows apps/api/src/modules/platform/config/ai-engine-settings.ts reads. A company without
// its own settings uses the platform's (tenantId null). (This used to read 'ai.engine_saved', an action nothing
// writes, so a saved engine never reached the drafter.)
//
// Documents are drafted with the company's default model, on whichever engine it is: Claude, GPT, Gemini, or an
// engine the IT admin added ('ai-<name>::<model>'). engine-client.ts finds the engine's key and talks to it. With
// nothing saved: ANTHROPIC_DRAFT_MODEL, else 'claude-sonnet-4-6'. Mirrors draftingModel() in the API.

import type { PrismaClient } from '@prisma/client'
import { engineOfModel } from './jobs/engine-models.js'

const AI_ENGINE_SAVED_ACTION = 'ai_engine_config_saved'
const DEFAULT_MODEL = 'claude-sonnet-4-6'
const MAX_MODEL_ID = 200
const isEngineModel = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_MODEL_ID && engineOfModel(v) !== null

async function savedSettings(prisma: PrismaClient, tenantId: string | null): Promise<Record<string, unknown> | null> {
  const rows = await prisma.$queryRaw<Array<{ details: Record<string, unknown> | null }>>`
    SELECT details FROM audit_events
    WHERE action = ${AI_ENGINE_SAVED_ACTION} AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
    ORDER BY id DESC LIMIT 1
  `
  return rows[0]?.details ?? null
}

/**
 * The model the company's documents are drafted with (its default model, any engine). With withFallback, also its
 * fallback model, for when the default engine has no key. Never throws: any lookup problem falls through to the
 * defaults.
 */
export async function resolveDraftModel(prisma: PrismaClient, tenantId: string | null | undefined): Promise<string>
export async function resolveDraftModel(prisma: PrismaClient, tenantId: string | null | undefined, opts: { withFallback: true }): Promise<{ model: string; fallback: string | null }>
export async function resolveDraftModel(
  prisma: PrismaClient,
  tenantId: string | null | undefined,
  opts?: { withFallback: true },
): Promise<string | { model: string; fallback: string | null }> {
  let model: string | null = null
  let fallback: string | null = null
  try {
    const d = (tenantId ? await savedSettings(prisma, tenantId) : null) ?? await savedSettings(prisma, null)
    if (d) {
      if (isEngineModel(d.default)) model = d.default.trim()
      if (isEngineModel(d.fallback)) fallback = d.fallback.trim()
    }
  } catch { /* fall through */ }
  const chosen = model ?? (process.env.ANTHROPIC_DRAFT_MODEL?.trim() || DEFAULT_MODEL)
  return opts?.withFallback ? { model: chosen, fallback } : chosen
}

/** The company (tenant) a project belongs to; null for a platform project or when it can't be read. */
export async function projectTenantId(prisma: PrismaClient, projectId: string | null | undefined): Promise<string | null> {
  if (!projectId) return null
  try {
    const row = await prisma.project.findUnique({ where: { id: projectId }, select: { tenantId: true } })
    return row?.tenantId ?? null
  } catch {
    return null
  }
}
