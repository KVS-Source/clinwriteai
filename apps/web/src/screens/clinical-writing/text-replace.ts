// The editor Search tab's find-and-replace: matches a section's visible text only, never anything inside its
// HTML tags (searching "td" must not touch <td>, "strong" not <strong>, "class" not class="…").
//
// - Entities are read as the characters they stand for ("&amp;" is "&", "&nbsp;" a space), so the match follows
//   what the writer sees; any run of spaces in the search text matches any run of whitespace.
// - A match never spans a tag: text split by formatting ("Phase <strong>III</strong>") is not replaced here.
// - Only the matched text changes; everything else in the HTML stays byte-for-byte as it was.
// - The replacement is plain text and is escaped.
//
// The Search tab counts by this rule so its numbers are what the server replaces: the server's copy is
// apps/api/src/modules/clinical-writing/documents/text-replace.ts; keep the two files the same.

/** A tag or comment, with quoted attribute values that may contain ">". */
const TAG = /(<!--[\s\S]*?-->|<(?:[^>"']|"[^"]*"|'[^']*')*>)/

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }
const ENTITY = /^&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const escapeHtmlText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The search text as a pattern: literal, whitespace-tolerant, with or without case. null when empty. */
export function textPattern(find: string, caseSensitive: boolean): RegExp | null {
  const words = find.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return null
  return new RegExp(words.map(escapeRegExp).join('\\s+'), caseSensitive ? 'g' : 'gi')
}

/** A run of text as the writer reads it, plus where each of its characters starts in the raw HTML. */
function decode(raw: string): { text: string; at: number[] } {
  let text = ''
  const at: number[] = []
  let i = 0
  while (i < raw.length) {
    const m = raw[i] === '&' ? ENTITY.exec(raw.slice(i)) : null
    let chars: string | undefined
    if (m) {
      const name = m[1]!
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
        if (code > 0 && code <= 0x10ffff) chars = String.fromCodePoint(code)
      } else {
        chars = NAMED[name.toLowerCase()]
      }
    }
    if (m && chars !== undefined) {
      for (let k = 0; k < chars.length; k++) at.push(i)
      text += chars
      i += m[0].length
    } else {
      at.push(i)
      text += raw[i]
      i += 1
    }
  }
  at.push(raw.length)
  return { text, at }
}

/** Replace in one run of text (no tags in it). */
function replaceInRun(raw: string, pattern: RegExp, value: string): { html: string; count: number } {
  const { text, at } = decode(raw)
  let html = ''
  let from = 0
  let count = 0
  pattern.lastIndex = 0
  for (const m of text.matchAll(pattern)) {
    if (m[0].length === 0) continue
    const start = at[m.index!]!
    const end   = at[m.index! + m[0].length]!
    html += raw.slice(from, start) + value
    from = end
    count++
  }
  return { html: html + raw.slice(from), count }
}

/** How many matches a replace would change in this section HTML. */
export function countInText(html: string, find: string, caseSensitive: boolean): number {
  const pattern = textPattern(find, caseSensitive)
  if (!pattern) return 0
  let count = 0
  html.split(TAG).forEach((part, i) => {
    if (i % 2 === 0 && part) { pattern.lastIndex = 0; count += Array.from(decode(part).text.matchAll(pattern)).filter(m => m[0].length > 0).length }
  })
  return count
}

/** Replace every match in this section HTML's visible text with `replace` (plain text). */
export function replaceInText(html: string, find: string, replace: string, caseSensitive: boolean): { html: string; count: number } {
  const pattern = textPattern(find, caseSensitive)
  if (!pattern) return { html, count: 0 }
  const value = escapeHtmlText(replace)
  let count = 0
  const out = html.split(TAG).map((part, i) => {
    if (i % 2 === 1 || !part) return part
    const r = replaceInRun(part, pattern, value)
    count += r.count
    return r.html
  }).join('')
  return { html: count > 0 ? out : html, count }
}
