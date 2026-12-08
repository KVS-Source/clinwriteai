// Resolves which validation-pass queue a CW document should land on.
// Two-tier decision (migration 130, 2026-12-08):
//   1. IT admin availability — platform_settings.aiExecution.batchAvailable
//      (defaults true on fresh installs). When false, no document ever uses
//      the batch API regardless of the PM's choice.
//   2. Per-document opt-in — documents.useBatchValidation, set by the PM in
//      the New Document wizard. Default false — the PM has to actively pick
//      batch mode because of the up-to-24h delivery delay.
//
// Legacy FEATURE_BATCH_VALIDATION env var is honoured as a last-resort
// override (install-wide "always batch") so pre-130 deployments keep working.
// Once every tenant is on migration 130 the env read can retire.

export type ValidationQueueName =
  | 'clinical.ai_validation_pass'
  | 'clinical.ai_validation_pass_batch'

interface PrismaLike {
  platformSettings: {
    findUnique(args: { where: { id: string }; select?: Record<string, boolean> }): Promise<{ aiExecution?: unknown } | null>
  }
  document?: {
    findUnique(args: { where: { id: string }; select?: Record<string, boolean> }): Promise<{ useBatchValidation?: boolean } | null>
  }
}

function envBatchOverride(): boolean {
  const v = (process.env.FEATURE_BATCH_VALIDATION ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

/** True when the admin has left batch mode available. Defaults to true when
 *  the row has never been written (fresh install) — matches the migration
 *  default on `platform_settings.aiExecution`. */
export async function batchAvailable(prisma: PrismaLike): Promise<boolean> {
  try {
    const row = await prisma.platformSettings.findUnique({ where: { id: 'default' }, select: { aiExecution: true } })
    const cfg = (row?.aiExecution ?? {}) as { batchAvailable?: unknown }
    return cfg.batchAvailable !== false                 // default true when key absent
  } catch {
    return true                                         // fresh install / missing row — stay open
  }
}

/** Pick the queue for one document. Pass `useBatchValidation` from the
 *  document row (or null when not yet persisted — resume path). */
export async function resolveValidationQueue(
  prisma: PrismaLike,
  opts: { useBatchValidation: boolean | null },
): Promise<ValidationQueueName> {
  // Env override wins so an operator can force batch install-wide without
  // changing every document row.
  if (envBatchOverride()) return 'clinical.ai_validation_pass_batch'
  if (!opts.useBatchValidation) return 'clinical.ai_validation_pass'
  const available = await batchAvailable(prisma)
  return available ? 'clinical.ai_validation_pass_batch' : 'clinical.ai_validation_pass'
}
