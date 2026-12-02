// Resolve the model id the AI draft/validation jobs use.
//
// Source of truth: the company's AI engine settings (Admin Panel -> AI engine), saved as `ai_engine_config_saved`
// audit events — the same rows apps/api/src/modules/platform/config/ai-engine-settings.ts reads. A company without
// its own settings uses the platform's (tenantId null). (This used to read 'ai.engine_saved', an action nothing
// writes, so a saved engine never reached the drafter.)
//
// Drafting runs on Claude only: it sends the source PDFs in Claude's format and relies on Claude's prompt caching.
// So when the company's default engine is GPT or Gemini, drafting uses the company's chosen Claude model
// (engineModels.anthropic), else a Claude fallback, else ANTHROPIC_DRAFT_MODEL, else 'claude-sonnet-4-6'.
// Mirrors draftingModel() in the API's ai-engine-settings.ts.

import type { PrismaClient } from '@prisma/client'

const AI_ENGINE_SAVED_ACTION = 'ai_engine_config_saved'
const DEFAULT_MODEL = 'claude-sonnet-4-6'

const isClaude = (v: unknown): v is string => typeof v === 'string' && v.trim().toLowerCase().startsWith('claude-')

async function savedSettings(prisma: PrismaClient, tenantId: string | null): Promise<Record<string, unknown> | null> {
  const rows = await prisma.$queryRaw<Array<{ details: Record<string, unknown> | null }>>`
    SELECT details FROM audit_events
    WHERE action = ${AI_ENGINE_SAVED_ACTION} AND (details->>'tenantId') IS NOT DISTINCT FROM ${tenantId}::text
    ORDER BY id DESC LIMIT 1
  `
  return rows[0]?.details ?? null
}

/** The Claude model the company's drafting uses. Never throws: any lookup problem falls through to the defaults. */
export async function resolveDraftModel(
  prisma: PrismaClient,
  tenantId: string | null | undefined,
): Promise<string> {
  try {
    const d = (tenantId ? await savedSettings(prisma, tenantId) : null) ?? await savedSettings(prisma, null)
    if (d) {
      const engineModels = (d.engineModels ?? {}) as Record<string, unknown>
      for (const candidate of [d.default, engineModels.anthropic, d.fallback]) {
        if (isClaude(candidate)) return candidate.trim()
      }
    }
  } catch { /* fall through */ }

  const envModel = process.env.ANTHROPIC_DRAFT_MODEL?.trim()
  if (envModel) return envModel
  return DEFAULT_MODEL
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
