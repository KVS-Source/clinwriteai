// A template section that starts with its own signature table (the Protocol's "Document approval and version history":
// Function / signatory | Name / title | Signature / date) is drafted by the AI, which is asked to keep that table's
// column headings. It does not always: a draft came back as Role | Name (Print) | Signature | Date. Signing fills
// whatever table the section holds, so the wrong headings would reach the signed copy.
//
// After the AI has written the section, this puts the template's headings back on its signature table. Nothing else
// is rewritten: a table that already has the template's headings is left exactly as it is, and rows the AI added
// are kept and reported (a signed copy replaces unfilled rows with one row per signer anyway).
//
// Only the signature table is looked at. The version-history table and every other table are not touched.

import { SIGN_HERE, isUnsigned } from './gap-markers.js'

const TABLE = /<table\b[\s\S]*?<\/table>/gi
const ROW = /<tr\b[\s\S]*?<\/tr>/gi
const CELL = /<(t[hd])\b[^>]*>([\s\S]*?)<\/\1>/gi

const textOf = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

interface ParsedTable { start: number; end: number; open: string; head: string[]; headHtml: string[]; rows: string[][] }

function parse(tableHtml: string, start: number): ParsedTable | null {
  const rows = [...tableHtml.matchAll(ROW)].map(m => [...m[0].matchAll(CELL)].map(c => ({ tag: c[1]!.toLowerCase(), html: c[2]! })))
  if (rows.length < 2 || rows.some(r => r.length === 0)) return null
  const head = rows[0]!
  return {
    start, end: start + tableHtml.length,
    open: /^<table\b[^>]*>/i.exec(tableHtml)?.[0] ?? '<table>',
    head: head.map(c => textOf(c.html)), headHtml: head.map(c => c.html),
    rows: rows.slice(1).map(r => r.map(c => textOf(c.html))),
  }
}

const isSignatory = (head: string[]) => head.some(h => /signature/i.test(h)) && head.some(h => /function|signatory|\brole\b/i.test(h)) && head.some(h => /\bname\b/i.test(h))

function signatureTable(html: string): ParsedTable | null {
  for (const m of html.matchAll(TABLE)) {
    const t = parse(m[0], m.index!)
    if (t && isSignatory(t.head)) return t
  }
  return null
}

export interface HeadingCheck {
  html:      string
  /** The headings were put back to the template's. */
  fixed:     boolean
  before:    string[]
  after:     string[]
  /** Rows of the draft whose function is not one of the template's rows (kept as they are). */
  extraRows: string[]
  /** The draft's table has a shape this does not rewrite: left as drafted. */
  skipped:   boolean
}

const none = (html: string): HeadingCheck => ({ html, fixed: false, before: [], after: [], extraRows: [], skipped: false })

export function enforceSeedSignatoryHeadings(seedHtml: string | undefined, draftHtml: string): HeadingCheck {
  if (!seedHtml) return none(draftHtml)
  const seed = signatureTable(seedHtml)
  const draft = signatureTable(draftHtml)
  if (!seed || !draft) return none(draftHtml)

  const seedRoles = new Set(seed.rows.map(r => norm(r[0] ?? '')))
  const extraRows = draft.rows.map(r => r[0] ?? '').filter(role => role && !seedRoles.has(norm(role)))
  const same = seed.head.length === draft.head.length && seed.head.every((h, i) => norm(h) === norm(draft.head[i]!))
  if (same) return { ...none(draftHtml), before: draft.head, after: draft.head, extraRows }

  // Where the draft keeps each column.
  const find = (re: RegExp, not: number[] = []) => draft.head.findIndex((h, i) => !not.includes(i) && re.test(h))
  const sig = find(/signature/i)
  const role = find(/function|signatory|\brole\b/i, [sig])
  const name = find(/\bname\b/i, [sig, role])
  const date = find(/\bdate\b/i, [sig, role, name])
  const seedSigIdx = seed.head.findIndex(h => /signature/i.test(h))
  const seedHasDate = /\bdate\b/i.test(seed.head[seedSigIdx] ?? '')

  let build: ((r: string[]) => string[]) | null = null
  if (seed.head.length === 3 && seedHasDate && seedSigIdx === 2) {
    // Template: Function | Name | Signature / date.
    if (draft.head.length === 3) build = r => [r[role] ?? '', r[name] ?? '', r[sig] ?? '']
    else if (draft.head.length === 4 && date >= 0) {
      build = r => {
        const s = r[sig] ?? '', d = r[date] ?? ''
        // A date beside a signature nobody has given is not that signature's date: signing gives both.
        return [r[role] ?? '', r[name] ?? '', isUnsigned(s) ? SIGN_HERE : [s, d].filter(Boolean).join(' / ')]
      }
    }
  } else if (seed.head.length === draft.head.length) {
    build = r => r
  }
  if (!build || role < 0 || name < 0 || sig < 0) return { ...none(draftHtml), before: draft.head, after: draft.head, extraRows, skipped: true }

  const headRow = `<tr>${seed.headHtml.map(h => `<th>${h}</th>`).join('')}</tr>`
  const bodyRows = draft.rows.map(r => `<tr>${build!(r).map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')
  const table = `${draft.open}<thead>${headRow}</thead><tbody>${bodyRows}</tbody></table>`
  return {
    html: draftHtml.slice(0, draft.start) + table + draftHtml.slice(draft.end),
    fixed: true, before: draft.head, after: seed.head, extraRows, skipped: false,
  }
}
