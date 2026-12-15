// How complete a section's draft is: the share of its items that are written rather than left as a placeholder.
//
// An item is a paragraph, list item or heading, or a table row (a row's label cell is always filled, so a row
// counts as missing when any of its cells still holds a placeholder). Header rows and empty items are ignored.
// A section with no text at all is 0% complete.
//
// A placeholder is any bracketed note that isn't a citation or cross-reference: the drafter's "[TBD: …]", the
// template's "[Information Required]", "[Pending]", "[Date]", "[To be designated]" and the like. "[1]", "[1, 3]",
// "[2–4]", "[REF: …]" and "[XREF: …]" are references, not missing information. The signature, date and unknown
// name of an unsigned signature row are filled by signing, so they aren't missing either.
//
// The table of contents is built by code from the headings as soon as the other sections are drafted (worker
// buildTableOfContents); the Final Document PDF prints it as it is, adding only page numbers. Until then the section
// holds the template's note: "auto", no score, and left out of any total. The list of tables, figures and
// appendices is the same: built by code from the captions once drafting ends (worker buildListOfTables).

import { markSignatureCells } from './gap-markers'

const BRACKETED_RE = /\[([^\]]*)\]/g
const REFERENCE_RE = /^\s*(?:x?ref\b|source\b|\d+(?:\s*[,–-]\s*\d+)*\s*$)/i
const AUTO_RE = /\b(?:table of contents|list of (?:tables|figures))\b[^.]*\bgenerated automatically\b[^.]*\bwhen the document is exported\b/i

export interface SectionCompleteness {
  /** 0–100. */
  percent: number
  /** Items with text. */
  total:   number
  /** Items still holding a placeholder. */
  missing: number
  /** Nothing written yet. */
  empty?:  boolean
  /** The table of contents before code builds it; no score. */
  auto?:   boolean
}

// A template note promising content "generated automatically when the document is exported" (other than the table of
// contents, above) is not content: the item is still to be written.
const EXPORT_NOTE_RE = /\bgenerated automatically\b[^.]*\bwhen the document is exported\b/i

function hasPlaceholder(text: string): boolean {
  if (EXPORT_NOTE_RE.test(text)) return true
  for (const m of text.matchAll(BRACKETED_RE)) {
    const inner = m[1] ?? ''
    if (/[a-z]/i.test(inner) && !REFERENCE_RE.test(inner)) return true
  }
  return false
}

/** Several sections taken together (a heading and its sub-sections): items are added up, not percentages averaged.
 *  An empty sub-section counts as one missing item; an auto one is left out. */
export function combineCompleteness(parts: ReadonlyArray<SectionCompleteness>): SectionCompleteness {
  let total = 0
  let missing = 0
  for (const p of parts) {
    if (p.auto) continue
    if (p.empty) { total += 1; missing += 1; continue }
    total += p.total
    missing += p.missing
  }
  if (total === 0) return { percent: 0, total: 0, missing: 0, empty: !parts.every(p => p.auto), auto: parts.length > 0 && parts.every(p => p.auto) }
  return { percent: Math.round(((total - missing) / total) * 100), total, missing }
}

export function sectionCompleteness(html: string | null | undefined): SectionCompleteness {
  const empty: SectionCompleteness = { percent: 0, total: 0, missing: 0, empty: true }
  if (!html || !html.trim()) return empty
  const doc = new DOMParser().parseFromString(`<body>${markSignatureCells(html)}</body>`, 'text/html')
  const whole = (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!whole) return empty
  if (AUTO_RE.test(whole) && whole.length < 400) return { percent: 0, total: 0, missing: 0, auto: true }

  const items: string[] = []
  for (const row of Array.from(doc.querySelectorAll('tr'))) {
    // A header row (only <th> cells) labels the columns; it isn't drafted content.
    if (row.querySelector('td') === null) continue
    items.push(row.textContent ?? '')
  }
  for (const el of Array.from(doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote'))) {
    if (el.closest('table')) continue
    // A list item's own paragraphs are counted once, as the list item.
    if (el.tagName === 'P' && el.closest('li')) continue
    items.push(el.textContent ?? '')
  }
  // Loose text outside any block (rare) counts as one item.
  if (items.length === 0) items.push(whole)
  const filled = items.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (filled.length === 0) return empty
  const missing = filled.filter(hasPlaceholder).length
  return { percent: Math.round(((filled.length - missing) / filled.length) * 100), total: filled.length, missing }
}

// Each section's ancestors by its number (1.2.1 → 1.2 → 1), nearest first. A number whose parent isn't in
// the list (or with no number) stays at the top level. "1.0" and "1." count as "1".
export function sectionAncestors(sections: ReadonlyArray<{ id: string; number: string }>): Map<string, string[]> {
  const norm = (n: string) => n.trim().replace(/(\.0)?\.?$/, '')
  const idByNumber = new Map(sections.map(s => [norm(s.number), s.id]))
  return new Map(sections.map(s => {
    const parts = norm(s.number).split('.')
    const ids: string[] = []
    for (let i = parts.length - 1; i > 0; i--) {
      const id = idByNumber.get(parts.slice(0, i).join('.'))
      if (id && id !== s.id) ids.push(id)
    }
    return [s.id, ids]
  }))
}

/** Every section's draft completeness, as its badge shows it: a heading counts its own text and every sub-section
 *  under it, so "1 Protocol Summary" is only 100 when nothing under §1 is TBD. Used by the section list and the
 *  AI Drafting Report, so the two always show the same number. */
export function completenessBySectionId(
  sections: ReadonlyArray<{ id: string; number: string; contentHtml?: string | null }>,
  ancestors: Map<string, string[]> = sectionAncestors(sections),
): Map<string, SectionCompleteness> {
  const own = new Map(sections.map(s => [s.id, sectionCompleteness(s.contentHtml)] as const))
  const parts = new Map<string, SectionCompleteness[]>(sections.map(s => [s.id, [own.get(s.id)!]]))
  for (const s of sections) for (const a of ancestors.get(s.id) ?? []) parts.get(a)?.push(own.get(s.id)!)
  return new Map(sections.map(s => [s.id, combineCompleteness(parts.get(s.id)!)] as const))
}
