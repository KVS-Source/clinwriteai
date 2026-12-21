// The number "Insert citation" writes for a source: its entry in the document's References section, or the next free
// number when it isn't listed yet (the API then adds it to the section: apps/api .../documents/cite-reference.ts, which
// checks the number by the same rules).

import { entryKey, isReferenceList, type ReferenceEntry } from './referenceEntries'

/** A References section nobody has written yet: a list can start in it. */
const NOT_WRITTEN = /^(no references are cited in this document\.?|\[(tbd|tbc|placeholder)\b[^\]]*\])?$/i

/** null: the document has no numbered References list (author-year, or no References section). */
export function citationNumber(
  source: { title?: string | null; fileName: string },
  sections: ReadonlyArray<{ title: string; contentHtml?: string | null }>,
  references: readonly ReferenceEntry[],
): { n: number; listed: boolean } | null {
  const names = new Set([source.title, source.fileName].filter((s): s is string => !!s?.trim()).map(entryKey))
  const numbered = references.filter(r => r.n !== null)
  const own = numbered.find(r => names.has(r.key))
  if (own) return { n: own.n!, listed: true }
  if (numbered.length > 0) return { n: Math.max(...numbered.map(r => r.n!)) + 1, listed: false }

  const list = sections.find(s => isReferenceList(s.title))
  if (!list) return null
  const body = new DOMParser().parseFromString(list.contentHtml ?? '', 'text/html').body
  const text = (body.textContent ?? '').replace(/\s+/g, ' ').trim()
  return body.querySelector('ol') || NOT_WRITTEN.test(text) ? { n: 1, listed: false } : null
}

/** Text an inserted citation can be: "[4]", or the source's name in brackets (also the older "[file.docx, p. 3]"). */
export function isCitationText(text: string, source: { title?: string | null; fileName?: string | null }): boolean {
  if (/^\[\s*\d{1,3}\s*\]$/.test(text)) return true
  if (!/^(\[.*\]|\(.*\))$/s.test(text)) return false
  return [source.title, source.fileName].some(name => !!name && text.slice(1).startsWith(name))
}

/**
 * Where in a paragraph's text a citation goes when the cursor is at `at`: never inside a word or inside another
 * bracketed citation / placeholder, and with a space on either side where the text needs one.
 */
export function citationSpot(text: string, at: number): { at: number; before: string; after: string } {
  let spot = at
  const open = at > 0 ? text.lastIndexOf('[', at - 1) : -1
  if (open >= 0 && text.indexOf(']', open) >= at) spot = text.indexOf(']', open) + 1
  const word = /[\p{L}\p{N}]/u
  // "11.2" and "dose-finding" are one word to the reader.
  const inWord = (i: number) => i > 0 && i < text.length && (
    (word.test(text[i - 1]!) && word.test(text[i]!))
    || (word.test(text[i - 1]!) && /[-‐‑.,'’/]/.test(text[i]!) && word.test(text[i + 1] ?? ''))
    || (/[-‐‑.,'’/]/.test(text[i - 1]!) && word.test(text[i]!) && word.test(text[i - 2] ?? '')))
  while (inWord(spot)) spot++
  return {
    at: spot,
    before: spot > 0 && !/\s/.test(text[spot - 1]!) && text[spot - 1] !== '(' ? ' ' : '',
    after: spot < text.length && word.test(text[spot]!) ? ' ' : '',
  }
}
