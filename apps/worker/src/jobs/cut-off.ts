// A section draft the AI did not finish (2026-12-14). An answer that reaches its length limit (AI_MAX_OUTPUT_TOKENS_DRAFT)
// stops mid-sentence, often inside a table or a citation, and was saved as it was: in Protocol M16-289 four sections
// ended part-way through a row or a heading. The draft step closes what was left open, so the page is not broken, and
// says in the AI Debug panel which section was cut off and where (the sub-section, the last words). The text itself is
// not marked and signing is not held up: the author finds the section by its name there.
// Pure functions (tests: API documents/cut-off.test.ts).

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
/** Elements whose end tag is never left out of finished HTML: one still open at the end means the text stopped inside it. */
const MUST_CLOSE = new Set(['table', 'ul', 'ol', 'dl', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'div', 'figure', 'pre', 'section'])

/** The elements still open where the HTML ends, outermost first. */
function openAtEnd(html: string): string[] {
  const open: string[] = []
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b[^>]*?(\/?)>/g)) {
    const tag = m[2]!.toLowerCase()
    if (VOID.has(tag) || m[3]) continue
    if (!m[1]) { open.push(tag); continue }
    const at = open.lastIndexOf(tag)
    if (at >= 0) open.length = at
  }
  return open
}

const plain = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
  .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()

/**
 * True when the HTML stops part-way: inside a tag, with text after the last tag (mid-sentence), or with a table, list
 * or heading never closed. Finished HTML ends with a closing tag; text without tags is not judged.
 */
export function isCutOffHtml(html: string | null | undefined): boolean {
  const h = (html ?? '').trim()
  if (!h.includes('<')) return false
  if (/<[^>]*$/.test(h) || !h.endsWith('>')) return true
  return openAtEnd(h).some(tag => MUST_CLOSE.has(tag))
}

/**
 * The draft as saved: a tag cut in half dropped, a bracket the cut left open ("[REF: source |") dropped, so later steps
 * do not read the rest of the section as part of it, then everything left open closed.
 */
export function closeCutOff(html: string): string {
  let h = html.trim().replace(/<[^>]*$/, '')
  const tail = h.slice(h.lastIndexOf('>') + 1)
  const bracket = tail.lastIndexOf('[')
  if (bracket >= 0 && !tail.slice(bracket).includes(']')) h = h.slice(0, h.length - tail.length + bracket).trimEnd()
  return `${h}${openAtEnd(h).reverse().map(tag => `</${tag}>`).join('')}`
}

/**
 * Where a cut-off draft stops: the last sub-section heading before the end ("7.2.9 Safety Oversight": a heading, or a
 * line that starts with the section's own number) and the last words of its text.
 */
export function whereCutOff(html: string, sectionNumber: string): { subsection: string | null; lastWords: string } {
  const number = sectionNumber.trim().replace(/[.\s]+$/, '')
  let subsection: string | null = null
  for (const m of html.matchAll(/<(h[1-6]|p|strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = plain(m[2] ?? '')
    if (!text || text.length > 120) continue
    const numbered = number !== '' && text.startsWith(`${number}.`) && /^\d+(?:\.\d+)+\.?\s+\S/.test(text)
    if (/^h/i.test(m[1]!) || numbered) subsection = text
  }
  const words = plain(html).split(' ')
  return { subsection, lastWords: (words.length > 14 ? '…' : '') + words.slice(-14).join(' ') }
}
