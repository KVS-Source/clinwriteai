// The screen and the exports print each section's number and title above its content, so a draft that opens
// with them again shows the heading twice. This takes that opening heading (or a paragraph that is only that
// heading) out. Anything else stays, including numbered sub-headings such as "11.4.1 …".

const ENTITIES: Record<string, string> = { amp: '&', nbsp: ' ', ndash: '-', mdash: '-', lt: '<', gt: '>', quot: '"', apos: "'" }

const plain = (s: string) => s
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m)
  .replace(/[‐-―]/g, '-')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase()

/** `html` without its own heading at the start. Unchanged when there is none, or when nothing else would be left. */
export function stripOwnHeading(html: string, number: string, title: string): string {
  const own = plain(title)
  if (!own) return html
  const num = plain(number).replace(/\.$/, '')

  const isOwn = (block: string) => {
    let text = plain(block).replace(/[.:]$/, '').trim()
    text = text.replace(/^section /, '')
    if (num && text.startsWith(num) && /^[.:)\- ]/.test(text.slice(num.length))) {
      text = text.slice(num.length).replace(/^[.:)\- ]+/, '')
    }
    return text === own
  }

  let rest = html.trim()
  for (;;) {
    const m = /^(?:<!--[\s\S]*?-->\s*)*<(h[1-6]|p)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(rest)
    if (!m || !isOwn(m[2]!)) break
    rest = rest.slice(m[0].length).trim()
  }
  return rest || html
}
