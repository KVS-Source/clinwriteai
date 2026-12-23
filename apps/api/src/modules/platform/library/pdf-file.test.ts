// The PDF of a Master Library entry. An entry pushed from a document is drawn from that document version's sections
// (tables and formatting kept, as on the Final Document screen) and nothing else is added: no title page, contents,
// compliance appendix or signature page. Anything else — or a source that can't be read — is drawn from the flattened
// text, as before.

import { describe, expect, it, vi } from 'vitest'
import { extractTextFromBlob } from '../../clinical-writing/documents/extract-text.js'
import { libraryItemPdf } from './pdf-file.js'
import { sharedWatermark } from './watermark.js'

const textOf = async (pdf: Buffer) => (await extractTextFromBlob(pdf, 'application/pdf', { maxChars: 2_000_000 })).text

const TABLE = '<table><tr><th>Document metadata</th><th>Enter information</th></tr><tr><td>Full study title</td><td>[Information Required]</td></tr></table>'
const sections = [
  { sectionNumber: 'i', sectionTitle: 'Title page', contentHtml: `<p>CLINICAL STUDY PROTOCOL</p>${TABLE}` },
  { sectionNumber: '1', sectionTitle: 'Protocol Summary', contentHtml: '<p>Summary text.</p>' },
]
const row = {
  id: 'L1', title: 'Cipla Protocol', body: 'i Title page\nCLINICAL STUDY PROTOCOL\n\nDocument metadata\n\nEnter information',
  tags: ['type:document', 'fromdoc:D1', 'docversion:v1.0'],
}
const log = { warn: vi.fn() }
const blob = { get: vi.fn() }
const appWith = (findUnique: ReturnType<typeof vi.fn>) => ({ log, blob, prisma: { documentVersion: { findUnique } } }) as never

describe('libraryItemPdf — an entry pushed from a document', () => {
  it('draws the source version\'s sections, keeping the table, with only the title and the sections', async () => {
    const findUnique = vi.fn(async () => ({ sections }))
    const res = await libraryItemPdf(appWith(findUnique), row)
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { documentId_versionNumber: { documentId: 'D1', versionNumber: 'v1.0' } } }))
    const text = await textOf(res.body)
    expect(text).toContain('Cipla Protocol')
    expect(text).toContain('Title page')
    expect(text).toContain('Full study title')
    expect(text).toContain('[Information Required]')
    expect(text).not.toMatch(/Compliance Summary|Signature Page|DRAFT . NOT SIGNED|Export ID/)
  })

  it('still carries the reader\'s watermark', async () => {
    const res = await libraryItemPdf(appWith(vi.fn(async () => ({ sections }))), row, { watermark: sharedWatermark('ceo@example.com', new Date('2026-11-16T14:05:00Z')) })
    if (!res.ok) throw new Error('expected a PDF')
    expect(res.watermarked).toBe(true)
    expect(await textOf(res.body)).toContain('ceo@example.com')
  })

  it('falls back to the flattened text when the source version is gone, has no text, or the entry has no source', async () => {
    for (const app of [
      appWith(vi.fn(async () => null)),
      appWith(vi.fn(async () => ({ sections: [{ sectionNumber: '1', sectionTitle: 'Empty', contentHtml: '<p></p>' }] }))),
    ]) {
      const res = await libraryItemPdf(app, row)
      if (!res.ok) throw new Error('expected a PDF')
      expect(await textOf(res.body)).toContain('Enter information')
    }
    const findUnique = vi.fn()
    const res = await libraryItemPdf(appWith(findUnique), { ...row, tags: ['type:document'] })
    if (!res.ok) throw new Error('expected a PDF')
    expect(findUnique).not.toHaveBeenCalled()
  })

  it('falls back to the flattened text when drawing the source fails, and says so in the log', async () => {
    const res = await libraryItemPdf(appWith(vi.fn(async () => { throw new Error('db down') })), row)
    if (!res.ok) throw new Error('expected a PDF')
    expect(await textOf(res.body)).toContain('Document metadata')
    expect(log.warn).toHaveBeenCalled()
  })
})

// A Master Library copy shows no bracketed citations, as the Final Document does (the entries pushed before this was
// fixed too: the PDF is drawn on every view, nothing is stored). References keep their numbers; uploads are untouched.
describe('libraryItemPdf — citations', () => {
  const cited = [
    { sectionNumber: '1', sectionTitle: 'Introduction', contentHtml: '<p>A single-centre study.[1] Shown here [2, 3] and [4–6].</p><table><tr><td>Technique[7]</td></tr></table>' },
    { sectionNumber: '2', sectionTitle: 'References', contentHtml: '<p>[8] Doe A. BMJ 2019.</p>' },
  ]
  const citedRow = { ...row, body: 'Introduction\nA single-centre study.[1] Shown here [2, 3].\nTechnique[7]' }

  it('draws the document without citations, References numbered', async () => {
    const res = await libraryItemPdf(appWith(vi.fn(async () => ({ sections: cited }))), citedRow)
    if (!res.ok) throw new Error('expected a PDF')
    const text = await textOf(res.body)
    expect(text).toContain('A single-centre study.')
    expect(text).toContain('Technique')
    for (const n of [1, 2, 3, 4, 7]) expect(text).not.toContain(`[${n}`)
    expect(text).toContain('[8] Doe A. BMJ 2019.')
  })

  it('also when it is drawn from the flattened text (source version gone)', async () => {
    const res = await libraryItemPdf(appWith(vi.fn(async () => null)), citedRow)
    if (!res.ok) throw new Error('expected a PDF')
    const text = await textOf(res.body)
    expect(text).toContain('A single-centre study.')
    expect(text).not.toContain('[1]')
  })

  it('leaves an uploaded document as it was uploaded', async () => {
    const res = await libraryItemPdf(appWith(vi.fn()), { ...citedRow, tags: ['type:document', 'origin:upload'] })
    if (!res.ok) throw new Error('expected a PDF')
    expect(await textOf(res.body)).toContain('[1]')
  })
})
