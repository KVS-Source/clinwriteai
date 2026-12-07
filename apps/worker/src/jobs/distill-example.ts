// Distillation worker — ingests ONE example source PDF into a per-section
// structural / style record, stripped of facts. Writes an ExampleDistillation
// row the drafter (Phase 1.4) will consume in place of raw example pages.
//
// Pipeline:
//   1. Load upload + validate it's a PDF tagged as 'example'.
//   2. Compute content hash (if not already on upload) + stamp it back on the
//      upload row — later uploads of the same file will reuse this hash.
//   3. Hash dedup: if an active distillation already exists for this hash,
//      stop. Caller just reuses that one (hash-shared design, memory
//      `project-source-distillation`).
//   4. Fetch blob, call Claude with the PDF (Claude parses PDFs natively).
//   5. Parse response → unknown JSON.
//   6. Layer A — schema validate + numeric strip + TOC anchor (TOC empty for
//      Phase 1.2; will fill in Phase 2 when we add deterministic PDF TOC
//      extraction).
//   7. Store the distillation row with status='distilling', then proceed to
//      Layer B.
//   8. Layer B — second Claude call verifies each distilled claim against the
//      source PDF; unsupported claims are dropped.
//   9. Decide auto-approve vs hold-for-review: pass iff Layer A hard-pass AND
//      Layer B supportRatio >= 0.9 AND unsupported count <= 2. Otherwise →
//      status='awaiting_review' for Author spot-check.
//   10. completeDistillation with all layer reports.
//
// Idempotency: `jobId=distill-example-${uploadId}`. Retrying re-reads the
// upload; if a distillation already exists for the hash, step 3 short-
// circuits so retries are cheap.

import { Prisma, type PrismaClient } from '@prisma/client'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { ensureClaudeModel } from './claude-model-fallback.js'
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

interface DistillExamplePayload {
  uploadId: string
}

interface Report {
  status:                 'ok' | 'skipped' | 'failed'
  reason?:                string
  distillationId?:        string
  nextStatus?:            'approved' | 'awaiting_review'
  layerASummary?:         { pass: boolean; dropped: number; numericsStripped: number }
  layerBSummary?:         { supported: number; unsupported: number; supportRatio: number }
}

const LAYER_B_AUTO_APPROVE_SUPPORT_RATIO = 0.9
const LAYER_B_AUTO_APPROVE_MAX_UNSUPPORTED = 2

export const handleDistillExample: JobHandler<DistillExamplePayload, Report> = async (job, ctx) => {
  const { uploadId } = job.data
  const { prisma, log } = ctx
  log.info({ uploadId }, 'distill-example: start')

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'distill-example: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  if (upload.sourceKind !== 'example') {
    log.info({ uploadId, sourceKind: upload.sourceKind }, 'distill-example: not example-tagged — skip')
    return { status: 'skipped', reason: 'not_example' }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    log.info({ uploadId, contentType: upload.contentType }, 'distill-example: not a PDF — skip')
    return { status: 'skipped', reason: 'not_pdf' }
  }

  // Fetch blob + compute/persist content hash.
  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'distill-example: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed' }
  }
  const contentHash = upload.contentHash ?? sha256Hex(pdfBytes)
  if (!upload.contentHash) {
    await prisma.documentUpload.update({ where: { id: uploadId }, data: { contentHash } })
  }

  // Hash dedup — same file already distilled (approved or awaiting_review)?
  const existing = await findActiveByHash(prisma, contentHash)
  if (existing) {
    log.info({ uploadId, contentHash, existingId: existing.id, existingStatus: existing.status }, 'distill-example: hash hit — reusing')
    return { status: 'ok', distillationId: existing.id, nextStatus: existing.status as 'approved' | 'awaiting_review' }
  }

  // Need AI from here on. Key + default model come from the DB
  // (Admin -> AI engine). Example distillation needs Claude's PDF
  // support, so guard the model against non-Anthropic defaults.
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.info({ uploadId }, 'distill-example: AI not configured (no Anthropic key in AI engine settings) — skip')
    return { status: 'skipped', reason: 'ai_not_configured' }
  }
  const savedModel = await resolveDraftModel(prisma, null)
  const model = ensureClaudeModel(savedModel)

  // Open the "distilling" row early so retries + concurrent attempts short-circuit.
  let distillationId: string
  try {
    const row = await createDistillingRecord(prisma, {
      sourceContentHash: contentHash,
      originalFileName:  upload.fileName,
      originalPageCount: null,
      createdBy:         upload.uploadedBy,
    })
    distillationId = row.id
  } catch (err) {
    // Partial unique index may collide if a parallel enqueue opened one first.
    log.info({ err, uploadId, contentHash }, 'distill-example: active row already exists, race — reusing')
    const existing2 = await findActiveByHash(prisma, contentHash)
    if (!existing2) {
      log.warn({ err, uploadId }, 'distill-example: createDistilling failed and no fallback')
      return { status: 'failed', reason: 'create_distilling_failed' }
    }
    return { status: 'ok', distillationId: existing2.id, nextStatus: existing2.status as 'approved' | 'awaiting_review' }
  }

  // Cost tracker — records both the distillation + the Layer B verifier calls
  // into ai_call_records so the Anthropic bill can be reconciled against the DB.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   upload.uploadedBy,
    module:    'A',
    intent:    'distill_example',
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
    }), 12_000, {
      tracker, intent: 'distill_example',
      entity: { type: 'example_distillation', id: distillationId },
    })
  } catch (err) {
    log.warn({ err, uploadId, distillationId }, 'distill-example: Claude distillation call failed')
    await markRejected(prisma, { id: distillationId, reason: 'distillation_call_failed' })
    return { status: 'failed', reason: 'distillation_call_failed' }
  }

  const parsed = parseDistillationResponse(distillationRaw)
  if ('fail' in parsed) {
    log.warn({ uploadId, distillationId, fail: parsed.fail }, 'distill-example: distillation response unparseable')
    await markRejected(prisma, { id: distillationId, reason: `parse_${parsed.fail}` })
    return { status: 'failed', reason: `parse_${parsed.fail}` }
  }

  // --- Layer A ---
  const layerA = runLayerA(parsed.ok, [])
  if (!layerA.results.pass) {
    log.info({ uploadId, distillationId, schemaErrors: layerA.results.schema.errors.length }, 'distill-example: Layer A hard-fail — mark rejected')
    await markRejected(prisma, { id: distillationId, reason: `layer_a_failed: ${layerA.results.schema.errors.join('; ')}` })
    return {
      status:         'failed',
      reason:         'layer_a_failed',
      distillationId,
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
      log.warn({ err, uploadId, distillationId }, 'distill-example: Layer B call failed (non-fatal, route to review)')
    }
  }

  // Drop unsupported claims from the record before storing.
  const finalDistilled = layerBReport
    ? applyVerifierDrops(layerA.value, layerBReport)
    : layerA.value

  // --- Auto-approve vs hold decision ---
  const nextStatus: 'approved' | 'awaiting_review' = decideNextStatus(layerBReport)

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
    uploadId, distillationId: stored.id, nextStatus,
    supportRatio: layerBReport?.supportRatio,
  }, 'distill-example: done')

  return {
    status:         'ok',
    distillationId: stored.id,
    nextStatus,
    layerASummary:  { pass: true, dropped: layerA.results.schema.errors.length, numericsStripped: layerA.results.strip.totalMatches },
    layerBSummary:  layerBReport
      ? { supported: layerBReport.supportedCount, unsupported: layerBReport.unsupportedClaims.length, supportRatio: layerBReport.supportRatio }
      : undefined,
  }
}

// -----------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------

function decideNextStatus(layerB: VerifierReport | null): 'approved' | 'awaiting_review' {
  // No Layer B result (either call failed or no claims to verify) → route to
  // review. Keeps the safe-by-default stance.
  if (!layerB) return 'awaiting_review'
  if (layerB.supportRatio < LAYER_B_AUTO_APPROVE_SUPPORT_RATIO) return 'awaiting_review'
  if (layerB.unsupportedClaims.length > LAYER_B_AUTO_APPROVE_MAX_UNSUPPORTED) return 'awaiting_review'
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
    tracker: args.tracker, intent: 'distill_example_verifier',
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
