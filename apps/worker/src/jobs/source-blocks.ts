// Turns source PDFs into Claude content blocks, however many pages they have.
//
// Claude takes at most 600 PDF pages per request (100 on 200k-context models), and each PDF page costs several times
// its text. Plain-text documents have no page limit, so once the attached PDFs go past PDF_PAGES_AS_IS the longest ones
// are sent as text, every page included. Their pages without any text (figures, scans) are still sent as PDF pages.
// Word and plain-text sources arrive as text already and are always sent as text.
//
// An example source (source-files.ts) is titled as one, so the model sees what it may be used for on the file itself.
//
// An engine that can't read PDFs (an added engine: Mistral, DeepSeek, a self-hosted model …; pdfInput: false) gets
// every PDF as its text, page by page. A page without text (a scan, a figure) is named as such, since that engine
// can't see it.

export const PDF_PAGES_AS_IS = 100
const MAX_PDF_PAGES = 600
const MIN_PAGE_CHARS = 20
// Rough sizes, only for telling the writer up front that the sources can't fit the model at all.
const CHARS_PER_TOKEN = 3.5
const TOKENS_PER_PDF_PAGE = 2500
const RESERVED_TOKENS = 40_000

import { exampleTitle } from './source-files.js'
import { blankPageIndexes } from './blank-pages.js'

export interface SourcePdf {
  title: string
  bytes: Buffer
  /** Set for Word / plain-text sources: sent as this text, never as a PDF. */
  text?: string
  /** A sample or another study's document: structure and wording only. */
  example?: boolean
}

export type CacheTtl = '5m' | '1h'

export type SourceBlock = {
  type:   'document'
  title:  string
  source:
    | { type: 'base64'; media_type: 'application/pdf'; data: string }
    | { type: 'text'; media_type: 'text/plain'; data: string }
  // Anthropic's cache_control takes an optional ttl. '5m' is the default
  // and cheapest to write; '1h' costs ~1.6× the 5m write rate but is
  // worth it when the same prefix will be hit many times per hour
  // (e.g. a drafter + validator chain over a long document).
  cache_control?: { type: 'ephemeral'; ttl?: CacheTtl }
}

export interface SourceBlocks {
  blocks:    SourceBlock[]
  /** Long sources: the blocks end in a cache breakpoint, so whatever precedes them must not vary between calls. */
  cached:    boolean
  asText:    Array<{ title: string; pages: number; pdfPages: number }>
  pages:     number
}

/** The sources can't be sent to this model in any form; the message says why. */
export class SourcesTooLongError extends Error {}

const contextTokens = (model: string) => (/haiku-4|sonnet-4-[05]|opus-4-[015]|claude-3/.test(model) ? 200_000 : 1_000_000)
const maxPdfPages = (model: string) => (contextTokens(model) < 1_000_000 ? 100 : MAX_PDF_PAGES)

export async function pageTexts(bytes: Buffer): Promise<string[]> {
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data: new Uint8Array(bytes) })
  try {
    return (await parser.getText({ pageJoiner: '' })).pages.map(p => p.text.trim())
  } finally {
    await parser.destroy()
  }
}

export async function onlyPages(bytes: Buffer, indexes: number[]): Promise<Buffer> {
  const { PDFDocument } = await import('pdf-lib')
  const from = await PDFDocument.load(bytes)
  const out = await PDFDocument.create()
  for (const page of await out.copyPages(from, indexes)) out.addPage(page)
  return Buffer.from(await out.save())
}

const pdfBlock = (title: string, bytes: Buffer): SourceBlock => ({
  type: 'document', title, source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') },
})

export interface BuildSourceBlocksOptions {
  /** Cache TTL applied to the final attachment block when caching kicks in.
   *  Default '5m'. Set '1h' for callers that know the same prefix will be
   *  hit many times in an hour (drafter → validator chain, batched passes). */
  cacheTtl?: CacheTtl
  /** false: the engine reads text only — every PDF goes as its text. Default true. */
  pdfInput?: boolean
  /** The engine's context window, when the model name alone doesn't say (GPT, Gemini, added engines). */
  contextTokens?: number
}

const UNREADABLE_PAGE = '(no text on this page: a scan or a figure, which the AI engine in use cannot read)'
const UNREADABLE_FILE = '(This PDF has no readable text, for example a scanned document. The AI engine in use reads text only, so it could not use this file.)'

export async function buildSourceBlocks(sources: SourcePdf[], model: string, opts: BuildSourceBlocksOptions = {}): Promise<SourceBlocks> {
  // A file whose pages can't be read here is sent as it is; Claude may still read it.
  const texts: Array<string[] | null> = []
  for (const s of sources) texts.push(s.text !== undefined ? null : await pageTexts(s.bytes).catch(() => null))
  const titleOf = (s: SourcePdf) => (s.example ? exampleTitle(s.title) : s.title)

  const total = texts.reduce((n, t) => n + (t?.length ?? 0), 0)
  const pdfOk = opts.pdfInput !== false
  const context = opts.contextTokens ?? contextTokens(model)
  const convert = new Set<number>()
  let left = total
  for (const [i, t] of [...texts.entries()].sort((a, b) => (b[1]?.length ?? 0) - (a[1]?.length ?? 0))) {
    if (pdfOk && left <= PDF_PAGES_AS_IS) break
    if (!t || t.every(p => p.length < MIN_PAGE_CHARS)) continue
    convert.add(i)
    left -= t.length
  }

  const blocks: SourceBlock[] = []
  const asText: SourceBlocks['asText'] = []
  let pdfPages = 0
  let chars = 0
  let textSources = 0
  for (const [i, s] of sources.entries()) {
    const t = texts[i]
    if (s.text !== undefined) {
      blocks.push({ type: 'document', title: titleOf(s), source: { type: 'text', media_type: 'text/plain', data: s.text } })
      chars += s.text.length
      textSources++
      continue
    }
    if (!t || !convert.has(i)) {
      if (!pdfOk) {
        // Nothing this engine can read: say so on the file, rather than drop it silently.
        blocks.push({ type: 'document', title: titleOf(s), source: { type: 'text', media_type: 'text/plain', data: UNREADABLE_FILE } })
        asText.push({ title: s.title, pages: t?.length ?? 0, pdfPages: 0 })
        continue
      }
      blocks.push(pdfBlock(titleOf(s), s.bytes))
      pdfPages += t?.length ?? 0
      continue
    }
    // Blank pages (nothing drawn on them) are skipped; only figures and scans go on as PDF pages.
    const blank = new Set(await blankPageIndexes(s.bytes, t, MIN_PAGE_CHARS))
    const noText = t.flatMap((p, n) => (p.length < MIN_PAGE_CHARS && !blank.has(n) ? [n] : []))
    // A protected file can't be split; its text is still sent, with the missing pages named.
    const rest = pdfOk && noText.length ? await onlyPages(s.bytes, noText).catch(() => null) : null
    const missing = rest ? '(attached separately as a PDF page)' : pdfOk ? '(no text on this page)' : UNREADABLE_PAGE
    const data = t.map((p, n) => `[Page ${n + 1}]\n${blank.has(n) ? '(blank page)' : p.length < MIN_PAGE_CHARS ? missing : p}`).join('\n\n')
    blocks.push({ type: 'document', title: titleOf(s), source: { type: 'text', media_type: 'text/plain', data } })
    chars += data.length
    if (rest) {
      blocks.push(pdfBlock(`${titleOf(s)} (its pages ${noText.map(n => n + 1).join(', ')})`.slice(0, 480), rest))
      pdfPages += noText.length
    }
    asText.push({ title: s.title, pages: t.length, pdfPages: rest ? noText.length : 0 })
  }

  if (pdfOk && pdfPages > maxPdfPages(model)) {
    throw new SourcesTooLongError(`${pdfPages} scanned pages have no readable text, and the AI accepts at most ${maxPdfPages(model)} of those at once. Attach searchable (text) PDFs instead.`)
  }
  const tokens = Math.round(chars / CHARS_PER_TOKEN + pdfPages * TOKENS_PER_PDF_PAGE)
  if ((asText.length > 0 || textSources > 0) && tokens > context - RESERVED_TOKENS) {
    throw new SourcesTooLongError(`The sources are about ${tokens.toLocaleString('en-US')} tokens (${total} pages), more than ${model} can read at once (${context.toLocaleString('en-US')}).`)
  }

  // Worth caching once there is a lot to resend for every section.
  const cached = asText.length > 0 || chars > 50_000
  if (cached) {
    const cacheControl: { type: 'ephemeral'; ttl?: CacheTtl } = { type: 'ephemeral' }
    // Only emit the ttl field when the caller asked for a non-default
    // value — Anthropic accepts the omitted form as '5m' and some
    // snapshot-style tests check the control shape by equality.
    if (opts.cacheTtl && opts.cacheTtl !== '5m') cacheControl.ttl = opts.cacheTtl
    blocks[blocks.length - 1]!.cache_control = cacheControl
  }
  return { blocks, cached, asText, pages: total }
}

/** A PDF document block with an optional cache_control marker — the exact
 *  shape the Anthropic SDK accepts on messages.create. Emitted by
 *  buildCachedPdfBlocks for the simpler drafters (Modules B/C/D/E) that
 *  don't need the long-document text-conversion logic of buildSourceBlocks. */
export interface CachedPdfBlock {
  type:   'document'
  source: { type: 'base64'; media_type: 'application/pdf'; data: string }
  title:  string
  cache_control?: { type: 'ephemeral'; ttl?: CacheTtl }
}

/** Build PDF content blocks for Anthropic's messages API with a cache
 *  marker on the final block. Used by Modules B/C/D/E drafters + validators
 *  so the attached-sources prefix cache-writes on the drafter's first call
 *  and cache-reads on every subsequent section + the validator pass. The
 *  Module A drafter uses buildSourceBlocks instead (which does text
 *  conversion for long documents + sets the same marker on its own last
 *  block). Cost-optimisation Commit E. */
export function buildCachedPdfBlocks(
  sourcePdfs: ReadonlyArray<{ title: string; bytes: Buffer }>,
  opts: { cacheTtl?: CacheTtl } = {},
): CachedPdfBlock[] {
  const blocks: CachedPdfBlock[] = sourcePdfs.map(p => ({
    type:   'document',
    source: { type: 'base64', media_type: 'application/pdf', data: p.bytes.toString('base64') },
    title:  p.title,
  }))
  if (blocks.length > 0) {
    const cacheControl: { type: 'ephemeral'; ttl?: CacheTtl } = { type: 'ephemeral' }
    if (opts.cacheTtl && opts.cacheTtl !== '5m') cacheControl.ttl = opts.cacheTtl
    blocks[blocks.length - 1]!.cache_control = cacheControl
  }
  return blocks
}

/** All input tokens of a call, and how many of them came from the cache (Claude's input_tokens leaves both cache counts out). */
export function inputUsage(usage: { input_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } | undefined): { inputTokens: number; cachedTokens: number } {
  const cachedTokens = usage?.cache_read_input_tokens ?? 0
  return { inputTokens: (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + cachedTokens, cachedTokens }
}
