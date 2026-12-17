// TBD auto-fill: asks the AI to resolve the document's [TBD: X] markers from its sources, and returns the ones it can
// answer (ready to apply via replaceAcrossSections) and the ones it can't, each with the reason.
//
// What one run costs is fixed (LIMITS), however many sources or TBDs there are, so what is sent is chosen by code:
//   - every evidence source counts, PDF, Word or text, read from its stored parse; example sources never;
//   - each question gets the passages that match its words best, from anywhere in the files;
//   - the questions the sources are most likely to answer go first, and a question already asked about the same
//     sources is not asked again: the next run takes the next ones.
// It never guesses: the AI is told to say what it can't answer, and a value with a number that is in none of the
// passages it was given is not used.

import type { PrismaClient } from '@prisma/client'
import { extractTextFromBlob } from './extract-text.js'

export interface TbdAutofillItem {
  /** The TBD text inside the brackets — e.g. "protocol number". */
  tbd:    string
  /** Full placeholder string the user would see — "[TBD: protocol number]". */
  marker: string
}

export interface TbdAutofillAnswer {
  /** Original TBD text (matches input item.tbd). */
  tbd:    string
  /** Placeholder the applier passes to replaceAcrossSections. */
  marker: string
  /** When resolvable: the value to swap in. */
  value?: string
  /** When unresolvable: one-line diagnostic. */
  reason?: string
}

export interface TbdAutofillResult {
  filled:       TbdAutofillAnswer[]
  unresolvable: TbdAutofillAnswer[]
  /** Items the model simply didn't return — we treat them as unresolvable
   *  with a "model did not answer" reason so the UI shows them. */
  missed:       TbdAutofillAnswer[]
}

/** What one run may use. The source text is shared by all its questions, whatever the number of files. */
export const LIMITS = { questions: 20, sourceChars: 40_000, outputTokens: 2_048, passageChars: 1_200, passagesPerQuestion: 4 } as const

export interface AutofillSource {
  id:     string
  title:  string
  /** Its whole text; '' when it can't be read (`reason` says why). */
  text:   string
  reason: string | null
}

export interface BlobLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get(bucket: any, key: string): Promise<{ body: Buffer | Uint8Array }>
}

const WORD_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
/** Some browsers upload a file with a general type or none: its name then says what it is. */
export function typeOf(fileName: string, contentType: string | null): string {
  if (/\.docx$/i.test(fileName)) return WORD_TYPE
  if (/\.pdf$/i.test(fileName)) return 'application/pdf'
  if (/\.(txt|csv|md|json)$/i.test(fileName)) return 'text/plain'
  return (contentType ?? '').toLowerCase()
}

/** The upload job stops the plain text here; a text this long may be cut, so the file is read instead. */
const PLAIN_TEXT_CAP = 100_000

/** The text an upload's parse job stored. Word parses before format 2 lost their table columns: those are read again. */
export function storedText(type: string, parsed: unknown, plain: string | null): string {
  return parsedText(type, parsed) || (type !== WORD_TYPE && plain && plain.length < PLAIN_TEXT_CAP ? plain.trim() : '')
}
function parsedText(type: string, parsed: unknown): string {
  const p = parsed as { schemaVersion?: number; parseError?: string | null; pages?: Array<{ text?: string }> } | null
  if (!p || p.parseError || !Array.isArray(p.pages)) return ''
  if (type !== 'application/pdf' && (p.schemaVersion ?? 0) < 2) return ''
  return p.pages.map(x => x.text ?? '').join('\n').trim()
}

/** The document's evidence sources with their whole text. */
export async function loadAutofillSources(prisma: PrismaClient, blob: BlobLike, documentId: string): Promise<AutofillSource[]> {
  const links = await prisma.documentSource.findMany({ where: { documentId }, select: { uploadId: true, role: true } })
  const ids = links.filter(l => l.role !== 'example').map(l => l.uploadId)
  if (ids.length === 0) return []
  const uploads = await prisma.documentUpload.findMany({
    where:   { id: { in: ids } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select:  { id: true, fileName: true, title: true, blobKey: true, contentType: true, parsedContent: true, extractedText: true },
  })
  return Promise.all(uploads.map(async (u): Promise<AutofillSource> => {
    const base = { id: u.id, title: u.title ?? u.fileName }
    const type = typeOf(u.fileName, u.contentType)
    const stored = storedText(type, u.parsedContent, u.extractedText)
    if (stored) return { ...base, text: stored, reason: null }
    try {
      const got = await blob.get('documents', u.blobKey)
      const buf = got.body instanceof Buffer ? got.body : Buffer.from(got.body)
      const extract = await extractTextFromBlob(buf, type, { maxChars: Number.MAX_SAFE_INTEGER })
      return { ...base, text: extract.text, reason: extract.ok ? null : extract.reason }
    } catch (err) {
      return { ...base, text: '', reason: `the file could not be read: ${err instanceof Error ? err.message : String(err)}` }
    }
  }))
}

/** The checked study facts as one more source, so a TBD the fact sheet already answers is filled from it. */
export function factSheetSource(factSheet: unknown): AutofillSource[] {
  const facts = (factSheet as { facts?: Array<{ label?: string; value?: string; status?: string; context?: boolean }> } | null)?.facts
  const lines = (Array.isArray(facts) ? facts : []).filter(f => f?.status === 'verified' && !f.context).map(f => `${f.label}: ${f.value}`)
  return lines.length ? [{ id: 'fact-sheet', title: 'Study fact sheet (checked facts)', text: lines.join('\n'), reason: null }] : []
}

const STOP = new Set('of to in on or at by as be is it if no an the and for with that this from are was were will shall should must may can not any all its into per has have had been being which who whom what when where how such than then there their these those other each tbd confirm confirmed provide provided insert specify value information needed required document section'.split(' '))
/** Words that name a kind of value, not which one. A TBD of only these ("[TBD: date]") can't be looked up, and its
 *  answer would go into every place with the same marker. */
const KIND_OF_VALUE = new Set('date day week month year time timeframe period duration number count amount percentage unit name title reference citation section page appendix table figure version detail item text description signature initials'.split(' '))
/** What a TBD asks for, without its examples ("number of days, e.g., 60 days"). */
const asked = (tbd: string) => words(tbd.replace(/\(?\b(?:e\.?\s?g\b|for example|such as).*$/i, ' '))
/** A text's words for matching: no filler words, plurals as singular. */
export const words = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter(w => !STOP.has(w)).map(w => (w.length > 4 && w.endsWith('ies') ? `${w.slice(0, -3)}y` : w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w))

interface Passage { source: number; at: number; text: string; counts: Set<string> }

/** Each source cut at line ends (or sentence ends, in a long line) into passages of about LIMITS.passageChars. */
function passagesOf(sources: AutofillSource[]): Passage[] {
  return sources.flatMap((s, source) => {
    const out: Passage[] = []
    let current = ''
    const push = () => { if (current.trim()) out.push({ source, at: out.length, text: current.trim(), counts: new Set(words(current)) }); current = '' }
    for (const piece of s.text.split(/\n+|(?<=[.;!?])\s+(?=\S)/)) {
      for (let i = 0; i < piece.length; i += LIMITS.passageChars) {
        const part = piece.slice(i, i + LIMITS.passageChars)
        if (current.length + part.length > LIMITS.passageChars) push()
        current += `${part}\n`
      }
    }
    push()
    return out
  })
}

const GAP = '\n[…]\n'

export interface AutofillPlan {
  ask:       TbdAutofillItem[]
  /** The passages to send, as sources: each file's chosen passages in their order. */
  sources:   AutofillSource[]
  /** No word of the question is in any source: not worth asking. */
  unmentioned: TbdAutofillItem[]
  /** Does not say what is needed ('[TBD: date]'): not asked. */
  vague:       TbdAutofillItem[]
  /** Left for the next run. */
  remaining: number
}

/** Which questions this run asks, and the passages it sends for them. */
export function planAutofill(items: TbdAutofillItem[], sources: AutofillSource[]): AutofillPlan {
  const passages = passagesOf(sources)
  const df = new Map<string, number>()
  for (const p of passages) for (const w of p.counts) df.set(w, (df.get(w) ?? 0) + 1)
  const weight = (w: string) => Math.log(1 + (passages.length + 0.5) / ((df.get(w) ?? 0) + 0.5))
  const isVague = (i: TbdAutofillItem) => asked(i.tbd).every(w => KIND_OF_VALUE.has(w) || /^\d+$/.test(w))
  const ranked = items.filter(i => !isVague(i)).map(item => {
    const terms = [...new Set(asked(item.tbd))]
    const total = terms.reduce((n, w) => n + weight(w), 0)
    const best = passages
      .map(p => ({ p, score: total ? terms.reduce((n, w) => n + (p.counts.has(w) ? weight(w) : 0), 0) / total : 0 }))
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score || a.p.source - b.p.source || a.p.at - b.p.at)
      .slice(0, LIMITS.passagesPerQuestion)
    return { item, best, score: best[0]?.score ?? 0 }
  })
  const answerable = ranked.filter(r => r.best.length > 0).sort((a, b) => b.score - a.score)
  const ask = answerable.slice(0, LIMITS.questions)

  // Every question's best passage first, then everyone's second best, until the text budget is used.
  const chosen = new Set<Passage>()
  let used = 0
  for (let rank = 0; rank < LIMITS.passagesPerQuestion; rank++) {
    for (const q of ask) {
      const p = q.best[rank]?.p
      if (!p || chosen.has(p) || used + p.text.length + GAP.length > LIMITS.sourceChars) continue
      chosen.add(p)
      used += p.text.length + GAP.length
    }
  }
  return {
    ask:         ask.map(q => q.item),
    sources:     sources.flatMap((s, i) => {
      const own = [...chosen].filter(p => p.source === i).sort((a, b) => a.at - b.at)
      return own.length ? [{ ...s, text: own.map(p => p.text).join(GAP) }] : s.reason ? [s] : []
    }),
    vague:       items.filter(isVague),
    unmentioned: ranked.filter(r => r.best.length === 0).map(r => r.item),
    remaining:   answerable.length - ask.length,
  }
}

/** The questions an earlier run already asked about these same sources and got no answer to. Read from that run's
 *  record (ai_draft_steps, kind tbd_autofill_run), so an added or replaced source makes them worth asking again. */
export function alreadyAsked(runs: ReadonlyArray<{ details: unknown }>, sourceKey: string): Set<string> {
  return new Set(runs.flatMap(r => {
    const d = r.details as { sourceKey?: unknown; unanswered?: unknown } | null
    return d?.sourceKey === sourceKey && Array.isArray(d.unanswered) ? d.unanswered.filter((x): x is string => typeof x === 'string') : []
  }))
}
export const sourceKeyOf = (sources: ReadonlyArray<{ id: string }>) => sources.map(s => s.id).sort().join(',')
export const questionKey = (tbd: string) => tbd.toLowerCase().replace(/\s+/g, ' ').trim()

/** Build the prompt. The model replies with strict JSON, naming each item by its number. */
export function buildAutofillPrompt(
  items:   TbdAutofillItem[],
  sources: AutofillSource[],
): string {
  const sourceBlock = sources.length === 0
    ? 'NO SOURCE DOCUMENTS ARE ATTACHED.'
    : sources.map((s, i) => {
        const header = `=== SOURCE ${i + 1}: ${s.title} ===`
        return s.reason ? `${header}\n[text unavailable: ${s.reason}]` : `${header}\n${s.text}`
      }).join('\n\n')

  const tbdList = items.map((it, i) => `${i + 1}. ${it.tbd}`).join('\n')

  return [
    'You are helping a medical writer resolve TBD placeholders in a regulated document.',
    '',
    'Below are the passages of the attached source documents that best match the TBDs ("[…]" marks text left out). For each TBD, decide whether the passages actually contain the answer. Do NOT guess — if the answer is not in them, say so with a specific reason.',
    '',
    'SOURCES:',
    sourceBlock,
    '',
    'TBDS TO RESOLVE:',
    tbdList,
    '',
    'Respond with STRICT JSON only (no prose, no fences), matching this schema:',
    '{',
    '  "items": [',
    '    { "n": <number of the TBD in the list>, "value": "<concise answer>" },',
    '    { "n": <...>, "unresolvable": "<one-line reason: e.g. \'not stated in any source\', \'two sources disagree: A vs B\', \'requires clinical team decision — not a data lookup\'>" }',
    '  ]',
    '}',
    '',
    'Rules:',
    '- Every TBD from the list must appear in items[] exactly once.',
    '- Use "value" OR "unresolvable", never both.',
    '- Values must be short (≤ 200 chars) — a phrase or number, not a paragraph. Copy numbers, dates and names exactly as the source writes them.',
    '- If a TBD can only be answered by a decision (not a data lookup), mark it unresolvable with that reason.',
    '- If two sources disagree, mark it unresolvable and say which sources.',
  ].join('\n')
}

const numbersIn = (s: string) => (s.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?/g) ?? [])
/** Takes out an answer with a number that is in none of the passages the AI was given. */
export function checkAnswers(result: TbdAutofillResult, sources: AutofillSource[]): TbdAutofillResult {
  const known = new Set(numbersIn(sources.map(s => s.text).join('\n')))
  const bad = (a: TbdAutofillAnswer) => numbersIn(a.value ?? '').filter(n => !known.has(n))
  return {
    ...result,
    filled:       result.filled.filter(a => bad(a).length === 0),
    unresolvable: [...result.unresolvable, ...result.filled.filter(a => bad(a).length > 0).map(a => ({
      tbd: a.tbd, marker: a.marker, reason: `The AI answered “${a.value}”, but ${bad(a).join(', ')} is not in the sources. Not filled.`,
    }))],
  }
}

/** Parse Claude's JSON response and align it with the input items.
 *  Items the model didn't answer land in `missed` with a fixed reason. */
export function parseAutofillResponse(
  raw:   string,
  items: TbdAutofillItem[],
): TbdAutofillResult {
  const byTbd = new Map<string, TbdAutofillItem>()
  for (const it of items) byTbd.set(it.tbd.toLowerCase(), it)

  const filled:       TbdAutofillAnswer[] = []
  const unresolvable: TbdAutofillAnswer[] = []
  const seen = new Set<string>()

  // Claude sometimes wraps JSON in ```json fences even when asked not to;
  // strip them before parsing so a cosmetic deviation doesn't throw.
  const stripped = raw.trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')

  let parsed: unknown
  try { parsed = JSON.parse(stripped) }
  catch {
    // Model returned prose or malformed JSON — treat everything as missed.
    return {
      filled: [],
      unresolvable: [],
      missed: items.map(it => ({ tbd: it.tbd, marker: it.marker, reason: 'Model did not return parseable JSON.' })),
    }
  }

  const list = (parsed as { items?: unknown }).items
  if (!Array.isArray(list)) {
    return {
      filled: [],
      unresolvable: [],
      missed: items.map(it => ({ tbd: it.tbd, marker: it.marker, reason: 'Model response did not include an items array.' })),
    }
  }

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const { n, tbd, value, unresolvable: reason } = entry as { n?: unknown; tbd?: unknown; value?: unknown; unresolvable?: unknown }
    const match = typeof n === 'number' ? items[n - 1] : typeof tbd === 'string' ? byTbd.get(tbd.toLowerCase()) : undefined
    if (!match) continue
    if (seen.has(match.tbd)) continue
    seen.add(match.tbd)
    if (typeof value === 'string' && value.trim()) {
      filled.push({ tbd: match.tbd, marker: match.marker, value: value.trim().slice(0, 500) })
    } else if (typeof reason === 'string' && reason.trim()) {
      unresolvable.push({ tbd: match.tbd, marker: match.marker, reason: reason.trim().slice(0, 300) })
    } else {
      unresolvable.push({ tbd: match.tbd, marker: match.marker, reason: 'Model returned an item with neither value nor reason.' })
    }
  }

  const missed = items
    .filter(it => !seen.has(it.tbd))
    .map(it => ({ tbd: it.tbd, marker: it.marker, reason: 'Model did not return an answer for this TBD.' }))

  return { filled, unresolvable, missed }
}
