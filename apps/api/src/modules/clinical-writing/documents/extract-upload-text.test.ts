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

  it('skips when extractedText is already populated (even to empty string)', async () => {
    const { prisma, updates } = fakePrisma({
      upload: { id: 'u-1', extractedText: '', extractedTextChars: 0, contentType: 'application/pdf', blobKey: 'k', contentHash: 'h' },
    })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-1' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'skipped', reason: 'already_extracted', chars: 0 })
    expect(updates).toHaveLength(0)
  })

  it('marks unsupported content-type with empty text so retries skip', async () => {
    const { prisma, updates } = fakePrisma({
      upload: { id: 'u-2', extractedText: null, contentType: 'image/png', blobKey: 'k', contentHash: 'h' },
    })
    const res = await handleExtractUploadText(
      { data: { uploadId: 'u-2' } } as never,
      { prisma: prisma as never, log: noopLog as never } as never,
    )
    expect(res).toMatchObject({ status: 'skipped', reason: 'unsupported_content_type' })
    expect(updates).toEqual([{ where: { id: 'u-2' }, data: { extractedText: '', extractedTextChars: 0 } }])
  })

  it('reuses the text from another upload with the same contentHash', async () => {
    const { prisma, updates } = fakePrisma({
      upload:   { id: 'u-3', extractedText: null, contentType: 'application/pdf', blobKey: 'k', contentHash: 'abc123' },
      dupByHash: { id: 'u-prior', extractedText: 'already-parsed text', extractedTextChars: 19 },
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
    expect(res).toMatchObject({ status: 'ok', reusedFromId: 'u-prior', chars: 19 })
    expect(updates).toEqual([{
      where: { id: 'u-3' },
      data:  { extractedText: 'already-parsed text', extractedTextChars: 19 },
    }])
  })
})
