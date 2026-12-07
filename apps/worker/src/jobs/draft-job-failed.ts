// A clinical drafting job that BullMQ has given up on: mark the draft failed so the editor stops waiting.
//
// BullMQ ends a job without running its handler's own error handling in two cases:
//   - its worker died mid-job (process killed, laptop closed, `tsx watch` restarted on a save) more often than
//     maxStalledCount allows ("job stalled more than allowable limit"), or
//   - the handler threw on its last attempt.
// Either way the document was left 'drafting' / 'validating' and the editor showed the draft as running for good.
// The API's stalled-draft check (STALLED_DRAFT_MINUTES) covers the case where no worker is left to run this.

import type { PrismaClient } from '@prisma/client'

/** The clinical drafting chain's queues: their jobs carry the documentId of the draft. */
export const DRAFT_QUEUES: ReadonlySet<string> = new Set([
  'clinical.ai_initial_draft',
  'clinical.ai_validation_pass',
  'clinical.ai_validation_pass_batch',
])

/**
 * How often a drafting job is picked up again after its worker died (BullMQ's default is 1). A draft resumes where it
 * stopped (written sections are kept), so a few restarts cost little; the second one used to end the draft silently.
 */
export const DRAFT_MAX_STALLED = 5

const IN_FLIGHT = ['pending', 'drafting', 'validating']

/** True when BullMQ will not run this job again. */
export function isFinalFailure(job: { attemptsMade?: number; opts?: { attempts?: number } } | undefined, err: Error | undefined): boolean {
  if (/stalled more than allowable limit/i.test(err?.message ?? '')) return true
  return (job?.attemptsMade ?? 0) >= (job?.opts?.attempts ?? 1)
}

/**
 * Marks the draft failed (only while it still shows as running: a Stop, Pause or finished state is kept) and says why
 * in the step log, which the editor shows as the reason. Never throws.
 */
export async function markDraftJobFailed(
  prisma: Pick<PrismaClient, 'document' | 'aiDraftStep'>,
  documentId: string,
  err: Error | undefined,
): Promise<boolean> {
  try {
    const stalled = /stalled/i.test(err?.message ?? '')
    const { count } = await prisma.document.updateMany({
      where: { id: documentId, aiDraftState: { in: IN_FLIGHT } },
      data:  { aiDraftState: 'failed' },
    })
    if (count === 0) return false
    await prisma.aiDraftStep.create({
      data: {
        documentId,
        kind:    'warning',
        message: stalled
          ? 'Stopped — the drafting worker stopped several times while drafting (restarted or shut down). Start the draft again to carry on; written sections are kept.'
          : `Stopped — the drafting job failed: ${(err?.message ?? 'unknown error').replace(/\s+/g, ' ').slice(0, 300)}. Start the draft again to carry on; written sections are kept.`,
        details: { reason: stalled ? 'worker_stalled' : 'job_failed', err: (err?.message ?? '').slice(0, 500) },
      },
    })
    return true
  } catch {
    return false
  }
}
