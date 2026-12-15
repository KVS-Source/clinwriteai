// What counts as a gap still to be filled in a section: one list for the TBD tab, Auto-fill, the section status and the
// signing check, so they can't disagree. Pure, kept as three identical copies (the apps don't import each other):
//   apps/worker/src/jobs/gap-markers.ts
//   apps/api/src/modules/clinical-writing/documents/gap-markers.ts
//   apps/web/src/screens/clinical-writing/gap-markers.ts
// Change all three; gap-markers.test.ts (API) fails when they differ.
//
// Counted: [TBD …], [TBC …], [X] / [XX], [PLACEHOLDER], [REF], [INSERT …], [STUB_…], and the markers the saved prompts
// and templates use: [Information Required …], [Reference Verification Required …], [Conflict: …],
// [Redacted in source: …], [Pending]. Not counted: citations ("[1]", "[REF: source | 1]"), "[XREF: …]" and other
// bracketed text, such as "[As applicable]", which can be a real entry in a table.

/** Space inside a marker. Formatting counts too: "[<strong>TBD</strong>: dose]" is a gap as well. */
const GAP = '(?:\\s|&nbsp;|<[^>]*>)'
const MARKER = [
  'TBD\\b[^\\]]*', 'TBC\\b[^\\]]*', 'X+', 'PLACEHOLDER', 'REF', 'INSERT\\b[^\\]]*', 'STUB_[^\\]]*',
  `Information${GAP}+Required\\b[^\\]]*`,
  `Reference${GAP}+Verification${GAP}+Required\\b[^\\]]*`,
  `Conflict${GAP}*(?::[^\\]]*)?`,
  `Redacted${GAP}+in${GAP}+source\\b[^\\]]*`,
  `Pending${GAP}*(?::[^\\]]*)?`,
].join('|')

export interface GapMarker {
  /** The marker as it is in the HTML, brackets included. */
  text:  string
  index: number
}

const TABLE = /<table\b[\s\S]*?<\/table>/gi
const FIRST_ROW = /<tr\b[\s\S]*?<\/tr>/i

/** The stretches of HTML that are a signature table (a signature and a name column). Its "[Pending]" cells are where
 *  people sign: signing fills them, so they are not a gap in the text. */
function signatureTables(html: string): Array<[number, number]> {
  return [...html.matchAll(TABLE)].flatMap((m): Array<[number, number]> => {
    const head = (FIRST_ROW.exec(m[0])?.[0] ?? '').replace(/<[^>]*>/g, ' ')
    return /\bsignature/i.test(head) && /\bname\b/i.test(head) ? [[m.index!, m.index! + m[0].length]] : []
  })
}

/** Every gap marker in the HTML, in order, repeats included. */
export function gapMarkers(html: string | null | undefined): GapMarker[] {
  if (!html || !html.includes('[')) return []
  const found = [...html.matchAll(new RegExp(`\\[${GAP}*(?:${MARKER})${GAP}*\\]`, 'gi'))].map(m => ({ text: m[0], index: m.index! }))
  const isPending = (text: string) => /^\[(?:\s|&nbsp;|<[^>]*>)*pending/i.test(text)
  if (!found.some(m => isPending(m.text))) return found
  const tables = signatureTables(html)
  return found.filter(m => !isPending(m.text) || !tables.some(([from, to]) => m.index >= from && m.index < to))
}

export const countGapMarkers = (html: string | null | undefined): number => gapMarkers(html).length
