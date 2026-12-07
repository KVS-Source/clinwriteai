// Classifier worker — "is this uploaded source evidence or an example?"
//
// Cheap one-shot Claude call that cross-checks the PM's upload tag against
// what the content looks like. Writes `document_uploads.classifierDecision`
// with the model's kind + confidence + reasoning + a disagreement flag.
//
// Enqueued by the API when:
//   - upload.status === 'confirmed' AND upload.classifierDecision IS NULL
//   - (either explicitly by the confirm-classification route in Phase 1.3,
//     or by the backfill job in Phase 1.6 for existing uploads)
//
// Does NOT auto-flip `sourceKind` — that's always a human decision; the
// classifier only surfaces disagreement so the Author can decide.
//
// Idempotency: `jobId=classify-source-${uploadId}`. A retry re-reads the
// upload + overwrites classifierDecision; fine.

import type { PrismaClient } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { ensureClaudeModel } from './claude-model-fallback.js'
import {
  buildClassifierPrompt,
  parseClassifierResponse,
} from './source-distillation/ai-prompts.js'
import { createClaudeTracker } from './claude-tracked.js'
import type { JobHandler } from './types.js'

interface ClassifySourcePayload {
  uploadId: string
}

interface Report {
  status: 'ok' | 'skipped' | 'failed'
  reason?: string
  kind?:     'evidence' | 'example' | 'unknown'
  confidence?: 'low' | 'medium' | 'high'
  disagreesWithUser?: boolean
}

const MAX_TEXT_INPUT = 20_000   // cap first-pages text in prompt (Claude reads PDF natively too)

export const handleClassifySource: JobHandler<ClassifySourcePayload, Report> = async (job, ctx) => {
  const { uploadId } = job.data
  const { prisma, log } = ctx
  log.info({ uploadId }, 'classify-source: start')

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'classify-source: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    // Non-PDF uploads aren't candidates for distillation anyway; just skip quietly.
    log.info({ uploadId, contentType: upload.contentType }, 'classify-source: not a PDF — skip')
    return { status: 'skipped', reason: 'not_pdf' }
  }

  // Fetch blob so the AI call can read the actual document (Claude parses PDF natively).
  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'classify-source: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed' }
  }

  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.info({ uploadId }, 'classify-source: AI not configured (no Anthropic key in AI engine settings) — skip')
    return { status: 'skipped', reason: 'ai_not_configured' }
  }
  const savedModel = await resolveDraftModel(prisma, null)
  const model = ensureClaudeModel(savedModel)

  const userDeclared = upload.sourceKind === 'evidence' || upload.sourceKind === 'example'
    ? upload.sourceKind
    : null

  // The prompt builder takes a firstPagesText sample for context; the PDF
  // itself is sent as a document block. Empty sample is fine — the PDF
  // carries the actual content.
  const promptText = buildClassifierPrompt({
    fileName:         upload.fileName,
    firstPagesText:   '',
    pageCount:        null,
    userDeclaredKind: userDeclared,
  }).slice(0, MAX_TEXT_INPUT)

  // Cost tracker — records the call into ai_call_records so the Anthropic bill
  // can be reconciled against the DB dashboard. Non-fatal write (see claude-tracked.ts).
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   upload.uploadedBy,
    module:    'A',
    intent:    'classify_source',
    tenantId:  null,
    projectId: upload.projectId ?? null,
  })

  let rawResponse: string
  try {
    const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
      throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
    })
    const client = new Anthropic({ apiKey })
    const callStart = Date.now()
    const message = await client.messages.create({
      model,
      max_tokens: 500,
      system:     'You are a precise classifier. Respond with ONLY the requested JSON object — no prose, no fence.',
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
    await tracker.record({
      model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'source_classifier', id: uploadId },
    })
    rawResponse = message.content
      .map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : ''))
      .join('\n')
      .trim()
  } catch (err) {
    log.warn({ err, uploadId }, 'classify-source: Claude call failed')
    return { status: 'failed', reason: 'ai_call_failed' }
  }

  const parsed = parseClassifierResponse(rawResponse, userDeclared)
  if ('fail' in parsed) {
    log.warn({ uploadId, fail: parsed.fail }, 'classify-source: response parse failed')
    return { status: 'failed', reason: `parse_${parsed.fail}` }
  }

  await writeDecision(prisma, uploadId, parsed.ok)
  log.info({ uploadId, kind: parsed.ok.kind, disagrees: parsed.ok.disagreesWithUser }, 'classify-source: done')

  return {
    status:            'ok',
    kind:              parsed.ok.kind,
    confidence:        parsed.ok.confidence,
    disagreesWithUser: parsed.ok.disagreesWithUser,
  }
}

async function writeDecision(
  prisma: PrismaClient,
  uploadId: string,
  decision: { kind: string; confidence: string; reasoning: string; disagreesWithUser: boolean },
): Promise<void> {
  await prisma.documentUpload.update({
    where: { id: uploadId },
    data: {
      classifierDecision: decision as unknown as Prisma.InputJsonValue,
    },
  })
}
