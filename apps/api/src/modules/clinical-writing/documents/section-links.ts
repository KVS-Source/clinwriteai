// Cross-references between sections as links (2026-12-18): "see Section 1.1", "Sections 1.2 and 1.3", "§3", and "Table 2"
// or "Figure 1" when that table or figure is in another section. Found in the text each time it is shown, so the saved
// text stays plain and the links always follow the document's current sections, whoever wrote the reference.
// Pure functions, kept as two identical copies:
//   apps/web/src/screens/clinical-writing/sectionLinks.ts               (the editor)
//   apps/api/src/modules/clinical-writing/documents/section-links.ts    (the Final Document PDF)
// Change both; section-links.test.ts (API) fails when they differ.

export interface LinkSection { id: string; number: string; title: string }
/** A numbered table / figure and the section it is in (from list-of-tables numberedItems). */
export interface LinkItem { kind: 'table' | 'figure' | 'appendix'; number: string; sectionId: string | null }
/** Characters [start, end) of the text that open section `sectionId`. */
export interface SectionLink { start: number; end: number; sectionId: string }

const NUM = String.raw`\d+(?:\.\d+)*`
const ITEM_NUM = String.raw`[A-Z]?\d+(?:[.\-–]\d+)*`
const JOIN = String.raw`\s*(?:,|&|\band\b|\bor\b|\bto\b|–|-)\s*`
const SECTION_REF = new RegExp(String.raw`(?<!\w)(Sections?|Sect\.|§§?)\s*(${NUM})((?:${JOIN}(?:§\s*)?${NUM})*)`, 'gi')
const ITEM_REF = new RegExp(String.raw`\b(Tables?|Figures?|Figs?\.)\s+(${ITEM_NUM})((?:${JOIN}${ITEM_NUM})*)(?![\w])`, 'gi')

/** A reference to another document ("Section 5 of the Investigator's Brochure", "ICH E6 Section 4.8") is not linked. */
const ELSEWHERE_AFTER = /^\.?\s+of\s+(?!this\b|sections?\b|sect\.|§|tables?\b|figures?\b|appendi)/i
const ELSEWHERE_BEFORE = /(?:\bICH\s*[A-Z]\d+(?:\s*\(R\d+\))?|\bCFR|\bSmPC|\bIB|\bBrochure|\bguidelines?|\bguidance|\bAnnex|\bDirective|\bRegulation)\s*,?\s*$/i

const clean = (n: string) => n.trim().replace(/^§/, '').replace(/\.$/, '')
const dash = (n: string) => n.replace(/–/g, '-').toLowerCase()

/** The section a "Section x.y" number opens: that section, or for a numbered heading inside one ("10.4.3" written in
 *  §10.4) the nearest section above it. Null when there is none. */
function sectionOf(n: string, sections: readonly LinkSection[]): LinkSection | null {
  const byNumber = (x: string) => sections.find(s => clean(s.number) === x) ?? null
  const exact = byNumber(n)
  if (exact) return exact
  const parts = n.split('.')
  if (parts.length < 3) return null
  for (let k = parts.length - 1; k >= 2; k--) {
    const parent = byNumber(parts.slice(0, k).join('.'))
    if (parent) return parent
  }
  return null
}

/**
 * Every cross-reference in `text` (one section's text, as shown) that opens another section of the document. In a list
 * ("Sections 1.2 and 1.3") each number is its own link, the first with its word. A reference to the section the text is
 * in, to a section that doesn't exist, or to another document is left as it is.
 */
export function findSectionLinks(
  text: string, sections: readonly LinkSection[], items: readonly LinkItem[], fromSectionId: string | null,
): SectionLink[] {
  const found: SectionLink[] = []
  const outside = (m: RegExpMatchArray) =>
    ELSEWHERE_AFTER.test(text.slice(m.index! + m[0].length, m.index! + m[0].length + 12)) || ELSEWHERE_BEFORE.test(text.slice(Math.max(0, m.index! - 30), m.index!))
  const add = (start: number, end: number, sectionId: string | null | undefined) => {
    if (sectionId && sectionId !== fromSectionId) found.push({ start, end, sectionId })
  }
  // Each number of a match with where it sits; the first carries the word before it.
  const numbers = (m: RegExpMatchArray, pattern: RegExp) => {
    const out: Array<{ n: string; start: number; end: number }> = []
    const firstAt = m.index! + m[0].indexOf(m[2]!, m[1]!.length)
    out.push({ n: m[2]!, start: m.index!, end: firstAt + m[2]!.length })
    const restAt = firstAt + m[2]!.length
    for (const r of (m[3] ?? '').matchAll(pattern)) out.push({ n: r[0], start: restAt + r.index!, end: restAt + r.index! + r[0].length })
    return out
  }

  for (const m of text.matchAll(SECTION_REF)) {
    if (outside(m)) continue
    for (const x of numbers(m, new RegExp(NUM, 'g'))) add(x.start, x.end, sectionOf(clean(x.n), sections)?.id)
  }
  for (const m of text.matchAll(ITEM_REF)) {
    if (outside(m)) continue
    const kind = /^fig/i.test(m[1]!) ? 'figure' : 'table'
    for (const x of numbers(m, new RegExp(ITEM_NUM, 'g'))) {
      const hit = items.find(i => i.kind === kind && dash(i.number) === dash(x.n))
      add(x.start, x.end, hit?.sectionId)
    }
  }
  return found.sort((a, b) => a.start - b.start)
}
