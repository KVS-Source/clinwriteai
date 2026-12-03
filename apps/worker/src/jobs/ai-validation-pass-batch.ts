// Batch-API variant of the clinical validator (cost-optimisation Commit F).
//
// Mirrors clinical.ai_validation_pass except the LLM check is submitted
// via Anthropic's Batch API (~50% off input + output), then polled up to
// 30 min for completion. Everything else — the deterministic checks, the
// scoring rubric, the re-draft loop — stays identical by delegating to
// the sync handler with `useBatchApi: true`.
//
// Dispatch: drafter picks this queue (over clinical.ai_validation_pass)
// when FEATURE_BATCH_VALIDATION is on at enqueue time. See
// apps/worker/src/jobs/ai-initial-draft.ts.

import { handleAiValidationPass } from './ai-validation-pass.js'
import type { JobHandler } from './types.js'

export const handleAiValidationPassBatch: JobHandler = async (job, ctx) => {
  // Delegate to the sync handler with the batch opt-in flag set. Done this
  // way (rather than a separate copy of the handler) so a bug fix landed
  // in the sync path carries over without drift.
  const mergedJob = Object.create(job, {
    data: { value: { ...(job.data as Record<string, unknown>), useBatchApi: true }, enumerable: true },
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- payload type is private to the sync handler; the shape matches at runtime.
  return handleAiValidationPass(mergedJob as any, ctx)
}
