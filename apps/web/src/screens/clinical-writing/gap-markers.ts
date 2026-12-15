// What counts as a gap still to be filled in a section: one list for the TBD tab, Auto-fill, the section status and the
// signing check, so they can't disagree. Pure, kept as three identical copies (the apps don't import each other):
//   apps/worker/src/jobs/gap-markers.ts
//   apps/api/src/modules/clinical-writing/documents/gap-markers.ts
//   apps/web/src/screens/clinical-writing/gap-markers.ts
// Change all three; gap-markers.test.ts (API) fails when they differ.
//
// Counted: [TBD …], [TBC …], [X] / [XX], [PLACEHOLDER], [REF], [INSERT …], [STUB_…], and the markers the saved prompts
// and templates use: [Information Required …], [Reference Verification Required …], [Conflict: …],
// [Redacted in source: …], [Pending]. Not counted: citations ("[1]", "[REF: source | 1]"), "[XREF: …]" and other
// bracketed text, such as "[As applicable]", which can be a real entry in a table.
//
// Also not counted: in a signature table, the signature and date of a row nobody has signed, and its name when it isn't
// known. Nobody types those in: they read "SIGN" and "Name and title" until the document is signed, and the signed copy
// shows who signed in their place.

/** Space inside a marker. Formatting counts too: "[<strong>TBD</strong>: dose]" is a gap as well. */
const GAP = '(?:\\s|&nbsp;|<[^>]*>)'
const MARKER = [
  'TBD\\b[^\\]]*', 'TBC\\b[^\\]]*', 'X+', 'PLACEHOLDER', 'REF', 'INSERT\\b[^\\]]*', 'STUB_[^\\]]*',
  `Information${GAP}+Required\\b[^\\]]*`,
  `Reference${GAP}+Verification${GAP}+Required\\b[^\\]]*`,
  `Conflict${GAP}*(?::[^\\]]*)?`,
  `Redacted${GAP}+in${GAP}+source\\b[^\\]]*`,
  `Pending${GAP}*(?::[^\\]]*)?`,
].join('|')

export interface GapMarker {
  /** The marker as it is in the HTML, brackets included. */
  text:  string
  index: number
}

/** What a signature cell says until the document is signed. */
export const SIGN_HERE = 'SIGN'
/** What the name cell of such a row says when the signer isn't known yet. */
export const NAME_HERE = 'Name and title'
/** A signature or date cell still to be signed: "SIGN", a marker, a blank line, or nothing. Signing fills its row
 *  (documents/signature-block.ts and the web's screens/output/signatureBlock.ts use the same rule). */
export const isUnsigned = (text: string): boolean => /^(?:\[[^\]]*\]|SIGN\b|[_\s./–—-])*$/i.test(text)

const TABLE = /<table\b[\s\S]*?<\/table>/gi
const ROW = /<tr\b[\s\S]*?<\/tr>/gi
const CELL = /(<t[hd]\b[^>]*>)([\s\S]*?)<\/t[hd]>/gi
const SPAN = /\b(?:col|row)span\s*=\s*["']?(?!1\b)\d/i

/** The columns of a signature table and the row that names them, null when it isn't one. `rows` is each row's cell texts.
 *  The headings are the first row with a function (or role), a name and a signature: the editor puts a table's title in a
 *  row of its own above them. */
export function signatureColumns(rows: ReadonlyArray<ReadonlyArray<string>>): { head: number; role: number; name: number; signature: number; date: number } | null {
  for (const [head, texts] of rows.entries()) {
    const find = (re: RegExp, not: number[] = []) => texts.findIndex((t, i) => !not.includes(i) && re.test(t))
    const signature = find(/signature/i)
    const role = find(/function|signatory|\brole\b/i, [signature])
    const name = find(/\bname\b/i, [signature, role])
    if (signature >= 0 && role >= 0 && name >= 0) return { head, role, name, signature, date: find(/\bdate\b/i, [signature, role, name]) }
    // Only title rows (one cell with text) may come before the headings.
    if (texts.filter(t => t.trim()).length > 1) return null
  }
  return null
}

/** The cells signing fills: [start, end] of each cell's content, and what it says until then. In every unsigned row, the
 *  signature, its date, and the name when it isn't given (a name that is stays). Only in a table signing can fill: one with a function (or role), a name and a signature column, and no merged cells. */
function unsignedCells(html: string): Array<[number, number, string]> {
  if (!/signature/i.test(html)) return []
  return [...html.matchAll(TABLE)].flatMap((table): Array<[number, number, string]> => {
    const rows = [...table[0].matchAll(ROW)].map(row => [...row[0].matchAll(CELL)].map(cell => {
      const start = table.index! + row.index! + cell.index! + cell[1]!.length
      return { start, end: start + cell[2]!.length, open: cell[1]!, text: cell[2]!.replace(/<[^>]*>|&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() }
    }))
    const columns = signatureColumns(rows.map(r => r.map(c => c.text)))
    if (!columns) return []
    const { signature, name, date } = columns
    const [head, ...body] = rows.slice(columns.head)
    if ([head!, ...body].some(r => r.length !== head!.length || r.some(c => SPAN.test(c.open)))) return []
    return body.filter(r => isUnsigned(r[signature]!.text)).flatMap(r =>
      ([[signature, SIGN_HERE], [date, SIGN_HERE], [name, NAME_HERE]] as const).flatMap(([i, says]): Array<[number, number, string]> =>
        i >= 0 && r[i]!.text !== says && isUnsigned(r[i]!.text) ? [[r[i]!.start, r[i]!.end, says]] : []))
  })
}

/** The HTML with the cells signing fills reading "SIGN" and "Name and title". Nothing else changes. */
export function markSignatureCells(html: string): string {
  let out = html
  for (const [start, end, says] of unsignedCells(html).sort((a, b) => b[0] - a[0])) out = out.slice(0, start) + says + out.slice(end)
  return out
}

/** Every gap marker in the HTML, in order, repeats included. */
export function gapMarkers(html: string | null | undefined): GapMarker[] {
  if (!html || !html.includes('[')) return []
  const found = [...html.matchAll(new RegExp(`\\[${GAP}*(?:${MARKER})${GAP}*\\]`, 'gi'))].map(m => ({ text: m[0], index: m.index! }))
  if (found.length === 0) return found
  const cells = unsignedCells(html)
  return found.filter(m => !cells.some(([start, end]) => m.index >= start && m.index < end))
}

export const countGapMarkers = (html: string | null | undefined): number => gapMarkers(html).length
