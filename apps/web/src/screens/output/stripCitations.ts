// The Final Document screen shows the text without bracketed numeric citations ("[4]", "[1, 4]", "[2–4]"), as the
// exported PDF does (apps/api .../documents/strip-citations.ts, keep the two in step). The Editor keeps them. Only
// the text between tags is touched, so links and attributes are never rewritten; the saved section is not changed.

const CITATION = /[ \t\u00a0]*\[\s*\d+(?:\s*(?:[,;]|[-–—])\s*\d+)*\s*\]/g

/** The section's HTML without its bracketed numeric citations (and the space before each). */
export function stripNumberedCitations(html: string): string {
  return html.replace(/(^|>)([^<]+)/g, (_m, lead: string, text: string) =>
    lead + text
      .replace(CITATION, '')
      // A citation that sat before the full stop leaves "word ." behind.
      .replace(/[ \t\u00a0]+([.,;:])/g, '$1'))
}
