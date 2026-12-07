import { describe, it, expect } from 'vitest'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { blankPageIndexes } from './blank-pages.js'

// 1x1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

async function build(): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage()                                                                  // 0 empty
  doc.addPage().drawText('3', { x: 300, y: 20, font })                           // 1 page number only
  doc.addPage().drawText('A real page of text that is long enough.', { x: 50, y: 700, font }) // 2 text
  doc.addPage().drawRectangle({ x: 50, y: 50, width: 200, height: 100, color: rgb(0, 0, 0) }) // 3 drawn shape
  doc.addPage().drawLine({ start: { x: 0, y: 0 }, end: { x: 300, y: 300 } })      // 4 line (chart)
  const p = doc.addPage(); p.drawImage(await doc.embedPng(PNG), { x: 10, y: 10, width: 100, height: 100 }) // 5 image
  return Buffer.from(await doc.save())
}

describe('blankPageIndexes', () => {
  it('skips empty pages and pages with only a page number; keeps figures, lines, images and text pages', async () => {
    const bytes = await build()
    const texts = ['', '3', 'A real page of text that is long enough.', '', '', '']
    expect(await blankPageIndexes(bytes, texts)).toEqual([0, 1])
  })

  it('returns nothing when the file cannot be read', async () => {
    expect(await blankPageIndexes(Buffer.from('not a pdf'), [''])).toEqual([])
  })
})
