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
// schemaVersion 2 (2026-12-10): Word tables are written one row per line
// ("| Procedure | Visit 1 | Visit 2 |", "—" for an empty cell) instead of one
// cell per line with empty cells dropped, which lost which column an "X" was
// in (the GSK schedule of assessments). An older parse is re-done: the job
// does not skip it and hash reuse ignores it.
//
// Idempotency: jobId = `extract-upload-text-${uploadId}`. Retrying re-reads
// the upload; if a current parsedContent is already present, the job short-circuits.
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

/** The parse format written now. Bump it when the text a parse produces changes, so stored parses are re-done. */
export const PARSED_CONTENT_VERSION = 2

/** A stored parse in the current format (an older or missing one is parsed again). */
export function isCurrentParse(parsedContent: unknown): parsedContent is ParsedContent {
  const v = (parsedContent as { schemaVersion?: unknown } | null)?.schemaVersion
  return typeof v === 'number' && v >= PARSED_CONTENT_VERSION
}

// Shape of document_uploads.parsed_content.
export interface ParsedContent {
  schemaVersion: number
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
  if (isCurrentParse(upload.parsedContent)) {
    const pc = upload.parsedContent
    return { status: 'skipped', reason: 'already_parsed', pages: pc.totalPages, chars: pc.pages.reduce((n, p) => n + p.charCount, 0) }
  }
  const contentType = (upload.contentType ?? '').toLowerCase()
  if (!isExtractable(contentType)) {
    // Mark with an empty parsed_content so retries short-circuit. Drafter will
    // see pages=[] and treat as "unparseable" (surfaces a warning upstream).
    const emptyParsed: ParsedContent = {
      schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: new Date().toISOString(),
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
  // Only a parse in the current format is reused; an older one would copy its old text along.
  const rows = await prisma.documentUpload.findMany({
    where:   { contentHash, parsedContent: { not: Prisma.JsonNull }, id: { not: excludeId } },
    select:  { id: true, parsedContent: true, extractedText: true, extractedTextChars: true },
    orderBy: { updatedAt: 'desc' },
    take:    10,
  }).catch(() => [])
  return rows.find(r => isCurrentParse(r.parsedContent)) ?? null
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
      return { schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: now, totalPages: pages.length, pages, tablesHtml: null, parseError: null }
    } catch (err) {
      return {
        schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: now,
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
        schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: now, totalPages: 1,
        pages: [page],
        tablesHtml: tables.length > 0 ? tables.join('\n') : null,
        parseError: null,
      }
    } catch (err) {
      return {
        schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: now,
        totalPages: 0, pages: [], tablesHtml: null,
        parseError: `mammoth: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
  // text/* + json + xml — decode as UTF-8, one logical page.
  const text = buffer.toString('utf8')
  return {
    schemaVersion: PARSED_CONTENT_VERSION, contentType, parsedAt: now, totalPages: 1,
    pages: [{ pageNumber: 1, text, charCount: text.length, isScanned: false }],
    tablesHtml: null,
    parseError: null,
  }
}

const decodeEntities = (s: string) => s
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&')

/** One table cell's text on one line: paragraphs and line breaks inside it become spaces. Entities stay encoded
 *  here ("&lt;"): htmlToPlain still strips tags after this, and decodes once at the end. */
const cellText = (inner: string) => inner.replace(/<br\s*\/?>/gi, ' ').replace(/<\/(p|li|h[1-6]|div)>/gi, ' ').replace(/<[^>]+>/g, '')
  .replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * A table as one line per row, "| a | b | c |", so a reader can tell which column every value is in. An empty cell
 * is "—" (it must not disappear: in a schedule of assessments an empty cell means "not at this visit"). A merged cell
 * repeats its value across the columns and rows it covers, so every row has the same columns.
 */
function tableToText(tableHtml: string): string {
  const pending: Array<{ text: string; rows: number } | undefined> = []   // cells merged down from rows above, by column
  const lines: string[] = []
  for (const tr of tableHtml.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const row: string[] = []
    const takePending = () => {
      for (let p = pending[row.length]; p && p.rows > 0; p = pending[row.length]) {
        row.push(p.text)
        p.rows -= 1
      }
    }
    for (const m of tr.matchAll(/<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
      takePending()
      const attrs = m[2] ?? ''
      const text = cellText(m[3] ?? '') || '—'
      const span = Math.max(1, Number(/colspan="(\d+)"/i.exec(attrs)?.[1] ?? 1))
      const down = Math.max(1, Number(/rowspan="(\d+)"/i.exec(attrs)?.[1] ?? 1))
      for (let k = 0; k < span; k++) {
        if (down > 1) pending[row.length] = { text, rows: down - 1 }
        row.push(text)
      }
    }
    takePending()
    if (row.length > 0) lines.push(`| ${row.join(' | ')} |`)
  }
  return lines.join('\n')
}

function htmlToPlain(html: string): string {
  const text = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    // Tables first, one line per row; their lines are kept apart from the clean-up of paragraph breaks below.
    .replace(/<table\b[\s\S]*?<\/table>/gi, t => `\n${tableToText(t)}\n`)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|div)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  return decodeEntities(text)
    .replace(/[^\S\n]+\n/g, '\n')
    .replace(/\n[^\S\n]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Prisma.JsonNull sentinel for `not: Prisma.JsonNull` in findFirst.
import { Prisma } from '@prisma/client'

export const __test__ = { isExtractable, parseToStructured, htmlToPlain, tableToText }

export type _PrismaType = PrismaClient
