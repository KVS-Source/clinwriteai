// Underlines the cross-references in the open section ("see Section 1.1", "Table 2" in another section) that open
// another section, the way citation numbers are shown (citationLinks.ts). Display only: the saved text and the editor's
// DOM are not changed. Which references count: sectionLinks.ts.

import type { LinkedRange } from './referenceHighlights'
import { buildTextIndex, rangeFromSpan } from './referenceHighlights'
import { findSectionLinks, type LinkItem, type LinkSection } from './sectionLinks'
import { isListOfTablesTitle, numberedItems } from './list-of-tables'

export const SECTION_LINK_HIGHLIGHT_NAME = 'section-link'

/** The numbered tables and figures of the document and the section each is in. */
export function documentItems(sections: ReadonlyArray<LinkSection & { contentHtml?: string | null }>): LinkItem[] {
  const list = sections.map(s => ({ id: s.id, number: s.number, title: s.title, html: s.contentHtml ?? '' }))
  return numberedItems(list, list.find(s => isListOfTablesTitle(s.title))?.id ?? '')
}

/** The cross-references under `root` (the text of section `fromSectionId`) that open another section; each range's id
 *  is that section's id. Shows nothing: see showSectionLinks. */
export function sectionLinkRanges(
  root: Node, sections: readonly LinkSection[], items: readonly LinkItem[], fromSectionId: string | null,
): LinkedRange[] {
  const found: LinkedRange[] = []
  if (sections.length === 0) return found
  const index = buildTextIndex(root)
  for (const link of findSectionLinks(index.text, sections, items, fromSectionId)) {
    const range = rangeFromSpan(index, link)
    if (range) found.push({ id: link.sectionId, range, start: link.start, end: link.end })
  }
  return found
}

/** Underlines every cross-reference under `root` that opens another section; each range's id is that section's id. */
export function applySectionLinkHighlights(
  root: Node, sections: readonly LinkSection[], items: readonly LinkItem[], fromSectionId: string | null,
): LinkedRange[] {
  const found = sectionLinkRanges(root, sections, items, fromSectionId)
  showSectionLinks(found)
  return found
}

/** Underlines these ranges as section links, in place of any shown before (none: clears them). */
export function showSectionLinks(found: readonly LinkedRange[]): void {
  const registry = typeof CSS !== 'undefined' ? (CSS as unknown as { highlights?: { set(n: string, h: unknown): void; delete(n: string): void } }).highlights : undefined
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
  if (registry && HighlightCtor) {
    if (found.length) registry.set(SECTION_LINK_HIGHLIGHT_NAME, new HighlightCtor(...found.map(f => f.range)))
    else registry.delete(SECTION_LINK_HIGHLIGHT_NAME)
  }
}
