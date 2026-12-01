// How complete a section's draft is: the share of its items that are written rather than left as a placeholder.
//
// An item is a paragraph, list item or heading, or a whole table row (a row's label cell is always filled, so a
// row counts as missing when any of its cells still holds a placeholder). Empty items are ignored. A section with
// no text at all is 0% complete. Placeholders are the drafter's "[TBD: …]" and the template's
// "[Information Required]" (tbd-scanner.ts); cross-reference markers are not missing information.

const PLACEHOLDER_RE = /\[(tbd:[^\]]*|information required[^\]]*)\]/i

export interface SectionCompleteness {
  /** 0–100. */
  percent: number
  /** Items with text. */
  total:   number
  /** Items still holding a placeholder. */
  missing: number
}

/** Several sections taken together (a heading and its sub-sections): items are added up, not percentages averaged. */
export function combineCompleteness(parts: ReadonlyArray<SectionCompleteness>): SectionCompleteness {
  const total   = parts.reduce((n, p) => n + p.total, 0)
  const missing = parts.reduce((n, p) => n + p.missing, 0)
  return { percent: total === 0 ? 0 : Math.round(((total - missing) / total) * 100), total, missing }
}

export function sectionCompleteness(html: string | null | undefined): SectionCompleteness {
  const empty = { percent: 0, total: 0, missing: 0 }
  if (!html || !html.trim()) return empty
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const items: string[] = []
  for (const row of Array.from(doc.querySelectorAll('tr'))) items.push(row.textContent ?? '')
  for (const el of Array.from(doc.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote'))) {
    if (el.closest('table')) continue
    // A list item's own paragraphs are counted once, as the list item.
    if (el.tagName === 'P' && el.closest('li')) continue
    items.push(el.textContent ?? '')
  }
  // Loose text outside any block (rare) counts as one item.
  if (items.length === 0) items.push(doc.body.textContent ?? '')
  const filled = items.map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean)
  if (filled.length === 0) return empty
  const missing = filled.filter(s => PLACEHOLDER_RE.test(s)).length
  return { percent: Math.round(((filled.length - missing) / filled.length) * 100), total: filled.length, missing }
}
