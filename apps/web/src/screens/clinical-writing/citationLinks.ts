// Makes the numbered citations in a section ("[4]", "[1, 4]"), and the entries of the References list itself, open
// their source. Display only: the saved text stays
// plain, and nothing in the editor's DOM is changed (the same CSS Custom Highlight API as reference links).
//
// A number points at an entry of the document's numbered References list; the entry is linked when it names one of
// the document's sources. Author-year documents and published works are not linked.

import type { LinkedRange } from './referenceHighlights'
import { buildTextIndex, rangeFromSpan } from './referenceHighlights'

export const CITATION_HIGHLIGHT_NAME = 'citation-link'

const norm = (s: string) => s.toLowerCase().replace(/\.(pdf|docx?|txt|csv)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
export const isReferenceList = (title: string) => /^(list of )?references$/i.test(title.trim())

/** Citation number → uploadId, from the numbered References list. Empty when there is none. */
export function citationTargets(
  sections: Array<{ title: string; contentHtml?: string | null }>,
  sources: Array<{ uploadId: string; title: string; fileName: string }>,
): Map<number, string> {
  const out = new Map<number, string>()
  const list = sections.find(s => isReferenceList(s.title) && /<ol[\s>]/i.test(s.contentHtml ?? ''))
  if (!list) return out
  const byName = new Map<string, string>()
  for (const s of sources) {
    for (const name of [s.title, s.fileName]) if (name && !byName.has(norm(name))) byName.set(norm(name), s.uploadId)
  }
  const ordered = new DOMParser().parseFromString(list.contentHtml!, 'text/html').querySelector('ol')
  Array.from(ordered?.children ?? []).forEach((li, i) => {
    const uploadId = byName.get(norm(li.textContent ?? ''))
    if (uploadId) out.set(i + 1, uploadId)
  })
  return out
}

/**
 * Underlines every citation number under `root` that has a source — and, when `root` is the References list
 * (`referenceList`), each entry that names one. Each range's id is that source's uploadId.
 */
export function applyCitationHighlights(root: Node, targets: Map<number, string>, opts: { referenceList?: boolean } = {}): LinkedRange[] {
  const found: LinkedRange[] = []
  if (targets.size > 0) {
    const index = buildTextIndex(root)
    // The list's entries, numbered as citationTargets numbers them (the first <ol>): entry n's text opens source n.
    const list = opts.referenceList && root instanceof Element ? root.querySelector('ol') : null
    Array.from(list?.children ?? []).forEach((li, i) => {
      const uploadId = targets.get(i + 1)
      if (!uploadId) return
      const inside = index.origin.flatMap((o, at) => (li.contains(o.node) && o.offset < (o.node.nodeValue ?? '').length ? [at] : []))
      if (!inside.length) return
      const start = inside[0]!
      const end = inside[inside.length - 1]! + 1
      const range = rangeFromSpan(index, { start, end })
      if (range) found.push({ id: uploadId, range, start, end })
    })
    for (const group of index.text.matchAll(/\[\s*\d{1,3}(?:\s*,\s*\d{1,3})*\s*\]/g)) {
      for (const n of group[0].matchAll(/\d+/g)) {
        const uploadId = targets.get(Number(n[0]))
        if (!uploadId) continue
        // "[4]" is easier to hit with its brackets; in "[1, 4]" each number is its own link.
        const single = !group[0].includes(',')
        const start = single ? group.index : group.index + n.index
        const end = start + (single ? group[0].length : n[0].length)
        const range = rangeFromSpan(index, { start, end })
        if (range) found.push({ id: uploadId, range, start, end })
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
