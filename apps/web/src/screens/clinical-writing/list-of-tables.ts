// The list of tables, figures and appendices, and the titles above tables that have none (2026-12-11).
// The worker builds the list when a draft is finished (finishing-run.ts buildListOfTables); the API rebuilds it when a
// section is saved (documents/list-of-tables-refresh.ts); the editor uses it to find which section a table is in
// (sectionLinks.ts). Pure functions, kept as three identical copies:
//   apps/worker/src/jobs/list-of-tables.ts
//   apps/api/src/modules/clinical-writing/documents/list-of-tables.ts
//   apps/web/src/screens/clinical-writing/list-of-tables.ts
// Change all three; list-of-tables.test.ts (API) fails when they differ.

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

/** A section that shows the study design as a picture: its first table is that picture, so it is listed as a figure. */
const isSchemaTitle = (title: string) => /\b(schema|schematic|flow[\s-]?(chart|diagram))\b/i.test(title)

/** Title page, approvals, signatures, abbreviations: their layout tables are not given a title. */
const isFrontMatter = (s: ListSection): boolean => !/\d/.test(s.number)
  || /^\s*(title page|cover page|document approval|signatures?\b|(\S+ )*signature page|(list of )?abbreviations\b)/i.test(s.title)

// ---------------------------------------------------------------- the title of each table

const LONG_LINE = 300

/**
 * Whether a line is a table or figure title ("Table 2.4-1: Summary …", "Table 1 Schedule of Activities") and not a
 * sentence that mentions one ("Table 1 below summarises …", "The schedule is summarised in Table 7.1-1.").
 */
function isNumberedTitle(text: string): boolean {
  const m = /^(?:table|figure|fig\.?)\s+[A-Z]?\d+(?:[.\-–]\d+)*[a-z]?(?![\w])\s*(.*)$/i.exec(text)
  if (!m) return false
  const rest = m[1]!
  // A long line is a title only when it opens as one ("Table 1. Visits. AE = adverse event; …"): notes may follow it.
  if (text.length > LONG_LINE) return /^[:.]/.test(rest)
  return rest === '' || /^[:.–—-]/.test(rest) || !/^[a-z(,;]/.test(rest)
}

/** "Appendix A: Laboratory Tests", "APPENDIX-II ACR Criteria"; not "Appendix A lists …". */
const APPENDIX_HEADING = /^(?:Appendix|APPENDIX)[\s\-–]+(?:\d+(?:\.\d+)*|[A-Z]|[IVX]+)(?![\w])[\s.:–—-]*(?=[A-Z0-9])/

/** A whole paragraph in bold directly above a table is its title, so a generated title stays one whatever it is renamed to. */
function isBoldLine(html: string): boolean {
  const text = plainText(html)
  if (text === '' || text.length > 200 || text.startsWith('[')) return false
  // The text outside every <strong>/<b>, counted with their nesting (bold inside bold is still bold).
  let depth = 0
  const outside = html.split(/(<\/?(?:strong|b)\b[^>]*>)/i).filter((part, i) => {
    if (i % 2) { depth = Math.max(0, depth + (part[1] === '/' ? -1 : 1)); return false }
    return depth === 0
  }).join('')
  return plainText(outside) === ''
}

/** A title paragraph as listed: without the citations and full stop it may end with, or the notes after a long one. */
function titleText(html: string): string {
  const text = plainText(html)
  const title = text.length > LONG_LINE ? /^\w+\.?\s+\S+\s*.*?(?=\.\s)/.exec(text)?.[0] ?? text : text
  return title.replace(/(?:\s*\[\d+(?:\s*[,;–-]\s*\d+)*\]|\s*\.)+$/, '').trim()
}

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

interface Line { at: number; stop: number; tag: string; html: string }

/** The paragraphs and headings with text in a stretch between tables, and whether the first / last touch its ends. */
function linesBetween(html: string, from: number, to: number): { first: Line | null; last: Line | null } {
  const part = html.slice(from, to)
  const lines = [...part.matchAll(/<(p|h[1-6]|figcaption)\b[^>]*>([\s\S]*?)<\/\1>/gi)]
    .map(m => ({ at: from + m.index!, stop: from + m.index! + m[0].length, offset: m.index!, end: m.index! + m[0].length, tag: m[1]!.toLowerCase(), html: m[2] ?? '' }))
    .filter(l => plainText(l.html) !== '')
  const first = lines[0]
  const last = lines[lines.length - 1]
  return {
    first: first && plainText(part.slice(0, first.offset)) === '' ? first : null,
    last:  last && plainText(part.slice(last.end)) === '' ? last : null,
  }
}

/** Where a title stands in the HTML (`from`–`to`, taken out when it is moved above its table), and its content. */
interface Place { from: number; to: number; html: string; also?: { from: number; to: number } }

/**
 * The title held inside a table: its caption, or the only filled cell of its first row. The editor has no captions: it
 * saves one as a first row, the title in the last cell and the other cells empty. A title with no number counts there
 * only when the column headings follow it, so a data row is never taken for a title. Positions are in the table.
 */
function titleInside(table: string): (Place & { text: string }) | null {
  const caption = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(table)
  const text = plainText(caption?.[1] ?? '')
  if (caption && text) return { text, from: caption.index, to: caption.index + caption[0].length, html: caption[1]! }
  const [first, second] = [...table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
  const row = first?.[1] ?? ''
  const raw = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => m[1] ?? '')
  const cells = raw.map(plainText)
  const filled = cells.filter(c => c !== '')
  if (!first || filled.length !== 1) return null
  const wasCaption = cells[cells.length - 1] === filled[0] && !/<th\b/i.test(row) && /<th\b/i.test(second?.[1] ?? '')
  if (!isNumberedTitle(filled[0]!) && !wasCaption) return null
  // A title row that is all of a <thead> goes with it.
  let from = first.index!
  let to = from + first[0].length
  const head = /<thead\b[^>]*>\s*$/i.exec(table.slice(0, from))
  const close = /^\s*<\/thead>/i.exec(table.slice(to))
  if (head && close) { from = head.index; to += close[0].length }
  return { text: filled[0]!, from, to, html: raw[cells.indexOf(filled[0]!)]! }
}

/** A title moved above its table: one bold line, the same as a title written there by code. */
function titleLine(inner: string): string {
  const html = inner.replace(/<\/p>\s*<p\b[^>]*>/gi, ' ').replace(/<\/?p\b[^>]*>/gi, '').trim()
  // All of it in one <strong>, without the bold parts it had inside.
  return isBoldLine(html) ? `<p>${html}</p>` : `<p><strong>${html.replace(/<\/?(?:strong|b)\b[^>]*>/gi, '')}</strong></p>`
}

const figureNumber = (title: string) => /^fig(?:ure|\.)?\s*([A-Z]?\d+(?:[.\-–]\d+)*(?:-?[a-z]\b)?)/i.exec(title)?.[1]?.toLowerCase()

/**
 * The figure titles outside tables: every `<figcaption>`, and every line of its own that reads as one, since the editor
 * saves a figcaption as a plain line ("Figure 2: Positioning of subject", "Figure 1 Study flowchart"). A sentence that
 * starts with a figure ("Figure 1 Shows the visits.") is not a title.
 */
function figureLines(html: string): Array<{ at: number; text: string }> {
  const spans = tableSpans(html)
  return [...html.matchAll(/<(p|h[1-6]|figcaption)\b[^>]*>([\s\S]*?)<\/\1>/gi)].flatMap((m) => {
    const at = m.index!
    const inner = m[2] ?? ''
    const text = plainText(inner)
    if (m[1]!.toLowerCase() === 'figcaption') return text ? [{ at, text: titleText(inner) }] : []
    if (spans.some(t => at >= t.start && at < t.end) || !/^fig/i.test(text) || !isNumberedTitle(text)) return []
    const name = text.replace(/^\S+\s+[A-Z]?\d+(?:[.\-–]\d+)*[a-z]?\s*/i, '')
    if (!/\w/.test(name)) return []
    const sentence = /\.(\s*\[[\d\s,;–-]+\])*$/.test(text) || text.length > 200
    return /^[:.–—-]/.test(name) || /^h/i.test(m[1]!) || isBoldLine(inner) || !sentence ? [{ at, text: titleText(inner) }] : []
  })
}

interface TableEntry {
  start: number
  /** The title as listed; null for a table that has none and is not given one. */
  title: string | null
  /** True when the title was built here from the section, because the table has none. */
  generated: boolean
  /** True when it is a figure drawn as a table, whatever its title says. */
  figure?: boolean
  /** A title in or below the table, to be moved above it. */
  move?: Place
  /** The plain number the title had ("1" of "Table 1: …") when it was given the section's number, "Table 1.3-1: …". */
  renumberedFrom?: string
}

/**
 * Every table of every section with its title: its caption; else the title directly above it, directly below it, or
 * in its first row; else one built from the section ("Table 3.2-1: Secondary and Exploratory Objectives"). Tables are
 * numbered by section and position, so a plain "Table 1" (the protocol template's label for the Schedule of Activities)
 * becomes "Table 1.3-1", unless plain numbers are how the document numbers its tables. A study schema drawn as a table
 * is a figure: without a title it gets the next figure number ("Figure 1: Schema"), as figures are numbered 1, 2, 3.
 */
function tablesOf(sections: ReadonlyArray<ListSection>): Map<string, TableEntry[]> {
  const result = new Map<string, TableEntry[]>()
  const used = new Set<string>()
  const numberOf = (title: string) => /^table\s+([A-Z]?\d+(?:[.\-–]\d+)*)/i.exec(title)?.[1]?.replace(/–/g, '-')
  const isPlain = (title: string) => /^\d+$/.test(numberOf(title) ?? '')

  for (const s of sections) {
    const front = isFrontMatter(s)
    const spans = tableSpans(s.html)
    const gaps = [...spans.map((t, i) => linesBetween(s.html, i ? spans[i - 1]!.end : 0, t.start)),
      linesBetween(s.html, spans.length ? spans[spans.length - 1]!.end : 0, s.html.length)]
    const inside = spans.map(t => titleInside(s.html.slice(t.start, t.end)))
    const isTitleAbove = (l: Line | null): l is Line => !!l && (isNumberedTitle(plainText(l.html)) || (!front && l.tag === 'p' && isBoldLine(l.html)))
    const isTitleBelow = (l: Line | null): l is Line => !!l && (l.tag === 'figcaption' || isNumberedTitle(plainText(l.html)))
    const taken = new Set<number>()
    // A title is moved above its table only where it will still be read as its title. A line already there stays, unless
    // the title repeats it ("Rationale for Inclusion Criteria" over "Table 5.1-2. Rationale for Inclusion Criteria").
    const moved = (i: number, text: string, place: Place): Place | undefined => {
      if (front || text.length > LONG_LINE || text.startsWith('[') || (!isNumberedTitle(text) && text.length > 200)) return undefined
      const line = gaps[i]!.last
      if (!isTitleAbove(line) || taken.has(line.at)) return place
      if (!text.toLowerCase().includes(plainText(line.html).toLowerCase())) return undefined
      taken.add(line.at)
      return { ...place, also: { from: line.at, to: line.stop } }
    }

    const entries = spans.map((t, i): TableEntry => {
      const own = inside[i]
      if (own) {
        const move = moved(i, own.text, { from: t.start + own.from, to: t.start + own.to, html: own.html })
        return { start: t.start, title: own.text, generated: false, move }
      }
      const above = gaps[i]!.last
      if (isTitleAbove(above) && !taken.has(above.at)) {
        taken.add(above.at)
        // A title paragraph not all in bold ("<strong>Table 7.2-1.</strong> Summary …") is made one bold line, as the others.
        const text = plainText(above.html)
        const restyle = !front && above.tag === 'p' && !isBoldLine(above.html) && text.length <= 200
        return { start: t.start, title: titleText(above.html), generated: false, move: restyle ? { from: above.at, to: above.stop, html: above.html } : undefined }
      }
      const below = gaps[i + 1]!.first
      if (isTitleBelow(below)) {
        // The only line between two tables: it is the next table's title, unless that one has its own.
        const nextHasOwn = i + 1 >= spans.length || gaps[i + 1]!.last?.at !== below.at
          || !!inside[i + 1] || isTitleBelow(gaps[i + 2]!.first)
        if (nextHasOwn) {
          const move = moved(i, plainText(below.html), { from: below.at, to: below.stop, html: below.html })
          taken.add(below.at)
          return { start: t.start, title: titleText(below.html), generated: false, figure: below.tag === 'figcaption', move }
        }
      }
      return { start: t.start, title: null, generated: false }
    })
    // The schema: a first table not called "Table …". When its title stands further away, it needs no second one.
    const drawing = entries[0]
    if (drawing && isSchemaTitle(s.title) && !front && !/^table\b/i.test(drawing.title ?? '')) drawing.figure = true
    for (const e of entries) { const n = e.title && numberOf(e.title); if (n) used.add(n) }
    result.set(s.id, entries)
  }

  const numbered = sections.filter(s => !isFrontMatter(s))

  const lines = new Map(sections.map(s => [s.id, figureLines(s.html)]))
  const figures = new Set(sections.flatMap(s => [...result.get(s.id)!.map(e => e.title ?? ''), ...lines.get(s.id)!.map(l => l.text)]
    .flatMap(t => figureNumber(t) ?? [])))
  const bySectionStyle = [...figures].some(n => /\d-\d/.test(n))
  for (const s of numbered) {
    const e = result.get(s.id)!.find(x => x.figure && x.title === null)
    if (!e || lines.get(s.id)!.length > 0) continue
    const prefix = bySectionStyle ? `${s.number.match(/[A-Z]?\d+(?:\.\d+)*/i)![0]}-` : ''
    let n = 1
    while (figures.has(`${prefix}${n}`.toLowerCase())) n++
    figures.add(`${prefix}${n}`.toLowerCase())
    e.title = `Figure ${prefix}${n}: ${s.title.trim()}`
    e.generated = true
  }

  const all = numbered.flatMap(s => result.get(s.id)!.filter(e => !e.figure).map(e => ({ title: e.title, section: s.number.trim() })))
  const bySection = all.filter(e => e.title === null || numberOf(e.title)?.startsWith(`${e.section}-`)).length
  const renumber = bySection > all.filter(e => e.title !== null && isPlain(e.title)).length

  for (const s of numbered) {
    const entries = result.get(s.id)!
    let position = 0
    for (const e of entries) {
      if (e.figure || (e.title !== null && /^fig/i.test(e.title))) continue
      const plain = e.title !== null && renumber && isPlain(e.title) ? numberOf(e.title)! : null
      // Two tables with the same plain number in one section: its text does not say which is meant, so both stay.
      if (e.title !== null && (!plain || entries.some(o => o !== e && o.title !== null && numberOf(o.title) === plain))) { position++; continue }
      // The table listing the appendices is itself the source of the List of Appendices.
      const firstHeader = /<th\b[^>]*>([\s\S]*?)<\/th>/i.exec(s.html.slice(e.start))?.[1] ?? ''
      if (isAppendicesTitle(s.title) && isAppendicesTitle(plainText(firstHeader))) continue
      const section = s.number.match(/[A-Z]?\d+(?:\.\d+)*/i)![0]
      position++
      while (used.has(`${section}-${position}`)) position++
      used.add(`${section}-${position}`)
      if (e.title !== null) {
        e.title = e.title.replace(/^(table\s+)\d+/i, `$1${section}-${position}`)
        e.renumberedFrom = plain!
        continue
      }
      e.title = `Table ${section}-${position}: ${s.title.trim()}`
      e.generated = true
    }
  }
  return result
}

const listed = (sections: ReadonlyArray<ListSection>, selfId: string): ListSection[] =>
  sections.filter(s => s.id !== selfId && !isTableOfContentsTitle(s.title) && !isListOfTablesTitle(s.title))

const SPACE = '(?:\\s|&nbsp;|&#160;)'
/** "Table 1", not "Table 1.3-1" and not a table of another document ("Table 6 of the protocol"). */
const PLAIN_MENTION = new RegExp(`\\b(table${SPACE}+)(\\d+)(?![\\w]|[.\\-–]\\d)(?!${SPACE}+(?:of|in|from)${SPACE}+the\\b)`, 'gi')
const inText = (html: string, change: (text: string) => string): string =>
  html.split(/(<[^>]+>)/).map((part, i) => (i % 2 ? part : change(part))).join('')

/**
 * The sections whose tables need their title put right, with everything else in them as it is:
 *  - a table without a title gets the one the list gives it, above it (`<p><strong>Table 3.2-1: …</strong></p>`);
 *  - a title in the table (its caption, or the first row the editor makes of one) or below it is moved above it, as
 *    one bold line, so every table has its title in the same place and style; a title paragraph above, not all bold, is
 *    made bold;
 *  - a plain "Table 1" title gets its section's number, and so does every "Table 1" in that section's text;
 *  - in other sections, "Table 1 (Schedule of Activities)" follows, as the name says which table it means.
 */
export function withTableTitles(sections: ReadonlyArray<ListSection>, selfId: string): Map<string, string> {
  const body = listed(sections, selfId)
  const tables = tablesOf(body)

  // Tables numbered by section, by name. A name two tables share does not say which one is meant.
  const numberByName = new Map<string, string | null>()
  for (const e of [...tables.values()].flat()) {
    const m = /^table\s+([A-Z]?\d+(?:\.\d+)*-\d+)[\s:.–—-]*(.*)$/i.exec(e.title ?? '')
    const name = m?.[2]?.split(/\s[–—]\s/)[0]!.trim().toLowerCase() ?? ''
    if (m && name.length >= 8) numberByName.set(name, numberByName.has(name) ? null : m[1]!)
  }

  const changed = new Map<string, string>()
  for (const s of body) {
    const entries = tables.get(s.id)!
    let html = s.html
    const edits = entries.flatMap(e => e.generated
      ? [{ from: e.start, to: e.start, text: `<p><strong>${escape(e.title!)}</strong></p>` }]
      : e.move ? [{ from: e.move.from, to: e.move.to, text: '' }, { ...(e.move.also ?? { from: e.start, to: e.start }), text: titleLine(e.move.html) }] : [])
    for (const x of edits.sort((a, b) => b.from - a.from)) html = html.slice(0, x.from) + x.text + html.slice(x.to)

    const own = new Map(entries.filter(e => e.renumberedFrom).map(e => [e.renumberedFrom!, /^table\s+(\S+-\d+)/i.exec(e.title!)![1]!]))
    html = inText(html, text => text.replace(PLAIN_MENTION, (all: string, word: string, n: string, at: number) => {
      if (own.has(n)) return word + own.get(n)!
      const after = /^[\s(:,–—-]+(?:the\s+)?([\s\S]*)$/i.exec(plainText(text.slice(at + all.length)))?.[1]?.toLowerCase()
      const named = after && [...numberByName].find(([name, number]) => number && after.startsWith(name))
      return named ? word + named[1] : all
    }))
    if (html !== s.html) changed.set(s.id, html)
  }
  return changed
}

// ---------------------------------------------------------------- the list

/**
 * The list of tables, figures and appendices, built from the document as it stands: every table with its title (see
 * tablesOf) and every figure title (see figureLines), in document order with the section it is in, and the appendices:
 * the template's appendix sections, the "Appendix …" headings inside them, or else the rows of a "List of Appendices"
 * table there; and "Appendix …" headings in any other section.
 * The Final Document PDF prints it as it is.
 */
export function listOfTablesHtml(
  sections: ReadonlyArray<ListSection>,
  selfId: string,
): { html: string; tables: number; figures: number; appendices: number } {
  const tables: string[] = []
  const figures: string[] = []
  const appendices: string[] = []
  const elsewhere: string[] = []
  const add = (list: string[], entry: string) => { if (entry && !list.includes(entry)) list.push(entry) }
  const body = listed(sections, selfId)
  const titles = tablesOf(body)

  for (const s of body) {
    const where = `(Section ${s.number.trim()})`
    const found = [
      ...titles.get(s.id)!.map(e => ({ at: e.start, text: e.title ?? '', figure: !!e.figure })),
      ...figureLines(s.html).map(l => ({ ...l, figure: true })),
    ].sort((a, b) => a.at - b.at)
    const numbers = new Set<string>()
    for (const { text, figure } of found) {
      if (!text) continue
      if (/^fig(ure|\.)?\s/i.test(text) || (figure && !/^(table|appendix)\b/i.test(text))) {
        // One figure can carry its title twice, in the table and on a line under it.
        const n = figureNumber(text)
        if (n && numbers.has(n)) continue
        if (n) numbers.add(n)
        add(figures, `${text} ${where}`)
      } else if (/^appendix\b/i.test(text) && !/^appendix\s+list\b/i.test(text)) add(elsewhere, `${text} ${where}`)
      else if (!/\blist of appendices\b/i.test(text)) add(tables, `${text} ${where}`)
    }
    if (isAppendicesTitle(s.title) || isFrontMatter(s)) continue
    for (const m of s.html.matchAll(/<(p|h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      if ((m[1]!.toLowerCase() !== 'p' || isBoldLine(m[2] ?? '')) && APPENDIX_HEADING.test(plainText(m[2] ?? ''))) add(elsewhere, `${titleText(m[2] ?? '')} ${where}`)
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
      if (/^appendix[\s\-–]+[A-Z0-9]/i.test(text) && !/\blist of appendices\b/i.test(text)) add(appendices, text)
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

  // An appendix found in the appendices section is not listed again from a title elsewhere.
  const letter = (entry: string) => /\bappendix[\s\-–]+([A-Z0-9]+(?:\.\d+)*)\b/i.exec(entry)?.[1]?.toUpperCase()
  const known = new Set(appendices.map(letter))
  appendices.unshift(...elsewhere.filter(e => !letter(e) || !known.has(letter(e))))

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

// ---------------------------------------------------------------- what a reference can point at

/** A table, figure or appendix of the document that has a number: what a reference to it can point at. */
export interface NumberedItem {
  kind:      'table' | 'figure' | 'appendix'
  /** As the finished document numbers it ("1.3-1"), without the word in front. */
  number:    string
  sectionId: string | null
  /** The plain number it is drafted with, when withTableTitles gives it its section's ("1" of "Table 1"). */
  was?:      string
}

/** Every numbered table, figure and appendix, with the numbers withTableTitles and the list give them. */
export function numberedItems(sections: ReadonlyArray<ListSection>, selfId: string): NumberedItem[] {
  const body = listed(sections, selfId)
  const tables = tablesOf(body)
  const items: NumberedItem[] = []
  for (const s of body) {
    for (const e of tables.get(s.id)!) {
      const table = /^table\s+([A-Z]?\d+(?:[.\-–]\d+)*)/i.exec(e.title ?? '')?.[1]
      if (table) items.push({ kind: 'table', number: table, sectionId: s.id, ...(e.renumberedFrom ? { was: e.renumberedFrom } : {}) })
    }
    const figures = [...tables.get(s.id)!.map(e => e.title ?? ''), ...figureLines(s.html).map(l => l.text)]
    for (const n of new Set(figures.flatMap(t => figureNumber(t) ?? []))) items.push({ kind: 'figure', number: n, sectionId: s.id })
  }
  const list = listOfTablesHtml(sections, selfId).html.split('<strong>List of Appendices</strong>')[1] ?? ''
  for (const m of list.matchAll(/<li>(?:\d[\d.]*\s+)?appendix[\s\-–]+(\d+(?:\.\d+)*|[IVX]+|[A-Z])(?![\w])/gi)) items.push({ kind: 'appendix', number: m[1]!, sectionId: null })
  return items
}
