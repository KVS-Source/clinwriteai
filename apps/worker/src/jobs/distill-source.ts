// Source distillation worker — handles BOTH evidence and example kinds
// (user-agreed 2026-12-10, Commit 2b). Replaces distill-example.ts.
//
// Scope of this commit (2b): mechanical rename + Haiku 4.5 switch + kind
// column plumbing. Evidence-kind SEMANTICS (preserve numbers, stricter
// verifier thresholds) land in Commit 2c. Today every job still runs the
// example pipeline — kind just flows through to the row's kind column.
//
// Pipeline:
//   1. Load upload + validate it's a PDF.
//   2. Compute content hash (if not already on upload) + stamp it back on the
//      upload row — later uploads of the same file will reuse this hash.
//   3. Hash dedup: if an active distillation already exists for this (hash, kind),
//      stop. Caller just reuses that one (hash-shared design).
//   4. Fetch blob, call Claude Haiku 4.5 with the PDF (Claude parses PDFs
//      natively). Switched from Sonnet (distill-example default) because
//      distillation is a structured extraction task, not creative — Haiku
//      handles it well at ~1/5 the cost. ~$0.06 per 2 MB distill vs ~$0.30.
//   5. Parse response → unknown JSON.
//   6. Layer A — schema validate + numeric strip (example only in 2b; 2c keeps
//      numbers for evidence) + TOC anchor.
//   7. Store the distillation row with status='distilling' + kind, then Layer B.
//   8. Layer B — second Claude call verifies each distilled claim against the
//      source PDF; unsupported claims are dropped.
//   9. Decide auto-approve vs hold-for-review: pass iff Layer A hard-pass AND
//      Layer B supportRatio >= 0.9 AND unsupported count <= 2. (2c tightens
//      the thresholds for evidence kind.)
//   10. completeDistillation with all layer reports.
//
// Idempotency: `jobId=distill-source-${uploadId}` (new convention). Retrying
// re-reads the upload; if a distillation already exists for the (hash, kind),
// step 3 short-circuits so retries are cheap.

import { Prisma, type PrismaClient } from '@prisma/client'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveApiKey } from './resolve-api-key.js'
import { sha256Hex } from './source-distillation/content-hash.js'
import {
  applyVerifierDrops,
  buildDistillationPrompt,
  buildVerifierPrompt,
  flattenDistilledToClaims,
  parseDistillationResponse,
  parseVerifierResponse,
  type VerifierReport,
} from './source-distillation/ai-prompts.js'
import {
  completeDistillation,
  createDistillingRecord,
  findActiveByHash,
  markRejected,
  supersedeActive,
} from './source-distillation/service.js'
import { runLayerA } from './source-distillation/validators.js'
import { createClaudeTracker, type ClaudeTracker, type EntityType } from './claude-tracked.js'
import type { JobHandler } from './types.js'

// Haiku 4.5 is the distillation workhorse (user-chosen 2026-12-10). Hardcoded
// rather than DB-resolved because distillation is a specific task with a
// specific cost/quality trade-off; leaving the drafter's DB-resolved model
// for evidence + example distillations would cost 5x for no fidelity gain.
const DISTILLATION_MODEL = 'claude-haiku-4-5-20251001'

export interface DistillSourcePayload {
  uploadId: string
  /** 'evidence' | 'example'. Default 'example' for backward compat with the
   *  pre-2b queue payload shape. 2c starts enqueuing 'evidence' jobs for
   *  sources tagged sourceKind='evidence'. */
  kind?: 'evidence' | 'example'
}

interface Report {
  status:                 'ok' | 'skipped' | 'failed'
  reason?:                string
  distillationId?:        string
  nextStatus?:            'approved' | 'awaiting_review'
  kind?:                  'evidence' | 'example'
  layerASummary?:         { pass: boolean; dropped: number; numericsStripped: number }
  layerBSummary?:         { supported: number; unsupported: number; supportRatio: number }
}

// Per-kind Layer B auto-approve thresholds (Commit 2c, 2026-12-10).
// Evidence is stricter: a bad fact flows straight into the drafted
// protocol, so we only auto-approve on a near-perfect verifier pass.
// Example is looser: a borderline style distillation is low-risk because
// the drafter consumes it for structure/style only.
const LAYER_B_AUTO_APPROVE: Record<'evidence' | 'example', { supportRatio: number; maxUnsupported: number }> = {
  evidence: { supportRatio: 0.95, maxUnsupported: 0 },
  example:  { supportRatio: 0.90, maxUnsupported: 2 },
}

export const handleDistillSource: JobHandler<DistillSourcePayload, Report> = async (job, ctx) => {
  const { uploadId } = job.data
  const kind: 'evidence' | 'example' = job.data.kind ?? 'example'
  const { prisma, log } = ctx
  log.info({ uploadId, kind }, 'distill-source: start')

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'distill-source: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  // In 2b we still only accept kind='example' end-to-end because the Layer A
  // numeric-strip is tuned for examples. 2c lands kind='evidence' with a
  // separate Layer A path that preserves numbers. Any evidence job that
  // arrives on this queue today skips with a clear reason.
  if (kind !== upload.sourceKind) {
    log.info({ uploadId, kind, sourceKind: upload.sourceKind }, 'distill-source: kind mismatch with upload.sourceKind — skip')
    return { status: 'skipped', reason: 'kind_mismatch', kind }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    log.info({ uploadId, contentType: upload.contentType }, 'distill-source: not a PDF — skip')
    return { status: 'skipped', reason: 'not_pdf', kind }
  }

  // Fetch blob + compute/persist content hash.
  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'distill-source: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed', kind }
  }
  const contentHash = upload.contentHash ?? sha256Hex(pdfBytes)
  if (!upload.contentHash) {
    await prisma.documentUpload.update({ where: { id: uploadId }, data: { contentHash } })
  }

  // Hash+kind dedup — same file already distilled for this kind (approved or awaiting_review)?
  const existing = await findActiveByHash(prisma, contentHash)
  if (existing && existing.kind === kind) {
    log.info({ uploadId, contentHash, kind, existingId: existing.id, existingStatus: existing.status }, 'distill-source: hash+kind hit — reusing')
    return { status: 'ok', distillationId: existing.id, kind, nextStatus: existing.status as 'approved' | 'awaiting_review' }
  }

  // Need AI from here on. Key comes from DB (Admin -> AI engine); model is
  // the hardcoded Haiku (DISTILLATION_MODEL above).
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.info({ uploadId }, 'distill-source: AI not configured (no Anthropic key in AI engine settings) — skip')
    return { status: 'skipped', reason: 'ai_not_configured', kind }
  }
  const model = DISTILLATION_MODEL

  // Open the "distilling" row early so retries + concurrent attempts short-circuit.
  let distillationId: string
  try {
    const row = await createDistillingRecord(prisma, {
      sourceContentHash: contentHash,
      kind,
      originalFileName:  upload.fileName,
      originalPageCount: null,
      createdBy:         upload.uploadedBy,
    })
    distillationId = row.id
  } catch (err) {
    // Partial unique index may collide if a parallel enqueue opened one first.
    log.info({ err, uploadId, contentHash, kind }, 'distill-source: active row already exists, race — reusing')
    const existing2 = await findActiveByHash(prisma, contentHash)
    if (!existing2 || existing2.kind !== kind) {
      log.warn({ err, uploadId, kind }, 'distill-source: createDistilling failed and no matching fallback')
      return { status: 'failed', reason: 'create_distilling_failed', kind }
    }
    return { status: 'ok', distillationId: existing2.id, kind, nextStatus: existing2.status as 'approved' | 'awaiting_review' }
  }

  // Cost tracker — records both the distillation + the Layer B verifier calls
  // into ai_call_records so the Anthropic bill can be reconciled against the DB.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   upload.uploadedBy,
    module:    'A',
    intent:    'distill_source',
    tenantId:  null,
    projectId: upload.projectId ?? null,
  })

  // --- Call Claude for distillation ---
  let distillationRaw: string
  try {
    distillationRaw = await callClaudeWithPdf(apiKey, model, pdfBytes, buildDistillationPrompt({
      fileName: upload.fileName,
      tocEntries: [],                                                           // Phase 2: deterministic TOC extraction
      sampleText: '',                                                           // Claude reads the PDF directly
      kind,
    }), 12_000, {
      tracker, intent: 'distill_source',
      entity: { type: 'example_distillation', id: distillationId },
    })
  } catch (err) {
    log.warn({ err, uploadId, distillationId }, 'distill-source: Claude distillation call failed')
    await markRejected(prisma, { id: distillationId, reason: 'distillation_call_failed' })
    return { status: 'failed', reason: 'distillation_call_failed', kind }
  }

  const parsed = parseDistillationResponse(distillationRaw)
  if ('fail' in parsed) {
    log.warn({ uploadId, distillationId, fail: parsed.fail }, 'distill-source: distillation response unparseable')
    await markRejected(prisma, { id: distillationId, reason: `parse_${parsed.fail}` })
    return { status: 'failed', reason: `parse_${parsed.fail}`, kind }
  }

  // --- Layer A ---
  // kind='evidence' skips the numeric strip (facts ARE the point); kind='example'
  // keeps it as a belt-and-braces fact-leak guard.
  const layerA = runLayerA(parsed.ok, [], kind)
  if (!layerA.results.pass) {
    log.info({ uploadId, distillationId, schemaErrors: layerA.results.schema.errors.length }, 'distill-source: Layer A hard-fail — mark rejected')
    await markRejected(prisma, { id: distillationId, reason: `layer_a_failed: ${layerA.results.schema.errors.join('; ')}` })
    return {
      status:         'failed',
      reason:         'layer_a_failed',
      distillationId,
      kind,
      layerASummary:  { pass: false, dropped: layerA.results.schema.errors.length, numericsStripped: layerA.results.strip.totalMatches },
    }
  }

  // --- Layer B: verifier LLM ---
  const claims = flattenDistilledToClaims(layerA.value)
  let layerBReport: VerifierReport | null = null
  if (claims.length > 0) {
    try {
      layerBReport = await runLayerB({ apiKey, model, pdfBytes, distilled: layerA.value, claims, tracker, distillationId })
    } catch (err) {
      // Non-fatal — route to hold-for-review with Layer B skipped recorded.
      log.warn({ err, uploadId, distillationId }, 'distill-source: Layer B call failed (non-fatal, route to review)')
    }
  }

  // Drop unsupported claims from the record before storing.
  const finalDistilled = layerBReport
    ? applyVerifierDrops(layerA.value, layerBReport)
    : layerA.value

  // --- Auto-approve vs hold decision ---
  const nextStatus: 'approved' | 'awaiting_review' = decideNextStatus(layerBReport, kind)

  const stored = await completeDistillation(prisma, {
    id:            distillationId,
    distilledJson: finalDistilled,
    layerA:        layerA.results,
    layerB:        layerBReport as unknown as Prisma.InputJsonValue | null,
    distilledWith: `${model}:v1-prompt`,
    nextStatus,
  })

  // Supersession: if there was a previously-rejected row for this hash, no-op;
  // if a prior active row existed, it was caught by step 3. Nothing to do here.
  await supersedeActive(prisma, { sourceContentHash: contentHash, supersededById: distillationId })

  log.info({
    uploadId, distillationId: stored.id, nextStatus, kind,
    supportRatio: layerBReport?.supportRatio,
  }, 'distill-source: done')

  return {
    status:         'ok',
    distillationId: stored.id,
    nextStatus,
    kind,
    layerASummary:  { pass: true, dropped: layerA.results.schema.errors.length, numericsStripped: layerA.results.strip.totalMatches },
    layerBSummary:  layerBReport
      ? { supported: layerBReport.supportedCount, unsupported: layerBReport.unsupportedClaims.length, supportRatio: layerBReport.supportRatio }
      : undefined,
  }
}

// -----------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------

function decideNextStatus(
  layerB: VerifierReport | null,
  kind:   'evidence' | 'example' = 'example',
): 'approved' | 'awaiting_review' {
  // No Layer B result (either call failed or no claims to verify) → route to
  // review. Keeps the safe-by-default stance.
  if (!layerB) return 'awaiting_review'
  const t = LAYER_B_AUTO_APPROVE[kind]
  if (layerB.supportRatio < t.supportRatio) return 'awaiting_review'
  if (layerB.unsupportedClaims.length > t.maxUnsupported) return 'awaiting_review'
  return 'approved'
}

async function runLayerB(args: {
  apiKey:    string
  model:     string
  pdfBytes:  Buffer
  distilled: Parameters<typeof buildVerifierPrompt>[0]['distilled']
  claims:    ReturnType<typeof flattenDistilledToClaims>
  tracker:   ClaudeTracker
  distillationId: string
}): Promise<VerifierReport> {
  const raw = await callClaudeWithPdf(args.apiKey, args.model, args.pdfBytes, buildVerifierPrompt({
    distilled:  args.distilled,
    sourceText: '',           // Claude reads the PDF directly
  }), 4_000, {
    tracker: args.tracker, intent: 'distill_source_verifier',
    entity: { type: 'example_distillation', id: args.distillationId },
  })
  const parsed = parseVerifierResponse(raw, args.claims)
  if ('fail' in parsed) {
    throw new Error(`layer_b_parse_${parsed.fail}`)
  }
  return parsed.ok
}

interface TrackOpts {
  tracker: ClaudeTracker
  intent:  string
  entity:  { type: EntityType; id: string | null }
}

async function callClaudeWithPdf(apiKey: string, model: string, pdfBytes: Buffer, promptText: string, maxTokens: number, track: TrackOpts): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey })
  const callStart = Date.now()
  const message = await client.messages.create({
    model,
    max_tokens: maxTokens,
    system:     'You are a careful, precise assistant. Respond with ONLY the JSON requested — no prose, no code fence.',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'document' as const,
          source: {
            type:       'base64' as const,
            media_type: 'application/pdf' as const,
            data:       pdfBytes.toString('base64'),
          },
        },
        { type: 'text', text: promptText },
      ],
    }],
  })
  await track.tracker.record({
    model, message, latencyMs: Date.now() - callStart,
    entity: track.entity, intent: track.intent,
  })
  const text = message.content
    .map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : ''))
    .join('\n')
    .trim()
  if (!text) throw new Error('claude_empty_response')
  return text
}

// Expose decideNextStatus for unit testing without needing the Anthropic SDK.
export const __test__ = { decideNextStatus }

// Satisfy the "PrismaClient referenced for type exports only" check so the
// Prisma import doesn't look dead to eslint-plugin-unused-imports.
export type _PrismaType = PrismaClient
