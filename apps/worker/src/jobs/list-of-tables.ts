// The list of tables, figures and appendices, and the titles above tables that have none (2026-12-11).
// The worker builds the list when a draft is finished (finishing-run.ts buildListOfTables); the API rebuilds it when a
// section is saved (documents/list-of-tables-refresh.ts). Pure functions, kept as two identical copies:
//   apps/worker/src/jobs/list-of-tables.ts
//   apps/api/src/modules/clinical-writing/documents/list-of-tables.ts
// Change both; list-of-tables.test.ts (API) fails when they differ.

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export interface ListSection { id: string; number: string; title: string; html: string }

/** A template section that holds the table of contents, by its title. */
export const isTableOfContentsTitle = (title: string): boolean => /^\s*table of contents\s*$/i.test(title)

/** A template section that holds the list of tables (and figures, appendices), by its title. */
export const isListOfTablesTitle = (title: string): boolean => /^\s*list of (tables|figures)\b/i.test(title)

/** The heading the list starts with: how a list built earlier by code is recognised, so it can be rebuilt. */
export const LIST_OF_TABLES_FIRST_HEADING = '<p><strong>List of Tables</strong></p>'

/** HTML with the whitespace around tags and between words evened out, to compare two lists. */
export const normaliseHtml = (html: string): string => html.replace(/\s*(<[^>]+>)\s*/g, '$1').replace(/\s+/g, ' ').trim()

/** An HTML fragment as one line of plain text (tags dropped, the common entities decoded). */
function plainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, '\'')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim()
}

const isAppendicesTitle = (title: string) => /^\s*appendi(x|ces)\b/i.test(title)

/** Title page, approvals, signatures, abbreviations: their layout tables are not given a title. */
const isFrontMatter = (s: ListSection): boolean => !/\d/.test(s.number)
  || /^\s*(title page|cover page|document approval|signatures?\b|(\S+ )*signature page|(list of )?abbreviations\b)/i.test(s.title)

// ---------------------------------------------------------------- the title of each table

/**
 * Whether a line is a table or figure title ("Table 2.4-1: Summary …", "Table 1 Schedule of Activities") and not a
 * sentence that mentions one ("Table 1 below summarises …", "The schedule is summarised in Table 7.1-1.").
 */
function isNumberedTitle(text: string): boolean {
  if (text.length > 300) return false
  const m = /^(?:table|figure|fig\.?)\s+[A-Z]?\d+(?:[.\-–]\d+)*[a-z]?(?![\w])\s*(.*)$/i.exec(text)
  if (!m) return false
  const rest = m[1]!
  return rest === '' || /^[:.–—-]/.test(rest) || !/^[a-z(,;]/.test(rest)
}

/** A whole paragraph in bold directly above a table is its title, so a generated title stays one whatever it is renamed to. */
function isBoldLine(html: string): boolean {
  const text = plainText(html)
  return text !== '' && text.length <= 200 && !text.startsWith('[')
    && plainText(html.replace(/<(strong|b)\b[^>]*>[\s\S]*?<\/\1>/gi, '')) === ''
}

/** A title paragraph as listed: without the citations and full stop it may end with. */
const titleText = (html: string): string => plainText(html).replace(/(?:\s*\[\d+(?:\s*[,;–-]\s*\d+)*\]|\s*\.)+$/, '').trim()

/** Start and end of every table in the HTML (a table inside a table belongs to the outer one). */
function tableSpans(html: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = []
  let depth = 0
  let start = 0
  for (const m of html.matchAll(/<(\/?)table\b[^>]*>/gi)) {
    if (!m[1]) {
      if (depth === 0) start = m.index!
      depth++
    } else if (depth > 0 && --depth === 0) spans.push({ start, end: m.index! + m[0].length })
  }
  return spans
}

interface Line { at: number; tag: string; html: string }

/** The paragraphs and headings with text in a stretch between tables, and whether the first / last touch its ends. */
function linesBetween(html: string, from: number, to: number): { first: Line | null; last: Line | null } {
  const part = html.slice(from, to)
  const lines = [...part.matchAll(/<(p|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(m => ({ at: from + m.index!, offset: m.index!, end: m.index! + m[0].length, tag: m[1]!.toLowerCase(), html: m[2] ?? '' }))
    .filter(l => plainText(l.html) !== '')
  const first = lines[0]
  const last = lines[lines.length - 1]
  return {
    first: first && plainText(part.slice(0, first.offset)) === '' ? first : null,
    last:  last && plainText(part.slice(last.end)) === '' ? last : null,
  }
}

interface TableEntry {
  start: number
  /** The title as listed; null for a table that has none and is not given one. */
  title: string | null
  /** True when the title was built here from the section, because the table has none. */
  generated: boolean
}

/**
 * Every table of every section with its title: its caption; else the title directly above it, directly below it, or
 * in its first row; else one built from the section ("Table 3.2-1: Secondary and Exploratory Objectives").
 */
function tablesOf(sections: ReadonlyArray<ListSection>): Map<string, TableEntry[]> {
  const result = new Map<string, TableEntry[]>()
  const used = new Set<string>()
  const numberOf = (title: string) => /^table\s+([A-Z]?\d+(?:[.\-–]\d+)*)/i.exec(title)?.[1]?.replace(/–/g, '-')

  for (const s of sections) {
    const front = isFrontMatter(s)
    const spans = tableSpans(s.html)
    const gaps = [...spans.map((t, i) => linesBetween(s.html, i ? spans[i - 1]!.end : 0, t.start)),
      linesBetween(s.html, spans.length ? spans[spans.length - 1]!.end : 0, s.html.length)]
    const inside = spans.map(t => {
      const html = s.html.slice(t.start, t.end)
      const caption = plainText(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(html)?.[1] ?? '')
      if (caption) return caption
      const row = /<tr\b[^>]*>([\s\S]*?)<\/tr>/i.exec(html)?.[1] ?? ''
      const cell = plainText(row)
      return (row.match(/<t[dh]\b/gi) ?? []).length === 1 && isNumberedTitle(cell) ? cell : null
    })
    const isTitleAbove = (l: Line | null): l is Line => !!l && (isNumberedTitle(plainText(l.html)) || (!front && l.tag === 'p' && isBoldLine(l.html)))
    const isTitleBelow = (l: Line | null): l is Line => !!l && isNumberedTitle(plainText(l.html))
    const taken = new Set<number>()

    const entries = spans.map((t, i): TableEntry => {
      if (inside[i]) return { start: t.start, title: inside[i]!, generated: false }
      const above = gaps[i]!.last
      if (isTitleAbove(above) && !taken.has(above.at)) {
        taken.add(above.at)
        return { start: t.start, title: titleText(above.html), generated: false }
      }
      const below = gaps[i + 1]!.first
      if (isTitleBelow(below)) {
        // The only line between two tables: it is the next table's title, unless that one has its own.
        const nextHasOwn = i + 1 >= spans.length || gaps[i + 1]!.last?.at !== below.at
          || !!inside[i + 1] || isTitleBelow(gaps[i + 2]!.first)
        if (nextHasOwn) {
          taken.add(below.at)
          return { start: t.start, title: titleText(below.html), generated: false }
        }
      }
      return { start: t.start, title: null, generated: false }
    })
    for (const e of entries) { const n = e.title && numberOf(e.title); if (n) used.add(n) }
    result.set(s.id, entries)
  }

  for (const s of sections) {
    if (isFrontMatter(s)) continue
    let position = 0
    for (const e of result.get(s.id)!) {
      if (e.title !== null) { if (!/^fig/i.test(e.title)) position++; continue }
      // The table listing the appendices is itself the source of the List of Appendices.
      const firstHeader = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(s.html.slice(e.start))?.[1] ?? ''
      if (isAppendicesTitle(s.title) && isAppendicesTitle(plainText(firstHeader))) continue
      const section = s.number.match(/[A-Z]?\d+(?:\.\d+)*/i)![0]
      position++
      while (used.has(`${section}-${position}`)) position++
      used.add(`${section}-${position}`)
      e.title = `Table ${section}-${position}: ${s.title.trim()}`
      e.generated = true
    }
  }
  return result
}

const listed = (sections: ReadonlyArray<ListSection>, selfId: string): ListSection[] =>
  sections.filter(s => s.id !== selfId && !isTableOfContentsTitle(s.title) && !isListOfTablesTitle(s.title))

/**
 * The sections holding a table without a title, with the title the list gives it written above the table
 * (`<p><strong>Table 3.2-1: …</strong></p>`). Everything else in the section stays as it is.
 */
export function withMissingTableTitles(sections: ReadonlyArray<ListSection>, selfId: string): Map<string, string> {
  const body = listed(sections, selfId)
  const tables = tablesOf(body)
  const changed = new Map<string, string>()
  for (const s of body) {
    const missing = tables.get(s.id)!.filter(e => e.generated)
    if (missing.length === 0) continue
    let html = s.html
    for (const e of [...missing].reverse()) html = `${html.slice(0, e.start)}<p><strong>${escape(e.title!)}</strong></p>${html.slice(e.start)}`
    changed.set(s.id, html)
  }
  return changed
}

// ---------------------------------------------------------------- the list

/**
 * The list of tables, figures and appendices, built from the document as it stands: every table with its title (see
 * tablesOf) and every `<figcaption>`, in document order with the section it is in, and the appendices: the template's
 * appendix sections, the "Appendix …" headings inside them, or else the rows of a "List of Appendices" table there.
 * The Final Document PDF prints it as it is.
 */
export function listOfTablesHtml(
  sections: ReadonlyArray<ListSection>,
  selfId: string,
): { html: string; tables: number; figures: number; appendices: number } {
  const tables: string[] = []
  const figures: string[] = []
  const appendices: string[] = []
  const add = (list: string[], entry: string) => { if (entry && !list.includes(entry)) list.push(entry) }
  const body = listed(sections, selfId)
  const titles = tablesOf(body)

  for (const s of body) {
    const where = `(Section ${s.number.trim()})`
    const found = [
      ...titles.get(s.id)!.map(e => ({ at: e.start, text: e.title ?? '', figure: false })),
      ...[...s.html.matchAll(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/gi)].map(m => ({ at: m.index!, text: plainText(m[1] ?? ''), figure: true })),
    ].sort((a, b) => a.at - b.at)
    for (const { text, figure } of found) {
      if (!text) continue
      if (/^fig(ure|\.)?\s/i.test(text) || (figure && !/^table\b/i.test(text))) add(figures, `${text} ${where}`)
      else if (/^appendix\b/i.test(text) && !/^appendix\s+list\b/i.test(text)) add(appendices, `${text} ${where}`)
      else if (!/\blist of appendices\b/i.test(text)) add(tables, `${text} ${where}`)
    }
  }

  // Appendices. An appendices section with sub-sections lists those; otherwise its own "Appendix …" headings; otherwise
  // the rows of the "List of Appendices" table the drafter often writes there.
  const appendixSections = body.filter(s => isAppendicesTitle(s.title))
  for (const a of appendixSections) {
    const prefix = `${a.number.trim()}.`
    const subs = body.filter(s => s.number.trim().startsWith(prefix))
    if (/^\s*appendix\b/i.test(a.title) && !/^\s*appendices\b/i.test(a.title)) add(appendices, `${a.number.trim()} ${a.title.trim()}`)
    for (const s of subs) add(appendices, `${s.number.trim()} ${s.title.trim()}`)
    if (subs.length > 0) continue
    const before = appendices.length
    for (const m of a.html.matchAll(/<(h[1-6]|strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const text = plainText(m[2] ?? '')
      if (/^appendix\s+[A-Z0-9]/i.test(text) && !/\blist of appendices\b/i.test(text)) add(appendices, text)
    }
    if (appendices.length > before) continue
    for (const t of a.html.matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
      // A list of appendices: its caption says so, or (uncaptioned) its first header cell is "Appendix".
      const cap = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(t[0])
      const firstHeader = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(t[0])
      const isList = cap
        ? /appendi/i.test(plainText(cap[1] ?? ''))
        : /^appendi(x|ces)\b/i.test(plainText(firstHeader?.[1] ?? ''))
      if (!isList) continue
      for (const row of t[0].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
        const raw = [...(row[1] ?? '').matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => c[1] ?? '')
        const cells = raw.map(plainText)
        if (cells.length < 2 || !cells[0] || !cells[1]) continue
        // The title only: the drafter often adds a description after a dash ("RECIST v1.1 — Selected sections …")
        // or on the next line ("<strong>Schedule of Activities</strong><br>Full SoA table …").
        const firstLine = plainText(raw[1]!.split(/<br\s*\/?>/i)[0] ?? '') || cells[1]
        const name = firstLine.split(/\s[—–]\s/)[0]!.trim()
        add(appendices, /^appendix\b/i.test(cells[0]) ? `${cells[0]} ${name}` : `Appendix ${cells[0]} ${name}`)
      }
    }
  }

  const block = (heading: string, list: string[], none: string) =>
    `<p><strong>${heading}</strong></p>${list.length ? `<ul>${list.map(e => `<li>${escape(e)}</li>`).join('')}</ul>` : `<p>${none}</p>`}`
  return {
    html: block('List of Tables', tables, 'No tables in this document.')
      + block('List of Figures', figures, 'No figures in this document.')
      + block('List of Appendices', appendices, 'No appendices in this document.'),
    tables: tables.length,
    figures: figures.length,
    appendices: appendices.length,
  }
}
