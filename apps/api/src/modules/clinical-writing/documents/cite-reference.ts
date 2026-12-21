// "Insert citation" writes the document's own citation style, "[4]": the number of the source's entry in the References
// section. This checks the number the editor used, and works out the new list when the source isn't in it yet.
// Same reading of the section as the web app's referenceEntries.ts / citationNumber.ts, so both sides agree on numbers.

import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import { isReferenceList, norm } from './ai-citations.js'

type Node = DefaultTreeAdapterMap['node']
type Element = DefaultTreeAdapterMap['element']

export interface ReferenceSection { sectionId: string; sectionTitle: string; contentHtml: string | null }
export type CitationPlan =
  | { kind: 'listed' }
  | { kind: 'append'; section: ReferenceSection; contentHtml: string; entry: string }
  /** the list isn't as the editor saw it, or the document has no numbered list */
  | { kind: 'changed' }

const childrenOf = (n: Node): Node[] => ('childNodes' in n ? n.childNodes : [])
const textOf = (n: Node): string => ('value' in n ? n.value : childrenOf(n).map(textOf).join(''))
const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function firstOl(n: Node): Element | null {
  for (const c of childrenOf(n)) {
    if (c.nodeName === 'ol') return c as Element
    const inside = firstOl(c)
    if (inside) return inside
  }
  return null
}

/** A References section nobody has written yet: a list can start in it. (Web: citationNumber.ts has the same rule.) */
const NOT_WRITTEN = /^(no references are cited in this document\.?|\[(tbd|tbc|placeholder)\b[^\]]*\])?$/i

export function planCitation(
  sections: ReferenceSection[],
  upload: { title: string | null; fileName: string },
  citeNumber: number,
): CitationPlan {
  const lists = sections.filter(s => isReferenceList(s.sectionTitle))
  const section = lists.find(s => /<ol[\s>]/i.test(s.contentHtml ?? '')) ?? lists[0]
  if (!section) return { kind: 'changed' }

  const html = section.contentHtml ?? ''
  const root = parseFragment(html, { sourceCodeLocationInfo: true })
  const ol = firstOl(root)
  const names = new Set([upload.title, upload.fileName].filter((n): n is string => !!n?.trim()).map(norm))
  const entry = clean(upload.title ?? '') || upload.fileName.replace(/\.[a-z0-9]{1,5}$/i, '')
  const li = `<li><p>${escape(entry)}</p></li>`

  if (!ol) {
    if (!NOT_WRITTEN.test(clean(textOf(root))) || citeNumber !== 1) return { kind: 'changed' }
    return { kind: 'append', section, contentHtml: `<ol>${li}</ol>`, entry }
  }

  const items = childrenOf(ol).filter((c): c is Element => c.nodeName === 'li')
  const texts = items.map(i => clean(textOf(i)))
  const at = texts.findIndex(t => names.has(norm(t)))
  if (at >= 0) return at + 1 === citeNumber ? { kind: 'listed' } : { kind: 'changed' }

  // Empty items after the last entry (a stray Enter) don't count: the new entry takes the first one's place.
  let count = texts.length
  while (count > 0 && texts[count - 1] === '') count--
  const end = ol.sourceCodeLocation?.endTag?.startOffset
  if (citeNumber !== count + 1 || end === undefined) return { kind: 'changed' }
  const from = items[count]?.sourceCodeLocation?.startOffset ?? end
  return { kind: 'append', section, contentHtml: html.slice(0, from) + li + html.slice(end), entry }
}
