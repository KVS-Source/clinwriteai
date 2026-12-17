// A section as numbered blocks, so the AI can return only the parts it changed.
//
// Every paragraph, heading, list item and table row gets a number ("7", or "4.2" for row 2 of the table that is block
// 4). The AI answers with the changed blocks, or with the whole section when most of it changes. Our code puts the
// blocks in: text the AI did not return keeps its exact HTML, so it can't be lost or reworded.
//
// On Accept the blocks are put into the section as it is then. If the author changed one of them in the meantime, the
// suggestion is refused instead of overwriting the newer text.

import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'

type Node = DefaultTreeAdapterMap['childNode']
type Element = DefaultTreeAdapterMap['element']
const isElement = (n: Node): n is Element => 'tagName' in n
const childrenOf = (n: Node): Node[] => ('childNodes' in n ? (n.childNodes as Node[]) : [])

export interface SectionBlock {
  id:     string
  /** Row of a table, item of a list, or any other block. */
  kind:   'row' | 'item' | 'block'
  start:  number
  end:    number
  html:   string
  /** The visible letters, without spaces: the same before and after the editor tidies the HTML. */
  key:    string
  parent: string | null
}

const SPACE = /\s+/g
function lettersOf(n: Node): string {
  if ('value' in n && n.nodeName === '#text') return n.value.replace(SPACE, '')
  return childrenOf(n).map(lettersOf).join('')
}

function rowsOf(table: Element): Element[] {
  return childrenOf(table).flatMap(n => !isElement(n) ? [] : n.tagName === 'tr' ? [n] : ['thead', 'tbody', 'tfoot'].includes(n.tagName) ? rowsOf(n) : [])
}

/** The section's blocks in order; a table or list is followed by its rows or items. Null when it can't be split safely. */
export function splitBlocks(html: string): SectionBlock[] | null {
  const out: SectionBlock[] = []
  const add = (n: Node, id: string, kind: SectionBlock['kind'], parent: string | null): boolean => {
    const at = n.sourceCodeLocation
    if (!at) return false
    out.push({ id, kind, parent, start: at.startOffset, end: at.endOffset, html: html.slice(at.startOffset, at.endOffset), key: lettersOf(n) })
    return true
  }
  let no = 0
  for (const n of parseFragment(html, { sourceCodeLocationInfo: true }).childNodes) {
    if (!isElement(n) && (n.nodeName !== '#text' || !lettersOf(n))) continue
    const id = String(++no)
    if (!add(n, id, 'block', null)) return null
    if (!isElement(n)) continue
    const parts = n.tagName === 'table' ? rowsOf(n) : n.tagName === 'ul' || n.tagName === 'ol' ? childrenOf(n).filter(isElement).filter(c => c.tagName === 'li') : []
    for (const [i, part] of parts.entries()) if (!add(part, `${id}.${i + 1}`, n.tagName === 'table' ? 'row' : 'item', id)) return null
  }
  // Broken HTML can put text outside its table: the pieces must follow each other, and rows lie inside their table.
  let end = 0
  for (const b of out.filter(x => !x.parent)) { if (b.start < end) return null; end = b.end }
  for (const p of out.filter(x => !x.parent)) {
    let at = p.start
    for (const c of out.filter(x => x.parent === p.id)) { if (c.start < at || c.end > p.end) return null; at = c.end }
  }
  return out
}

/** The section with each block's number in front of it, e.g. "[[4.2]]<tr>…". */
export function numberedHtml(html: string, blocks: SectionBlock[]): string {
  let out = '', at = 0
  for (const b of [...blocks].sort((a, c) => a.start - c.start || c.end - a.end)) {
    out += `${html.slice(at, b.start)}\n[[${b.id}]]`
    at = b.start
  }
  return `${out}${html.slice(at)}`.trim()
}

/** How to answer. `canReturnAll` is false for a section too long to come back in one answer. */
export const blockAnswerRules = (canReturnAll: boolean) => [
  'HOW TO ANSWER. Each block of the section starts with its number, such as [[3]], or [[4.2]] for row or item 2 of block 4. Return only the blocks the instruction changes, with these commands, each on its own line:',
  '<<<REPLACE 3>>> then the new HTML of block 3',
  '<<<INSERT AFTER 3>>> then new HTML to add after block 3 (0 = at the start)',
  '<<<DELETE 3>>>',
  'Finish with <<<END>>> on the last line.',
  'A table row is one or more <tr>, a list item one or more <li>. To change a few rows, replace those rows, not the table. Do not write the [[numbers]] in the HTML.',
  canReturnAll
    ? 'If the instruction changes most blocks (for example the tone of the whole section), write <<<FULL>>>, then the complete revised section without numbers, then <<<END>>>. Never shorten it with notes such as "rest unchanged".'
    : 'The section is too long to return in full: return changed blocks only.',
].join('\n')

export interface BlockEdit { op: 'replace' | 'insert' | 'delete'; id: string; html: string }
export type BlockAnswer =
  | { kind: 'html';  html: string }                     // no commands: the whole section as plain HTML
  | { kind: 'full';  html: string; complete: boolean }
  | { kind: 'edits'; edits: BlockEdit[]; complete: boolean }
  | { kind: 'invalid'; reason: string; complete: boolean }

const COMMAND = /<<<\s*(FULL|END|REPLACE|INSERT\s+AFTER|DELETE)\s*([\d.]*)\s*>>>/gi

export function parseBlockAnswer(text: string, blocks: SectionBlock[]): BlockAnswer {
  const marks = [...text.matchAll(COMMAND)]
  if (marks.length === 0) return { kind: 'html', html: text.trim() }
  const part = (i: number) => text.slice(marks[i]!.index! + marks[i]![0].length, marks[i + 1]?.index ?? text.length).replace(/\[\[\d+(?:\.\d+)?\]\]/g, '').trim()
  const complete = marks.some(m => m[1]!.toUpperCase() === 'END')
  const invalid = (reason: string): BlockAnswer => ({ kind: 'invalid', reason, complete })
  const full = marks.findIndex(m => m[1]!.toUpperCase() === 'FULL')
  if (full >= 0) return { kind: 'full', html: part(full), complete }

  const byId = new Map(blocks.map(b => [b.id, b]))
  const edits: BlockEdit[] = []
  for (const [i, m] of marks.entries()) {
    const name = m[1]!.toUpperCase()
    if (name === 'END') break
    const op = name === 'REPLACE' ? 'replace' : name === 'DELETE' ? 'delete' : 'insert'
    const id = m[2]!.replace(/\.$/, '')
    const block = byId.get(id)
    if (!block && !(op === 'insert' && id === '0')) return invalid(`there is no block ${id || '(none)'}`)
    const html = op === 'delete' ? '' : cleanHtml(part(i))
    if (op !== 'delete') {
      if (!html) return invalid(`block ${id} has no text`)
      const tags = parseFragment(html).childNodes.map(n => (isElement(n) ? n.tagName : lettersOf(n) ? '#text' : '')).filter(Boolean)
      const wanted = block?.kind === 'row' ? 'tr' : block?.kind === 'item' ? 'li' : null
      if (wanted ? tags.some(t => t !== wanted) : tags.some(t => ['tr', 'li', 'td', 'th', 'thead', 'tbody', 'tfoot'].includes(t))) return invalid(`block ${id} does not fit its place`)
    }
    edits.push({ op, id, html })
  }
  // One change per block, and not a table together with one of its rows.
  const changed = edits.filter(e => e.op !== 'insert').map(e => e.id)
  if (new Set(changed).size !== changed.length) return invalid('a block is changed twice')
  if (edits.some(e => e.id.includes('.') && changed.includes(byId.get(e.id)!.parent!))) return invalid('a table or list is changed together with its own rows')
  for (const p of blocks.filter(b => !b.parent)) {
    const own = blocks.filter(b => b.parent === p.id)
    if (own.length && own.every(b => edits.some(e => e.op === 'delete' && e.id === b.id)) && !edits.some(e => e.op === 'insert' && byId.get(e.id)?.parent === p.id)) return invalid(`block ${p.id} would be left empty`)
  }
  return { kind: 'edits', edits, complete }
}

/** The section with the edits put in. Everything else keeps its exact HTML. */
export function applyEdits(html: string, blocks: SectionBlock[], edits: BlockEdit[]): string {
  const byId = new Map(blocks.map(b => [b.id, b]))
  const cuts = edits.map((e, order) => {
    const b = byId.get(e.id)
    return e.op === 'insert' ? { start: b?.end ?? 0, end: b?.end ?? 0, html: e.html, order } : { start: b!.start, end: b!.end, html: e.html, order }
  }).sort((a, b) => a.start - b.start || a.end - b.end || a.order - b.order)
  let out = '', at = 0
  for (const c of cuts) { out += html.slice(at, c.start) + c.html; at = Math.max(at, c.end) }
  return out + html.slice(at)
}

export interface BlockChange { op: BlockEdit['op']; id: string; before: string; after: string }
/** Before and after of each change, for the author. */
export const changesOf = (blocks: SectionBlock[], edits: BlockEdit[]): BlockChange[] => edits.map(e => ({
  op: e.op, id: e.id, before: e.op === 'insert' ? '' : blocks.find(b => b.id === e.id)?.html ?? '', after: e.html,
}))

/**
 * The suggestion put into the section as it is now, or null when that could overwrite text written after it was asked for.
 * `edits` null: the suggestion replaces the whole section, so nothing in it may have changed.
 */
export function acceptOnto(args: { base: string; current: string; edits: BlockEdit[] | null; full: string }): string | null {
  const base = splitBlocks(args.base)
  const now = splitBlocks(args.current)
  if (!base || !now) return args.base.trim() === args.current.trim() ? args.full : null
  const shape = (bs: SectionBlock[]) => bs.filter(b => b.key).map(b => `${b.kind} ${b.key}`).join('\n')
  const same = shape(base) === shape(now)
  if (!args.edits) return same ? args.full : null
  const aligned = same && base.length === now.length
  const idNow = (id: string): string | null => {
    if (id === '0') return '0'
    const at = base.findIndex(b => b.id === id)
    const was = base[at]
    if (!was) return null
    if (aligned) return now[at]!.id
    // Other blocks changed: this one must still be there, and be the only one like it.
    const like = (b: SectionBlock) => b.kind === was.kind && b.key === was.key
    const hits = now.filter(like)
    return was.key && hits.length === 1 && base.filter(like).length === 1 ? hits[0]!.id : null
  }
  const moved: BlockEdit[] = []
  for (const e of args.edits) {
    const id = idNow(e.id)
    if (id === null) return null
    moved.push({ ...e, id })
  }
  return applyEdits(args.current, now, moved)
}

// ---------------------------------------------------------------------------------------------- the AI's HTML

const KEEP = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u', 'sup', 'sub', 'ul', 'ol', 'li', 'blockquote',
  'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'br', 'hr', 'a'])
const DROP = new Set(['script', 'style', 'iframe', 'object', 'template', 'head', 'title'])
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function attributesOf(el: Element): string {
  return el.attrs.map(({ name, value }) => {
    const ok = name === 'colspan' || name === 'rowspan' ? /^\d{1,2}$/.test(value)
      : name === 'href' ? el.tagName === 'a' && /^(https?:|mailto:|#)/i.test(value.trim())
        : name === 'start' && el.tagName === 'ol' && /^\d{1,4}$/.test(value)
    return ok ? ` ${name}="${esc(value).replace(/"/g, '&quot;')}"` : ''
  }).join('')
}

/** The AI's HTML with only document formatting: text, tables with merged cells, lists, links and superscripts. */
export function cleanHtml(html: string): string {
  const walk = (n: Node): string => {
    if (n.nodeName === '#text' && 'value' in n) return esc(n.value)
    if (!isElement(n) || DROP.has(n.tagName)) return ''
    const inner = childrenOf(n).map(walk).join('')
    if (!KEEP.has(n.tagName)) return inner
    return n.tagName === 'br' || n.tagName === 'hr' ? `<${n.tagName}>` : `<${n.tagName}${attributesOf(n)}>${inner}</${n.tagName}>`
  }
  return parseFragment(html).childNodes.map(walk).join('').trim()
}
