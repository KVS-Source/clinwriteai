// The source material an author's AI request on one section gets.
//
// Which files: the ones the author attached, and only those unless they also ask for the cited ones. Nothing attached:
// the files this section cites, from its "[4]" citations (the References list says which file is 4) and from links the
// author made. A section that cites nothing gets no file, and the AI is told so.
//
// Which part of each file: everything while it fits the budget, else the passages that match the request best, from
// anywhere in the files, with their page or heading. (It used to be the start of every file, an equal share each.)
//
// What was sent is returned, so the author sees it and the AI call's record keeps it.

import type { PrismaClient } from '@prisma/client'
import { citedNumbers, numberedSources, referenceEntries } from './ai-citations.js'
import { storedText, typeOf, words, type BlobLike } from './ai-tbd-autofill.js'
import { chunkPdfToFit } from './chunk-pdf.js'
import { extractTextFromBlob } from './extract-text.js'
import { linkReferences } from './reference-links.js'
import { shrinkImage } from './shrink-image.js'

/** Text of all files together, and the size of one passage. */
export const SOURCE_LIMITS = { totalChars: 60_000, passageChars: 1_200, images: 5, imageBytes: 5 * 1024 * 1024, scannedPdfs: 3, pdfBytes: 25 * 1024 * 1024, pdfPages: 100 } as const

export interface SourceUsed {
  uploadId: string
  title:    string
  /** text: read as text. pdf / image: the AI looks at the file itself. unread: it could not be used; `note` says why. */
  how:      'text' | 'pdf' | 'image' | 'unread'
  chars:      number
  totalChars: number
  /** Where the passages are, when only part of the file was sent: "Page 3", "2.1 Screening procedure". */
  places:   string[]
  note:     string | null
}

type Attachment = { mediaType: string; data: Buffer; label?: string }
export interface SectionSources {
  /** The block for the prompt; '' when there is nothing to say. */
  context:       string
  images:        Attachment[]
  documents:     Attachment[]
  used:          SourceUsed[]
  /** "[4]" for each file sent that is entry 4 of the References list: the AI may cite these. */
  citations:     string[]
}

interface Section { sectionId: string; sectionNumber: string; sectionTitle: string }
type Log = { warn: (o: object, m: string) => void }

// ------------------------------------------------------------------------------------------------ which files

/** The files a section cites: its numbered citations, and links the author made (not the removed ones). */
export async function citedSourceIds(prisma: PrismaClient, args: { documentId: string; versionId: string | null; section: Section; html: string }, log?: Log) {
  const manual: string[] = []
  try {
    const refs = await prisma.sourceReference.findMany({ where: { documentId: args.documentId, sectionId: args.section.sectionId }, select: { id: true, uploadId: true } })
    const removed = new Set(refs.length === 0 ? [] : (await prisma.sourceReferenceRemoval.findMany({
      where: { documentId: args.documentId, referenceId: { in: refs.map(r => r.id) } }, select: { referenceId: true },
    })).map(r => r.referenceId))
    manual.push(...refs.filter(r => !removed.has(r.id)).map(r => r.uploadId))
  } catch (err) {
    log?.warn({ err, documentId: args.documentId }, 'section sources: linked references could not be read')
  }
  const numbers = new Map<number, string>()
  const cited: string[] = []
  try {
    const links = (await prisma.documentSource.findMany({ where: { documentId: args.documentId }, select: { uploadId: true, role: true } })).filter(l => l.role !== 'example')
    const entries = links.length && args.versionId
      ? referenceEntries(await prisma.sectionContent.findMany({
          where: { documentVersionId: args.versionId, OR: ['reference', 'bibliograph', 'literature cited', 'works cited'].map(w => ({ sectionTitle: { contains: w, mode: 'insensitive' as const } })) }, select: { sectionTitle: true, contentHtml: true },
        }))
      : []
    if (entries.length) {
      const uploads = await prisma.documentUpload.findMany({
        where: { id: { in: links.map(l => l.uploadId) } }, select: { id: true, title: true, fileName: true, contentType: true, parsedContent: true, extractedText: true },
      })
      for (const [n, id] of numberedSources(entries, uploads.map(u => ({ uploadId: u.id, names: [u.title, u.fileName] })))) numbers.set(n, id)
      const inText = citedNumbers(args.html)
      // A published work has no file of its own: the source whose reference list it was taken from stands in for it.
      const works = inText.filter(n => !numbers.has(n) && entries[n - 1]).map(n => entries[n - 1]!)
      const found = works.length ? linkReferences(works, uploads.map(u => ({ uploadId: u.id, contentType: u.contentType, parsedContent: u.parsedContent, extractedText: u.extractedText }))) : []
      cited.push(...inText.flatMap(n => numbers.get(n) ?? []), ...found.map(f => f.uploadId))
    }
  } catch (err) {
    log?.warn({ err, documentId: args.documentId }, 'section sources: numbered citations could not be read')
  }
  return { ids: [...new Set([...manual, ...cited])], numbers }
}

/** Attached files win; the cited ones are used when nothing is attached, or when the author asks for both. */
export const filesToSend = (attached: string[], cited: string[], includeCited: boolean) =>
  attached.length === 0 ? cited : [...new Set([...attached, ...(includeCited ? cited : [])])]

// --------------------------------------------------------------------------------------------- which passages

interface Passage { file: number; at: number; place: string; text: string; words: string[] }

/** "2.1 Screening procedure" on a line of its own. */
const headingOf = (line: string) => (line.length <= 120 && /^\d{1,2}(?:\.\d{1,2}){0,4}\.?\s+\p{L}/u.test(line) && !/[.;:,]$/.test(line) ? line : null)

/** A file's text cut at line ends (a long line at sentence ends) into passages of about passageChars. */
export function passagesOf(file: number, pages: Array<{ page: number | null; text: string }>): Passage[] {
  const out: Passage[] = []
  let heading = ''
  for (const { page, text } of pages) {
    let current = '', place = ''
    const push = () => { if (current.trim()) out.push({ file, at: out.length, place, text: current.trim(), words: words(`${place} ${current}`) }); current = '' }
    for (const piece of text.split(/\n+|(?<=[.;!?])\s+(?=\S)/)) {
      const own = headingOf(piece.trim())
      if (own) { push(); heading = own }
      for (let i = 0; i < piece.length; i += SOURCE_LIMITS.passageChars) {
        const part = piece.slice(i, i + SOURCE_LIMITS.passageChars)
        if (current.length + part.length > SOURCE_LIMITS.passageChars) push()
        if (!current) place = page !== null ? `Page ${page}` : heading
        current += `${part}\n`
      }
    }
    push()
  }
  return out
}

/** The best passages within the budget (BM25). `ask` is the author's request; `about` (the section) counts for less. */
export function bestPassages(passages: Passage[], ask: string, about: string, budget: number): Passage[] {
  const weights = new Map<string, number>()
  for (const w of words(about)) weights.set(w, 0.25)
  for (const w of words(ask)) weights.set(w, 1)
  const df = new Map<string, number>()
  const counts = passages.map(p => {
    const c = new Map<string, number>()
    for (const w of p.words) if (weights.has(w)) c.set(w, (c.get(w) ?? 0) + 1)
    for (const w of c.keys()) df.set(w, (df.get(w) ?? 0) + 1)
    return c
  })
  const avg = passages.reduce((n, p) => n + p.words.length, 0) / (passages.length || 1) || 1
  const ranked = passages.map((p, i) => {
    let score = 0
    for (const [w, tf] of counts[i]!) {
      const idf = Math.log(1 + (passages.length - df.get(w)! + 0.5) / (df.get(w)! + 0.5))
      score += weights.get(w)! * idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * p.words.length / avg))
    }
    return { p, score }
  }).filter(x => x.score > 0).sort((a, b) => b.score - a.score || a.p.file - b.p.file || a.p.at - b.p.at)
  const out: Passage[] = []
  let used = 0
  for (const { p } of ranked) {
    if (used + p.text.length > budget) continue
    used += p.text.length
    out.push(p)
  }
  return out.sort((a, b) => a.file - b.file || a.at - b.at)
}

const GAP = '[…]'
const MAX_PLACES = 8

// ------------------------------------------------------------------------------------------------- the prompt

type Upload = { id: string; title: string | null; fileName: string; blobKey: string; contentType: string; parsedContent: unknown; extractedText: string | null }

/** The file's text by page (PDF) or as one piece, from its stored parse when there is one. */
async function readPages(u: Upload, blob: BlobLike): Promise<{ pages: Array<{ page: number | null; text: string }>; reason: string; body: Buffer | null }> {
  const type = typeOf(u.fileName, u.contentType)
  const stored = storedText(type, u.parsedContent, u.extractedText)
  if (stored) {
    const parsed = (u.parsedContent as { parseError?: string | null; pages?: Array<{ pageNumber?: number; text?: string }> } | null)
    return type === 'application/pdf' && !parsed?.parseError && parsed?.pages?.length
      ? { pages: parsed.pages.map((p, i) => ({ page: p.pageNumber ?? i + 1, text: p.text ?? '' })), reason: '', body: null }
      : { pages: [{ page: null, text: stored }], reason: '', body: null }
  }
  try {
    const got = await blob.get('documents', u.blobKey)
    const body = got.body instanceof Buffer ? got.body : Buffer.from(got.body)
    const r = await extractTextFromBlob(body, type, { maxChars: Number.MAX_SAFE_INTEGER })
    return { pages: r.ok ? [{ page: null, text: r.text }] : [], reason: r.ok ? '' : r.reason, body }
  } catch (err) {
    return { pages: [], reason: `the file could not be read: ${err instanceof Error ? err.message : String(err)}`, body: null }
  }
}

/** The first draft's rule for example sources (worker source-files.ts; section-sources.test.ts keeps them equal). */
export const EXAMPLE_SOURCES_RULE = [
  'EVIDENCE AND EXAMPLE SOURCES',
  '- Sources marked EXAMPLE are samples, templates or documents of OTHER studies. Use them only for structure, headings, the order of content and standard wording.',
  '- Never take a fact from an EXAMPLE source: no study title or number, drug or product name, dose, regimen, population, sample size, endpoint, visit, date, country, site, sponsor, investigator, statistic or reference.',
  '- Facts come only from EVIDENCE sources. When the evidence does not state something, write [TBD: what is needed], even if an example shows a value for it.',
].join('\n')

const NO_SOURCES = 'SOURCES: no source document is attached to this request and this section cites none. Do not add any fact that is not in the section or the instruction: write [TBD: what is needed] instead.'

const SOURCE_RULES = [
  'SOURCE RULES',
  '- You may add or correct a fact when the instruction asks for it and a passage below states it. Copy numbers, units, dates and names exactly as the passage writes them.',
  '- When the passages do not state what the instruction asks for, write [TBD: what is needed]. Never fill it in from memory.',
  '- Cite a fact you add with the file\'s reference number, such as [4], when one is shown below. For a file without a reference number, add no citation and no number of your own.',
].join('\n')

export async function buildSectionSources(prisma: PrismaClient, blob: BlobLike, args: {
  documentId: string
  /** Files to send; null = every linked file (a request for all sources). */
  uploadIds:  string[] | null
  numbers:    Map<number, string>
  /** The author's instruction and highlighted text. */
  ask:        string
  /** The section's title, guidance and text. */
  about:      string
}): Promise<SectionSources> {
  const out: SectionSources = { context: '', images: [], documents: [], used: [], citations: [] }
  if (args.uploadIds?.length === 0) return { ...out, context: NO_SOURCES }

  // Only files still linked to this document.
  const links = await prisma.documentSource.findMany({
    where: { documentId: args.documentId, ...(args.uploadIds ? { uploadId: { in: args.uploadIds } } : {}) }, select: { uploadId: true, role: true },
  })
  if (links.length === 0) {
    return { ...out, context: args.uploadIds ? `${NO_SOURCES}\n(The chosen source documents are no longer linked to this document.)` : NO_SOURCES }
  }
  const examples = new Set(links.filter(l => l.role === 'example').map(l => l.uploadId))
  const uploads: Upload[] = await prisma.documentUpload.findMany({
    where:   { id: { in: links.map(l => l.uploadId) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select:  { id: true, title: true, fileName: true, blobKey: true, contentType: true, parsedContent: true, extractedText: true },
  })

  const numberOf = new Map([...args.numbers].map(([n, id]) => [id, n]))
  const files = await Promise.all(uploads.map(async u => ({
    u, title: u.title ?? u.fileName, image: (u.contentType ?? '').toLowerCase().startsWith('image/'),
    ...((u.contentType ?? '').toLowerCase().startsWith('image/') ? { pages: [], reason: '', body: null } : await readPages(u, blob)),
  })))

  const passages = files.map((f, i) => passagesOf(i, f.pages))
  const total = files.map(f => f.pages.reduce((n, p) => n + p.text.length, 0))
  const all = total.reduce((a, b) => a + b, 0) <= SOURCE_LIMITS.totalChars
  const chosen = all ? passages.flat() : bestPassages(passages.flat(), args.ask, args.about, SOURCE_LIMITS.totalChars)

  const blocks: string[] = []
  for (const [i, f] of files.entries()) {
    const label = `${numberOf.has(f.u.id) ? `[${numberOf.get(f.u.id)}] ` : ''}${f.title}${examples.has(f.u.id) ? ' (EXAMPLE: structure and wording only, no facts)' : ''}`
    const add = (how: SourceUsed['how'], rest: Partial<SourceUsed> = {}) => out.used.push({ uploadId: f.u.id, title: f.title, how, chars: 0, totalChars: total[i]!, places: [], note: null, ...rest })

    if (f.image) {
      if (out.images.length >= SOURCE_LIMITS.images) { add('unread', { note: `only ${SOURCE_LIMITS.images} images can be sent at once` }); blocks.push(`--- ${label} (image not sent: too many images) ---`); continue }
      try {
        const got = await blob.get('documents', f.u.blobKey)
        const shrunk = await shrinkImage({ mediaType: f.u.contentType, data: got.body instanceof Buffer ? got.body : Buffer.from(got.body) }, { maxBytes: SOURCE_LIMITS.imageBytes })
        if (!shrunk) throw new Error('the image is too large to send')
        out.images.push({ mediaType: shrunk.mediaType, data: shrunk.data, label: f.title })
        add('image'); blocks.push(`--- ${label} (sent as image attachment) ---`)
      } catch (err) {
        const note = err instanceof Error ? err.message : String(err)
        add('unread', { note }); blocks.push(`--- ${label} (image not available: ${note}) ---`)
      }
      continue
    }
    if (total[i]! > 0) {
      const own = chosen.filter(p => p.file === i)
      const whole = own.length === passages[i]!.length
      const places = whole ? [] : [...new Set(own.map(p => p.place).filter(Boolean))]
      const chars = own.reduce((n, p) => n + p.text.length, 0)
      add('text', { chars: whole ? total[i]! : chars, places: places.slice(0, MAX_PLACES), note: own.length ? null : 'nothing in it matches the request' })
      if (own.length === 0) { blocks.push(`--- ${label} (nothing in it matches the request) ---`); continue }
      const body: string[] = []
      own.forEach((p, k) => {
        if (k > 0 && p.at !== own[k - 1]!.at + 1) body.push(GAP)
        // Say where a passage is, unless it starts with that heading itself.
        if (p.place && (k === 0 || p.place !== own[k - 1]!.place) && !p.text.startsWith(p.place)) body.push(`(${p.place})`)
        body.push(p.text)
      })
      blocks.push(`--- ${label}${whole ? '' : ` (the passages that match the request; "${GAP}" marks text left out)`} ---\n${body.join('\n')}`)
      continue
    }
    // A scanned PDF has no text: the AI reads its pages as pictures.
    if (f.body && typeOf(f.u.fileName, f.u.contentType) === 'application/pdf' && /no extractable text/i.test(f.reason) && out.documents.length < SOURCE_LIMITS.scannedPdfs) {
      const fit = await chunkPdfToFit(f.body, { maxBytes: SOURCE_LIMITS.pdfBytes, maxPages: SOURCE_LIMITS.pdfPages }).catch(() => null)
      if (fit) {
        out.documents.push({ mediaType: 'application/pdf', data: fit.data, label: f.title })
        const note = fit.pagesOmitted === 0 ? null : `scanned file: only the first ${fit.pagesIncluded} of ${fit.originalPages} pages were sent`
        add('pdf', { note }); blocks.push(`--- ${label} (sent as PDF document attachment — read the attached PDF directly${note ? `; ${note}` : ''}) ---`)
        continue
      }
    }
    const note = f.reason || 'no text in the file'
    add('unread', { note }); blocks.push(`--- ${label} (text unavailable: ${note}) ---`)
  }

  const sent = new Set(out.used.filter(s => s.how !== 'unread' && !(s.how === 'text' && s.chars === 0)).map(s => s.uploadId))
  out.citations = [...args.numbers].filter(([, id]) => sent.has(id) && !examples.has(id)).map(([n]) => `[${n}]`)
  out.context = [SOURCE_RULES, examples.size ? EXAMPLE_SOURCES_RULE : '', 'SOURCE DOCUMENTS (reference material; the text to edit is the section above)', ...blocks].filter(Boolean).join('\n\n')
  return out
}
