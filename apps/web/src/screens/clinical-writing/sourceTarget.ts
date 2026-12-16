// Opening a reference at the place it cites, in a Word source (FR-A-022).
//
// A PDF reference opens at its page. A Word file has no pages: the API shows it as HTML (mammoth), so the viewer
// finds the block the reference's "Section / table" names — "§9.4", "Table 3", "Schedule of assessments",
// "§9.4 Table 3" — gives it an id, and opens the file at that id with the block highlighted. With no section / table,
// or one the file doesn't contain, it tries the reference's quoted text.
//
// Works on the HTML as a string (no DOM), so the page never parses the file outside its sandboxed frame; mammoth's
// output is plain, well-formed blocks (h1–h6, p, li, caption), which is all this reads.

export const TARGET_ID = 'cw-ref-target'

const TARGET_STYLE = `<style>#${TARGET_ID}{background:#fef9c3;outline:2px solid #facc15;outline-offset:2px;scroll-margin-top:24px}#${TARGET_ID}+table{outline:2px solid #facc15;outline-offset:2px}</style>`

interface Block { start: number; tagEnd: number; tag: string; heading: boolean; text: string }

const decode = (s: string) => s
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&')

/** lower case, one space, no "§", straight quotes and dashes — the same on both sides of a comparison */
export const norm = (s: string) => s
  .toLowerCase()
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
  .replace(/§/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

function blocks(html: string): Block[] {
  const out: Block[] = []
  const re = /<(h[1-6]|p|li|caption)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const text = norm(decode(m[3]!.replace(/<[^>]+>/g, ' ')))
    if (!text) continue
    const tag = m[1]!.toLowerCase()
    out.push({ start: m.index, tagEnd: m.index + 1 + tag.length, tag, heading: tag.startsWith('h'), text })
    // a <p> inside an <li> is its own block too: step past the opening tag only, not the whole element
    re.lastIndex = m.index + m[0].indexOf('>') + 1
  }
  return out
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const LABEL = /\b(table|figure|fig\.?|appendix|annex|listing|schedule)\s*([a-z]?\d+(?:[.-]\d+)*[a-z]?)\b/i
const SECTION = /(?:\bsection\s*|\bsec\.?\s*)?\b(\d+(?:\.\d+)*)\b/i

/** the block the locator / quote points at, or null */
export function findTarget(html: string, ref: { locator?: string | null; quote?: string | null }): Block | null {
  const all = blocks(html)
  const first = (pick: (b: Block) => boolean) => all.find(pick) ?? null
  let rest = norm(ref.locator ?? '')

  // "Table 3", "Figure 2.1", "Appendix B" — its caption, not a later sentence that mentions it
  const label = LABEL.exec(rest)
  if (label) {
    const word = label[1]!.replace(/\.$/, '').replace(/^fig$/, 'figure')
    const id = esc(label[2]!)
    const starts = new RegExp(`^${esc(word)}\\.?\\s*${id}(?![\\w]|[.-]\\d)`)
    const inside = new RegExp(`\\b${esc(word)}\\.?\\s*${id}(?![\\w]|[.-]\\d)`)
    const hit = first(b => starts.test(b.text)) ?? first(b => inside.test(b.text))
    if (hit) return hit
    rest = rest.replace(label[0], ' ')
  }
  // "§9.4", "Section 9.4" — the heading numbered so (Word's automatic numbers don't reach the HTML: then the words)
  const section = SECTION.exec(rest)
  if (section) {
    const starts = new RegExp(`^${esc(section[1]!)}(?!\\d|\\.\\d)`)
    const hit = first(b => b.heading && starts.test(b.text)) ?? first(b => starts.test(b.text))
    if (hit) return hit
    rest = rest.replace(section[0], ' ')
  }
  // "Schedule of assessments", "Inclusion criteria" — a heading with those words first, then any block
  const words = rest.replace(/\b(section|sec\.?|page|p\.)\b/g, ' ').replace(/[,;:·|]/g, ' ').replace(/\s+/g, ' ').trim()
  if (words.length >= 3) {
    const hit = first(b => b.heading && b.text.includes(words)) ?? first(b => b.text.includes(words))
    if (hit) return hit
  }
  // the reference's quoted text — a passage copied from the source (not an inserted "[file, p. 3]" citation)
  const quote = norm(ref.quote ?? '')
  if (quote.length >= 12 && !quote.startsWith('[')) {
    for (const probe of [quote, quote.slice(0, 80)]) {
      const hits = all.filter(b => b.text.includes(probe))
      if (hits.length) return hits.reduce((a, b) => (b.text.length < a.text.length ? b : a))
    }
    // Letters and digits only: a reference entry whose spacing, italics or punctuation differ from the source's.
    const letters = (s: string) => s.replace(/[^\p{L}\p{N}]+/gu, '')
    for (const probe of [letters(quote), letters(quote).slice(0, 60)]) {
      if (probe.length < 25) continue
      const hits = all.filter(b => letters(b.text).includes(probe))
      if (hits.length) return hits.reduce((a, b) => (b.text.length < a.text.length ? b : a))
    }
  }
  return null
}

/**
 * The HTML with the cited block marked (id TARGET_ID, highlighted) and whether it was found. Open the result at
 * `#${TARGET_ID}` to land on it.
 */
export function markReferenceTarget(html: string, ref: { locator?: string | null; quote?: string | null }): { html: string; found: boolean } {
  const hit = findTarget(html, ref)
  if (!hit) return { html, found: false }
  const openEnd = html.indexOf('>', hit.start)
  const open = html.slice(hit.start, openEnd + 1)
  const marked = /\sid\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.test(open)
    ? open.replace(/\sid\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` id="${TARGET_ID}"`)
    : `${html.slice(hit.start, hit.tagEnd)} id="${TARGET_ID}"${html.slice(hit.tagEnd, openEnd + 1)}`
  const out = html.slice(0, hit.start) + marked + html.slice(openEnd + 1)
  // the style after the doctype, never before it (that would put the page in quirks mode)
  const doctype = /^\s*<!doctype[^>]*>/i.exec(out)
  const at = doctype ? doctype[0].length : 0
  return { html: out.slice(0, at) + TARGET_STYLE + out.slice(at), found: true }
}
