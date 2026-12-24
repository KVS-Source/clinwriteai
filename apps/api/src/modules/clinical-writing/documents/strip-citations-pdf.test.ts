// The exported final document, read back out of real PDF bytes: no bracketed citations in the text (also in a table
// cell, and also in a Master Library copy, which is the same document), while the References entries keep their numbers.

import { describe, expect, it } from 'vitest'
import { extractTextFromBlob } from './extract-text.js'
import { renderFinalDocumentPdf, renderLibraryDocumentPdf, type FinalPdfInput } from './final-pdf-renderer.js'

const textOf = async (pdf: Buffer) => (await extractTextFromBlob(pdf, 'application/pdf', { maxChars: 2_000_000 })).text

const input = (layout: 'final' | 'library'): FinalPdfInput => ({
  exportId: 'export-1',
  generatedAt: new Date('2026-12-23T09:00:00Z'),
  generatedBy: 'Test',
  mode: 'draft',
  layout,
  document: { id: 'DOC-1', title: 'Cited protocol', version: 'v1.0', statusLabel: 'draft', signedAt: null },
  project: null,
  sections: [
    { number: '1', title: 'Introduction', contentHtml: '<p>A single-centre study.[1] Shown here [2, 3] and [4–6].</p><table><tr><td>Technique[7]</td></tr></table>' },
    { number: '2', title: 'Reference List', contentHtml: '<p>[8] Doe A. BMJ 2019.</p>' },
  ],
})

describe.each(['final', 'library'] as const)('the %s PDF', layout => {
  it('has no bracketed citations in the text, and keeps the References numbering', async () => {
    const i = input(layout)
    const pdf = layout === 'library'
      ? (await renderLibraryDocumentPdf({ title: i.document.title, sections: i.sections })).pdf   // what the library View draws
      : (await renderFinalDocumentPdf(i)).pdf
    const text = await textOf(pdf)
    expect(text).toContain('A single-centre study.')
    expect(text).toContain('Technique')
    for (const n of [1, 2, 3, 4, 7]) expect(text).not.toContain(`[${n}`)
    expect(text).toContain('[8] Doe A. BMJ 2019.')
  })
})
