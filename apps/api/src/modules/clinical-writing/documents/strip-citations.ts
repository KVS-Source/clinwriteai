// Numbered citations ("[4]", "[1, 4]", "[2–4]") are left out of the exported final document. Only the text between
// tags is touched, so attributes (links, ids) are never rewritten. The References section itself is left as it is.

const CITATION = /[ \t\u00a0]*\[\s*\d+(?:\s*(?:[,;]|[-–—])\s*\d+)*\s*\]/g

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
