// Finishing a drafted document in code, once drafting and the checking passes are done (build plan `finishing`).
// None of this is left to the AI, so none of it can be invented:
//
//   - Cross-references. Sections refer to each other as [XREF: 8.3]. Code checks the section exists in the template
//     and writes "Section 8.3"; [XREF: Table 2] (or Figure, Appendix) is checked against the document's titles and
//     written with the number the finished document gives it. Anything else becomes [TBD: …] and the section is flagged (dropped_cross_ref).
//   - References. Sections cite published works as [REF: Smith 2021 | 2 | 45] (author and year, the source that
//     lists it, the page). Code finds the full entry in that EVIDENCE source, numbers the references in order of
//     first use (or author-year, per the policy), and writes the References section. A reference it can't find in
//     the evidence becomes [TBD: …] and the section is flagged (invented_citation).
//   - Abbreviations. Every abbreviation used must be spelled out somewhere ("Full Name (FN)"). Common ones (US, FDA,
//     HIV…) need none; one the drafter missed that is in the standard glossary is spelled out by code at its first
//     use; the rest are flagged (undefined_acronym). If the template has an abbreviations section, code writes the list.
//   - Contents. If the template has a contents section, code writes it from the template's headings.
//   - Fact consistency. The sample size and protocol number in every section are compared with the fact sheet;
//     a different value is flagged (number_drift).

import type { FactSheet, IndexedSource } from './fact-sheet.js'
import { COMMON_ABBREVIATIONS, MEANINGS_BY_FIELD, NOT_ABBREVIATIONS, STANDARD_GLOSSARY } from './abbreviation-glossary.js'
import { checkCitations, type CitationCheckReport } from './citation-check.js'
import { isListOfTablesTitle, numberedItems, type NumberedItem } from './list-of-tables.js'

export type ReferenceStyle = 'numbered' | 'author_year'

export interface FinishSection { id: string; number: string; title: string; html: string }

export interface FinishInput {
  /** Every template section, in template order, with its current text. */
  sections:      FinishSection[]
  /** The document's sources, indexed by page (examples are never used for references). */
  sources:       IndexedSource[]
  /** False when the sources' numbers can't be relied on (a file is gone and its place is unknown): the citation
   *  check is then left out rather than run against the wrong files. Default true. */
  sourceNumbersKnown?: boolean
  referenceStyle: ReferenceStyle
  factSheet:     FactSheet | null
  builtByCode:   Array<{ number: string; kind: string }>
  options:       { crossReferences?: boolean; references?: boolean; abbreviations?: boolean; factConsistency?: boolean }
  /** The document's and project's titles: a word in capitals there (a study or brand name) is a name, not an abbreviation. */
  names?:        string[]
}

export interface FinishReport {
  crossReferences: { resolved: number; broken: Array<{ section: string; target: string }> }
  references:      { cited: number; listed: number; notFound: Array<{ section: string; citation: string }> }
  /** Abbreviations the drafter left undefined that code spelled out: fromSources as the evidence sources do,
   *  fromGlossary from the standard glossary. */
  abbreviations:   { defined: number; undefined: Array<{ acronym: string; sections: string[] }>; fromGlossary: string[]; fromSources: string[] }
  mismatches:      Array<{ section: string; fact: string; expected: string; found: string }>
  /** Citations to look at (citation-check.ts). Reported only: nothing is changed or flagged for these. */
  citationCheck?:  CitationCheckReport
}

export interface FinishResult {
  /** New text for the sections that changed. */
  html:   Map<string, string>
  /** Flags to add, per section id. */
  flags:  Map<string, string[]>
  report: FinishReport
}

const REF = /\[REF:\s*([^\]]+?)\s*\]/gi
const XREF = /\[XREF:\s*([^\]]+?)\s*\]/gi

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// ---------------------------------------------------------------- cross-references

const xrefTarget = (target: string) => target.replace(/^(section|sect\.?|§)\s*/i, '').trim()

const ITEM = /^(table|figure|fig\.?|appendix)\s*[\s\-–]\s*([A-Z]?\d+(?:[.\-–]\d+)*|[IVX]+|[A-Z])(?![\w])(?!\s+(?:of|in|from)\b)/i

/** "Table 2", "Figure 1" or "Appendix A" as the finished document numbers it, when there is one; null otherwise. A
 *  plain "Table 1" that gets its section's number ("Table 1.3-1") is the one of the section that refers to it, or the
 *  only one there is. `renumbers`: the document has a list of tables, so tables are renumbered after this step. */
function resolveItem(target: string, from: FinishSection, items: NumberedItem[], renumbers: boolean): string | null {
  const m = ITEM.exec(target.trim())
  if (!m) return null
  const kind = /^fig/i.test(m[1]!) ? 'figure' : m[1]!.toLowerCase() as NumberedItem['kind']
  const same = (n: string) => n.replace(/–/g, '-').toLowerCase() === m[2]!.replace(/–/g, '-').toLowerCase()
  const word = kind.charAt(0).toUpperCase() + kind.slice(1)
  const own = items.filter(i => i.kind === kind)
  if (!renumbers) return own.some(i => same(i.was ?? i.number)) ? `${word} ${m[2]}` : null
  const hit = own.find(i => same(i.number))
  if (hit) return `${word} ${hit.number}`
  const drafted = own.filter(i => i.was !== undefined && same(i.was))
  const pick = drafted.find(i => i.sectionId === from.id) ?? (drafted.length === 1 ? drafted[0] : undefined)
  return pick ? `${word} ${pick.number}` : null
}

function resolveXref(target: string, sections: FinishSection[]): FinishSection | null {
  const t = xrefTarget(target)
  const byNumber = sections.find(s => s.number.trim() === t.replace(/\.$/, ''))
  if (byNumber) return byNumber
  const nt = norm(t)
  return sections.find(s => norm(s.title) === nt) ?? sections.find(s => nt.length >= 6 && norm(s.title).includes(nt)) ?? null
}

/**
 * A sub-heading the AI numbered inside a template section, e.g. "10.4.3 Secondary Efficacy Analyses" in §10.4: the
 * target number, when the nearest template section above it has that heading. Not there → null (still broken).
 */
function resolveSubHeading(target: string, sections: FinishSection[], htmlOf: (s: FinishSection) => string): string | null {
  const t = xrefTarget(target).replace(/\.$/, '')
  if (!/^\d+(\.\d+){2,}$/.test(t)) return null
  const parts = t.split('.')
  for (let n = parts.length - 1; n >= 1; n--) {
    const parent = sections.find(s => s.number.trim() === parts.slice(0, n).join('.'))
    if (!parent) continue
    // The number at the start of a heading: followed by its title, not by "]" (another marker) or more digits.
    const heading = new RegExp(`(^|\\s)${t.replace(/\./g, '\\.')}\\.?\\s+\\p{Lu}`, 'u')
    return heading.test(text(htmlOf(parent))) ? t : null
  }
  return null
}

// ---------------------------------------------------------------- references

export interface Citation { citation: string; sources: number[]; page: number | null }

/**
 * A [REF: …] marker's parts, however the drafter filled them in: "source | 1", "Smith 2021 | 2 | 45",
 * "source | 1 | Table 2", "Smith | 3 | pp. 4–5", "literature | Smith | 3 | 1", "source | 1, 2". Only the source number
 * and a page are used; any other detail about where it is ("Table 2", "background") is left out.
 */
export function parseCitation(body: string): Citation {
  const parts = body.split('|').map(p => p.trim()).filter(Boolean)
  // The kind of citation written in front of it.
  if (parts.length > 1 && /^(?:literature|ref)$/i.test(parts[0]!)) parts.shift()
  const citation = parts.shift() ?? ''
  const number = /^(?:sources?\s*)?#?\d+(?:\s*(?:,|;|&|and)\s*\d+)*$/i
  const sources = parts[0] && number.test(parts[0]) ? [...new Set((parts.shift()!.match(/\d+/g) ?? []).map(Number))] : []
  const page = parts.map(p => /^(?:p(?:ages?|p)?\.?\s*)?(\d+)(?:\s*[-–,]\s*\d+)*$/i.exec(p)?.[1]).find(Boolean)
  return { citation, sources, page: page ? Number(page) : null }
}

/**
 * Resolve a [REF: ...] citation to a References-list entry.
 *
 * Two kinds of citation are supported:
 *
 *   1. DIRECT SOURCE citation — [REF: source | <N>] where N is the
 *      1-based index of the attached source. Returns that source's
 *      title verbatim, to be listed in the References section as
 *      "the attached source itself." Example: a protocol drafted from
 *      an exemplar protocol PDF cites the PDF with [REF: source | 1],
 *      and the References list carries the PDF's title. Example
 *      sources are never usable as direct-source citations.
 *
 *   2. LITERATURE citation (classical) — [REF: <Author> <Year> | <N> | <page>]
 *      where the finishing pass looks up the reference-list entry
 *      inside source N's page text. The author + year must both be
 *      extractable; sourceNo + page are optional and narrow the search.
 */
export function findReference(sources: IndexedSource[], citation: string, sourceNo: number | null, page: number | null): string | null {
  // (1) Direct source citation: literal "source" sentinel + a source number.
  if (citation.trim().toLowerCase() === 'source' && sourceNo !== null) {
    const src = sources.find(s => !s.example && s.no === sourceNo)
    return src ? src.title : null
  }
  // (2) Classical literature citation: Author + Year in a source's reference list.
  const cited = citationText(citation)
  const year = cited.match(YEAR)?.[0]
  const author = cited.replace(new RegExp(YEAR.source, 'g'), ' ').match(/\p{Lu}[\p{L}'’-]+/u)?.[0]
  if (!author) return null
  const evidence = sources.filter(s => !s.example && (sourceNo === null || s.no === sourceNo))
  const pagesOf = (src: IndexedSource) => page && src.pages[page - 1] !== undefined ? [page, ...src.pages.map((_, i) => i + 1).filter(p => p !== page)] : src.pages.map((_, i) => i + 1)
  // First the entry with both the author and the year.
  if (year) {
    for (const src of evidence) for (const p of pagesOf(src)) {
      const entry = entryIn(src.pages[p - 1]!, author, year)
      if (entry) return entry
    }
  }
  // Then, when the source's reference list gives no years ("Lahiri BB … Infrared Physics & Technology 55; 221-235"),
  // the entry under that author with no year of its own: by surname alone, and only inside the reference list, so a
  // sentence that starts with the name ("Health Canada defines …") is never taken for the entry. An entry that has
  // a different year from the citation's is not this reference.
  for (const src of evidence) for (const p of pagesOf(src)) {
    const listBefore = src.pages.slice(0, p - 1).some(t => REFERENCE_HEADING.test(t))
    const entry = entryIn(src.pages[p - 1]!, author, null, listBefore, year)
    if (entry) return entry
  }
  return null
}

const YEAR = /\b(?:19|20)\d{2}[a-z]?\b/
/** A reference list's heading: "References", "5. Reference list (as cited by the sponsor)", "Bibliography" … */
const REFERENCE_HEADING = /^\s*(?:\[?\d+\]?\.?\s*)?(?:references?(?:\s+list)?|bibliography|literature\s+cited)\b/im

/** The citation without a doubled marker word the drafter sometimes leaves in ("REF: Health Canada"). */
const citationText = (citation: string) => citation.replace(/^\s*(?:REF|literature)\s*[:|]\s*/i, '').trim()

/** How a citation reads in the text: without a year its reference-list entry doesn't give (one the drafter added). */
export function citationLabel(citation: string, entry: string): string {
  const label = citationText(citation).replace(/\s+/g, ' ')
  return YEAR.test(entry) ? label : label.replace(new RegExp(`\\s*${YEAR.source}`, 'g'), '').trim() || label
}

/**
 * Why a citation matched nothing, in the words of its TBD. A direct citation of an attached file ("source | n")
 * names what n pointed at, so the writer knows whether to fix the source's role or find the reference; anything
 * else is a reference the evidence does not list.
 */
export function unmatchedReason(sources: IndexedSource[], citation: string, sourceNo: number | null): string {
  if (citation.trim().toLowerCase() !== 'source') return 'not found in the evidence'
  if (sourceNo === null) return 'no source number given'
  const src = sources.find(s => s.no === sourceNo)
  if (!src) return `source ${sourceNo} is not attached`
  // The title goes into the HTML inside a [TBD: …] marker: escaped, and without brackets that would end it.
  if (src.example) return `source ${sourceNo} (${escape(src.title.replace(/[[\]]/g, ''))}) is an example, not evidence`
  return 'not found in the evidence'
}

/**
 * The reference-list entry under `author` on this page. With a year: the entry must contain it. Without (`year` null):
 * the entry below a reference-list heading (on this page, or `listBefore` when the list began on an earlier page) that
 * has no year, or any year when the citation gives none (`citedYear`).
 */
function entryIn(pageText: string, author: string, year: string | null, listBefore = false, citedYear?: string): string | null {
  const lines = pageText.split('\n')
  // A reference-list entry starts with its author (after any "12." or "[12]"); a line that only mentions the
  // author mid-sentence is the text citing it, not the entry.
  // A numbered entry ("13. Global Initiative for Asthma. GINA report 2023.") may name the author anywhere.
  const name = author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const startsWithAuthor = new RegExp(`^\\s*(?:\\[\\d+\\]|\\d+\\.)?\\s*${name}([^\\p{L}]|$)`, 'u')
  const numberedWithAuthor = new RegExp(`^\\s*(?:\\[\\d+\\]|\\d+\\.)\\s.*(^|[^\\p{L}])${name}([^\\p{L}]|$)`, 'u')
  for (let i = 0; i < lines.length; i++) {
    if (!startsWithAuthor.test(lines[i]!) && !numberedWithAuthor.test(lines[i]!)) continue
    // The entry runs on until the next entry starts ("13." / "[13]", or in an unnumbered list "Surname AB,"), a blank
    // line, or 6 lines.
    let entry = lines[i]!.trim()
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      const next = lines[j]!.trim()
      if (!next || /^(\[\d+\]|\d+\.)\s/.test(next) || /^\p{Lu}[\p{L}'’-]+,?\s+\p{Lu}{1,3}[,.]/u.test(next)) break
      entry += ` ${next}`
    }
    const clean = () => entry.replace(/^(\[\d+\]|\d+\.)\s*/, '').replace(/\s+/g, ' ').slice(0, 500)
    if (year !== null) { if (entry.includes(year)) return clean(); continue }
    const inList = listBefore || lines.slice(0, i).some(l => REFERENCE_HEADING.test(l))
    if (inList && (!citedYear || !YEAR.test(entry))) return clean()
  }
  return null
}

// ---------------------------------------------------------------- abbreviations

// "thyroid-stimulating hormone (TSH)" or "… [TSH]".
const DEFINITION = /((?:\p{L}[\p{L}'’-]*[\s-]+){0,7}\p{L}[\p{L}'’-]*)\s+[([](\p{Lu}[\p{Lu}\p{N}-]{1,9}s?)[)\]]/gu
// A list or table footnote: "TSH = thyroid-stimulating hormone".
const DEFINITION_LIST = /(?<![\p{L}\p{N}])(\p{Lu}[\p{Lu}\p{N}-]{1,9})\s*=\s*(\p{L}[\p{L}'’-]*(?:[\s-]+\p{L}[\p{L}'’-]*){0,7})/gu
const ACRONYM = /\b(\p{Lu}[\p{Lu}\p{N}]*\p{Lu}[\p{Lu}\p{N}]*)(s?)\b/gu
const ALWAYS_OK = new Set(['TBD', 'REF', 'XREF', 'II', 'III', 'IV', 'VI', 'VII', 'VIII', 'IX', 'XI', 'XII', ...COMMON_ABBREVIATIONS])
/** A word written in capitals, not an abbreviation: a placeholder ("XXXX"), a watermark, a degree, a file type. */
const notAbbreviation = (a: string) => /^X{2,}$/.test(a) || NOT_ABBREVIATIONS.has(a)
/** A placeholder still to fill ("[TBD: IND number]"): what it names is not yet text of the document. */
const PLACEHOLDER_MARKER = /\[\s*(?:TBD|TBC)\b[^\]]*\]/gi

const plainWords = (s: string) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
const SMALL_WORDS = new Set(['of', 'and', 'for', 'the', 'in', 'to', 'with', 'on', 'or', 'a', 'an', 'by'])

/** The last words of `before` whose first letters spell the abbreviation ("the" in front and small words inside are
 *  allowed), or null: without that the words before a bracket are not taken for its full form. */
function fullFormFor(acronym: string, before: string): string | null {
  const letters = acronym.toLowerCase()
  if (!/^\p{L}{2,}$/u.test(letters)) return null
  const words = [...before.matchAll(/\p{L}[\p{L}'’]*/gu)]
  for (let n = letters.length; n <= Math.min(words.length, letters.length + 3); n++) {
    const last = words.slice(-n)
    const initials = (w: typeof last) => w.map(m => m[0]![0]!.toLowerCase()).join('')
    if (SMALL_WORDS.has(last[0]![0]!.toLowerCase())) continue
    if (initials(last) === letters || initials(last.filter(m => !SMALL_WORDS.has(m[0]!.toLowerCase()))) === letters) {
      return before.slice(last[0]!.index!).replace(/\s+/g, ' ').trim()
    }
  }
  return null
}

/** How the evidence sources themselves spell out an abbreviation. One they spell out in two ways is left out. */
function definedInSources(sources: readonly IndexedSource[]): Map<string, string> {
  const found = new Map<string, string | null>()
  for (const src of sources) {
    if (src.example) continue
    for (const page of src.pages) {
      for (const m of page.replace(/\s+/g, ' ').matchAll(DEFINITION)) {
        const acronym = m[2]!.replace(/s$/, '')
        const full = fullFormFor(acronym, m[1]!)
        if (!full) continue
        const earlier = found.get(acronym)
        if (earlier === undefined) found.set(acronym, full)
        // A plural is the same words ("adverse events (AEs)").
        else if (earlier !== null && plainWords(earlier).trim().replace(/s$/, '') !== plainWords(full).trim().replace(/s$/, '')) found.set(acronym, null)
        else if (earlier !== null && full.length < earlier.length) found.set(acronym, full)
      }
    }
  }
  return new Map([...found].flatMap(([a, f]) => (f ? [[a, f] as [string, string]] : [])))
}

/**
 * The section HTML with the first use of `acronym` spelled out ("RECIST" → "Response Evaluation Criteria in Solid
 * Tumors (RECIST)"), or null when its only uses are in a heading, a [marker] or a bracket of abbreviations ("(ECOG PS)").
 */
function spellOutFirstUse(html: string, acronym: string, full: string): string | null {
  const parts = html.split(/(<[^>]+>)/)
  const use = new RegExp(`(?<![\\p{L}\\p{N}])${acronym}(s?)(?![\\p{L}\\p{N}])`, 'gu')
  let inHeading = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!
    if (part.startsWith('<')) {
      if (/^<h[1-6]\b/i.test(part)) inHeading = true
      else if (/^<\/h[1-6]>/i.test(part)) inHeading = false
      continue
    }
    if (inHeading) continue
    for (const m of part.matchAll(use)) {
      const before = part.slice(0, m.index!)
      const open = (c: string, d: string) => before.split(c).length - before.split(d).length
      if (open('[', ']') > 0) continue
      // "(ECOG PS)" already explains the words before it; "(RECIST v1.1)" or "(per RECIST)" does not.
      if (open('(', ')') > 0) {
        const close = part.indexOf(')', m.index!)
        const inside = part.slice(before.lastIndexOf('(') + 1, close === -1 ? undefined : close)
        if (/^[\p{Lu}\p{N}\s-]*$/u.test(inside)) continue
      }
      // At the start of a sentence the full form starts with a capital ("Serious adverse events (SAEs) are …").
      const sentenceStart = /[.!?]\s+$/.test(before) || (before.trim() === '' && /^<(p|li|td|th|div|br)\b/i.test(parts[i - 1] ?? ''))
      const shown = sentenceStart ? full.charAt(0).toUpperCase() + full.slice(1) : full
      parts[i] = `${before}${escape(shown)}${m[1]} (${acronym}${m[1]})${part.slice(m.index! + m[0]!.length)}`
      return parts.join('')
    }
  }
  return null
}

// ---------------------------------------------------------------- table of contents

/** The table of contents: every other section as "number title", in template order. Built right after the
 *  sections are drafted (finishing-run.ts buildTableOfContents) and again by finishing. The Final Document PDF
 *  prints this list as it is and only adds the page numbers; nothing is written at export. */
export function tableOfContentsHtml(sections: ReadonlyArray<{ id: string; number: string; title: string }>, selfId: string): string {
  return `<ul>${sections.filter(x => x.id !== selfId).map(x => `<li>${escape(x.number)} ${escape(x.title)}</li>`).join('')}</ul>`
}

// The list of tables, figures and appendices: list-of-tables.ts.

// ---------------------------------------------------------------- the whole pass

export function finishDocument(input: FinishInput): FinishResult {
  const { sections, options } = input
  const codeBuilt = new Map(input.builtByCode.map(b => [b.number, b.kind]))
  const html = new Map<string, string>()
  const flags = new Map<string, string[]>()
  const flag = (id: string, code: string) => flags.set(id, [...new Set([...(flags.get(id) ?? []), code])])
  const report: FinishReport = {
    crossReferences: { resolved: 0, broken: [] },
    references: { cited: 0, listed: 0, notFound: [] },
    abbreviations: { defined: 0, undefined: [], fromGlossary: [], fromSources: [] },
    mismatches: [],
  }
  const current = (s: FinishSection) => html.get(s.id) ?? s.html
  const drafted = sections.filter(s => !codeBuilt.has(s.number.trim()))

  // Before the markers become numbers: does each cited source hold what the sentence says?
  if (options.references) {
    // A report only, so a failure in it must not stop finishing.
    try { report.citationCheck = checkCitations(drafted, input.sources, { numbersKnown: input.sourceNumbersKnown }) } catch { /* left out of the report */ }
  }

  const listSection = sections.find(s => isListOfTablesTitle(s.title))
  const items = options.crossReferences ? numberedItems(sections, listSection?.id ?? '') : []

  // References first (in document order), so numbering follows first use.
  const listed = new Map<string, { entry: string; label: string; n: number }>()
  for (const s of drafted) {
    let out = current(s)
    if (options.crossReferences) {
      out = out.replace(XREF, (_m, target: string) => {
        const item = resolveItem(target, s, items, !!listSection)
        if (item) { report.crossReferences.resolved++; return item }
        const hit = resolveXref(target, sections)
        if (hit) { report.crossReferences.resolved++; return `Section ${hit.number}` }
        const sub = resolveSubHeading(target, sections, current)
        if (sub) { report.crossReferences.resolved++; return `Section ${sub}` }
        report.crossReferences.broken.push({ section: s.number, target })
        flag(s.id, 'dropped_cross_ref')
        return `[TBD: cross-reference to “${escape(target)}”]`
      })
    }
    if (options.references) {
      out = out.replace(REF, (marker: string, body: string) => {
        // "[REF: TBD: reference needed]": the drafter had no reference to cite. A TBD to fill, not an invented citation.
        if (/^(TBD|TBC)\b/i.test(body.trim())) return `[${body.trim()}]`
        const { citation, sources: cited, page } = parseCitation(body)
        if (!citation) return marker
        // "source | 1, 2" cites each of them; a published work is one reference, whichever source lists it.
        const direct = citation.toLowerCase() === 'source' && cited.length > 1
        return (direct ? cited : [cited.length === 1 ? cited[0]! : null]).map((src) => {
          report.references.cited++
          const entry = findReference(input.sources, citation, src, page)
          if (!entry) {
            report.references.notFound.push({ section: s.number, citation })
            flag(s.id, 'invented_citation')
            return `[TBD: reference for “${escape(citation)}” — ${unmatchedReason(input.sources, citation, src)}]`
          }
          const key = norm(entry)
          let ref = listed.get(key)
          if (!ref) {
            ref = { entry, label: citationLabel(citation, entry), n: listed.size + 1 }
            listed.set(key, ref)
          }
          return input.referenceStyle === 'author_year' ? `(${escape(ref.label)})` : `[${ref.n}]`
        }).join(' ')
      })
    }
    if (out !== s.html) html.set(s.id, out)
  }
  report.references.listed = listed.size

  // Abbreviations: defined anywhere, used where.
  const defined = new Map<string, string>()
  const usedIn = new Map<string, Set<string>>()
  if (options.abbreviations) {
    // Names: a word of 4+ letters that the document or its sources also write in ordinary case (a brand or a
    // study name) is a name in capitals, not an abbreviation; so is a 4+ letter word of the document's or project's title.
    const names = new Set<string>()
    const addNames = (t: string, any: boolean) => {
      for (const m of t.matchAll(/(?<![\p{L}\p{N}])(\p{Lu}\p{L}+)(?![\p{L}\p{N}])/gu)) {
        const w = m[1]!
        if (w.length >= 4 && (any || /\p{Ll}/u.test(w))) names.add(w.toUpperCase())
      }
    }
    for (const n of input.names ?? []) if (n) addNames(n, true)
    for (const s of drafted) addNames(text(current(s)), false)
    for (const src of input.sources) for (const page of src.pages) addNames(page, false)
    for (const s of drafted) {
      const t = text(current(s)).replace(PLACEHOLDER_MARKER, ' ')
      for (const m of t.matchAll(DEFINITION)) {
        const acronym = m[2]!.replace(/s$/, '')
        // "an adverse event (AE)": the definition is about as many words as the abbreviation has letters.
        const words = m[1]!.trim().split(/[\s-]+/)
        const letters = acronym.replace(/[^\p{Lu}]/gu, '').length
        if (!defined.has(acronym)) defined.set(acronym, words.slice(-Math.max(1, Math.min(words.length, letters))).join(' '))
      }
      for (const m of t.matchAll(DEFINITION_LIST)) {
        // "TSH = thyroid-stimulating hormone; …": the full form is about as many words as the abbreviation has letters.
        const acronym = m[1]!
        const letters = acronym.replace(/[^\p{Lu}]/gu, '').length
        const words = m[2]!.trim().split(/[\s-]+/)
        if (!defined.has(acronym)) defined.set(acronym, words.slice(0, Math.max(1, Math.min(words.length, letters))).join(' '))
      }
      for (const m of t.matchAll(ACRONYM)) {
        const a = m[1]!
        if (a.length < 2 || a.length > 8 || ALWAYS_OK.has(a) || notAbbreviation(a) || names.has(a)) continue
        // A brand ("BRAND®") is a name.
        if (/^[®™]/.test(t[m.index! + m[0]!.length] ?? '')) continue
        // A study or product code ("Study GO30081", "MK3475") is an identifier, not an abbreviation.
        if (/\d{2,}/.test(a)) continue
        // Part of a code such as "MP-301" or "NCT-0123", not an abbreviation.
        const after = t[m.index! + m[0]!.length] ?? ''
        const before = t[m.index! - 1] ?? ''
        if (/[-/\d]/.test(after) || before === '-' || before === '/') continue
        // A heading or phrase in capitals ("INCLUSION CRITERIA") is not an abbreviation.
        const around = t.slice(Math.max(0, m.index! - 25), m.index! + a.length + 25)
        if ((around.match(/\b\p{Lu}{3,}\b/gu) ?? []).length > 1 && /\b\p{Lu}{4,}\s+\p{Lu}{4,}\b/u.test(around)) continue
        // A trial's name ("the EXAMPLE trial") or a regulation citation ("21 CFR Part 11") is not an abbreviation to define.
        const rest = t.slice(m.index! + m[0]!.length, m.index! + m[0]!.length + 12)
        if (/^\s+(?:trials?|stud(?:y|ies))\b/i.test(rest)) continue
        if (/\d\s$/.test(t.slice(Math.max(0, m.index! - 2), m.index!)) && /^\s+(?:Part|§)/.test(rest)) continue
        usedIn.set(a, new Set([...(usedIn.get(a) ?? []), s.id]))
      }
    }
    const inSources = definedInSources(input.sources)
    const evidenceText = plainWords(input.sources.filter(s => !s.example).flatMap(s => s.pages).join(' '))
    for (const [acronym, ids] of usedIn) {
      if (defined.has(acronym)) continue
      // As the document's own evidence spells it out, else as the standard glossary does: at its first use, in
      // document order. One that means different things is used only when the evidence settles which.
      const meant = (MEANINGS_BY_FIELD[acronym] ?? []).filter(f => evidenceText.includes(plainWords(f)))
      const full = inSources.get(acronym) ?? STANDARD_GLOSSARY[acronym] ?? (meant.length === 1 ? meant[0] : undefined)
      if (full) {
        for (const s of drafted.filter(x => ids.has(x.id))) {
          const out = spellOutFirstUse(current(s), acronym, full)
          if (out) { html.set(s.id, out); break }
        }
        defined.set(acronym, full)
        ;(inSources.has(acronym) ? report.abbreviations.fromSources : report.abbreviations.fromGlossary).push(acronym)
        continue
      }
      report.abbreviations.undefined.push({ acronym, sections: sections.filter(s => ids.has(s.id)).map(s => s.number) })
      // It needs spelling out once, at its first use: only that section is flagged (the report lists them all).
      const first = drafted.find(x => ids.has(x.id))
      if (first) flag(first.id, 'undefined_acronym')
    }
    report.abbreviations.defined = defined.size
  }

  // Fact consistency against the fact sheet.
  if (options.factConsistency && input.factSheet) {
    const fact = (key: string) => input.factSheet!.facts.find(f => f.key === key && f.status === 'verified')
    const size = fact('sample_size')
    const n = size ? Number((size.value.replace(/(\d),(\d{3})/g, '$1$2').match(/\d+/) ?? [])[0]) : NaN
    const protocol = fact('protocol_number')
    for (const s of drafted) {
      const t = text(current(s))
      if (Number.isFinite(n)) {
        for (const m of t.matchAll(/\b(?:total of|approximately|up to|planned|enrol\w*|randomi[sz]\w*)\b[^.]{0,40}?\b(\d{1,3}(?:,\d{3})+|\d+)\s+(?:(?:healthy|adult)\s+){0,2}(?:participants|subjects|patients|volunteers|individuals|people)\b/gi)) {
          const found = Number(m[1]!.replace(/,/g, ''))
          // "approximately 300 participants per arm" is a share of the total, not the total.
          const after = t.slice(m.index! + m[0]!.length, m.index! + m[0]!.length + 40)
          if (/^\s*(?:per|in each|for each|each|in every)\s+(?:treatment\s+)?(?:arm|group|cohort)\b|^\s*each\b/i.test(after)) continue
          // Another, earlier study ("a prior Phase I/II program in which approximately 420 participants were exposed")
          // is not this study's sample size.
          const from = t.lastIndexOf('.', m.index!) + 1
          const to = t.indexOf('.', m.index! + m[0]!.length)
          const sentence = t.slice(from, to === -1 ? undefined : to)
          if (/\b(?:prior(?!\s+to\b)|previous(?:ly)?|earlier|completed)\b|\b(?:were|have been|had been)\s+(?:exposed|treated|dosed|enrol\w*|randomi[sz]ed)\b/i.test(sentence)) continue
          if (found !== n) {
            report.mismatches.push({ section: s.number, fact: size!.label, expected: size!.value, found: m[0]!.trim() })
            flag(s.id, 'number_drift')
          }
        }
      }
      if (protocol) {
        const expected = norm(protocol.value).replace(/ /g, '')
        for (const m of t.matchAll(/\bprotocol\s+(?:number\s+|no\.?\s+|code\s+)?([A-Z]{1,8}[- ]?\d[\w-]*)/g)) {
          if (norm(m[1]!).replace(/ /g, '') !== expected) {
            report.mismatches.push({ section: s.number, fact: protocol.label, expected: protocol.value, found: m[1]! })
            flag(s.id, 'number_drift')
          }
        }
      }
    }
  }

  // Sections built by code.
  for (const s of sections) {
    const kind = codeBuilt.get(s.number.trim())
    if (kind === 'references' && options.references) {
      const refs = [...listed.values()]
      const body = refs.length === 0
        ? '<p>No references are cited in this document.</p>'
        : input.referenceStyle === 'author_year'
          ? `<ul>${refs.sort((a, b) => a.entry.localeCompare(b.entry)).map(r => `<li>${escape(r.entry)}</li>`).join('')}</ul>`
          : `<ol>${refs.sort((a, b) => a.n - b.n).map(r => `<li>${escape(r.entry)}</li>`).join('')}</ol>`
      if (body !== s.html) html.set(s.id, body)
    } else if (kind === 'abbreviations' && options.abbreviations) {
      const rows = [...defined.entries()].sort(([a], [b]) => a.localeCompare(b))
      const body = rows.length === 0
        ? '<p>No abbreviations are used in this document.</p>'
        : `<table><thead><tr><th>Abbreviation</th><th>Definition</th></tr></thead><tbody>${rows.map(([a, d]) => `<tr><td>${escape(a)}</td><td>${escape(d)}</td></tr>`).join('')}</tbody></table>`
      if (body !== s.html) html.set(s.id, body)
    } else if (kind === 'toc') {
      const body = tableOfContentsHtml(sections, s.id)
      if (body !== s.html) html.set(s.id, body)
    }
  }

  return { html, flags, report }
}

/** What a section is told about markers when the plan's finishing uses them. */
export function markerInstructions(options: FinishInput['options'], outline: Array<{ number: string; title: string }>): string {
  const parts: string[] = []
  if (options.crossReferences) {
    parts.push(
      'CROSS-REFERENCES: to refer the reader to another part of this document, write [XREF: <section number>] using a number from the outline below, for example "see [XREF: 8.3]". Never type a section, table or appendix number yourself.',
      'For a table, figure or appendix, refer to the section it is in. Only when this section or an earlier one gives its number, write that: [XREF: Table 2], [XREF: Appendix A].',
      `Outline of this document:\n${outline.map(s => `${s.number} ${s.title}`).join('\n')}`,
    )
  }
  if (options.references) {
    parts.push([
      'REFERENCES: this document has TWO kinds of citation marker. Use whichever fits the claim; both become numbered entries in the References section.',
      '',
      '1) DIRECT SOURCE — when a statement is drawn directly from one of the attached EVIDENCE sources (the protocol, CSR, SAP, label, etc. itself, not a reference inside it), put [REF: source | <source number>] right after the statement. Example: a claim taken from attached source #1 → [REF: source | 1]. The finishing pass lists that attached document under References.',
      '',
      '2) LITERATURE — when a statement relies on a published work (article, guideline, label) that an EVIDENCE source itself cites in its own reference list, put [REF: <first author surname> <year> | <source number> | <page of that source listing the reference>] right after it. Example: [REF: Smith 2021 | 2 | 45]. Write the year only when that reference-list entry gives one; when it gives none, use the surname alone, e.g. [REF: Smith | 2 | 45] — never add a year from memory. Cite only literature that is actually listed in an EVIDENCE source; never from memory and never from an EXAMPLE source.',
      '',
      'CHOOSING THE SOURCE: cite only the source the statement was actually taken from, by its number in the attached sources list. Do not cite a source for something it does not mention. This only decides which number to write: never add a [TBD] because of it.',
      '',
      'Do not write a reference list or numbered citations yourself — the finishing pass builds the References section. If a statement needs a reference you cannot find in any attached source, write [TBD: reference needed] (no [REF: ...] marker).',
    ].join('\n'))
  }
  if (options.abbreviations) {
    parts.push('ABBREVIATIONS: spell out every abbreviation the first time this section uses it, full form first: "Response Evaluation Criteria in Solid Tumors (RECIST)", "Eastern Cooperative Oncology Group performance status (ECOG PS)". After that, use the abbreviation alone. '
      + `These are known to every reader and need no full form: ${[...COMMON_ABBREVIATIONS].join(', ')}. A trial's name (for example "the EXAMPLE trial") is not an abbreviation.`)
  }
  return parts.join('\n\n')
}
