// Makes the numbered citations in a section ("[4]", "[1, 4]"), and the entries of the References list itself, open
// their source. Display only: the saved text stays
// plain, and nothing in the editor's DOM is changed (the same CSS Custom Highlight API as reference links).
//
// A number points at an entry of the document's numbered References list. Where each entry opens: referenceEntries.ts.
// A citation that names its source ("(Study Brief)" in an author-year document, or the older "[Study_Brief.docx, p. 3]")
// opens that file. "(Smith 2021)" is not linked; its References entry is.

import type { LinkedRange } from './referenceHighlights'
import { buildTextIndex, rangeFromSpan } from './referenceHighlights'
import { namedCitations } from './citationNumber'
import { entryElements, entryKey, type CitationTarget, type ReferenceEntry } from './referenceEntries'

export const CITATION_HIGHLIGHT_NAME = 'citation-link'

/** The id of a named citation's range: it carries its own target, as the source may not be in References. */
const NAMED = 'named:'
export function citationTargetOf(id: string, targets: ReadonlyMap<string, CitationTarget>): CitationTarget | undefined {
  if (!id.startsWith(NAMED)) return targets.get(id)
  const [page, ...uploadId] = id.slice(NAMED.length).split(':')
  return { uploadId: uploadId.join(':'), page: page ? Number(page) : null }
}

/**
 * Underlines every citation number under `root` whose entry opens somewhere — and, when `root` is the References list
 * (`referenceList`), each such entry. Each range's id is the entry's key in `targets`.
 */
export function applyCitationHighlights(
  root: Node, targets: ReadonlyMap<string, CitationTarget>, entries: readonly ReferenceEntry[] = [], opts: { referenceList?: boolean; sources?: ReadonlyArray<{ uploadId: string; title: string; fileName: string }> } = {},
): LinkedRange[] {
  const found: LinkedRange[] = []
  if (targets.size > 0 || opts.sources?.length) {
    const index = buildTextIndex(root)
    const byNumber = new Map(entries.flatMap(e => (e.n !== null && targets.has(e.key) ? [[e.n, e.key] as const] : [])))
    const listed = opts.referenceList && root instanceof Element ? entryElements(root) : []
    listed.forEach(li => {
      const key = entryKey(li.textContent ?? '')
      if (!targets.has(key)) return
      const inside = index.origin.flatMap((o, at) => (li.contains(o.node) && o.offset < (o.node.nodeValue ?? '').length ? [at] : []))
      if (!inside.length) return
      const start = inside[0]!
      const end = inside[inside.length - 1]! + 1
      const range = rangeFromSpan(index, { start, end })
      if (range) found.push({ id: key, range, start, end })
    })
    for (const group of index.text.matchAll(/\[\s*\d{1,3}(?:\s*,\s*\d{1,3})*\s*\]/g)) {
      for (const n of group[0].matchAll(/\d+/g)) {
        const key = byNumber.get(Number(n[0]))
        if (!key) continue
        // "[4]" is easier to hit with its brackets; in "[1, 4]" each number is its own link.
        const single = !group[0].includes(',')
        const start = single ? group.index : group.index + n.index
        const end = start + (single ? group[0].length : n[0].length)
        const range = rangeFromSpan(index, { start, end })
        if (range) found.push({ id: key, range, start, end })
      }
    }
    if (!opts.referenceList) {
      for (const c of namedCitations(index.text, opts.sources ?? [])) {
        const range = rangeFromSpan(index, c)
        if (range) found.push({ id: `${NAMED}${c.page ?? ''}:${c.uploadId}`, range, start: c.start, end: c.end })
      }
    }
  }
  const registry = typeof CSS !== 'undefined' ? (CSS as unknown as { highlights?: { set(n: string, h: unknown): void; delete(n: string): void } }).highlights : undefined
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
  if (registry && HighlightCtor) {
    if (found.length) registry.set(CITATION_HIGHLIGHT_NAME, new HighlightCtor(...found.map(f => f.range)))
    else registry.delete(CITATION_HIGHLIGHT_NAME)
  }
  return found
}
