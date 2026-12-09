// BullMQ worker entrypoint. Separate process from apps/api so job
// processing doesn't impact request latency and vice versa.
//
// Each queue gets its own Worker instance so concurrency, metrics, and
// dead-letter handling are per-name.

import { fileURLToPath } from 'node:url'
import { Queue, Worker, type Job } from 'bullmq'
import { Redis } from 'ioredis'
import { PrismaClient } from '@prisma/client'
import pino from 'pino'
import { withPoolSettings } from './pool-url.js'
import { handleMedContentExpiryCheck } from './jobs/med-content-expiry.js'
import { handleKolReminder } from './jobs/kol-reminder.js'
import { handleCalendarOverdue } from './jobs/calendar-overdue.js'
import { handleRetentionPurge } from './jobs/retention-purge.js'
import { handleNotificationEmail, handleNotificationSms } from './jobs/notification-delivery.js'
import { handleRestoreVersion } from './jobs/restore-version.js'
import { handleVoiceTranscribe } from './jobs/voice-transcribe.js'
import { handleAiInitialDraft } from './jobs/ai-initial-draft.js'
import { handleAiValidationPass } from './jobs/ai-validation-pass.js'
import { handleAiInitialDraftPublication } from './jobs/pub-ai-initial-draft.js'
import { handleAiValidationPassPublication } from './jobs/pub-ai-validation-pass.js'
// BP distillation retired (migration 90 era) — BP is author guidance now,
// not AI steering. Policy-wizard "Distil BP" is gone. SectionTemplate
// provides the formatting hints the model used to pick up from BP.
import { handleAiInitialDraftMedContent }      from './jobs/med-content-ai-initial-draft.js'
import { handleAiValidationPassMedContent }    from './jobs/med-content-ai-validation-pass.js'
import { handleAiInitialDraftRegulatoryDocument }   from './jobs/regulatory-ai-initial-draft.js'
import { handleAiValidationPassRegulatoryDocument } from './jobs/regulatory-ai-validation-pass.js'
import { handleAiInitialDraftIdeationArtefact }     from './jobs/ideation-ai-initial-draft.js'
import { handleAiValidationPassIdeationArtefact }   from './jobs/ideation-ai-validation-pass.js'
import { handleDistillTemplate } from './jobs/distill-template.js'
import { handleDistillPubTemplate } from './jobs/distill-pub-template.js'
import { handleDistillMedTemplate } from './jobs/distill-med-template.js'
import { handleDistillRegTemplate } from './jobs/distill-reg-template.js'
import { handleDistillIdeationTemplate } from './jobs/distill-ideation-template.js'
import { handleDistillUnifiedTemplate } from './jobs/distill-unified-template.js'
import { handleIndexCsrSource } from './jobs/index-csr-source.js'
import { handleGenerateMedSlide } from './jobs/generate-med-slide.js'
import { handlePresenceReaper } from './jobs/presence-reaper.js'
import { handleAccessReviewCron } from './jobs/access-review-cron.js'
// Source distillation (migration 114, X-9) — one-off per uploaded source:
// the classifier cross-checks the PM's evidence/example tag, and the
// distiller ingests example PDFs into a per-section structural + style
// record stripped of facts. The drafter (Phase 1.4) consumes approved
// distillations instead of raw example pages.
import { handleClassifySource } from './jobs/classify-source.js'
import { handleDistillSource } from './jobs/distill-source.js'
import { handleDistillMasterDoc } from './jobs/distill-master-doc.js'
import { handleExtractUploadText } from './jobs/extract-upload-text.js'
import { handleAiValidationPassBatch } from './jobs/ai-validation-pass-batch.js'
import { handleDistillPublisherProfile } from './jobs/distill-publisher-profile.js'
import { DRAFT_MAX_STALLED, DRAFT_QUEUES, isFinalFailure, markDraftJobFailed } from './jobs/draft-job-failed.js'

// Local/dev convenience: pick up the API's env files when present. Existing
// process env always wins (loadEnvFile never overrides), so systemd/CI
// injected values are untouched. .env.local is read first so it takes
// precedence over .env.
for (const file of ['../../api/.env.local', '../../api/.env']) {
  try {
    process.loadEnvFile(fileURLToPath(new URL(file, import.meta.url)))
  } catch {
    // file absent or unreadable — fine.
  }
}

const log = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  transport: process.env.NODE_ENV === 'development' ? { target: 'pino-pretty' } : undefined,
})

if (!process.env.REDIS_URL) {
  log.error('REDIS_URL not set — cannot start worker')
  process.exit(1)
}
if (!process.env.DATABASE_URL) {
  log.error('DATABASE_URL not set — cannot start worker')
  process.exit(1)
}

const connection = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
})

// A bounded, named pool (see pool-url.ts): 3 connections per local worker unless set otherwise —
// jobs hold a connection only briefly, so a burst of e-mails just queues for it.
const prisma = new PrismaClient({ datasourceUrl: withPoolSettings(process.env.DATABASE_URL, { app: 'clinwrite-worker', devLimit: 3 }) })
await prisma.$connect()
log.info('Worker: Prisma connected')

// Cross-job enqueue — a handler can trigger a follow-up job on another
// queue (eg. ai_initial_draft chains to ai_validation_pass on complete).
// Queues are cached by name so we don't recreate the BullMQ Queue object
// per enqueue call; share the Redis connection already pooled above.
const queueCache = new Map<string, Queue>()
function getQueue(name: string): Queue {
  let q = queueCache.get(name)
  if (!q) {
    q = new Queue(name, { connection })
    queueCache.set(name, q)
  }
  return q
}
async function enqueue(name: string, data: unknown, opts?: { delayMs?: number; jobId?: string }): Promise<void> {
  const q = getQueue(name)
  await q.add(name, data, {
    delay:   opts?.delayMs,
    jobId:   opts?.jobId,
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: { age: 24 * 60 * 60, count: 1_000 },
    removeOnFail:     { age: 7 * 24 * 60 * 60 },
  })
}

interface JobContext {
  prisma: PrismaClient
  log: typeof log
  redis: Redis
  enqueue: typeof enqueue
}
const ctx: JobContext = { prisma, log, redis: connection, enqueue }

// Map job name → handler. Each handler is invoked with (job, ctx).
const handlers = {
  'med_content.expiry_check': handleMedContentExpiryCheck,
  'ideation.kol_reminder': handleKolReminder,
  'ideation.calendar_overdue': handleCalendarOverdue,
  'compliance.retention_purge': handleRetentionPurge,
  'notification.email': handleNotificationEmail,
  'notification.sms': handleNotificationSms,
  'clinical.restore_version': handleRestoreVersion,
  'clinical.voice_transcribe': handleVoiceTranscribe,
  'clinical.ai_initial_draft': handleAiInitialDraft,
  'clinical.ai_validation_pass': handleAiValidationPass,
  // Module B — initial manuscript draft + 85% validation loop. Mirror
  // of the clinical chain scoped to publications. See
  // apps/worker/src/jobs/pub-ai-initial-draft.ts + pub-ai-validation-pass.ts.
  'publications.ai_initial_draft':   handleAiInitialDraftPublication,
  'publications.ai_validation_pass': handleAiValidationPassPublication,
  // Module C — initial draft + 85% validation loop (Phase M-C.3).
  'med_content.ai_initial_draft':       handleAiInitialDraftMedContent,
  'med_content.ai_validation_pass':     handleAiValidationPassMedContent,
  // Module D — initial draft + 85% validation loop (Phase M-D.3).
  'regulatory.ai_initial_draft':        handleAiInitialDraftRegulatoryDocument,
  'regulatory.ai_validation_pass':      handleAiValidationPassRegulatoryDocument,
  // Module E — initial draft + 85% validation loop (Phase M-E.3).
  'ideation.ai_initial_draft':          handleAiInitialDraftIdeationArtefact,
  'ideation.ai_validation_pass':        handleAiValidationPassIdeationArtefact,
  'clinical.presence_reaper': handlePresenceReaper,
  'compliance.access_review': handleAccessReviewCron,
  // Platform — one-off Template PDF → structured sections[]. Enqueued
  // from the admin "Upload + parse" button on the Template Library screen.
  'platform.distill_template':     handleDistillTemplate,
  // Module B — same as platform.distill_template but for the publication
  // template library (migration 105 Package B-2).
  'publications.distill_template': handleDistillPubTemplate,
  // Module C — same but for the medical-communications template library
  // (migration 105 Package C-2).
  'med_content.distill_template':  handleDistillMedTemplate,
  // Module D — same but for the regulatory-submission template library
  // (migration 105 Package R-2).
  'regulatory.distill_template':   handleDistillRegTemplate,
  // Module E — same but for the ideation / communications template
  // library (migration 105 Package E-2).
  'ideation.distill_template':     handleDistillIdeationTemplate,
  // Unified template distiller (migration 124, 2026-12-03). One worker,
  // one queue, every module. Dispatches on job.data.moduleKey; reads
  // from the shared `templates` table. The five per-module queues above
  // stay registered one-release for rollback safety.
  'templates.distill':             handleDistillUnifiedTemplate,
  // Module D — CSR / source-document indexer (Package RD-1). One job
  // per (submission, source doc); emits a CanonicalJsonEntry row the
  // ai-suggest grounding helper reads.
  'regulatory.index_csr_source':   handleIndexCsrSource,
  // Module C — one slide inserted into a MedSlideDeckJob via Claude.
  // Enqueued from the Content Editor's "+ New slide with AI" button.
  'med_content.ai_slide_draft': handleGenerateMedSlide,
  // Source distillation (X-9) — one classifier call per uploaded source,
  // one distillation call per unique example source (hash-shared across
  // every project that uploads the same file).
  'clinical.classify_source':   handleClassifySource,
  // Source distillation (user-agreed 2026-12-10, Commit 2b). Replaces the
  // kind-specific 'clinical.distill_example' queue — the handler branches
  // on job.data.kind ('evidence' | 'example', default 'example').
  'clinical.distill_source':    handleDistillSource,
  // Master Library distillation (Commit M, 2026-12-03). Mirror of
  // distill_example scoped to LibrarySection uploads so Master Documents
  // feed the drafter via the same ExampleDistillation table.
  'platform.distill_master_doc': handleDistillMasterDoc,
  // Upload text extraction (Commit C, migration 118). Runs once per
  // DocumentUpload — writes extractedText / extractedTextChars so
  // source-blocks.ts can prefer the column over re-parsing on every call.
  'clinical.extract_upload_text': handleExtractUploadText,
  // Batch validator (Commit F, 2026-12-03). Mirror of ai_validation_pass
  // scoped to the Anthropic Batch API (~50% off, async). Picked by the
  // drafter when FEATURE_BATCH_VALIDATION is on.
  'clinical.ai_validation_pass_batch': handleAiValidationPassBatch,
  // Publisher-profile distiller (migration 127, 2026-12-04). One Claude
  // call per draft; extracts formatRules + wordCountCaps + citationStyle
  // + sectionOverrides, scrubs facts, writes back to the row. Admin
  // reviews + approves separately.
  'publisher_profiles.distill':        handleDistillPublisherProfile,
} as const
type JobName = keyof typeof handlers

// Per-queue workers so concurrency is per-name. Values of 1 for the
// cron-driven cleanup jobs (don't want two retention purges racing);
// higher concurrency for notification deliveries.
const concurrency: Record<JobName, number> = {
  'med_content.expiry_check': 1,
  'ideation.kol_reminder': 1,
  'ideation.calendar_overdue': 1,
  'compliance.retention_purge': 1,
  'notification.email': 10,
  'notification.sms': 5,
  // concurrency=1 for restores — avoids racing concurrent version creations
  // for the same document; the audit chain is strictly ordered per-doc.
  'clinical.restore_version': 1,
  // Transcription can parallelise safely — each note is independent.
  'clinical.voice_transcribe': 4,
  // AI initial draft — one job per new document. Low concurrency keeps
  // provider rate-limit pressure modest; a burst of new documents still
  // gets served, just serialised. Bump when the real LLM lands + we
  // measure provider capacity.
  'clinical.ai_initial_draft': 2,
  // AI validation pass — chained after each draft. Deliberately lower
  // than drafting since each pass is cheap (no LLM yet) and we don't
  // need a lot of parallelism; the risk of starving the drafter is
  // worse than queue backlog on validation.
  'clinical.ai_validation_pass': 1,
  // Module B drafting + validation — same rationale. One section per
  // Claude call; deterministic ICMJE + completeness run cheaply in
  // parallel with the LLM call so validation can stay at 1.
  'publications.ai_initial_draft':   2,
  'publications.ai_validation_pass': 1,
  'med_content.ai_initial_draft':       2,
  'med_content.ai_validation_pass':     1,
  'regulatory.ai_initial_draft':        2,
  'regulatory.ai_validation_pass':      1,
  'ideation.ai_initial_draft':          2,
  'ideation.ai_validation_pass':        1,
  // Reaper is a single-UPDATE sweep; concurrency=1 avoids racing schedulers.
  'clinical.presence_reaper': 1,
  // Template parsing: one AI call per distillation; serial to keep
  // provider pressure predictable.
  'platform.distill_template':     1,
  'publications.distill_template': 1,
  'med_content.distill_template':  1,
  'regulatory.distill_template':   1,
  'ideation.distill_template':     1,
  'templates.distill':             1,
  // Indexer is a pure regex pass + a single Postgres write; fine to
  // parallelise modestly — a submission typically has 5-20 source docs.
  'regulatory.index_csr_source':   3,
  // Slide generation: serial to keep provider pressure predictable — users
  // click "+ New slide with AI" one slide at a time anyway. Bump when
  // full-deck generation (20 slides at a time) lands.
  'med_content.ai_slide_draft': 1,
  // Access review is a once-a-month fan-out; concurrency=1 prevents a
  // double-notification race if two schedulers tick at the same minute.
  'compliance.access_review': 1,
  // Source distillation (X-9):
  //   classify_source — one short Claude call per upload; parallelise modestly.
  //   distill_source — one or two Haiku calls per unique source file; serial
  //                    to keep provider pressure predictable + avoid parallel
  //                    races on the (hash, kind) unique index.
  'clinical.classify_source':   3,
  'clinical.distill_source':    1,
  // Same reasoning as distill_example — one or two Claude calls per
  // unique Master Library file; serial to avoid parallel races on the
  // hash-dedup unique index.
  'platform.distill_master_doc': 1,
  // Text extraction is a local pdf-parse / mammoth call — no provider
  // rate pressure, so parallelise generously to drain a burst of uploads.
  'clinical.extract_upload_text': 4,
  // Batch validator holds a worker slot while polling (up to 30 min).
  // Concurrency=2 — low enough that a burst doesn't starve other jobs,
  // high enough that two documents can validate in parallel.
  'clinical.ai_validation_pass_batch': 2,
  // Publisher-profile distiller — one Claude call per draft; serial so
  // provider pressure stays predictable. Admins upload one profile at a
  // time; a queue backlog is fine.
  'publisher_profiles.distill':        1,
}

const workers: Worker[] = []
for (const name of Object.keys(handlers) as JobName[]) {
  const w = new Worker(
    name,
    async (job: Job) => {
      const start = Date.now()
      try {
        const result = await handlers[name](job, ctx)
        log.info({ name, jobId: job.id, durationMs: Date.now() - start }, 'job complete')
        return result
      } catch (err) {
        log.error({ name, jobId: job.id, err }, 'job failed')
        throw err  // let BullMQ retry per the default job options
      }
    },
    // A drafting job is picked up again a few times when its worker dies (it resumes where it stopped).
    { connection, concurrency: concurrency[name], ...(DRAFT_QUEUES.has(name) && { maxStalledCount: DRAFT_MAX_STALLED }) },
  )
  w.on('failed', (job, err) => {
    log.warn({ name, jobId: job?.id, err: err?.message }, 'job attempt failed')
    // Given up on for good: the draft must not be left showing as running.
    const documentId = (job?.data as { documentId?: unknown } | undefined)?.documentId
    if (DRAFT_QUEUES.has(name) && typeof documentId === 'string' && isFinalFailure(job, err)) {
      void markDraftJobFailed(prisma, documentId, err).then(marked => {
        if (marked) log.warn({ name, jobId: job?.id, documentId }, 'drafting job given up on — draft marked failed')
      })
    }
  })
  workers.push(w)
  log.info({ name, concurrency: concurrency[name] }, 'worker started')
}

// --- Health HTTP server ---------------------------------------------------
// Container orchestrators (k8s/compose/systemd) need a probe to decide if
// the worker process is alive. Tiny built-in http.Server avoids pulling
// in Fastify just for this; no external deps. Default port 3002 (API is
// 3001). Set WORKER_HEALTH_PORT=0 to disable.

import { createServer } from 'node:http'
const healthPort = Number(process.env.WORKER_HEALTH_PORT ?? 3002)
const healthServer = healthPort > 0 ? createServer(async (req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      status: 'ok',
      service: 'platform-worker',
      queues: Object.keys(handlers),
      uptime: process.uptime(),
    }))
    return
  }
  if (req.url === '/ready') {
    const started = Date.now()
    const checks: Record<string, { ok: boolean; latencyMs: number; error?: string }> = {}
    const check = async <T>(name: string, fn: () => Promise<T>, timeoutMs = 2000): Promise<void> => {
      const t0 = Date.now()
      try {
        await Promise.race([
          fn(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
        ])
        checks[name] = { ok: true, latencyMs: Date.now() - t0 }
      } catch (err) {
        checks[name] = { ok: false, latencyMs: Date.now() - t0, error: err instanceof Error ? err.message : String(err) }
      }
    }
    await check('postgres', async () => { await prisma.$queryRaw`SELECT 1` })
    await check('redis', async () => {
      const r = await connection.ping()
      if (r !== 'PONG') throw new Error(`unexpected ping: ${r}`)
    })
    const allOk = Object.values(checks).every(c => c.ok)
    res.writeHead(allOk ? 200 : 503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ready: allOk, totalMs: Date.now() - started, checks }))
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not_found' }))
}) : null

if (healthServer) {
  healthServer.listen(healthPort, () => {
    log.info({ port: healthPort }, 'worker health server listening')
  })
}

// --- Graceful shutdown ----------------------------------------------------

const shutdown = async (signal: NodeJS.Signals) => {
  log.info({ signal }, 'shutting down')
  if (healthServer) await new Promise<void>(resolve => healthServer.close(() => resolve()))
  await Promise.all(workers.map(w => w.close()))
  await connection.quit()
  await prisma.$disconnect()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
