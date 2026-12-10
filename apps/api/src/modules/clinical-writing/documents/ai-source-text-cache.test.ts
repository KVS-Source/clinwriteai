// Source text read from the parse stored at upload (document_uploads.parsed_content, schemaVersion 2).
//
// The drafter (ai-initial-draft.ts) and the checking pass (ai-validation-pass.ts loadSourcePdfsForJob) both send
// parsedSourceText(parsedContent, kind) for a source, so the two calls share a byte-identical cached prefix. This
// covers the helper and the checking pass's loader:
//   - a current parse is used, no blob read; a PDF goes page by page with "[Page N]" and no length cap
//   - an old-format parse (schemaVersion 1, Word tables flattened), a missing parse, a failed parse or one with
//     under 500 characters falls through to the blob path

import { afterEach, describe, expect, it, vi } from 'vitest'
import { __test__ } from '../../../../../worker/src/jobs/ai-validation-pass.js'
import {
  MIN_PARSED_CHARS, needsParse, parsedSourceText, parseJobId,
} from '../../../../../worker/src/jobs/parsed-source-text.js'

const { loadSourcePdfsForJob } = __test__

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function parse(pages: Array<{ text: string; isScanned?: boolean }>, version = 2, parseError: string | null = null) {
  return {
    schemaVersion: version, contentType: 'application/pdf', parsedAt: 'now', totalPages: pages.length,
    pages: pages.map((p, i) => ({ pageNumber: i + 1, text: p.text, charCount: p.text.length, isScanned: p.isScanned ?? false })),
    tablesHtml: null, parseError,
  }
}

function fakePrisma(uploads: Array<{
  id: string; title: string | null; fileName: string; blobKey: string; contentType: string; parsedContent: unknown
}>, links: Array<{ uploadId: string; role: string }> = []) {
  return {
    documentUpload: { findMany: vi.fn(async () => uploads) },
    documentSource: { findMany: vi.fn(async () => links) },
  }
}

async function stubBlob(read: ReturnType<typeof vi.fn>) {
  vi.spyOn(await import('../../../../../worker/src/blob-reader.js'), 'createBlobReaderFromEnv')
    .mockReturnValue({ read } as never)
}

afterEach(() => vi.restoreAllMocks())

describe('parsedSourceText', () => {
  it('labels PDF pages and keeps every page — no 100k cap', () => {
    const big = 'p'.repeat(60_000)
    const text = parsedSourceText(parse([{ text: big }, { text: big }, { text: 'last page' }]), 'pdf')!
    expect(text.startsWith(`[Page 1]\n${big}\n\n[Page 2]\n`)).toBe(true)
    expect(text.endsWith('[Page 3]\nlast page')).toBe(true)
    expect(text.length).toBeGreaterThan(120_000)
  })

  it('marks a page with no text instead of dropping it', () => {
    const text = parsedSourceText(parse([{ text: 'x'.repeat(600) }, { text: '', isScanned: true }]), 'pdf')!
    expect(text).toContain('[Page 2]\n(no text on this page: a scan, a figure or a blank page)')
  })

  it('sends a Word parse as its text, tables one row per line, without page labels', () => {
    const body = 'Schedule of assessments\n| Procedure | Visit 1 | Visit 2 |\n| ECG | X | — |\n' + 'w'.repeat(600)
    const text = parsedSourceText(parse([{ text: body }]), 'word')!
    expect(text).toBe(body)
    expect(text).not.toContain('[Page')
  })

  it.each([
    ['an old-format parse (version 1)', parse([{ text: 'x'.repeat(1_000) }], 1)],
    ['no parse', null],
    ['a failed parse', parse([{ text: 'x'.repeat(1_000) }], 2, 'pdf_parse_failed')],
    ['a parse with no pages', parse([])],
    [`a parse under ${MIN_PARSED_CHARS} characters (a scan)`, parse([{ text: 'tiny' }])],
  ])('returns null for %s', (_label, parsed) => {
    expect(parsedSourceText(parsed, 'pdf')).toBeNull()
  })

  it('needsParse asks for a re-parse of old or missing parses only, under a new job id', () => {
    expect(needsParse(null)).toBe(true)
    expect(needsParse(parse([{ text: 'x' }], 1))).toBe(true)
    expect(needsParse(parse([{ text: 'x' }], 2))).toBe(false)
    // A finished job id is kept by the queue for 24h and a repeat would be dropped — the new format needs its own id.
    expect(parseJobId('u-1')).toBe('extract-upload-text-u-1-v2')
  })
})

describe('loadSourcePdfsForJob (checking pass) — reads the stored parse', () => {
  it('uses the current parse with page labels, no blob read', async () => {
    const read = vi.fn(async () => { throw new Error('should not read blob on fast path') })
    await stubBlob(read)
    const parsed = parse([{ text: 'a'.repeat(400) }, { text: 'b'.repeat(400) }])
    const prisma = fakePrisma([
      { id: 'u-1', title: 'CSR v1', fileName: 'csr.pdf', blobKey: 'k1', contentType: 'application/pdf', parsedContent: parsed },
    ])
    const out = await loadSourcePdfsForJob(prisma as never, 'doc-1', ['u-1'], noopLog as never)
    expect(out).toHaveLength(1)
    expect(out[0]!.text).toBe(parsedSourceText(parsed, 'pdf'))        // the same bytes the drafter sends
    expect(out[0]!.text).toContain('[Page 2]')
    expect(out[0]!.bytes.length).toBe(0)
    expect(read).not.toHaveBeenCalled()
  })

  it('falls through to the blob for an old-format parse (flattened Word tables)', async () => {
    const read = vi.fn(async () => ({ bytes: Buffer.from('%PDF-1.4 fake'), contentType: 'application/pdf' }))
    await stubBlob(read)
    const prisma = fakePrisma([
      { id: 'u-2', title: null, fileName: 'protocol.pdf', blobKey: 'k2', contentType: 'application/pdf',
        parsedContent: parse([{ text: 'x'.repeat(2_000) }], 1) },
    ])
    const out = await loadSourcePdfsForJob(prisma as never, 'doc-2', ['u-2'], noopLog as never)
    expect(out[0]!.text).toBeUndefined()
    expect(out[0]!.bytes.length).toBeGreaterThan(0)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('falls through to the blob when there is no parse or it is under the floor (scanned PDFs)', async () => {
    const read = vi.fn(async () => ({ bytes: Buffer.from('%PDF-1.4 scan'), contentType: 'application/pdf' }))
    await stubBlob(read)
    const prisma = fakePrisma([
      { id: 'u-3', title: 'Scan', fileName: 'scan.pdf', blobKey: 'k3', contentType: 'application/pdf', parsedContent: parse([{ text: 'tiny' }]) },
      { id: 'u-4', title: 'New', fileName: 'new.pdf', blobKey: 'k4', contentType: 'application/pdf', parsedContent: null },
    ])
    const out = await loadSourcePdfsForJob(prisma as never, 'doc-3', ['u-3', 'u-4'], noopLog as never)
    expect(out.map(o => o.text)).toEqual([undefined, undefined])
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('tags example role from DocumentSource.role when set', async () => {
    await stubBlob(vi.fn())
    const prisma = fakePrisma([
      { id: 'u-5', title: 'Reference manuscript', fileName: 'ref.pdf', blobKey: 'k5', contentType: 'application/pdf',
        parsedContent: parse([{ text: 'y'.repeat(2_000) }]) },
    ], [{ uploadId: 'u-5', role: 'example' }])
    const out = await loadSourcePdfsForJob(prisma as never, 'doc-4', ['u-5'], noopLog as never)
    expect(out[0]!.example).toBe(true)
  })
})
