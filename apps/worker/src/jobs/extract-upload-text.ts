// Upload parse worker — lossless structured cache (migration 134, 2026-12-10).
//
// Runs right after a DocumentUpload row lands. Parses the blob and writes the
// structured result to `document_uploads.parsed_content` (JSONB). The drafter
// reads this payload directly — one parse per unique file, hash-shared across
// uploads via `contentHash`.
//
// Supersedes the flat `extractedText` cache (cost-optimisation Commit C,
// migration 118). That cache survives the transition as a fallback for
// code paths still reading it; a follow-up migration drops it.
//
// Shape of parsed_content (schemaVersion 1) — see migration 134 header.
//
// Idempotency: jobId = `extract-upload-text-${uploadId}`. Retrying re-reads
// the upload; if parsedContent is already present, the job short-circuits.
//
// Non-fatal: parser failures write a parsed_content row with empty pages +
// a parseError string, so the drafter can surface the failure and the
// Distillations UI can queue a retry.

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
  pages?:        number
  chars?:        number
  reusedFromId?: string                                            // populated when hash dedup hits
  parseError?:   string
}

// Shape of document_uploads.parsed_content — schemaVersion 1.
export interface ParsedContent {
  schemaVersion: 1
  contentType:   string
  parsedAt:      string
  totalPages:    number
  pages: ParsedPage[]
  tablesHtml:    string | null              // DOCX only: concatenated <table> blocks preserved by mammoth
  parseError:    string | null
}

export interface ParsedPage {
  pageNumber: number
  text:       string
  charCount:  number
  isScanned:  boolean                       // true when pdf-parse returned fewer than MIN_PAGE_CHARS visible characters
}

// Page is treated as "scanned" (no extractable text layer) when text is below
// this threshold. Mirrors source-blocks.ts MIN_PAGE_CHARS; the drafter will
// re-attach these pages as PDF image blocks for Claude to vision-read.
const MIN_PAGE_CHARS = 20

// Flat text fallback still gets written to extractedText for backward compat.
// The lossless parsedContent above doesn't apply a cap; the old flat cache
// was capped at 100KB to avoid blowing the DB row budget.
const FLAT_TEXT_CAP = 100_000

export const handleExtractUploadText: JobHandler<ExtractUploadTextPayload, Report> = async (job, ctx) => {
  const { uploadId } = job.data
  const { prisma, log } = ctx

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'extract-upload-text: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  if (upload.parsedContent !== null) {
    const pc = upload.parsedContent as unknown as ParsedContent
    return { status: 'skipped', reason: 'already_parsed', pages: pc.totalPages, chars: pc.pages.reduce((n, p) => n + p.charCount, 0) }
  }
  const contentType = (upload.contentType ?? '').toLowerCase()
  if (!isExtractable(contentType)) {
    // Mark with an empty parsed_content so retries short-circuit. Drafter will
    // see pages=[] and treat as "unparseable" (surfaces a warning upstream).
    const emptyParsed: ParsedContent = {
      schemaVersion: 1, contentType, parsedAt: new Date().toISOString(),
      totalPages: 0, pages: [], tablesHtml: null, parseError: 'unsupported_content_type',
    }
    await prisma.documentUpload.update({
      where: { id: uploadId },
      data:  { parsedContent: emptyParsed as unknown as object, extractedText: '', extractedTextChars: 0 },
    })
    return { status: 'skipped', reason: 'unsupported_content_type' }
  }

  // Fast path: hash dedup before reading the blob.
  if (upload.contentHash) {
    const reuse = await findReuse(prisma, upload.contentHash, uploadId)
    if (reuse) {
      await prisma.documentUpload.update({
        where: { id: uploadId },
        data:  {
          parsedContent:      reuse.parsedContent as unknown as object,
          extractedText:      reuse.extractedText,
          extractedTextChars: reuse.extractedTextChars,
        },
      })
      const pc = reuse.parsedContent as unknown as ParsedContent
      return { status: 'ok', pages: pc.totalPages, chars: pc.pages.reduce((n, p) => n + p.charCount, 0), reusedFromId: reuse.id }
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
        data:  {
          parsedContent:      reuse.parsedContent as unknown as object,
          extractedText:      reuse.extractedText,
          extractedTextChars: reuse.extractedTextChars,
          contentHash,
        },
      })
      const pc = reuse.parsedContent as unknown as ParsedContent
      return { status: 'ok', pages: pc.totalPages, chars: pc.pages.reduce((n, p) => n + p.charCount, 0), reusedFromId: reuse.id }
    }
  }

  // Parse the blob into the structured ParsedContent payload.
  const parsed = await parseToStructured(bytes, contentType)
  if (parsed.parseError) {
    log.warn({ uploadId, contentType, fileName: upload.fileName, parseError: parsed.parseError }, 'extract-upload-text: parser returned empty pages with error')
  }
  const flatText = parsed.pages.map(p => p.text).join('\n\n').slice(0, FLAT_TEXT_CAP)
  await prisma.documentUpload.update({
    where: { id: uploadId },
    data:  {
      parsedContent:      parsed as unknown as object,
      extractedText:      flatText,
      extractedTextChars: flatText.length,
      ...(upload.contentHash ? {} : { contentHash }),
    },
  })
  return {
    status: 'ok',
    pages:  parsed.totalPages,
    chars:  parsed.pages.reduce((n, p) => n + p.charCount, 0),
    ...(parsed.parseError ? { parseError: parsed.parseError } : {}),
  }
}

async function findReuse(
  prisma: PrismaClient,
  contentHash: string,
  excludeId:   string,
): Promise<{ id: string; parsedContent: unknown; extractedText: string | null; extractedTextChars: number | null } | null> {
  return prisma.documentUpload.findFirst({
    where:  { contentHash, parsedContent: { not: Prisma.JsonNull }, id: { not: excludeId } },
    select: { id: true, parsedContent: true, extractedText: true, extractedTextChars: true },
  }).catch(() => null)
}

// --------------------------------------------------------------------------
// Parser (duplicated between api + worker because tsc rootDir separation).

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

async function parseToStructured(buffer: Buffer, contentType: string): Promise<ParsedContent> {
  const now = new Date().toISOString()
  if (contentType === 'application/pdf' || contentType === 'application/x-pdf') {
    try {
      const { PDFParse } = await import('pdf-parse') as unknown as {
        PDFParse: new (opts: { data: Uint8Array }) => {
          getText(opts: { pageJoiner: string }): Promise<{ text: string; pages: Array<{ text: string }> }>
          destroy(): Promise<void>
        }
      }
      const parser = new PDFParse({ data: new Uint8Array(buffer) })
      const result = await parser.getText({ pageJoiner: '' }).finally(() => parser.destroy())
      const pages: ParsedPage[] = (result.pages ?? []).map((p, idx) => {
        const text = (p.text ?? '').trim()
        return {
          pageNumber: idx + 1,
          text,
          charCount:  text.length,
          isScanned:  text.length < MIN_PAGE_CHARS,
        }
      })
      return { schemaVersion: 1, contentType, parsedAt: now, totalPages: pages.length, pages, tablesHtml: null, parseError: null }
    } catch (err) {
      return {
        schemaVersion: 1, contentType, parsedAt: now,
        totalPages: 0, pages: [], tablesHtml: null,
        parseError: `pdf-parse: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
  if (
    contentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    contentType === 'application/msword'
  ) {
    try {
      const mammoth = await import('mammoth')
      // convertToHtml preserves tables and headings; extractRawText flattens them.
      // We store the HTML so the drafter can keep SoA / dose tables intact; we
      // also derive a plain-text version for the per-page `text` field.
      const htmlResult = await mammoth.convertToHtml(
        { buffer },
        { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) },
      )
      const html = (htmlResult.value ?? '').trim()
      const plainText = htmlToPlain(html)
      // DOCX has no page concept — one logical page.
      const page: ParsedPage = {
        pageNumber: 1,
        text:       plainText,
        charCount:  plainText.length,
        isScanned:  false,
      }
      // Pull <table> blocks verbatim so the drafter can inject them into the
      // model prompt with structure preserved.
      const tables = [...html.matchAll(/<table[\s\S]*?<\/table>/gi)].map(m => m[0])
      return {
        schemaVersion: 1, contentType, parsedAt: now, totalPages: 1,
        pages: [page],
        tablesHtml: tables.length > 0 ? tables.join('\n') : null,
        parseError: null,
      }
    } catch (err) {
      return {
        schemaVersion: 1, contentType, parsedAt: now,
        totalPages: 0, pages: [], tablesHtml: null,
        parseError: `mammoth: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
  // text/* + json + xml — decode as UTF-8, one logical page.
  const text = buffer.toString('utf8')
  return {
    schemaVersion: 1, contentType, parsedAt: now, totalPages: 1,
    pages: [{ pageNumber: 1, text, charCount: text.length, isScanned: false }],
    tablesHtml: null,
    parseError: null,
  }
}

function htmlToPlain(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|tr|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+\n/g, '\n')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Prisma.JsonNull sentinel for `not: Prisma.JsonNull` in findFirst.
import { Prisma } from '@prisma/client'

export const __test__ = { isExtractable, parseToStructured, htmlToPlain }

export type _PrismaType = PrismaClient
