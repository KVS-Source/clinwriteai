// A section draft the AI did not finish (2026-12-14). An answer that reaches its length limit (AI_MAX_OUTPUT_TOKENS_DRAFT)
// stops mid-sentence, often inside a table, and was saved as it was: in Protocol M16-289 four sections ended part-way
// through a row or a heading, with nothing to say so. The draft step closes what was left open and marks where the
// text stops; the API shows the section as cut off and keeps the document from going to signature until it is finished.
// Pure functions, kept as two identical copies:
//   apps/worker/src/jobs/cut-off.ts
//   apps/api/src/modules/clinical-writing/documents/cut-off.ts
// Change both; cut-off.test.ts (API) fails when they differ.

/** Put where a cut-off draft stops. A [TBD] marker, so it is counted, listed and blocks signing like any other. */
export const CUT_OFF_MARKER = '[TBD: the AI draft stopped here at its length limit; the rest of this section is missing]'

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

/** A cut-off section, or one the draft step marked as cut off and nobody has finished yet. */
export function wasCutOff(html: string | null | undefined): boolean {
  return isCutOffHtml(html) || (html ?? '').includes(CUT_OFF_MARKER)
}

/**
 * The draft as saved: a tag cut in half dropped, a bracketed marker cut in half ("[REF: ..." with no "]") dropped,
 * everything left open closed, then the marker where the text stopped. A half marker left in place swallowed the
 * notice: GSK 204663 §7 ended on "[REF: ", and the reference check read the cut-off notice as that citation's text.
 */
export function closeCutOff(html: string): string {
  const h = html.trim().replace(/<[^>]*$/, '').replace(/\s*\[[^\]<]*$/, '')
  const closing = openAtEnd(h).reverse().map(tag => `</${tag}>`).join('')
  return `${h}${closing}<p>${CUT_OFF_MARKER}</p>`
}
