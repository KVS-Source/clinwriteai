// Migration 118 / Commit C reader fast-path (2026-12-04 follow-up).
//
// Confirms that the CW validator's loadSourcePdfsForJob skips the blob
// read + pdf-parse when the DocumentUpload row has extractedText cached,
// and falls through to the blob+pdf path when:
//   - extractedText is null
//   - extractedText is shorter than MIN_EXTRACTED_CHARS (scanned PDF
//     with no meaningful text extracted)
//
// The drafter's path in ai-initial-draft.ts applies the same predicate
// shape in-line and is exercised by the web-integration smoke; this
// test covers the shared logic.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { __test__ } from '../../../../../worker/src/jobs/ai-validation-pass.js'

const { loadSourcePdfsForJob } = __test__

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function fakePrisma(uploads: Array<{
  id:                 string
  title:              string | null
  fileName:           string
  blobKey:            string
  contentType:        string
  extractedText:      string | null
  extractedTextChars: number | null
}>, links: Array<{ uploadId: string; role: string }> = []) {
  return {
    documentUpload: {
      findMany: vi.fn(async () => uploads),
    },
    documentSource: {
      findMany: vi.fn(async () => links),
    },
  }
}

afterEach(() => vi.restoreAllMocks())

describe('loadSourcePdfsForJob — Commit C reader fast-path', () => {
  it('uses the cached text when extractedText >= 500 chars (no blob read)', async () => {
    const prisma = fakePrisma([
      { id: 'u-1', title: 'CSR v1', fileName: 'csr.pdf', blobKey: 'k1', contentType: 'application/pdf',
        extractedText: 'x'.repeat(1_000), extractedTextChars: 1_000 },
    ])
    // Stub out the blob reader so any accidental call fails loudly.
    const readSpy = vi.spyOn(await import('../../../../../worker/src/blob-reader.js'), 'createBlobReaderFromEnv')
      .mockReturnValue({ read: vi.fn(async () => { throw new Error('should not read blob on fast path') }) } as never)

    const out = await loadSourcePdfsForJob(prisma as never, 'doc-1', ['u-1'], noopLog as never)

    expect(out).toHaveLength(1)
    expect(out[0]!.text).toBe('x'.repeat(1_000))
    expect(out[0]!.bytes.length).toBe(0)
    // Blob reader was initialised but never asked to .read() on this path —
    // the handler short-circuits before the try block.
    const readerInstance = readSpy.mock.results[0]?.value as { read: ReturnType<typeof vi.fn> } | undefined
    expect(readerInstance?.read).not.toHaveBeenCalled()
  })

  it('falls through to blob + pdf-parse when extractedText is null', async () => {
    const prisma = fakePrisma([
      { id: 'u-2', title: null, fileName: 'protocol.pdf', blobKey: 'k2', contentType: 'application/pdf',
        extractedText: null, extractedTextChars: null },
    ])
    const readMock = vi.fn(async () => ({ bytes: Buffer.from('%PDF-1.4 fake'), contentType: 'application/pdf' }))
    vi.spyOn(await import('../../../../../worker/src/blob-reader.js'), 'createBlobReaderFromEnv')
      .mockReturnValue({ read: readMock } as never)

    const out = await loadSourcePdfsForJob(prisma as never, 'doc-2', ['u-2'], noopLog as never)

    expect(out).toHaveLength(1)
    expect(out[0]!.text).toBeUndefined()
    expect(out[0]!.bytes.length).toBeGreaterThan(0)
    expect(readMock).toHaveBeenCalledTimes(1)
  })

  it('falls through to blob when extractedText is below the min threshold (scanned PDFs)', async () => {
    const prisma = fakePrisma([
      { id: 'u-3', title: 'Scan', fileName: 'scan.pdf', blobKey: 'k3', contentType: 'application/pdf',
        extractedText: '   tiny   ', extractedTextChars: 10 },           // well below 500-char floor
    ])
    const readMock = vi.fn(async () => ({ bytes: Buffer.from('%PDF-1.4 scan'), contentType: 'application/pdf' }))
    vi.spyOn(await import('../../../../../worker/src/blob-reader.js'), 'createBlobReaderFromEnv')
      .mockReturnValue({ read: readMock } as never)

    const out = await loadSourcePdfsForJob(prisma as never, 'doc-3', ['u-3'], noopLog as never)

    expect(out).toHaveLength(1)
    expect(out[0]!.text).toBeUndefined()       // kept as PDF — buildSourceBlocks runs pdf-parse at call time
    expect(readMock).toHaveBeenCalledTimes(1)
  })

  it('tags example role from DocumentSource.role when set', async () => {
    const prisma = fakePrisma([
      { id: 'u-4', title: 'Reference manuscript', fileName: 'ref.pdf', blobKey: 'k4', contentType: 'application/pdf',
        extractedText: 'y'.repeat(2_000), extractedTextChars: 2_000 },
    ], [{ uploadId: 'u-4', role: 'example' }])
    vi.spyOn(await import('../../../../../worker/src/blob-reader.js'), 'createBlobReaderFromEnv')
      .mockReturnValue({ read: vi.fn() } as never)

    const out = await loadSourcePdfsForJob(prisma as never, 'doc-4', ['u-4'], noopLog as never)

    expect(out[0]!.example).toBe(true)
  })
})
