// Worker-side extract-upload-text handler tests. Lives on the api side
// (next to the other worker-handler tests) so vitest can run them with
// the api's test harness. Imports the worker handler across the rootDir
// boundary using the same 5-level pattern as the source-distillation tests.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  handleExtractUploadText,
  isCurrentParse,
  PARSED_CONTENT_VERSION,
  __test__,
} from '../../../../../worker/src/jobs/extract-upload-text.js'

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function fakePrisma(initial: {
  upload?: Record<string, unknown> | null
  dupByHash?: Record<string, unknown> | null
  dupsByHash?: Array<Record<string, unknown>>
}) {
  const updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = []
  const prisma = {
    documentUpload: {
      findUnique: vi.fn(async () => initial.upload ?? null),
      findMany:   vi.fn(async () => initial.dupsByHash ?? (initial.dupByHash ? [initial.dupByHash] : [])),
      update:     vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        updates.push(args)
        return { ...initial.upload, ...args.data }
      }),
    },
  }
  return { prisma, updates }
}

describe('extract-upload-text: isExtractable', () => {
  it.each([
    ['application/pdf',            true],
    ['application/x-pdf',           true],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', true],
    ['application/msword',          true],
    ['text/plain',                  true],
    ['text/markdown',               true],
    ['application/json',            true],
    ['application/xml',             true],
    ['image/png',                   false],
    ['application/zip',             false],
    ['',                            false],
  ])('%s → %s', (contentType, expected) => {
    expect(__test__.isExtractable(contentType)).toBe(expected)
  })
})

describe('extract-upload-text handler', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns failed when the upload row does not exist', async () => {
    const { prisma } = fakePrisma({ upload: null })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-404' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'failed', reason: 'upload_not_found' })
  })

  it('skips when parsedContent is already populated in the current format', async () => {
    const existingParsed = {
      schemaVersion: 2, contentType: 'application/pdf', parsedAt: 'now', totalPages: 0,
      pages: [], tablesHtml: null, parseError: null,
    }
    const { prisma, updates } = fakePrisma({
      upload: { id: 'u-1', parsedContent: existingParsed, extractedText: '', extractedTextChars: 0, contentType: 'application/pdf', blobKey: 'k', contentHash: 'h' },
    })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-1' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'skipped', reason: 'already_parsed' })
    expect(updates).toHaveLength(0)
  })

  it('marks unsupported content-type with empty parsedContent so retries skip', async () => {
    const { prisma, updates } = fakePrisma({
      upload: { id: 'u-2', parsedContent: null, extractedText: null, contentType: 'image/png', blobKey: 'k', contentHash: 'h' },
    })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-2' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'skipped', reason: 'unsupported_content_type' })
    expect(updates).toHaveLength(1)
    expect(updates[0]!.where).toEqual({ id: 'u-2' })
    expect(updates[0]!.data).toMatchObject({ extractedText: '', extractedTextChars: 0 })
    const written = updates[0]!.data.parsedContent as { parseError: string; pages: unknown[] }
    expect(written.parseError).toBe('unsupported_content_type')
    expect(written.pages).toEqual([])
  })

  it('reuses the parsedContent from another upload with the same contentHash', async () => {
    const existingParsed = {
      schemaVersion: 2, contentType: 'application/pdf', parsedAt: 'now', totalPages: 1,
      pages: [{ pageNumber: 1, text: 'already-parsed text', charCount: 19, isScanned: false }],
      tablesHtml: null, parseError: null,
    }
    const { prisma, updates } = fakePrisma({
      upload:   { id: 'u-3', parsedContent: null, extractedText: null, contentType: 'application/pdf', blobKey: 'k', contentHash: 'abc123' },
      dupByHash: { id: 'u-prior', parsedContent: existingParsed, extractedText: 'already-parsed text', extractedTextChars: 19 },
    })
    // Stub out the blob reader so extract-upload-text can read bytes if
    // it bypasses dedup (it shouldn't — this test asserts dedup wins).
    vi.doMock('../../../../../worker/src/blob-reader.js', () => ({
      createBlobReaderFromEnv: () => ({ read: async () => ({ bytes: Buffer.from('%PDF-1.4') }) }),
    }))
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-3' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'ok', reusedFromId: 'u-prior', pages: 1, chars: 19 })
    expect(updates).toHaveLength(1)
    expect(updates[0]!.where).toEqual({ id: 'u-3' })
    expect(updates[0]!.data).toMatchObject({
      parsedContent:      existingParsed,
      extractedText:      'already-parsed text',
      extractedTextChars: 19,
    })
  })

  it('re-parses an upload whose parse is in the old format (schemaVersion 1)', async () => {
    const oldParsed = {
      schemaVersion: 1, contentType: 'text/plain', parsedAt: 'then', totalPages: 1,
      pages: [{ pageNumber: 1, text: 'old', charCount: 3, isScanned: false }], tablesHtml: null, parseError: null,
    }
    const newParsed = {
      schemaVersion: 2, contentType: 'text/plain', parsedAt: 'now', totalPages: 1,
      pages: [{ pageNumber: 1, text: 'reused v2 text', charCount: 14, isScanned: false }], tablesHtml: null, parseError: null,
    }
    const { prisma, updates } = fakePrisma({
      upload: { id: 'u-5', parsedContent: oldParsed, extractedText: 'old', contentType: 'text/plain', blobKey: 'k', contentHash: 'h5' },
      // An old-format duplicate is not reused; the current-format one is.
      dupsByHash: [
        { id: 'u-old', parsedContent: oldParsed, extractedText: 'old', extractedTextChars: 3 },
        { id: 'u-new', parsedContent: newParsed, extractedText: 'reused v2 text', extractedTextChars: 14 },
      ],
    })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-5' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'ok', reusedFromId: 'u-new' })
    expect(updates[0]!.data).toMatchObject({ parsedContent: newParsed })
  })

  it('isCurrentParse accepts version 2 and rejects version 1, null and junk', () => {
    expect(isCurrentParse({ schemaVersion: 2, pages: [] })).toBe(true)
    expect(isCurrentParse({ schemaVersion: 1, pages: [] })).toBe(false)
    expect(isCurrentParse(null)).toBe(false)
    expect(isCurrentParse('x')).toBe(false)
    expect(PARSED_CONTENT_VERSION).toBe(2)
  })
})

describe('extract-upload-text: Word tables become one line per row', () => {
  const { htmlToPlain, tableToText } = __test__

  it('keeps a schedule of assessments readable: one row per line, empty cells as —', () => {
    const html = '<p>Table 1 Schedule</p><table>'
      + '<tr><td>Procedure</td><td>Screening</td><td>Visit 1</td><td>Visit 2</td></tr>'
      + '<tr><td>Spirometry</td><td>X</td><td></td><td>X</td></tr>'
      + '<tr><td>ECG</td><td>X</td><td>&nbsp;</td><td></td></tr>'
      + '</table><p>After the table</p>'
    const text = htmlToPlain(html)
    expect(text).toContain('| Procedure | Screening | Visit 1 | Visit 2 |\n| Spirometry | X | — | X |\n| ECG | X | — | — |')
    expect(text).toMatch(/Table 1 Schedule\n+\| Procedure/)
    expect(text).toMatch(/\| ECG \| X \| — \| — \|\n+After the table/)
  })

  it('repeats a merged cell across the columns and rows it spans', () => {
    const t = '<table>'
      + '<tr><td rowspan="2">Week</td><td colspan="2">Treatment period</td></tr>'
      + '<tr><td>1</td><td>2</td></tr>'
      + '</table>'
    expect(tableToText(t)).toBe('| Week | Treatment period | Treatment period |\n| Week | 1 | 2 |')
  })

  it('reads cell paragraphs and entities: a cell with two lines stays in one cell, &lt; is not taken for a tag', () => {
    const t = '<table><tr><td><p>FEV<sub>1</sub> &lt; 80%</p><p>at rest</p></td><td>A &amp; B</td></tr></table>'
    const text = htmlToPlain(t)
    expect(text.trim()).toBe('| FEV1 < 80% at rest | A & B |')
  })

  it('leaves prose outside tables as before: paragraphs on their own lines', () => {
    expect(htmlToPlain('<p>One</p><p>Two &amp; three</p>').trim()).toBe('One\nTwo & three')
  })
})
