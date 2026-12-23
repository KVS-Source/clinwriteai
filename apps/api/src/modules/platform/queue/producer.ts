// QueueProducer — cloud-portable interface (ADR 0008 + 0007).
//
// Feature code enqueues jobs via `app.queue.enqueue(name, payload, opts?)`.
// The default implementation is BullMQ-on-Redis; year-2 AWS migration swaps
// in an SQS-backed producer. The interface stays identical so no feature
// code changes.
//
// Jobs we need to schedule (from the deferral memories):
//   - notification.email + notification.sms      (Phase 4 Batch 2)
//   - med_content.expiry_check                   (Phase 3C deferred cron)
//   - ideation.kol_reminder                      (Phase 3E deferred cron)
//   - ideation.calendar_overdue                  (Phase 3E deferred cron)
//   - compliance.retention_purge                 (Phase 5 deferred cron)
//
// Each job name is a dotted string. Payloads are plain JSON — no class
// instances; the worker reconstructs any domain object from the ids.

export type QueueJobName =
  | 'notification.email'
  | 'notification.sms'
  | 'med_content.expiry_check'
  | 'ideation.kol_reminder'
  | 'ideation.calendar_overdue'
  | 'compliance.retention_purge'
  | 'clinical.restore_version'
  | 'clinical.voice_transcribe'
  | 'clinical.ai_initial_draft'
  | 'clinical.ai_validation_pass'
  | 'clinical.presence_reaper'
  | 'compliance.access_review'
  | 'dpdpa.erasure'
  | 'dpdpa.breach_notification'
  | 'platform.distill_template'
  | 'med_content.ai_slide_draft'
  // Module B — manuscript initial-draft + validation-pass.
  // Mirror of the clinical chain scoped to publications.
  | 'publications.ai_initial_draft'
  | 'publications.ai_validation_pass'
  // Module B publication template PDF distiller — migration 105 Package B-2.
  | 'publications.distill_template'
  // Module C medical-communications template PDF distiller — migration 105 Package C-2.
  | 'med_content.distill_template'
  // Module D regulatory-submission template PDF distiller — migration 105 Package R-2.
  | 'regulatory.distill_template'
  // Module E ideation / communications template PDF distiller — migration 105 Package E-2.
  | 'ideation.distill_template'
  // Unified template distiller (migration 124, 2026-12-03). One queue for
  // every module's template parse; the worker dispatches to the right
  // Claude framing based on job.data.moduleKey. Replaces the five
  // per-module distill_template queues above as the canonical path once
  // the route cutover completes.
  | 'templates.distill'
  // Publisher-profile distiller (migration 127, 2026-12-04). Takes a
  // {publisherProfileId, uploadId, moduleKey, publisherKind} payload;
  // runs the template-distill 4-phase pipeline with a 'publisher'
  // framing + the Phase 3.5 fact scrubber + Phase 4 verifier; validates
  // the parsed output against the publisher-profiles/validation.ts
  // gates before writing it to the row. Worker ships in step 3.
  | 'publisher_profiles.distill'
  // Module D CSR / source-document indexer — Package RD-1. Aggregates
  // structural identifiers (tables, sections, figures, study IDs,
  // citation markers) across a source Document's section bodies and
  // writes a CanonicalJsonEntry row that the ai-suggest route uses
  // for cross-ref grounding.
  | 'regulatory.index_csr_source'
  // Module C — medical-writing initial-draft + 85% loop.
  | 'med_content.ai_initial_draft'
  | 'med_content.ai_validation_pass'
  // Module D — regulatory-writing initial-draft + 85% loop (M-D.3).
  | 'regulatory.ai_initial_draft'
  | 'regulatory.ai_validation_pass'
  // Module E — ideation-publishing initial draft + 85% loop (M-E.3).
  | 'ideation.ai_initial_draft'
  | 'ideation.ai_validation_pass'
  // Source distillation (migration 114, X-9; renamed in Commit 2b 2026-12-10).
  // classify_source runs on every new PDF upload to cross-check the PM's
  // evidence/example tag; distill_source runs on every tagged upload the
  // first time its (content hash, kind) is seen on the platform — the
  // handler branches on job.data.kind ('evidence' | 'example').
  | 'clinical.classify_source'
  | 'clinical.distill_source'
  // Master Library distillation (cost-optimisation Commit M, 2026-12-03).
  // Enqueued from POST /library/upload for PDF uploads so Master Documents
  // also populate a SourceDistillation row keyed by content hash. Shares
  // the hash namespace with clinical.distill_source — same file uploaded
  // via either path distills once.
  | 'platform.distill_master_doc'
  // Upload text extraction (cost-optimisation Commit C, migration 118).
  // Runs once per DocumentUpload: pdf-parse / mammoth → extractedText on
  // the row. Hash-deduped so the same file uploaded twice parses once.
  // source-blocks.ts reads the column instead of re-parsing on every call.
  | 'clinical.extract_upload_text'
  // Batch validator (cost-optimisation Commit F, 2026-12-03). Same shape
  // as clinical.ai_validation_pass but submits the LLM check via the
  // Anthropic Batch API (~50% off), then polls up to 30 min. Picked by
  // the drafter when FEATURE_BATCH_VALIDATION is on.
  | 'clinical.ai_validation_pass_batch'
  // BP distill queues retired — BP is author guidance now, not AI steering.
  // SectionTemplate (migration 90) carries the formatting rules the model
  // used to pick up from BP.

export interface QueueJobOptions {
  /** Delay in milliseconds before the worker picks the job up. */
  delayMs?: number
  /** Attempts before dead-lettering. Default: 3 with exponential back-off. */
  attempts?: number
  /** Idempotency key — jobs with same (name, jobId) are deduped. */
  jobId?: string
  /** Cron spec for repeatable jobs. When set, delayMs is ignored. */
  cron?: string
}

/** Where a job is: waiting (queued, delayed or between retries), running, completed (with what the handler
 *  returned), failed for good, or unknown (no such job, or it was already cleaned up). */
export interface QueueJobState {
  state:   'waiting' | 'running' | 'completed' | 'failed' | 'unknown'
  result?: unknown
}

export interface QueueProducer {
  enqueue<P>(name: QueueJobName, payload: P, opts?: QueueJobOptions): Promise<{ jobId: string }>
  /** Looks a job up by the jobId it was enqueued with. Optional: a producer that cannot answer leaves it out. */
  jobState?(name: QueueJobName, jobId: string): Promise<QueueJobState>
  /** Register a repeating job (idempotent). Called once at boot. */
  schedule<P>(name: QueueJobName, payload: P, cron: string): Promise<void>
  /** Teardown — called from onClose. */
  close(): Promise<void>
}
