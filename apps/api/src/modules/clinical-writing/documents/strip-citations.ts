// Numbered citations ("[4]", "[1, 4]", "[2–4]") are left out of the exported final document. Only the text between
// tags is touched, so attributes (links, ids) are never rewritten. The References section itself is left as it is.

const ONE = String.raw`\[\s*\d+(?:\s*(?:[,;]|[-–—])\s*\d+)*\s*\]`
// One citation, or a run of them: "[1][2]", "[2, 3] and [4–6]" go together, so no stray "and" is left behind.
const CITATION = new RegExp(String.raw`[ \t\u00a0]*${ONE}(?:\s*(?:[,;]|and\b|&)?\s*${ONE})*`, 'g')

/** True for the References section, whose entries keep their numbers. */
export const isReferenceListTitle = (title: string): boolean => /^(list of )?references$/i.test(title.trim())

/** The section's HTML without its bracketed numeric citations (and the space before each). */
export function stripNumberedCitations(html: string | null | undefined): string | null {
  if (html == null) return null
  return html.replace(/(^|>)([^<]+)/g, (_m, lead: string, text: string) =>
    lead + text
      .replace(CITATION, '')
      // A citation that sat before the full stop leaves "word ." behind.
      .replace(/[ \t\u00a0]+([.,;:])/g, '$1'))
}
