// One ai_call_records row per AI call the Clinical Writing drafter makes itself (study fact sheet, each section,
// each validation critique). These calls go straight to Anthropic, not through the API's AI gateway, so before this
// they were only in the AI Debug step log and the AI Usage Report, plan usage and quota left them out.
//
// Mirrors the gateway (apps/api/src/modules/platform/ai-gateway/service.ts): priced from the active rate card and
// tagged with its version, a failed call recorded with 0 tokens and errorCode 'provider_err', a call stopped by the
// writer with errorCode 'cancelled'. Writing the record never fails the draft.

import type { JobHandler } from './types.js'

type Prisma = Parameters<JobHandler>[1]['prisma']
type Log = Parameters<JobHandler>[1]['log']

interface Rate { model: string; inputPer1M: number; outputPer1M: number; cachedInputPer1M: number }

// Same as the API's FALLBACK_RATES (rate-card.ts), used when no rate card is published.
const FALLBACK_RATES: Rate[] = [
  { model: 'claude-opus-4-7', inputPer1M: 15.0, outputPer1M: 75.0, cachedInputPer1M: 1.5 },
  { model: 'claude-sonnet-4-6', inputPer1M: 3.0, outputPer1M: 15.0, cachedInputPer1M: 0.3 },
  { model: 'claude-haiku-4-5-20251001', inputPer1M: 0.8, outputPer1M: 4.0, cachedInputPer1M: 0.08 },
  { model: 'unknown', inputPer1M: 5.0, outputPer1M: 25.0, cachedInputPer1M: 0.5 },
]

// Same intents as the cost tracker (claude-tracked.ts) writes for the successful calls, so a failed call groups with them.
export type DrafterIntent = 'extract_fact_sheet' | 'draft_section' | 'validation_pass'

export interface AiCallUsage {
  documentId: string
  projectId: string
  actorId: string
  intent: DrafterIntent
  model: string
  inputTokens?: number
  cachedTokens?: number
  outputTokens?: number
  latencyMs: number
  /** null on success; 'provider_err' when the call failed; 'cancelled' when the writer stopped it. */
  errorCode?: 'provider_err' | 'cancelled' | null
  sectionId?: string | null
  documentVersionId?: string | null
}

/** USD for one call, as the API's computeCostUsdWithCard. */
export function priceCall(rates: ReadonlyArray<Rate>, u: { model: string; inputTokens: number; cachedTokens: number; outputTokens: number }): number {
  const r = rates.find(x => x.model === u.model) ?? rates.find(x => x.model === 'unknown') ?? FALLBACK_RATES.find(x => x.model === 'unknown')!
  const total = (Math.max(0, u.inputTokens - u.cachedTokens) * r.inputPer1M + u.cachedTokens * r.cachedInputPer1M + u.outputTokens * r.outputPer1M) / 1_000_000
  return Math.round(total * 1_000_000) / 1_000_000
}

export async function recordAiCall(prisma: Prisma, log: Log, u: AiCallUsage): Promise<void> {
  try {
    const failed = !!u.errorCode
    const inputTokens = failed ? 0 : Math.max(0, u.inputTokens ?? 0)
    const cachedTokens = failed ? 0 : Math.max(0, u.cachedTokens ?? 0)
    const outputTokens = failed ? 0 : Math.max(0, u.outputTokens ?? 0)
    const [project, card] = await Promise.all([
      prisma.project.findUnique({ where: { id: u.projectId }, select: { tenantId: true } }).catch(() => null),
      prisma.rateCardVersion.findFirst({ where: { isActive: true }, include: { entries: true } }).catch(() => null),
    ])
    const rates: Rate[] = card && card.entries.length > 0
      ? card.entries.map(e => ({ model: e.model, inputPer1M: Number(e.inputPer1M), outputPer1M: Number(e.outputPer1M), cachedInputPer1M: Number(e.cachedInputPer1M) }))
      : FALLBACK_RATES
    await prisma.aiCallRecord.create({
      data: {
        tenantId:          project?.tenantId ?? null,
        projectId:         u.projectId,
        actorId:           u.actorId,
        module:            'A',
        intent:            u.intent,
        model:             u.model,
        inputTokens,
        outputTokens,
        cachedTokens,
        costUsd:           priceCall(rates, { model: u.model, inputTokens, cachedTokens, outputTokens }),
        latencyMs:         Math.max(0, Math.round(u.latencyMs)),
        errorCode:         u.errorCode ?? null,
        rateCardVersionId: card && card.entries.length > 0 ? card.id : null,
        documentId:        u.documentId,
        sectionId:         u.sectionId ?? null,
        documentVersionId: u.documentVersionId ?? null,
      },
    })
  } catch (err) {
    log.warn({ documentId: u.documentId, intent: u.intent, err: err instanceof Error ? err.message : String(err) }, 'ai_call_record: write failed (non-fatal)')
  }
}
