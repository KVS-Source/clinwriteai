// Upload text-extraction worker (cost-optimisation Commit C, migration 118).
//
// Runs right after a DocumentUpload row lands. Reads the blob, extracts
// text (PDF via pdf-parse, DOCX via mammoth), and writes it back onto
// `extractedText` + `extractedTextChars` so the drafter's source-blocks
// builder can prefer it over re-parsing the blob on every section call.
//
// Hash dedup: before running pdf-parse / mammoth, we look for another
// upload with the same `contentHash` that already has extractedText. If
// found, copy it. This means one parse per unique file across the whole
// platform — not one per upload.
//
// Idempotency: jobId = `extract-upload-text-${uploadId}`. Retrying re-reads
// the upload; if extractedText is already set (even to the empty string
// for a scanned PDF), the job short-circuits and returns 'skipped'.
//
// Non-fatal: every failure path marks the column with a sentinel so the
// drafter falls through to the existing on-the-fly pdf-parse path.

import type { PrismaClient } from '@prisma/client'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { sha256Hex } from './source-distillation/content-hash.js'
import type { JobHandler } from './types.js'

interface ExtractUploadTextPayload {
  uploadId: string
}

interface Report {
  status:        'ok' | 'skipped' | 'failed'
  reason?:       string
  chars?:        number
  reusedFromId?: string                                            // populated when hash dedup hits
  parseError?:   string                                            // mammoth / pdf-parse error when parse returned empty — bug G5
}

// Match the API-side extractor's cap. 100KB of text covers a ~50-page
// text PDF — big enough for every CSR / protocol we have seen, small
// enough that one source doesn't blow the DB row size budget.
const MAX_CHARS = 100_000

export const handleExtractUploadText: JobHandler<ExtractUploadTextPayload, Report> = async (job, ctx) => {
  const { uploadId } = job.data
  const { prisma, log } = ctx

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'extract-upload-text: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  // Already extracted (even to '' for a scanned PDF)? Nothing to do —
  // retries are cheap this way.
  if (upload.extractedText !== null) {
    return { status: 'skipped', reason: 'already_extracted', chars: upload.extractedTextChars ?? 0 }
  }
  const contentType = (upload.contentType ?? '').toLowerCase()
  if (!isExtractable(contentType)) {
    // Mark with empty-string to prevent re-enqueue retries forever.
    await prisma.documentUpload.update({
      where: { id: uploadId },
      data:  { extractedText: '', extractedTextChars: 0 },
    })
    return { status: 'skipped', reason: 'unsupported_content_type' }
  }

  // Fast path: if the upload already has its contentHash stamped (the
  // classify_source / distill_example jobs do this), check dedup BEFORE
  // reading the blob. Most uploads share a file with an earlier one —
  // skipping the blob read keeps this job cheap on the hot path.
  if (upload.contentHash) {
    const reuse = await findReuse(prisma, upload.contentHash, uploadId)
    if (reuse) {
      await prisma.documentUpload.update({
        where: { id: uploadId },
        data:  { extractedText: reuse.extractedText, extractedTextChars: reuse.extractedTextChars },
      })
      return { status: 'ok', chars: reuse.extractedTextChars ?? 0, reusedFromId: reuse.id }
    }
  }

  // Slow path: read the blob, compute hash if missing, recheck dedup.
  const reader = createBlobReaderFromEnv()
  let bytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    bytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'extract-upload-text: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed' }
  }
  const contentHash = upload.contentHash ?? sha256Hex(bytes)
  if (!upload.contentHash) {
    const reuse = await findReuse(prisma, contentHash, uploadId)
    if (reuse) {
      await prisma.documentUpload.update({
        where: { id: uploadId },
        data:  { extractedText: reuse.extractedText, extractedTextChars: reuse.extractedTextChars, contentHash },
      })
      return { status: 'ok', chars: reuse.extractedTextChars ?? 0, reusedFromId: reuse.id }
    }
  }

  // Parse the blob.
  const parsed = await extractText(bytes, contentType)
  // Bug G5: before this landed, parse failures were swallowed silently
  // (catch {} in extractText) and the row was written with an empty
  // string that looked identical to a legitimately-empty scanned PDF.
  // Now we log the parse error prominently and surface it in the Report
  // so the DLQ handler + metrics can see the failure rate.
  if (parsed.error) {
    log.warn({ uploadId, contentType, fileName: upload.fileName, parseError: parsed.error }, 'extract-upload-text: parser returned empty text with error')
  }
  await prisma.documentUpload.update({
    where: { id: uploadId },
    data:  {
      extractedText:      parsed.text,
      extractedTextChars: parsed.text.length,
      ...(upload.contentHash ? {} : { contentHash }),
    },
  })
  return { status: 'ok', chars: parsed.text.length, ...(parsed.error ? { parseError: parsed.error } : {}) }
}

async function findReuse(
  prisma: PrismaClient,
  contentHash: string,
  excludeId:   string,
): Promise<{ id: string; extractedText: string | null; extractedTextChars: number | null } | null> {
  return prisma.documentUpload.findFirst({
    where:  { contentHash, extractedText: { not: null }, id: { not: excludeId } },
    select: { id: true, extractedText: true, extractedTextChars: true },
  }).catch(() => null)
}

// --------------------------------------------------------------------------
// Extraction helpers (duplicated from apps/api/src/.../extract-text.ts
// because apps/worker can't import apps/api sources through the tsc
// rootDir boundary; same two libraries are already deps on both sides).

function isExtractable(contentType: string): boolean {
  return (
    contentType === 'application/pdf' ||
    contentType === 'application/x-pdf' ||
    contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    contentType === 'application/msword' ||
    contentType.startsWith('text/') ||
    contentType === 'application/json' ||
    contentType === 'application/xml'
  )
}

async function extractText(buffer: Buffer, contentType: string): Promise<{ text: string; error?: string }> {
  if (contentType === 'application/pdf' || contentType === 'application/x-pdf') {
    try {
      const { PDFParse } = await import('pdf-parse') as unknown as {
        PDFParse: new (opts: { data: Uint8Array }) => {
          getText(opts: { pageJoiner: string }): Promise<{ text: string }>
          destroy(): Promise<void>
        }
      }
      const parser = new PDFParse({ data: new Uint8Array(buffer) })
      const parsed = await parser.getText({ pageJoiner: '' }).finally(() => parser.destroy())
      const text = (parsed.text ?? '').trim()
      return { text: text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text }
    } catch (err) {
      // Bug G5: surface the parse error instead of silently returning empty.
      // Empty text is still written back so the job doesn't re-enqueue, but
      // the error is propagated for logging + DLQ metrics.
      return { text: '', error: `pdf-parse: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  if (
    contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    contentType === 'application/msword'
  ) {
    try {
      const mammoth = await import('mammoth')
      const parsed = await mammoth.extractRawText({ buffer })
      const text = (parsed.value ?? '').trim()
      return { text: text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text }
    } catch (err) {
      // Bug G5: surface the parse error. 70% of DOCX uploads were silently
      // failing on demo because mammoth throws on legacy .doc inside a .docx
      // envelope and various corrupt-office-doc situations; the silent catch
      // marked them "ok" with empty text and the drafter had no cache to use.
      return { text: '', error: `mammoth: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  // text/* + json + xml — decode as UTF-8 directly.
  const text = buffer.toString('utf8')
  return { text: text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text }
}

export const __test__ = { isExtractable, extractText }

export type _PrismaType = PrismaClient
