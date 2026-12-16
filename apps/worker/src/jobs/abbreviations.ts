// Which words in capitals are abbreviations, and what each one stands for, for the finishing pass (finishing.ts).
//
// A full form is only taken when its words spell the abbreviation ("Food and Drug Administration (FDA)"), never by
// counting words back from the bracket: that cut full forms short or took in words before them ("and Drug
// Administration", "No pharmacokinetic"). And a capital word is only reported as undefined when it is an abbreviation:
// company and brand names, degrees, people's initials, postcodes, rule numbers, visit codes, placeholders and redaction
// marks are not. All of it is general: no study, product or sponsor names.

import { MEANINGS_BY_FIELD, NOT_ABBREVIATIONS, STANDARD_GLOSSARY } from './abbreviation-glossary.js'
import { REDACTION_MARKS } from './draft-rules-config.js'

const SMALL_WORDS = new Set(['of', 'and', 'for', 'the', 'in', 'to', 'with', 'on', 'or', 'a', 'an', 'by', 'at', 'from', 'as', 'is', 'are'])
const ABBR = String.raw`\p{Lu}[\p{Lu}\p{N}-]{1,11}`
/** Where one block of text (paragraph, cell, list item, heading) ends and the next begins. */
const BREAK = '¶'

/** The text of a section, with a mark between blocks so words of two cells are never read as one phrase. */
export function blockText(html: string): string {
  return html
    .replace(/<\/(?:p|td|th|li|h[1-6]|div|caption|tr|dt|dd)>|<br\s*\/?>/gi, ` ${BREAK} `)
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

interface FullForm { full: string; start: number; /** 0: every letter starts a word, or a standard full form. 1: its letters are inside the words. */ tier: 0 | 1 }

/** The words at the end of `before` that spell the abbreviation, or null. */
export function fullFormBefore(acronym: string, before: string): FullForm | null {
  const letters = acronym.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  if (letters.length < 2) return null
  // Only the sentence, cell or bracket the abbreviation is in.
  const ends = [...['. ', '; ', ': ', '? ', '! '].map(c => ({ at: before.lastIndexOf(c), c })), ...['(', ')', '[', ']', BREAK].map(c => ({ at: before.lastIndexOf(c), c }))]
  const seg = before.slice(Math.max(0, ...ends.map(e => (e.at < 0 ? 0 : e.at + e.c.length))))
  const offset = before.length - seg.length
  const take = (from: number, tier: 0 | 1): FullForm => ({ full: seg.slice(from).replace(/\s+/g, ' ').trim(), start: offset + from, tier })

  // 1. Each letter starts a word; small words may be left out.
  const words = [...seg.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’]*/gu)]
  const initial = (w: string) => (/\d/.test(w) ? w.toLowerCase() : w[0]!.toLowerCase())
  // "recommended Phase 2 dose (RPTD)": a number read as a word.
  const spoken = (w: string) => (/^[1-9]$/.test(w) ? 'ottffssen'[Number(w) - 1]! : initial(w))
  for (let n = 2; n <= Math.min(words.length, letters.length * 2 + 1); n++) {
    const last = words.slice(-n)
    if (SMALL_WORDS.has(last[0]![0]!.toLowerCase())) continue
    const all = last.map(m => initial(m[0]!)).join('')
    const without = (skip: (w: string) => boolean) => last.filter(m => !skip(m[0]!)).map(m => initial(m[0]!)).join('')
    const small = (w: string) => SMALL_WORDS.has(w.toLowerCase())
    // "… Protection Act 2023 (DPDPA)": a year is not part of the abbreviation.
    if (all === letters || last.map(m => spoken(m[0]!)).join('') === letters || without(small) === letters || without(w => small(w) || /^(?:19|20)\d{2}$/.test(w)) === letters) return take(last[0]!.index!, 0)
  }

  // 2. The standard full form, followed at most by more of the same name ("International Council for Harmonisation of …").
  for (const known of [STANDARD_GLOSSARY[acronym], ...(MEANINGS_BY_FIELD[acronym] ?? [])]) {
    if (!known) continue
    const m = new RegExp(`(?<![\\p{L}\\p{N}])${plain(known).split(' ').map(escapeRe).join('[^\\p{L}\\p{N}]+')}`, 'iu').exec(seg)
    if (m && seg.length - m.index < 160) return take(m.index, 0)
  }

  // 3. Its letters in order inside the words, the first one starting a word ("pharmacokinetic (PK)", "electrocardiogram (ECG)").
  const low = seg.toLowerCase()
  let pos = low.length
  let lastHit = -1
  for (let i = letters.length - 1; i >= 0; i--) {
    for (pos--; pos >= 0; pos--) {
      if (low[pos] !== letters[i]) continue
      if (i > 0) break
      if (pos > 0 && /[\p{L}\p{N}]/u.test(low[pos - 1]!)) continue
      if (!SMALL_WORDS.has(/^[\p{L}\p{N}]+/u.exec(low.slice(pos))![0])) break
    }
    if (pos < 0) return null
    if (lastHit < 0) lastHit = pos
  }
  const found = seg.slice(pos)
  const count = found.trim().split(/[\s-]+/).length
  // The last word must be part of it, and it must not run across a list ("age, sex, visit").
  if (count > Math.min(letters.length + 5, letters.length * 2) || found.includes(',') || /\s/.test(seg.slice(lastHit).trim())) return null
  return take(pos, 1)
}

/** The start of `after` that spells the abbreviation ("TSH = thyroid-stimulating hormone; …"), or null. */
function fullFormAfter(acronym: string, after: string): FullForm | null {
  const phrase = after.split(/[;=()[\]¶]|\.\s|\.$/)[0]!.trim()
  const hits = [...phrase.matchAll(/[\p{L}\p{N}](?=$|[^\p{L}\p{N}'’])/gu)]
    .map(m => fullFormBefore(acronym, phrase.slice(0, m.index! + 1)))
    .filter((h): h is FullForm => h?.start === 0)
  // The whole phrase when it spells it, or the part before a dash, so its last words are not cut off; else where each
  // letter starts a word.
  const size = (t: string) => t.replace(/[^\p{L}\p{N}]+$/u, '').length
  const ends = [size(phrase), size(phrase.split(/\s[—–-]\s/)[0]!)]
  return ends.map(n => hits.find(h => h.full.length === n)).find(Boolean) ?? hits.find(h => h.tier === 0) ?? hits[0] ?? null
}

export interface Definitions {
  /** What each abbreviation stands for, where the words spell it. */
  full:      Map<string, string>
  /** Abbreviations the text explains, including in words that don't spell them ("twice daily (BID)"). */
  explained: Set<string>
}

const singular = (s: string) => (/ies$/i.test(s) ? s.replace(/ies$/i, 'y') : /[^s]s$/i.test(s) && !/(?:ses|xes|is|us)$/i.test(s) ? s.slice(0, -1) : s)
const sameWords = (s: string) => plain(singular(s))

/** Every definition in these texts: "full form (ABC)", "full form [ABC]", "ABC (full form)", "ABC = full form" and a
 *  two-column list. `strict`: one spelled out in different words is left out, not decided by the most used. */
export function findDefinitions(texts: readonly string[], strict = false): Definitions {
  const explained = new Set<string>()
  const found = new Map<string, FullForm[]>()
  const add = (a: string, hit: FullForm | null) => { if (hit) { explained.add(a); found.set(a, [...(found.get(a) ?? []), hit]) } }
  for (const t of texts) {
    for (const m of t.matchAll(new RegExp(String.raw`[([]\s*(${ABBR}?)(s?)(?:\s+v?\d[\d.]*)?\s*(?:[)\]]|[;,]\s)`, 'gu'))) {
      const before = t.slice(Math.max(0, m.index! - 220), m.index!)
      const a = m[1]!
      const hit = fullFormBefore(a, before.trimEnd())
      add(a, hit && m[2] ? { ...hit, full: singular(hit.full) } : hit)
      if (/[\p{L}\p{N}]\s*$/u.test(before) && /[)\]]$/.test(m[0]!)) explained.add(a)
    }
    // "Therapeutic Area Medical Director (TA MD)": several at once.
    for (const m of t.matchAll(/[([](\p{Lu}{2,6}(?:\s\p{Lu}{2,6})+)[)\]]/gu)) {
      const parts = m[1]!.split(' ')
      if (fullFormBefore(parts.join(''), t.slice(Math.max(0, m.index! - 220), m.index!).trimEnd())?.tier === 0) parts.forEach(p => explained.add(p))
    }
    for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}-])(${ABBR})\s*(?:=|\()\s*(?=\p{L})`, 'gu'))) {
      add(m[1]!, fullFormAfter(m[1]!, t.slice(m.index! + m[0]!.length, m.index! + m[0]!.length + 200)))
    }
    for (const m of t.matchAll(new RegExp(String.raw`(?:^|¶)\s*(${ABBR})\s*¶\s*([^¶]{4,160}?)\s*(?=¶|$)`, 'gu'))) {
      const hit = fullFormBefore(m[1]!, m[2]!)
      if (hit?.start === 0) add(m[1]!, hit)
    }
  }
  const full = new Map<string, string>()
  for (const [a, hits] of found) {
    const best = hits.filter(h => h.tier === Math.min(...hits.map(x => x.tier)))
    const groups = new Map<string, string[]>()
    for (const h of best) groups.set(sameWords(h.full), [...(groups.get(sameWords(h.full)) ?? []), h.full])
    if (strict && groups.size > 1) continue
    const forms = [...groups.values()].sort((x, y) => y.length - x.length)[0]!
    const standard = [STANDARD_GLOSSARY[a], ...(MEANINGS_BY_FIELD[a] ?? [])].find(g => g && sameWords(g) === sameWords(forms[0]!))
    // As most people would list it: singular, and not with the capital of a sentence's first word.
    const lower = (s: string) => Number(/^\p{Ll}/u.test(s))
    full.set(a, standard ?? [...forms].sort((x, y) => x.length - y.length || lower(y) - lower(x))[0]!)
  }
  // "QLQ" needs nothing of its own once "QLQ-C30" is explained.
  for (const a of [...explained]) for (const part of a.split('-').slice(0, -1)) if (/^\p{Lu}{2,}$/u.test(part)) explained.add(part)
  return { full, explained }
}

// ---------------------------------------------------------------- what is not an abbreviation

/** Ordinary words written in capitals, for emphasis or in a heading. */
const EMPHASIS = new Set(['OR', 'AND', 'NOT', 'ALL', 'ANY', 'ONLY', 'MUST', 'NO', 'IF', 'BOTH', 'EACH', 'WITH', 'BUT', 'PLUS', 'THE', 'TO', 'OF', 'IN', 'ON', 'AT', 'BY', 'YES', 'NEVER', 'NONE', 'SHALL', 'STOP',
  'END', 'START', 'STUDY', 'DAY', 'WEEK', 'VISIT', 'TABLE', 'FIGURE', 'PART', 'NEW', 'DATE', 'NAME', 'PAGE', 'TITLE', 'ROLE', 'SECTION'])
const DEGREE = String.raw`(?:MBBS|MD|PhD|Ph\.D|MSc|BSc|MPH|MS|MCh|DM|DNB|BDS|MDS|PharmD|FRCP|MRCP|FRCS|MRCS|RN|MBA|MPharm|BPharm|MA|BA)`
const COMPANY = String.raw`(?:Ltd|Limited|Inc|Incorporated|LLC|LLP|GmbH|Pvt|Private|PLC|plc|Corp|Corporation|Pty|S\.A|N\.V|B\.V)\b`

/** A placeholder ("XXXX", "SXXXXX"), a visit code ("C2D1"), a guideline code ("E2A"), an emphasised word or a known name. */
export const notAbbreviation = (a: string) =>
  /X{3,}/.test(a) || /^X+$/.test(a) || /^C\d+D\d+$/.test(a) || /^[EQSM]\d{1,2}[A-Z]$/.test(a) || EMPHASIS.has(a) || NOT_ABBREVIATIONS.has(a)

/** Is this one use something else: a person's initials, a degree, a state before its postcode, a rule's number? */
export function notAbbreviationHere(a: string, before: string, after: string): boolean {
  if (a.length <= 3 && /\p{Lu}[\p{Ll}'’]+\s$/u.test(before) && /^(?:,?\s+et\s+al\b|,\s+\p{Lu}[\p{L}'’-]+\s+\p{Lu}{1,3}\b)/u.test(after)) return true
  if (new RegExp(`\\b${DEGREE}\\.?,\\s*$`).test(before) || new RegExp(`^,\\s*${DEGREE}\\b`).test(after)) return true
  if (a.length === 2 && /,\s$/.test(before) && /^(?:\s+\d{5}\b|,\s+(?:USA?|United States)\b)/.test(after)) return true
  return /\b(?:Rule|Section|Article|Form|Annex|Regulation)\s+\d[\w.()]*\s$/.test(before)
}

/** The names written in capitals in these texts: companies, brands, studies, and capitals taken from one word's own
 *  ("GlaxoSmithKline" → GSK). */
export function namesInCapitals(texts: readonly string[]): Set<string> {
  const names = new Set<string>()
  for (const t of texts) {
    for (const m of t.matchAll(/(?<![\p{L}\p{N}])(\p{Lu}[\p{Lu}\p{N}]+)\s?[®™]/gu)) names.add(m[1]!)
    for (const m of t.matchAll(/(?<![\p{L}\p{N}])(\p{Lu}{5,})\)?\s+(?:trial|study)\b/gu)) if (readable(m[1]!)) names.add(m[1]!)
    for (const m of t.matchAll(new RegExp(String.raw`(?<![\p{L}\p{N}])(\p{Lu}{2,})\s+(?:\p{Lu}\p{Ll}+\s+){0,4}${COMPANY}`, 'gu'))) names.add(m[1]!)
    for (const m of t.matchAll(/(?<![\p{L}\p{N}])(?:\p{Lu}\p{Ll}+){3,}(?![\p{L}\p{N}])/gu)) names.add(m[0]!.replace(/\p{Ll}/gu, ''))
    // A long word that can be read aloud is a name: abbreviations that long are in the glossary or spelled out.
    for (const m of t.matchAll(/(?<![\p{L}\p{N}])\p{Lu}{7,}(?![\p{L}\p{N}])/gu)) if (readable(m[0]!)) names.add(m[0]!)
  }
  return names
}
const readable = (w: string) => (w.match(/[AEIOUY]/g) ?? []).length / w.length >= 0.28 && !/[^AEIOUY]{4,}/.test(w)

/** Marks put where text was blacked out ("PPD"), when the source or the document says text was redacted and the mark
 *  has no other meaning here. */
export function redactionMarks(sourceAndDocument: string): Set<string> {
  if (!/\bredact(?:ed|ions?)\b/i.test(sourceAndDocument)) return new Set()
  return new Set(REDACTION_MARKS.filter(m => !new RegExp(m.otherMeanings, 'i').test(sourceAndDocument)).map(m => m.mark))
}
