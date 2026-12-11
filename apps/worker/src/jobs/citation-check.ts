// Checks, in plain code, whether each direct source citation points at a source that holds what the sentence says.
// It only reports: no text, marker or flag is changed, and no AI call is made.
//
//   - number:  a figure in the cited statement is in none of the sources it cites.
//   - wording: another source holds far more of the statement's words than the cited one.
//
// It runs on the [REF: source | n] markers, before finishing turns them into numbers, so it works for numbered and
// author-year documents alike. A match is not proof that a source supports a statement: these are things to look at.

import type { IndexedSource } from './fact-sheet.js'

export interface CitationConcern {
  section:  string
  kind:     'number' | 'wording'
  excerpt:  string
  cited:    Array<{ no: number; title: string }>
  /** number: the figures the cited sources don't have. */
  missing?: string[]
  /** A source that fits better. Left out when none does, and for statements that something does not exist. */
  suggest?: { no: number; title: string }
}

export interface CitationCheckReport {
  checked:    number
  /** Statements that could not be checked: a cited source has no readable text, or has scanned pages. */
  notChecked: number
  /** How many concerns of each kind there are, including any beyond the stored list. */
  numbers:    number
  wording:    number
  concerns:   CitationConcern[]
}

const MAX_CONCERNS = 200
const MIN_WORDS = 6
const LOW_COVERAGE = 0.45
const HIGH_COVERAGE = 0.6
const COVERAGE_GAP = 0.3

const STOP = new Set(('that with this from will were been being their they which into than then also only each when where '
  + 'what have does such other more must should would could about after before during between within without study').split(' '))
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']
// Scripts written without spaces: counting words doesn't work, so the wording check is skipped.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u

// Numeric entities other than a space are symbols ("&#174;" is ®), not figures.
const decode = (s: string) => s.replace(/&nbsp;|&#160;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, '\'').replace(/&#x?[0-9a-f]+;/gi, ' ').replace(/&amp;/gi, '&')

/** The same figure written differently reads the same: "D0" / "Day 0", "1,200" / "1200", "−2" / "-2". */
const sameForm = (s: string) => decode(s)
  .replace(/[−–—]/g, '-')
  .replace(/(\d),(?=\d{3}\b)/g, '$1')
  .replace(/\bD\s?(-?\d+)\b/g, 'Day $1')

const canonical = (n: string) => String(Number(n))

/** Figures a statement claims. Digits inside a code ("E6", "NCT0123") and section or table numbers are not claims. */
function claimedNumbers(claim: string): string[] {
  const text = sameForm(claim).replace(/\b(?:sections?|tables?|appendix|appendices|figures?|version|v)\s*\.?\s*\d+(?:\.\d+)*/gi, ' ')
  return [...new Set([...text.matchAll(/(?<![\p{L}\p{N}.])\d+(?:\.\d+)?(?![\p{L}\p{N}]|\.\d)/gu)].map(m => canonical(m[0])))]
}

/** Every figure a source holds, read generously ("2g", "ten"), so wording differences don't raise a concern. */
function sourceNumbers(text: string): Set<string> {
  const plain = sameForm(text)
  const out = new Set([...plain.matchAll(/\d+(?:\.\d+)?/g)].map(m => canonical(m[0])))
  NUMBER_WORDS.forEach((word, n) => { if (new RegExp(`\\b${word}\\b`, 'i').test(plain)) out.add(String(n)) })
  return out
}

function words(text: string): Set<string> {
  const found = decode(text).toLowerCase().match(/\p{L}{4,}/gu) ?? []
  return new Set(found.filter(w => !STOP.has(w)).map(w => w.slice(0, 6)))
}

/** A statement that something is not there. No source "holds" it, so none is suggested for it. */
const isAbsence = (claim: string) =>
  /^\s*(?:no|none|neither)\b/i.test(claim) || /\b(?:no|not)\b[^.]{0,80}\b(?:established|planned|collected|performed|appointed|conducted|defined)\b/i.test(claim)

const MARKERS = /((?:\s*\[REF:[^\]]*\])+)/i
const DIRECT = /\[REF:\s*source\s*\|\s*(\d+)[^\]]*\]/gi

/** The cited statements of a section: the text in a paragraph, list item or cell before each group of markers. */
function statements(html: string): Array<{ claim: string; cited: number[] }> {
  const blocks = html.replace(/<\/(?:p|li|td|th|h[1-6]|tr|caption|div)>|<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').split('\n')
  const out: Array<{ claim: string; cited: number[] }> = []
  for (const block of blocks) {
    const parts = block.split(MARKERS)
    for (let i = 1; i < parts.length; i += 2) {
      const claim = decode(parts[i - 1]!).replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s.;:,]+/, '').trim()
      const cited = [...new Set([...parts[i]!.matchAll(DIRECT)].map(m => Number(m[1])))]
      if (claim && cited.length > 0) out.push({ claim, cited })
    }
  }
  return out
}

export function checkCitations(sections: Array<{ number: string; html: string }>, sources: IndexedSource[]): CitationCheckReport {
  const report: CitationCheckReport = { checked: 0, notChecked: 0, numbers: 0, wording: 0, concerns: [] }
  const evidence = new Map(sources.filter(s => !s.example).map(s => {
    const text = s.pages.join('\n')
    return [s.no, { title: s.title, words: words(text), numbers: sourceNumbers(text), partial: !text.trim() || (s.blank?.length ?? 0) > 0 }]
  }))
  const named = (no: number) => ({ no, title: evidence.get(no)!.title })
  const add = (c: CitationConcern) => {
    report[c.kind === 'number' ? 'numbers' : 'wording']++
    if (report.concerns.length < MAX_CONCERNS) report.concerns.push(c)
  }

  for (const section of sections) {
    for (const { claim, cited: all } of statements(section.html)) {
      // A number that is no evidence source is finishing's to report (invented_citation).
      const cited = all.filter(n => evidence.has(n))
      if (cited.length !== all.length) continue
      const claimWords = words(claim)
      const coverage = (nos: number[]) => [...claimWords].filter(w => nos.some(n => evidence.get(n)!.words.has(w))).length / Math.max(1, claimWords.size)
      const missing = claimedNumbers(claim).filter(n => !cited.some(no => evidence.get(no)!.numbers.has(n)))
      const unreadable = cited.some(no => evidence.get(no)!.partial)
      // A scanned page may hold what looks missing, so a source with one can't be judged.
      if (unreadable) { report.notChecked++; continue }
      report.checked++

      const others = [...evidence.keys()].filter(no => !cited.includes(no))
      const best = (nos: number[]) => nos.sort((a, b) => coverage([b]) - coverage([a]))[0]
      const excerpt = claim.length > 240 ? `…${claim.slice(-240)}` : claim
      const base = { section: section.number, excerpt, cited: cited.map(named) }

      if (missing.length > 0) {
        const holder = isAbsence(claim) ? undefined : best(others.filter(no => missing.every(n => evidence.get(no)!.numbers.has(n))))
        add({ ...base, kind: 'number', missing, ...(holder !== undefined ? { suggest: named(holder) } : {}) })
        continue
      }
      if (claimWords.size < MIN_WORDS || UNSPACED.test(claim) || isAbsence(claim)) continue
      const other = best([...others])
      if (other === undefined) continue
      const own = coverage(cited)
      const theirs = coverage([other])
      if (own < LOW_COVERAGE && theirs >= HIGH_COVERAGE && theirs - own >= COVERAGE_GAP) add({ ...base, kind: 'wording', suggest: named(other) })
    }
  }
  return report
}
