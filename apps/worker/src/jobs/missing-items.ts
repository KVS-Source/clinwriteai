// What the AI drafter could not take from the sources, read back from the section it wrote.
//
// The drafter marks each missing item in place as [TBD: what is needed] and never writes a paragraph
// explaining that the sources lack information (that text used to go through review and was even
// signed). The markers are what the placeholder check, the ICH E3 progress and the signature gate
// catch; this lists them for the job log so a writer can see what each section still needs. The other gap markers
// ([Information Required: …], [Conflict: …] …: gap-markers.ts) are listed with them.

import { gapMarkers } from './gap-markers.js'

const MAX_ITEMS = 12
const MAX_LEN = 140

/** A marker's text: what a [TBD: …] asks for, or the words of any other marker ("Conflict: source 2 says …"). */
const itemOf = (marker: string) => marker.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ')
  .replace(/^\[\s*(?:TBD\b\s*:?)?\s*|\s*\]$/gi, '').trim()

/** How many gap markers the HTML holds, repeats included. The list below is only a capped sample of them. */
export function countMissingItems(html: string): number {
  return gapMarkers(html).length
}

/**
 * The "what is needed" text of the gap markers in the HTML, each once, at most MAX_ITEMS of them
 * ("" markers are reported as "unspecified"). A sample for the log: count with countMissingItems.
 */
export function extractMissingItems(html: string): string[] {
  const items: string[] = []
  for (const m of gapMarkers(html)) {
    const item = itemOf(m.text).slice(0, MAX_LEN) || 'unspecified'
    if (!items.includes(item)) items.push(item)
    if (items.length >= MAX_ITEMS) break
  }
  return items
}
