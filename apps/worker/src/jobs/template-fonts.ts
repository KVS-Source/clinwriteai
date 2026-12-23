// The fonts an uploaded template file uses, kept on the template so the Template Library can fill in or suggest its
// Body font / Heading font (spec.format.fonts, shown on the document screens only — never sent to the AI).
//
//   Word: the Normal style's font (body) and the Heading 1 style's font (heading), exactly as Word resolves them.
//   PDF:  the font of most of the text (body) and the font of the largest text (heading). PDFs store names like
//         "ABCDEF+TimesNewRomanPSMT" and may be scanned, so this is only ever offered as a suggestion.
//
// spec.format.detectedFonts = { body?, heading?, source: 'word' | 'pdf' } records what the last uploaded file used.
// For a Word file, spec.format.fonts is filled from it when the admin has not set either font; a font the admin set
// is never changed here.

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, decodePDFRawStream } from 'pdf-lib'

export interface DetectedFonts { body?: string; heading?: string }
export type FontSource = 'word' | 'pdf'

/** The same rule the API and the Template Library use for a font name. */
const FONT_NAME = /^[A-Za-z0-9 ._-]{1,64}$/

// Written the way people know them, so "TimesNewRomanPSMT" becomes "Times New Roman" rather than a guess at spacing.
const KNOWN_FONTS = [
  'Times New Roman', 'Arial', 'Arial Narrow', 'Calibri', 'Calibri Light', 'Cambria', 'Aptos', 'Aptos Display', 'Georgia',
  'Garamond', 'Book Antiqua', 'Palatino Linotype', 'Helvetica', 'Segoe UI', 'Verdana', 'Tahoma', 'Courier New',
  'Century Gothic', 'Trebuchet MS', 'Lucida Sans', 'Liberation Sans', 'Liberation Serif', 'DejaVu Sans', 'DejaVu Serif',
  'Open Sans', 'Roboto', 'Lato', 'Noto Sans', 'Noto Serif', 'Source Sans Pro', 'Franklin Gothic', 'Gill Sans',
]
const KNOWN = new Map(KNOWN_FONTS.map(f => [f.replace(/\s+/g, '').toLowerCase(), f]))
KNOWN.set('times', 'Times New Roman')          // the PDF base font "Times-Roman"
KNOWN.set('timesroman', 'Times New Roman')
KNOWN.set('arialunicode', 'Arial')

const SYMBOL_FONT = /symbol|dingbat|wingding|webding|marlett|math|emoji|icon/i

/** A font name as stored in a file, cleaned to the family people pick: "ABCDEF+Arial-BoldMT" → "Arial". Null when it
 *  is a symbol font or not a usable name. */
export function cleanFontName(raw: string | null | undefined): string | null {
  if (!raw) return null
  let s = raw.trim().replace(/^\//, '').replace(/^[A-Z]{6}\+/, '')
  if (SYMBOL_FONT.test(s)) return null
  s = s.split(/[,-]/)[0]!.replace(/#20/g, ' ').trim()                // style suffixes: "-Bold", ",Italic"
  s = s.replace(/(PSMT|PS|MT)$/, '')
  const key = (x: string) => x.replace(/\s+/g, '').toLowerCase()
  if (KNOWN.has(key(s))) return KNOWN.get(key(s))!
  const bare = s.replace(/(Bold|Italic|Oblique|Regular|Roman|Medium|Semibold|SemiBold|Black|Book)+$/, '')
  if (bare && KNOWN.has(key(bare))) return KNOWN.get(key(bare))!
  const spaced = (bare || s).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim()
  return spaced.length >= 2 && FONT_NAME.test(spaced) ? spaced : null
}

/** Body and heading fonts read from a Word file's resolved styles (a plain name each, or left out). */
export function detectedFromWord(body: string | undefined, heading: string | undefined): DetectedFonts {
  const ok = (f: string | undefined) => (f && FONT_NAME.test(f.trim()) && !SYMBOL_FONT.test(f) ? f.trim() : undefined)
  const b = ok(body), h = ok(heading)
  return { ...(b ? { body: b } : {}), ...(h && h !== b ? { heading: h } : {}) }
}

/** Reads which fonts a PDF's text is set in. Looks at the first pages only; text inside embedded forms is not read. */
export async function readPdfFonts(bytes: Uint8Array, maxPages = 30): Promise<DetectedFonts> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
  const chars = new Map<string, number>()                 // font → characters
  const bySize = new Map<string, number>()                // "font|size" → characters
  for (const page of doc.getPages().slice(0, maxPages)) {
    const node = page.node
    const res = (node.Resources() ?? node.getInheritableAttribute(PDFName.of('Resources'))) as PDFDict | undefined
    const resDict = res instanceof PDFDict ? res : (res ? doc.context.lookup(res, PDFDict) : undefined)
    const fontDict = resDict?.lookupMaybe(PDFName.of('Font'), PDFDict)
    const names = new Map<string, string | null>()
    for (const [k, v] of fontDict?.entries() ?? []) {
      const f = doc.context.lookupMaybe(v, PDFDict)
      const base = f?.lookupMaybe(PDFName.of('BaseFont'), PDFName)
      names.set(k.decodeText(), cleanFontName(base?.decodeText()))
    }
    if (names.size === 0) continue
    for (const text of contentStreams(doc, node.Contents())) countText(text, names, chars, bySize)
  }
  if (chars.size === 0) return {}
  const body = [...chars.entries()].sort((a, b) => b[1] - a[1])[0]![0]
  // The body's usual size, then the largest size that is clearly bigger and holds a real heading's worth of text.
  const sizes = [...bySize.entries()].map(([k, n]) => ({ font: k.split('|')[0]!, size: Number(k.split('|')[1]), n }))
  const bodySize = sizes.filter(s => s.font === body).sort((a, b) => b.n - a.n)[0]?.size ?? 0
  const heading = sizes.filter(s => s.size > bodySize * 1.15 && s.n >= 8).sort((a, b) => b.size - a.size)[0]?.font
  return { body, ...(heading && heading !== body ? { heading } : {}) }
}

function contentStreams(doc: PDFDocument, contents: unknown): string[] {
  const out: string[] = []
  const add = (x: unknown) => {
    const s = x instanceof PDFRef ? doc.context.lookup(x) : x
    if (s instanceof PDFRawStream) {
      try { out.push(Buffer.from(decodePDFRawStream(s).decode()).toString('latin1')) } catch { /* unreadable stream */ }
    } else if (s instanceof PDFArray) for (let i = 0; i < s.size(); i++) add(s.get(i))
  }
  add(contents)
  return out
}

// Font changes (Tf), text matrices (Tm, whose scale sets the shown size) and the text shown (Tj / TJ).
const OPS = /\/([^\s/[\]()<>{}%]+)\s+(-?[\d.]+)\s+Tf|(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+-?[\d.]+\s+-?[\d.]+\s+Tm|\bBT\b|\((?:\\.|[^\\)])*\)\s*Tj|<[0-9A-Fa-f\s]*>\s*Tj|\[(?:\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]*>|[^\]()<>])*\]\s*TJ/g

function countText(text: string, names: Map<string, string | null>, chars: Map<string, number>, bySize: Map<string, number>) {
  let font: string | null = null, tf = 0, scale = 1
  for (const m of text.matchAll(OPS)) {
    const op = m[0]
    if (m[1] !== undefined) { font = names.get(m[1]) ?? null; tf = Math.abs(Number(m[2])); continue }
    if (m[3] !== undefined) { scale = Math.hypot(Number(m[5]), Number(m[6])) || 1; continue }
    if (op === 'BT') { scale = 1; continue }
    if (!font) continue
    const n = shownChars(op)
    if (n === 0) continue
    chars.set(font, (chars.get(font) ?? 0) + n)
    const key = `${font}|${Math.round(tf * scale * 2) / 2}`
    bySize.set(key, (bySize.get(key) ?? 0) + n)
  }
}

function shownChars(op: string): number {
  let n = 0
  for (const s of op.matchAll(/\(((?:\\.|[^\\)])*)\)|<([0-9A-Fa-f\s]*)>/g)) {
    if (s[1] !== undefined) n += s[1].replace(/\\(\d{1,3}|.)/g, 'x').replace(/\s/g, '').length
    else n += Math.floor((s[2] ?? '').replace(/\s/g, '').length / 2)
  }
  return n
}

/**
 * The template's spec after a file was read: detectedFonts replaced by what this file uses (removed when nothing was
 * found, so an older file's fonts are not offered), and for a Word file the fonts filled in when neither is set.
 * Returns null when nothing changes.
 */
export function specWithDetectedFonts(spec: unknown, found: DetectedFonts, source: FontSource): Record<string, unknown> | null {
  const base = spec && typeof spec === 'object' && !Array.isArray(spec) ? spec as Record<string, unknown> : {}
  const format = (base.format && typeof base.format === 'object' && !Array.isArray(base.format) ? base.format : {}) as Record<string, unknown>
  const nextFormat: Record<string, unknown> = { ...format }
  const any = !!(found.body || found.heading)
  if (any) nextFormat.detectedFonts = { ...found, source }
  else delete nextFormat.detectedFonts

  const fonts = (format.fonts && typeof format.fonts === 'object' ? format.fonts : {}) as Record<string, unknown>
  const unset = (v: unknown) => typeof v !== 'string' || v.trim() === ''
  if (source === 'word' && found.body && unset(fonts.body) && unset(fonts.heading)) {
    nextFormat.fonts = { body: found.body, ...(found.heading ? { heading: found.heading } : {}) }
  }

  if (JSON.stringify(nextFormat) === JSON.stringify(format)) return null
  const next: Record<string, unknown> = { ...base }
  if (Object.keys(nextFormat).length > 0) next.format = nextFormat
  else delete next.format
  return next
}
