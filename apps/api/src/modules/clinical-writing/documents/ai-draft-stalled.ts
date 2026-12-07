// Stalled-draft check: a draft that shows as running but has shown no sign of life for too long is marked failed.
//
// Why: the worker writes a step (ai_draft_steps) for every section it starts and finishes. When the worker process
// stops mid-draft (killed, shut down, `tsx watch` restarted on a save) and nothing picks the job up again, the
// document stayed 'drafting' for good and the editor showed "33 of 67" forever, with no reason and no way on except
// Stop. Run from GET /ai-draft-status, which the editor polls every 3s, so it works even when no worker is running.
//
// The limits are longer than a healthy job is ever quiet:
//   - drafting: one AI call may take up to AI_CALL_TIMEOUT_MS (6 min) and Claude retries once (worker
//     engine-client.ts), so a section is never silent for more than about 12 minutes.
//   - validating: the batch validator polls Anthropic's Batch API for up to 30 minutes without writing a step.
//   - pending: queued, but no worker has picked the job up (none running, or every one busy).
// Sign of life = the latest step, or the document's own last change (a draft just started has no step yet).

import type { PrismaClient } from '@prisma/client'

export const STALLED_DRAFT_MINUTES = {
  pending:    envMinutes('STALLED_DRAFT_PENDING_MINUTES', 20),
  drafting:   envMinutes('STALLED_DRAFT_MINUTES', 20),
  validating: envMinutes('STALLED_VALIDATION_MINUTES', 45),
} as const

type WatchedState = keyof typeof STALLED_DRAFT_MINUTES

function envMinutes(name: string, fallback: number): number {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const isWatched = (state: string | null): state is WatchedState =>
  state === 'pending' || state === 'drafting' || state === 'validating'

/** The message the editor shows as the reason the draft stopped. */
export function stalledMessage(state: WatchedState, minutes: number): string {
  const carryOn = 'Start the draft again to carry on; sections already written are kept.'
  return state === 'pending'
    ? `Stopped — no drafting worker picked the draft up in ${minutes} minutes (the worker may not be running). ${carryOn}`
    : `Stopped — the drafting worker showed no progress for ${minutes} minutes (it may have been restarted or shut down). ${carryOn}`
}

/**
 * True when a draft in this state, last alive at lastAliveAt, counts as stalled at now. Pure: the route and the tests
 * share it.
 */
export function isDraftStalled(state: string | null, lastAliveAt: Date | null, now: Date = new Date()): boolean {
  if (!isWatched(state) || !lastAliveAt) return false
  return now.getTime() - lastAliveAt.getTime() > STALLED_DRAFT_MINUTES[state] * 60_000
}

/**
 * Checks the draft and, when it has stalled, marks it failed (only if its state is still the one checked, so a worker
 * that moved it on just now wins) and writes the reason as a warning step. Returns the state to show. Never throws.
 */
export async function failStalledDraft(
  prisma: Pick<PrismaClient, 'document' | 'aiDraftStep'>,
  doc: { id: string; aiDraftState: string | null; updatedAt: Date },
  now: Date = new Date(),
): Promise<string | null> {
  const state = doc.aiDraftState
  if (!isWatched(state)) return state
  try {
    // The latest step of any run counts, but never from before the document last changed (a step from an earlier run
    // must not make a draft that was just started look stalled).
    const last = await prisma.aiDraftStep.findFirst({ where: { documentId: doc.id }, orderBy: { id: 'desc' }, select: { timestamp: true } })
    const lastAliveAt = last && last.timestamp > doc.updatedAt ? last.timestamp : doc.updatedAt
    if (!isDraftStalled(state, lastAliveAt, now)) return state
    const { count } = await prisma.document.updateMany({
      where: { id: doc.id, aiDraftState: state },
      data:  { aiDraftState: 'failed' },
    })
    if (count === 0) return (await prisma.document.findUnique({ where: { id: doc.id }, select: { aiDraftState: true } }))?.aiDraftState ?? state
    const minutes = STALLED_DRAFT_MINUTES[state]
    await prisma.aiDraftStep.create({
      data: {
        documentId: doc.id,
        kind:       'warning',
        message:    stalledMessage(state, minutes),
        details:    { reason: 'draft_stalled', stalledState: state, minutes, lastAliveAt: lastAliveAt.toISOString() },
      },
    })
    return 'failed'
  } catch {
    return state
  }
}
