// Visual marking of reference-linked text in the editor, without touching the editor's DOM.
//
// A reference link stores the cited text. To show it in the section we find that text in the
// rendered content and register a DOM Range with the CSS Custom Highlight API
// (`::highlight(source-ref)` in index.css). Nothing is wrapped or mutated, so TipTap / React are
// unaffected. Browsers without the API simply don't show the marks; the panel list still works.

import { placeholderPattern } from './tbd-scanner'

export const HIGHLIGHT_NAME = 'source-ref'
export const FOCUS_HIGHLIGHT_NAME = 'tbd-focus'
export const CURRENT_HIGHLIGHT_NAME = 'tbd-current'

export interface LinkedRange { id: string; range: Range; start: number; end: number }

/** Collapse runs of whitespace the same way when saving a selection and when searching for it. */
export const normalizeSpan = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * The section's text with whitespace collapsed (block boundaries read as one space), and for each
 * character the text node + offset it came from. Reference offsets (startOffset / endOffset) are
 * positions in this collapsed text.
 */
export interface TextIndex { text: string; origin: Array<{ node: Text; offset: number }> }

export function buildTextIndex(root: Node): TextIndex {
  const walker = window.document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let text = ''
  const origin: TextIndex['origin'] = []
  let lastWasSpace = true   // swallow leading whitespace
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const value = n.nodeValue ?? ''
    for (let i = 0; i < value.length; i++) {
      const isSpace = /\s/.test(value[i]!)
      if (isSpace && lastWasSpace) continue
      text += isSpace ? ' ' : value[i]
      origin.push({ node: n, offset: i })
      lastWasSpace = isSpace
    }
    // block boundaries read as a space between text nodes
    if (!lastWasSpace) { text += ' '; origin.push({ node: n, offset: value.length }); lastWasSpace = true }
  }
  return { text, origin }
}

/**
 * Where `text` sits in the index. With a stored `near` offset: the exact spot if the wording is
 * still there, else the occurrence closest to it (the section was edited around it). Without
 * one (older references): the first occurrence.
 */
export function locateSpan(index: TextIndex, text: string, near?: number | null): { start: number; end: number } | null {
  const needle = normalizeSpan(text)
  if (!needle) return null
  if (near != null && index.text.slice(near, near + needle.length) === needle) return { start: near, end: near + needle.length }
  let best = -1
  for (let at = index.text.indexOf(needle); at >= 0; at = index.text.indexOf(needle, at + 1)) {
    if (near == null) { best = at; break }
    if (best < 0 || Math.abs(at - near) < Math.abs(best - near)) best = at
  }
  return best < 0 ? null : { start: best, end: best + needle.length }
}

/** A DOM Range covering index characters [start, end). */
export function rangeFromSpan(index: TextIndex, span: { start: number; end: number }): Range | null {
  const a = index.origin[span.start]
  const b = index.origin[span.end - 1]
  if (!a || !b) return null
  const range = window.document.createRange()
  range.setStart(a.node, a.offset)
  range.setEnd(b.node, Math.min(b.offset + 1, b.node.length))
  return range
}

/** Where a DOM selection Range sits in the index (spaces at either end trimmed), or null if it's outside. */
export function spanOfRange(index: TextIndex, range: Range): { start: number; end: number } | null {
  const inside = (node: Text, offset: number) => {
    try { return range.comparePoint(node, offset) === 0 } catch { return false }
  }
  let start = -1
  let end = -1
  index.origin.forEach(({ node, offset }, i) => {
    if (inside(node, offset) && inside(node, Math.min(offset + 1, node.length))) {
      if (start < 0) start = i
      end = i + 1
    }
  })
  while (start >= 0 && start < end && index.text[start] === ' ') start++
  while (end > start && index.text[end - 1] === ' ') end--
  return start < 0 || end <= start ? null : { start, end }
}

/** Two spans share at least one character. */
export const spansOverlap = (a: { start: number; end: number }, b: { start: number; end: number }) => a.start < b.end && b.start < a.end

/**
 * Find `text` (whitespace-insensitive) inside `root`'s text nodes. Returns a Range or null.
 * Matches the first occurrence only.
 */
export function findTextRange(root: Node, text: string): Range | null {
  const index = buildTextIndex(root)
  const span = locateSpan(index, text)
  return span ? rangeFromSpan(index, span) : null
}

const plainText = (html: string) =>
  /[<&]/.test(html) ? new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '' : html

/**
 * Of the places `text` appears, those a replace changes, in the order the server counts them:
 * all but the ones broken up by formatting (the server matches the section's HTML).
 */
export function findReplaceableRanges(root: Node, text: string): Range[] {
  return findTextRangesAnyCase(root, text).filter(r => r.startContainer === r.endContainer)
}

// Elements whose text never runs into the text beside them.
const BLOCK_SELECTOR = 'p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,pre,div,ul,ol,table,tr'

/**
 * Every place `text` appears inside `root`, ignoring case and extra whitespace. Used to mark TBD
 * placeholders and search hits. Text split by inline formatting still matches, and a range never
 * runs from one paragraph / list item / cell into another, so only the matched characters are marked.
 * `text` may be taken from the section's HTML, so tags and entities in it are read as plain text.
 */
export function findTextRangesAnyCase(root: Node, text: string): Range[] {
  const plain = plainText(text)
  const needle = normalizeSpan(plain)
  if (!needle) return []

  let flat = ''
  const origin: Array<{ node: Text; offset: number } | null> = []   // null: a block boundary
  let block: Element | null = null
  const walker = window.document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const parentBlock = n.parentElement?.closest(BLOCK_SELECTOR) ?? null
    const lineBreak = n.previousSibling?.nodeName === 'BR'
    if (flat && (parentBlock !== block || lineBreak)) { flat += '\u0000'; origin.push(null) }
    block = parentBlock
    const value = n.data
    for (let i = 0; i < value.length; i++) {
      const isSpace = /\s/.test(value[i]!)
      if (isSpace && flat.endsWith(' ')) continue
      flat += isSpace ? ' ' : value[i]
      origin.push({ node: n, offset: i })
    }
  }

  // TBD placeholders follow the same rule as a replace; other text ignores case here.
  const pattern = new RegExp(placeholderPattern(needle).source, 'gi')
  return Array.from(flat.matchAll(pattern)).flatMap(m => {
    const first = origin[m.index]
    const last = origin[m.index + m[0].length - 1]
    if (!first || !last) return []
    const range = window.document.createRange()
    range.setStart(first.node, first.offset)
    range.setEnd(last.node, last.offset + 1)
    return [range]
  })
}

type HighlightRegistry = { set(name: string, h: unknown): void; delete(name: string): void }
const registry = (): HighlightRegistry | null =>
  (typeof CSS !== 'undefined' && (CSS as unknown as { highlights?: HighlightRegistry }).highlights) || null

/** Highlight each reference's text, at its stored position when it has one. Returns the ranges (for hit-testing and overlap checks). */
export function applyReferenceHighlights(root: Node, refs: Array<{ id: string; spanText: string; startOffset?: number | null }>): LinkedRange[] {
  const found: LinkedRange[] = []
  const index = buildTextIndex(root)
  for (const r of refs) {
    const span = locateSpan(index, r.spanText, r.startOffset)
    const range = span && rangeFromSpan(index, span)
    if (span && range) found.push({ id: r.id, range, ...span })
  }
  const reg = registry()
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
  if (reg && HighlightCtor) {
    if (found.length) reg.set(HIGHLIGHT_NAME, new HighlightCtor(...found.map(f => f.range)))
    else reg.delete(HIGHLIGHT_NAME)
  }
  return found
}

/**
 * Mark these ranges as the jump target (`::highlight(tbd-focus)`), and `current` — the one a
 * single replace would change — more strongly (`::highlight(tbd-current)`).
 */
export function showFocusHighlight(ranges: Range[], current?: Range) {
  const reg = registry()
  const HighlightCtor = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight
  if (!reg || !HighlightCtor) return
  reg.set(FOCUS_HIGHLIGHT_NAME, new HighlightCtor(...ranges.filter(r => r !== current)))
  if (current) reg.set(CURRENT_HIGHLIGHT_NAME, new HighlightCtor(current))
  else reg.delete(CURRENT_HIGHLIGHT_NAME)
}

/**
 * Remove the jump-target marks. Safari can leave a removed highlight painted until something else
 * redraws that text, so `container` (the element holding the text) is made to repaint.
 */
export function clearFocusHighlight(container: HTMLElement) {
  registry()?.delete(FOCUS_HIGHLIGHT_NAME)
  registry()?.delete(CURRENT_HIGHLIGHT_NAME)
  container.style.opacity = '0.99'
  requestAnimationFrame(() => requestAnimationFrame(() => { container.style.opacity = '' }))
}

export function clearReferenceHighlights() {
  registry()?.delete(HIGHLIGHT_NAME)
}

/**
 * Viewport rectangles of the text a range covers, one per line fragment. Range.getClientRects()
 * would also return the full-width boxes of block elements inside the range, which would make
 * the blank space beside a short line count as "on the text".
 */
function textRects(range: Range): DOMRect[] {
  const root = range.commonAncestorContainer
  const nodes: Text[] = []
  if (root.nodeType === Node.TEXT_NODE) nodes.push(root as Text)
  else {
    const walker = window.document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (range.intersectsNode(n)) nodes.push(n)
    }
  }
  const rects: DOMRect[] = []
  for (const n of nodes) {
    const part = window.document.createRange()
    part.setStart(n, n === range.startContainer ? range.startOffset : 0)
    part.setEnd(n, n === range.endContainer ? range.endOffset : n.length)
    rects.push(...Array.from(part.getClientRects()))
  }
  return rects
}

/**
 * Which reference (if any) is under the given viewport point. The point has to be on the text
 * itself: the browser's caret lookup snaps a click in blank space (beside a line, below the
 * text) to the nearest character, which would otherwise count as a click on that text.
 */
export function referenceAtPoint(found: LinkedRange[], x: number, y: number): string | null {
  const d = window.document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  let node: Node | null = null
  let offset = 0
  if (d.caretPositionFromPoint) {
    const p = d.caretPositionFromPoint(x, y)
    if (p) { node = p.offsetNode; offset = p.offset }
  } else if (d.caretRangeFromPoint) {
    const r = d.caretRangeFromPoint(x, y)
    if (r) { node = r.startContainer; offset = r.startOffset }
  }
  if (!node) return null
  const slop = 1   // px
  for (const f of found) {
    try {
      if (!f.range.isPointInRange(node, offset)) continue
      const onText = textRects(f.range).some(r => x >= r.left - slop && x <= r.right + slop && y >= r.top - slop && y <= r.bottom + slop)
      if (onText) return f.id
    } catch { /* detached range */ }
  }
  return null
}
