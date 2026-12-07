// Distillation worker — Master Library variant (cost-optimisation Commit M,
// 2026-12-03). Mirror of distill-example.ts scoped to LibrarySection rows:
// when a PM uploads a PDF to the Master Library via POST /library/upload,
// this job writes an ExampleDistillation row keyed by content hash so the
// drafter can later consume it in place of the raw PDF.
//
// Why extend here: Master Library docs are the biggest unit of "example"
// material in the platform (shipped product templates, approved CSRs,
// published manuscripts). Without this, every drafter run that references
// a master doc pays full PDF-token cost; with it, the drafter reads the
// distilled per-section structural record (same contract as example-
// tagged uploads) once per unique content hash.
//
// Shares the ExampleDistillation table with distill-example.ts — a row
// opened by either path is reused by the other (hash dedup by sha256 over
// the raw bytes). Entity type on the AiCallRecord differs so cost
// dashboards can slice "distillation spend on Master Library" separately
// from "distillation spend on project-scoped example uploads".
//
// Idempotency: jobId=`distill-master-doc-${librarySectionId}`. Retrying
// re-reads the LibrarySection; hash dedup short-circuits redundant work.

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

interface DistillMasterDocPayload {
  librarySectionId: string
}

interface Report {
  status:         'ok' | 'skipped' | 'failed'
  reason?:        string
  distillationId?: string
  nextStatus?:    'approved' | 'awaiting_review'
  layerASummary?: { pass: boolean; dropped: number; numericsStripped: number }
  layerBSummary?: { supported: number; unsupported: number; supportRatio: number }
}

const LAYER_B_AUTO_APPROVE_SUPPORT_RATIO    = 0.9
const LAYER_B_AUTO_APPROVE_MAX_UNSUPPORTED  = 2

// LibrarySection stores the blob key as a `file:<key>` tag + the original
// filename as `filename:<name>` (library/routes.ts line 656). Pull both
// back out here so we can read the PDF without a schema change.
function parseFileTag(tags: string[]): { blobKey: string | null; fileName: string | null } {
  let blobKey: string | null = null
  let fileName: string | null = null
  for (const t of tags) {
    if (t.startsWith('file:'))     blobKey  = t.slice('file:'.length)
    if (t.startsWith('filename:')) fileName = t.slice('filename:'.length)
  }
  return { blobKey, fileName }
}

export const handleDistillMasterDoc: JobHandler<DistillMasterDocPayload, Report> = async (job, ctx) => {
  const { librarySectionId } = job.data
  const { prisma, log } = ctx
  log.info({ librarySectionId }, 'distill-master-doc: start')

  const row = await prisma.librarySection.findUnique({ where: { id: librarySectionId } })
  if (!row) {
    log.warn({ librarySectionId }, 'distill-master-doc: library section not found — abort')
    return { status: 'failed', reason: 'library_section_not_found' }
  }
  // Only module-A uploaded PDFs carry a file tag. Pushed / authored library
  // entries (origin:push, best_practice category) have no blob to distill.
  if (!row.tags.includes('origin:upload')) {
    return { status: 'skipped', reason: 'not_upload_origin' }
  }
  const { blobKey, fileName } = parseFileTag(row.tags)
  if (!blobKey) {
    log.warn({ librarySectionId }, 'distill-master-doc: no file: tag — abort')
    return { status: 'failed', reason: 'missing_blob_key' }
  }
  // PDF-only — the LibrarySection row doesn't carry contentType, but the
  // upload route gates on PDF/DOCX. Infer from the filename extension so
  // Word docs cleanly skip without an SDK call (Claude's document block
  // only accepts application/pdf).
  if (!/\.pdf$/i.test(fileName ?? '') && !/\.pdf$/i.test(blobKey)) {
    return { status: 'skipped', reason: 'not_pdf' }
  }

  // Fetch blob + compute content hash.
  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, librarySectionId, blobKey }, 'distill-master-doc: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed' }
  }
  const contentHash = sha256Hex(pdfBytes)

  // Stamp the hash on the LibrarySection row (migration 119, 2026-12-04)
  // so the Publications wizard's source-pool endpoint can resolve
  // library sections → distillations without re-reading blobs. Idempotent
  // write — the column is nullable and set once per row's lifetime.
  if (row.contentHash !== contentHash) {
    await prisma.librarySection.update({
      where: { id: librarySectionId },
      data:  { contentHash },
    }).catch(err => {
      log.warn({ err, librarySectionId }, 'distill-master-doc: contentHash stamp failed (non-fatal)')
    })
  }

  // Hash dedup — same file already distilled (possibly via the example path)?
  const existing = await findActiveByHash(prisma, contentHash)
  if (existing) {
    log.info({ librarySectionId, contentHash, existingId: existing.id, existingStatus: existing.status }, 'distill-master-doc: hash hit — reusing')
    return { status: 'ok', distillationId: existing.id, nextStatus: existing.status as 'approved' | 'awaiting_review' }
  }

  const apiKey = await resolveApiKey(prisma, row.tenantId, 'anthropic')
  if (!apiKey) {
    log.info({ librarySectionId }, 'distill-master-doc: AI not configured (no Anthropic key in AI engine settings) — skip')
    return { status: 'skipped', reason: 'ai_not_configured' }
  }
  const savedModel = await resolveDraftModel(prisma, row.tenantId)
  const model = ensureClaudeModel(savedModel)

  let distillationId: string
  try {
    const created = await createDistillingRecord(prisma, {
      sourceContentHash: contentHash,
      originalFileName:  fileName ?? row.title,
      originalPageCount: null,
      createdBy:         row.approvedBy,
    })
    distillationId = created.id
  } catch (err) {
    log.info({ err, librarySectionId, contentHash }, 'distill-master-doc: active row already exists, race — reusing')
    const existing2 = await findActiveByHash(prisma, contentHash)
    if (!existing2) {
      log.warn({ err, librarySectionId }, 'distill-master-doc: createDistilling failed and no fallback')
      return { status: 'failed', reason: 'create_distilling_failed' }
    }
    return { status: 'ok', distillationId: existing2.id, nextStatus: existing2.status as 'approved' | 'awaiting_review' }
  }

  // Cost tracker — entity 'master_document' (not 'example_distillation')
  // so the dashboard can slice Master Library distillation spend separately.
  // The distillation row id still goes in entity.id for drill-down.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   row.approvedBy,
    module:    'platform',
    intent:    'distill_master_doc',
    tenantId:  row.tenantId,
  })

  // --- Call Claude for distillation ---
  let distillationRaw: string
  try {
    distillationRaw = await callClaudeWithPdf(apiKey, model, pdfBytes, buildDistillationPrompt({
      fileName:   fileName ?? row.title,
      tocEntries: [],
      sampleText: '',
    }), 12_000, {
      tracker, intent: 'distill_master_doc',
      entity: { type: 'master_document', id: distillationId },
    })
  } catch (err) {
    log.warn({ err, librarySectionId, distillationId }, 'distill-master-doc: Claude distillation call failed')
    await markRejected(prisma, { id: distillationId, reason: 'distillation_call_failed' })
    return { status: 'failed', reason: 'distillation_call_failed' }
  }

  const parsed = parseDistillationResponse(distillationRaw)
  if ('fail' in parsed) {
    log.warn({ librarySectionId, distillationId, fail: parsed.fail }, 'distill-master-doc: distillation response unparseable')
    await markRejected(prisma, { id: distillationId, reason: `parse_${parsed.fail}` })
    return { status: 'failed', reason: `parse_${parsed.fail}` }
  }

  // --- Layer A ---
  const layerA = runLayerA(parsed.ok, [])
  if (!layerA.results.pass) {
    log.info({ librarySectionId, distillationId, schemaErrors: layerA.results.schema.errors.length }, 'distill-master-doc: Layer A hard-fail — mark rejected')
    await markRejected(prisma, { id: distillationId, reason: `layer_a_failed: ${layerA.results.schema.errors.join('; ')}` })
    return {
      status:        'failed',
      reason:        'layer_a_failed',
      distillationId,
      layerASummary: { pass: false, dropped: layerA.results.schema.errors.length, numericsStripped: layerA.results.strip.totalMatches },
    }
  }

  // --- Layer B: verifier LLM ---
  const claims = flattenDistilledToClaims(layerA.value)
  let layerBReport: VerifierReport | null = null
  if (claims.length > 0) {
    try {
      layerBReport = await runLayerB({ apiKey, model, pdfBytes, distilled: layerA.value, claims, tracker, distillationId })
    } catch (err) {
      log.warn({ err, librarySectionId, distillationId }, 'distill-master-doc: Layer B call failed (non-fatal, route to review)')
    }
  }

  const finalDistilled = layerBReport
    ? applyVerifierDrops(layerA.value, layerBReport)
    : layerA.value

  const nextStatus: 'approved' | 'awaiting_review' = decideNextStatus(layerBReport)

  const stored = await completeDistillation(prisma, {
    id:            distillationId,
    distilledJson: finalDistilled,
    layerA:        layerA.results,
    layerB:        layerBReport as unknown as Prisma.InputJsonValue | null,
    distilledWith: `${model}:v1-prompt`,
    nextStatus,
  })

  await supersedeActive(prisma, { sourceContentHash: contentHash, supersededById: distillationId })

  log.info({
    librarySectionId, distillationId: stored.id, nextStatus,
    supportRatio: layerBReport?.supportRatio,
  }, 'distill-master-doc: done')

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
// Helpers — duplicated from distill-example.ts rather than abstracted into
// a shared pipeline helper. Two call sites, and the per-source metadata
// resolution differs enough that a shared helper would end up carrying
// mostly adapter plumbing. Keep it readable; extract if a third source
// family lands.

function decideNextStatus(layerB: VerifierReport | null): 'approved' | 'awaiting_review' {
  if (!layerB) return 'awaiting_review'
  if (layerB.supportRatio < LAYER_B_AUTO_APPROVE_SUPPORT_RATIO) return 'awaiting_review'
  if (layerB.unsupportedClaims.length > LAYER_B_AUTO_APPROVE_MAX_UNSUPPORTED) return 'awaiting_review'
  return 'approved'
}

async function runLayerB(args: {
  apiKey:         string
  model:          string
  pdfBytes:       Buffer
  distilled:      Parameters<typeof buildVerifierPrompt>[0]['distilled']
  claims:         ReturnType<typeof flattenDistilledToClaims>
  tracker:        ClaudeTracker
  distillationId: string
}): Promise<VerifierReport> {
  const raw = await callClaudeWithPdf(args.apiKey, args.model, args.pdfBytes, buildVerifierPrompt({
    distilled:  args.distilled,
    sourceText: '',
  }), 4_000, {
    tracker: args.tracker, intent: 'distill_master_doc_verifier',
    entity: { type: 'master_document', id: args.distillationId },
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

export const __test__ = { decideNextStatus, parseFileTag }

export type _PrismaType = PrismaClient
