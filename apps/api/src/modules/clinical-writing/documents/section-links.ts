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
// Front matter is numbered i, ii, iii …: "Section ii", "Sections i and ii". Not "i.e.", nor a list marker ("i)").
const ROMAN = String.raw`[ivx]+(?!\w|\.\w)`
const ROMAN_REF = new RegExp(String.raw`(?<!\w)(Sections?\s|Sect\.|§§?)\s*(${ROMAN})((?:${JOIN}(?:§\s*)?${ROMAN})*)`, 'gi')
const ITEM_REF = new RegExp(String.raw`\b(Tables?|Figures?|Figs?\.)\s+(${ITEM_NUM})((?:${JOIN}${ITEM_NUM})*)(?![\w])`, 'gi')

/** A reference to another document is not linked: "Section 5 of the Investigator's Brochure", "ICH E6 Section 4.8",
 *  "CSR §9.3.2", and a source protocol's own numbering ("Protocol body (§5.3.2", "from protocol Section 5.3"). */
const ELSEWHERE_AFTER = /^\.?\s+of\s+(?!this\b|sections?\b|sect\.|§|tables?\b|figures?\b|appendi)/i
const ELSEWHERE_BEFORE = /(?:\bICH\s*[A-Z]\d+(?:\s*\(R\d+\))?|\bCFR|\bSmPC|\bIB|\bBrochure|\bguidelines?|\bguidance|\bAnnex|\bDirective|\bRegulation|(?<!\bthis\s)\b(?:CSR|study\s+report|SAP|statistical\s+analysis\s+plan|protocol))\s*,?\s*$|\bprotocol\s+body\s*\(?\s*$/i
/** What may stand between two references to the same other document: "protocol Section 5.3 or Section 8.1.1". */
const SAME_SOURCE = /^\s*(?:,|&|\/|and\b|or\b)\s*(?:and\b|or\b)?\s*$/i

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
  const endOf = (m: RegExpMatchArray) => m.index! + m[0].length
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

  const refs = [SECTION_REF, ROMAN_REF, ITEM_REF]
    .flatMap(pattern => [...text.matchAll(pattern)].map(m => ({ m, pattern })))
    .sort((a, b) => a.m.index! - b.m.index!)
  let otherDocumentTo = -1   // where the last reference named as another document's ends
  for (const { m, pattern } of refs) {
    const named = ELSEWHERE_BEFORE.test(text.slice(Math.max(0, m.index! - 40), m.index!))
      || (otherDocumentTo >= 0 && SAME_SOURCE.test(text.slice(otherDocumentTo, m.index!)))
    if (named) otherDocumentTo = endOf(m)
    if (named || ELSEWHERE_AFTER.test(text.slice(endOf(m), endOf(m) + 12))) continue
    // "i)" with no "(" before it is a list marker, not Section i.
    if (pattern === ROMAN_REF && text[endOf(m)] === ')' && text.lastIndexOf('(', m.index!) <= text.lastIndexOf(')', m.index!)) continue
    if (pattern !== ITEM_REF) {
      const number = new RegExp(pattern === ROMAN_REF ? ROMAN : NUM, 'g')
      for (const x of numbers(m, number)) add(x.start, x.end, sectionOf(clean(x.n), sections)?.id)
      continue
    }
    const kind = /^fig/i.test(m[1]!) ? 'figure' : 'table'
    for (const x of numbers(m, new RegExp(ITEM_NUM, 'g'))) {
      const hit = items.find(i => i.kind === kind && dash(i.number) === dash(x.n))
      add(x.start, x.end, hit?.sectionId)
    }
  }
  return found.sort((a, b) => a.start - b.start)
}
