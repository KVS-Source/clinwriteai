// One AI answer for the section an author is editing: the prompt, the call (and a second one when the first can't be
// used), and what is kept about it.
//
//   Whole section  the AI sees numbered blocks and returns only the ones it changes (section-blocks.ts)
//   Selection      the AI returns the highlighted passage only
//
// Never more than two calls. A cut-off answer is asked for once more with a higher limit (rewrite-limit.ts); one that is
// still cut off is shown but can't be accepted: aiAnswerIncomplete is checked by every route that puts AI text in a
// document. What the answer was goes in the AI call record's promptMeta.rewrite, so Accept can check it later.

import type { PrismaClient } from '@prisma/client'
import { EDIT_TAGS } from '../carry-prompt/intent-to-ask.js'
import { answerWarnings, plainText, textCutOff, whereCutOff, type AnswerWarning } from './answer-checks.js'
import { extractManifest, type MustPreserveManifest } from './must-preserve.js'
import { higherLimit, timeForRetry } from './rewrite-limit.js'
import { applyEdits, blockAnswerRules, changesOf, cleanHtml, numberedHtml, parseBlockAnswer, type BlockChange, type BlockEdit, type SectionBlock } from './section-blocks.js'
import type { SourceUsed } from './section-sources.js'

// ------------------------------------------------------------------------------------------------ the prompt

const EDIT_RULES = [
  'Do not invent data, numbers, dates, names or references. Use only the section, the instruction and the source passages given with this request. If the instruction needs information you do not have, insert a placeholder such as [TBD: what is needed].',
  'When the instruction itself changes or removes a value listed under MUST PRESERVE, follow the instruction for that value.',
]

export function selectionPrompt(a: { header: string; docType: string; instruction: string; selection: string; content: string }): string {
  return [
    `You are editing a highlighted passage inside the "${a.header}" section of a regulated clinical document (${a.docType}).`,
    'Apply the instruction below to the passage and return ONLY the revised passage (not the whole section).',
    `Return only HTML using these tags: ${EDIT_TAGS}, no explanations, no code fences.`,
    'If the instruction only requires inline text (no block tags), return just the revised text with no surrounding tags.',
    ...EDIT_RULES,
    '',
    `Instruction:\n${a.instruction}`,
    '',
    `Highlighted passage:\n${a.selection}`,
    '',
    `Full section (for context only — do not include in the response):\n${a.content || '(empty)'}`,
  ].join('\n')
}

/** `blocks`: ask for the changed blocks; null: ask for the complete section. */
export function sectionPrompt(a: { header: string; docType: string; instruction: string; content: string; blocks: SectionBlock[] | null; canReturnAll: boolean }): string {
  return [
    `You are editing the "${a.header}" section of a regulated clinical document (${a.docType}).`,
    a.blocks ? 'Apply the instruction below to the current section content.' : 'Apply the instruction below to the current section content and return the COMPLETE revised section.',
    `Return only HTML using these tags: ${EDIT_TAGS}, no explanations, no code fences.`,
    ...EDIT_RULES,
    ...(a.blocks ? ['', blockAnswerRules(a.canReturnAll)] : []),
    '',
    `Instruction:\n${a.instruction}`,
    '',
    `Current section content (HTML):\n${a.blocks ? numberedHtml(a.content, a.blocks) : a.content || '(empty)'}`,
  ].join('\n')
}

/** What must survive the rewrite, less what the author's instruction names: they may be asking to change it. */
export function manifestFor(html: string, instruction: string): MustPreserveManifest {
  const m = extractManifest(html)
  const text = instruction.toLowerCase()
  const named = (value: string) => {
    const v = value.toLowerCase()
    for (let at = text.indexOf(v); at >= 0; at = text.indexOf(v, at + 1)) {
      // The value itself, not part of a longer number or word ("5 mg" in "15 mg").
      if (!/[\p{L}\d.]/u.test(text[at - 1] ?? '') && !/^(?:[\p{L}\d]|\.\d)/u.test(text.slice(at + v.length))) return true
    }
    return false
  }
  return {
    ...m,
    citationMarkers: m.citationMarkers.filter(c => !named(c)),
    crossRefs:       m.crossRefs.filter(c => !named(c)),
    studyIds:        m.studyIds.filter(c => !named(c)),
    numbers:         m.numbers.filter(n => !named(n.raw)),
  }
}

// ------------------------------------------------------------------------------------------------ the answer

export interface CutOffAt { subsection: string | null; lastWords: string }

export interface SectionAnswer<R> {
  /** The whole revised section, the revised passage, or (cut off) the part that arrived. */
  html:     string
  edits:    BlockEdit[] | null
  cutOff:   boolean
  cutOffAt: CutOffAt | null
  limit:    number
  /** The gateway's result for the call this answer comes from. */
  result:   R
}

/** Neither call gave an answer that can be put in the section. */
export class UnusableAnswer extends Error {
  readonly code = 'ai_answer_unusable'
  constructor() { super('The AI answer could not be used. Your section has not been changed. Try again, or select the part you want to change.') }
}

const stripCommands = (text: string) => text.replace(/<<<[^<>]*(?:>>>|$)/g, '').replace(/\[\[\d+(?:\.\d+)?\]\]/g, '')

type Reply = { responseText: string; stoppedAtLimit?: boolean }

export interface AnswerRequest<R> {
  prompt:        string
  /** The prompt for the complete section in plain HTML, when an answer in blocks can't be used. Null: too long for that. */
  fullPrompt:    string | null
  blocks:        SectionBlock[] | null
  canReturnAll:  boolean
  content:       string
  selection:     boolean
  sectionNumber: string
  limit:         number
  /** 1 when this is already the request's second call. */
  callsLeft:     1 | 2
  /** Takes a code fence off the answer. */
  tidy:          (text: string) => string
  send:          (prompt: string, limit: number) => Promise<R>
}

/** Reads one answer; null when it can't be used. */
function read<R extends Reply>(a: AnswerRequest<R>, r: R, blocks: SectionBlock[] | null, limit: number): SectionAnswer<R> | null {
  const text = a.tidy(r.responseText)
  const parsed = blocks ? parseBlockAnswer(text, blocks) : { kind: 'html' as const, html: text }
  const last = parsed.kind === 'edits' ? parsed.edits.at(-1)?.html ?? '' : parsed.kind === 'invalid' ? '' : parsed.html
  // With <<<END>>> the AI says it finished; without it, the text itself has to be complete.
  const ended = parsed.kind !== 'html' && parsed.complete
  if (!ended && (r.stoppedAtLimit === true || textCutOff(last, a.selection || parsed.kind === 'edits'))) {
    const html = cleanHtml(stripCommands(text))
    return { html, edits: null, cutOff: true, cutOffAt: whereCutOff(html, a.sectionNumber), limit, result: r }
  }
  if (parsed.kind === 'invalid') return null
  const html = parsed.kind === 'edits' ? applyEdits(a.content, blocks!, parsed.edits) : cleanHtml(parsed.html)
  // An empty answer would empty the section. A passage may be emptied: "remove this sentence".
  if (!a.selection && !plainText(html)) return null
  if (parsed.kind === 'edits') return { html, edits: parsed.edits, cutOff: false, cutOffAt: null, limit, result: r }
  // Asked for blocks and got plain HTML that is much shorter: probably one block without its number, not the section.
  if (blocks && (!a.canReturnAll || (parsed.kind === 'html' && answerWarnings(a.content, html, false).some(w => w.code === 'much_shorter')))) return null
  return { html, edits: null, cutOff: false, cutOffAt: null, limit, result: r }
}

/** The answer, and whether there is still time for another call. */
export async function askForAnswer<R extends Reply>(a: AnswerRequest<R>): Promise<{ answer: SectionAnswer<R>; calls: 1 | 2; timeForMore: boolean }> {
  const start = Date.now()
  const reply = await a.send(a.prompt, a.limit)
  const elapsed = Date.now() - start
  const first = read(a, reply, a.blocks, a.limit)
  if (first && !first.cutOff) return { answer: first, calls: 1, timeForMore: timeForRetry(elapsed, 1, 1) }

  // Cut off: the same question with a higher limit. Not usable: ask for the complete section instead of blocks.
  const limit = first ? higherLimit(a.limit) : a.limit
  const full = first ? null : a.fullPrompt
  if (a.callsLeft === 2 && limit !== null && timeForRetry(elapsed, a.limit, limit)) {
    const second = read(a, await a.send(full ?? a.prompt, limit), full ? null : a.blocks, limit)
    if (second) return { answer: second, calls: 2, timeForMore: false }
    if (first) return { answer: first, calls: 2, timeForMore: false }
  }
  if (!first) throw new UnusableAnswer()
  return { answer: first, calls: 1, timeForMore: false }
}

// --------------------------------------------------------------------------------------- what is kept about it

export interface AnswerRecord {
  v:             1
  mode:          'blocks' | 'section' | 'selection'
  limit:         number
  answerChars:   number
  calls:         number
  cutOff:        boolean
  cutOffAt:      CutOffAt | null
  edits:         BlockEdit[] | null
  changes:       BlockChange[]
  warnings:      AnswerWarning[]
  sources:       SourceUsed[]
  selectionText: string | null
}

export function answerRecord(a: {
  answer: Omit<SectionAnswer<unknown>, 'result'>; calls: number; content: string; blocks: SectionBlock[] | null; selectionText: string | null; sources: SourceUsed[]
}): AnswerRecord {
  const x = a.answer
  return {
    v: 1, mode: a.selectionText ? 'selection' : x.edits ? 'blocks' : 'section',
    limit: x.limit, answerChars: x.html.length, calls: a.calls, cutOff: x.cutOff, cutOffAt: x.cutOffAt, edits: x.edits,
    changes:  x.edits && a.blocks ? changesOf(a.blocks, x.edits) : [],
    warnings: x.cutOff ? [] : answerWarnings(a.selectionText ?? a.content, x.html, !!a.selectionText),
    sources:  a.sources, selectionText: a.selectionText,
  }
}

/** Adds the record to the AI call, next to what the gateway stored there. */
export async function saveAnswerRecord(prisma: PrismaClient, recordId: string | null | undefined, rewrite: AnswerRecord): Promise<void> {
  if (!recordId) return
  const row = await prisma.aiCallRecord.findUnique({ where: { id: recordId }, select: { promptMeta: true } })
  await prisma.aiCallRecord.update({ where: { id: recordId }, data: { promptMeta: { ...((row?.promptMeta ?? {}) as object), rewrite } as unknown as object } })
}

type Meta = { stoppedAtLimit?: boolean; rewrite?: AnswerRecord } | null | undefined

export const rewriteOf = (promptMeta: unknown): AnswerRecord | null => (promptMeta as Meta)?.rewrite ?? null

export const AI_ANSWER_INCOMPLETE = {
  error:   'ai_answer_incomplete',
  message: 'This AI answer is incomplete, so it cannot be put in the document: the end of the section would be lost. Select a smaller part and try again.',
} as const

/** True when this AI call's answer stopped part-way. A record that can't be read doesn't block a save. */
export async function aiAnswerIncomplete(prisma: PrismaClient, recordId: string | null | undefined): Promise<boolean> {
  if (!recordId) return false
  try {
    const meta = (await prisma.aiCallRecord.findUnique({ where: { id: recordId }, select: { promptMeta: true } }))?.promptMeta as Meta
    return meta?.rewrite ? meta.rewrite.cutOff : meta?.stoppedAtLimit === true
  } catch { return false }
}
