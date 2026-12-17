// Is an AI answer safe to put in the section?
//
//   Cut off: the AI stopped part-way (it reached its length limit, or the text ends inside a table or a sentence).
//   Accepting it would delete the end of the section, so it can't be accepted.
//   Worth a look: the answer is complete but lost a lot of text, a table or a heading, or grew far beyond the selection.
//   The author is warned and decides.
//
// isCutOffHtml and whereCutOff are the first draft's own (worker jobs/cut-off.ts); answer-checks.test.ts keeps them equal.

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
/** Elements whose end tag is never left out of finished HTML: one still open at the end means the text stopped inside it. */
const MUST_CLOSE = new Set(['table', 'ul', 'ol', 'dl', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'div', 'figure', 'pre', 'section'])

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

export const plainText = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
  .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()

/** True when the HTML stops part-way: inside a tag, mid-sentence, or with a table, list or heading never closed. */
export function isCutOffHtml(html: string | null | undefined): boolean {
  const h = (html ?? '').trim()
  if (!h.includes('<')) return false
  if (/<[^>]*$/.test(h) || !h.endsWith('>')) return true
  return openAtEnd(h).some(tag => MUST_CLOSE.has(tag))
}

/** Where a cut-off text stops: the last heading before the end and the last words. */
export function whereCutOff(html: string, sectionNumber: string): { subsection: string | null; lastWords: string } {
  const number = sectionNumber.trim().replace(/[.\s]+$/, '')
  let subsection: string | null = null
  for (const m of html.matchAll(/<(h[1-6]|p|strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const text = plainText(m[2] ?? '')
    if (!text || text.length > 120) continue
    const numbered = number !== '' && text.startsWith(`${number}.`) && /^\d+(?:\.\d+)+\.?\s+\S/.test(text)
    if (/^h/i.test(m[1]!) || numbered) subsection = text
  }
  const words = plainText(html).split(' ')
  return { subsection, lastWords: (words.length > 14 ? '…' : '') + words.slice(-14).join(' ') }
}

/** A passage may come back as plain words with a few inline tags, which has no closing tag at its end. */
export const textCutOff = (html: string, selection: boolean) =>
  selection && !/^<(p|h[1-6]|ul|ol|table|blockquote|tr|li)\b/i.test(html.trim())
    ? /<[^>]*$/.test(html) || openAtEnd(html).length > 0
    : isCutOffHtml(html)

export type AnswerWarning =
  | { code: 'much_shorter'; percent: number }
  | { code: 'much_longer' }
  | { code: 'lost_table'; count: number }
  | { code: 'lost_heading'; count: number }
  | { code: 'no_change' }

const SHORTER_PERCENT = 30
const count = (html: string, re: RegExp) => (html.match(re) ?? []).length

/** What the author should look at before accepting. `before` is the section, or the highlighted text. */
export function answerWarnings(before: string, after: string, selection: boolean): AnswerWarning[] {
  const was = plainText(before).length
  const now = plainText(after).length
  if (selection) return now > was * 3 && now - was > 600 ? [{ code: 'much_longer' }] : []
  const out: AnswerWarning[] = []
  if (was > 0 && before.trim() === after.trim()) return [{ code: 'no_change' }]
  const percent = was > 0 ? Math.round((1 - now / was) * 100) : 0
  if (was >= 200 && percent > SHORTER_PERCENT) out.push({ code: 'much_shorter', percent })
  const tables = count(before, /<table\b/gi) - count(after, /<table\b/gi)
  if (tables > 0) out.push({ code: 'lost_table', count: tables })
  const headings = count(before, /<h[1-6]\b/gi) - count(after, /<h[1-6]\b/gi)
  if (headings > 0) out.push({ code: 'lost_heading', count: headings })
  return out
}
