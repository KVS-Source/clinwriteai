// Worker-side extract-upload-text handler tests. Lives on the api side
// (next to the other worker-handler tests) so vitest can run them with
// the api's test harness. Imports the worker handler across the rootDir
// boundary using the same 5-level pattern as the source-distillation tests.

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  handleExtractUploadText,
  __test__,
} from '../../../../../worker/src/jobs/extract-upload-text.js'

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function fakePrisma(initial: {
  upload?: Record<string, unknown> | null
  dupByHash?: Record<string, unknown> | null
}) {
  const updates: Array<{ where: { id: string }; data: Record<string, unknown> }> = []
  const prisma = {
    documentUpload: {
      findUnique: vi.fn(async () => initial.upload ?? null),
      findFirst:  vi.fn(async () => initial.dupByHash ?? null),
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

  it('skips when parsedContent is already populated', async () => {
    const existingParsed = {
      schemaVersion: 1, contentType: 'application/pdf', parsedAt: 'now', totalPages: 0,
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
      schemaVersion: 1, contentType: 'application/pdf', parsedAt: 'now', totalPages: 1,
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
})
