import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { readDocxFonts } from './docx-template.js'
import { cleanFontName, detectedFromWord, readPdfFonts, specWithDetectedFonts } from './template-fonts.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const M11_DOCX = path.resolve(here, '../../../..', 'docs', 'Clinical_Study_Protocol_ICH_M11_Working_Template.docx')

describe('cleanFontName — font names as PDFs store them', () => {
  it.each([
    ['ABCDEF+TimesNewRomanPSMT', 'Times New Roman'],
    ['TimesNewRomanPS-BoldMT', 'Times New Roman'],
    ['Times-Roman', 'Times New Roman'],
    ['ArialMT', 'Arial'],
    ['QWERTY+Arial-BoldItalicMT', 'Arial'],
    ['Calibri,Bold', 'Calibri'],
    ['Helvetica-Bold', 'Helvetica'],
    ['SegoeUI', 'Segoe UI'],
    ['AptosDisplay', 'Aptos Display'],
    ['BookAntiqua-Bold', 'Book Antiqua'],
    ['SomeHouseFont', 'Some House Font'],
  ])('%s → %s', (raw, want) => expect(cleanFontName(raw)).toBe(want))

  it('leaves out symbol fonts and names that are not usable', () => {
    expect(cleanFontName('Symbol')).toBeNull()
    expect(cleanFontName('ABCDEF+Wingdings-Regular')).toBeNull()
    expect(cleanFontName('ZapfDingbats')).toBeNull()
    expect(cleanFontName('')).toBeNull()
    expect(cleanFontName('MS<script>')).toBeNull()
  })
})

describe('specWithDetectedFonts', () => {
  it('a Word file fills both fonts when neither is set, and records where they came from', () => {
    expect(specWithDetectedFonts(null, { body: 'Aptos', heading: 'Aptos Display' }, 'word')).toEqual({
      format: { detectedFonts: { body: 'Aptos', heading: 'Aptos Display', source: 'word' }, fonts: { body: 'Aptos', heading: 'Aptos Display' } },
    })
  })

  it('never changes a font the admin set (only records the file\'s, to suggest it)', () => {
    const spec = { page: { size: 'Letter' }, format: { fonts: { body: 'Times New Roman' }, styles: { x: 1 } } }
    expect(specWithDetectedFonts(spec, { body: 'Aptos' }, 'word')).toEqual({
      page: { size: 'Letter' },
      format: { fonts: { body: 'Times New Roman' }, styles: { x: 1 }, detectedFonts: { body: 'Aptos', source: 'word' } },
    })
  })

  it('a PDF is only recorded as a suggestion, never filled in', () => {
    expect(specWithDetectedFonts(null, { body: 'Arial' }, 'pdf')).toEqual({ format: { detectedFonts: { body: 'Arial', source: 'pdf' } } })
  })

  it('a file with no readable fonts removes an older file\'s, and changes nothing when there was none', () => {
    expect(specWithDetectedFonts({ format: { fonts: { body: 'Arial' }, detectedFonts: { body: 'Arial', source: 'pdf' } } }, {}, 'pdf'))
      .toEqual({ format: { fonts: { body: 'Arial' } } })
    expect(specWithDetectedFonts(null, {}, 'pdf')).toBeNull()
    expect(specWithDetectedFonts({ format: { detectedFonts: { body: 'Arial', source: 'pdf' } } }, { body: 'Arial' }, 'pdf')).toBeNull()
  })

  it('a Word heading font equal to the body font is left out (the heading then follows the body)', () => {
    expect(detectedFromWord('Calibri', 'Calibri')).toEqual({ body: 'Calibri' })
    expect(detectedFromWord('Calibri', 'Calibri Light')).toEqual({ body: 'Calibri', heading: 'Calibri Light' })
    expect(detectedFromWord('MS ゴシック', undefined)).toEqual({})
  })
})

describe('readPdfFonts', () => {
  it('finds the font of most of the text and the font of the largest text', async () => {
    const doc = await PDFDocument.create()
    const body = await doc.embedFont(StandardFonts.TimesRoman)
    const head = await doc.embedFont(StandardFonts.HelveticaBold)
    const page = doc.addPage()
    page.drawText('1. Introduction', { x: 50, y: 750, size: 18, font: head })
    for (let i = 0; i < 20; i++) page.drawText('The study drug is given once a day with food.', { x: 50, y: 700 - i * 14, size: 11, font: body })
    expect(await readPdfFonts(await doc.save())).toEqual({ body: 'Times New Roman', heading: 'Helvetica' })
  })

  it('a PDF with no text gives nothing', async () => {
    const doc = await PDFDocument.create()
    doc.addPage()
    expect(await readPdfFonts(await doc.save())).toEqual({})
  })
})

describe('readDocxFonts — the ICH M11 Protocol template', () => {
  it('reads the Normal and Heading 1 fonts (theme fonts resolved)', async () => {
    const f = await readDocxFonts(fs.readFileSync(M11_DOCX))
    expect(f.body).toBe('Aptos')
    expect(typeof f.heading).toBe('string')
  })

  it('a file that is not a Word file gives nothing', async () => {
    expect(await readDocxFonts(Buffer.from('not a zip'))).toEqual({})
  })
})
