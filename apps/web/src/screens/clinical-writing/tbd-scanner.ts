// Scans a document's section HTML for "[TBD: ...]" placeholders.
//
// Placeholders are inserted by the AI drafter whenever the attached sources
// don't contain the fact a section needs ("[TBD: protocol number]",
// "[TBD: sponsor name]", etc. — see policy-prompt.ts SECTION_GROUNDING_RULES).
// The TBD panel groups them by exact placeholder so the writer can jump to
// each instance + batch-replace a repeated one in a single server call.
//
// Scanner runs over the raw HTML string (not the live DOM) — matches inside
// inline formatting (<strong>[TBD: x]</strong>) are preserved because the
// pattern only looks at text between brackets. Case-insensitive on "TBD" so
// legacy "[Tbd: ...]" or "[tbd: ...]" also surface.
//
// The drafter sometimes leaves a bare "[TBD]" with no description (e.g. "ANC <[TBD]"). Those are
// listed too, grouped by their exact spelling, so the replace (which matches them literally) finds
// every one the row counts.
//
// The other gap markers that hold back signing ([Information Required: …], [Conflict: …], [TBC …], [X] …: see
// gap-markers.ts) are listed too, so nothing blocks signing that this tab doesn't show. Like a bare "[TBD]" they are
// grouped by their exact spelling, which is what the replace matches.

import type { Section } from '@platform/types'
import { gapMarkers } from './gap-markers'

/** A marker's own "[TBD: …]" form, with its message. Anything else is matched by its exact text. */
const TBD_RE = /^\[tbd:\s*([^\]]*?)\s*\]$/i
const isBareTbd = (marker: string) => /^\[(?:\s|&nbsp;)*tbd(?:\s|&nbsp;)*:?(?:\s|&nbsp;)*\]$/i.test(marker)

const GAP = '(?:\\s|&nbsp;)'
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * What counts as "the same placeholder". A TBD placeholder matches however it is capitalised and
 * spaced (including non-breaking spaces); any other text matches only exactly.
 * The server replaces by the same rule: apps/api/src/modules/clinical-writing/documents/placeholder-pattern.ts.
 */
export function placeholderPattern(find: string): RegExp {
  const message = /^\[tbd:([^\]]*)\]$/i.exec(find)?.[1]
  const words = message?.split(new RegExp(`${GAP}+`)).filter(Boolean) ?? []
  return words.length === 0
    ? new RegExp(escapeRegExp(find), 'g')
    : new RegExp(`\\[tbd:${GAP}*${words.map(escapeRegExp).join(`${GAP}+`)}${GAP}*\\]`, 'gi')
}

export interface TbdOccurrence {
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  count:         number
}

export interface TbdGroup {
  /** The exact placeholder string including brackets — "[TBD: protocol number]".
   *  Case is normalised to the first occurrence seen (so the UI shows the
   *  casing the writer actually typed, not a lowercase-canonical form). */
  placeholder: string
  /** The message between the brackets, trimmed — "protocol number". Shown as
   *  the row label; the writer rarely wants to read "[TBD:" prefix 12 times.
   *  Empty for a bare "[TBD]" (the panel shows its own label for those). */
  message:     string
  occurrences: TbdOccurrence[]
  totalCount:  number
}

export function scanDocumentForTbds(sections: Section[]): TbdGroup[] {
  const groupsByKey = new Map<string, { placeholder: string; message: string; occurrences: TbdOccurrence[]; totalCount: number }>()

  for (const section of sections) {
    const html = section.contentHtml || ''
    if (!html) continue

    const perSection = new Map<string, { placeholder: string; message: string; count: number }>()
    for (const { text: placeholder } of gapMarkers(html)) {
      const tbd = (TBD_RE.exec(placeholder)?.[1] ?? '').replace(/(?:\s|&nbsp;)+/g, ' ').trim()
      // "[TBD: x]" spelled with different spacing (or &nbsp;) is still the same placeholder. A bare "[TBD]" and the
      // other markers are replaced by their exact text, so each spelling is its own row.
      const key = tbd ? `tbd:${tbd.toLowerCase()}` : `exact:${placeholder}`
      const message = tbd || (isBareTbd(placeholder) ? '' : placeholder.replace(/<[^>]*>|&nbsp;/g, ' ').replace(/\s+/g, ' ').replace(/^\[\s*|\s*\]$/g, ''))
      const existing = perSection.get(key)
      if (existing) {
        existing.count += 1
      } else {
        perSection.set(key, { placeholder, message, count: 1 })
      }
    }

    for (const [key, hit] of perSection.entries()) {
      const group = groupsByKey.get(key)
      if (group) {
        group.occurrences.push({
          sectionId:     section.id,
          sectionNumber: section.number,
          sectionTitle:  section.title,
          count:         hit.count,
        })
        group.totalCount += hit.count
      } else {
        groupsByKey.set(key, {
          placeholder: hit.placeholder,
          message:     hit.message,
          totalCount:  hit.count,
          occurrences: [{
            sectionId:     section.id,
            sectionNumber: section.number,
            sectionTitle:  section.title,
            count:         hit.count,
          }],
        })
      }
    }
  }

  // Sort groups by total occurrences (most-wanted first — fastest to resolve
  // a shared placeholder across many sections), then alphabetically by message
  // for stable ordering when counts tie.
  return Array.from(groupsByKey.values())
    .map(g => ({ ...g, occurrences: sortOccurrences(g.occurrences) }))
    .sort((a, b) => b.totalCount - a.totalCount || a.message.localeCompare(b.message))
}

function sortOccurrences(list: TbdOccurrence[]): TbdOccurrence[] {
  return [...list].sort((a, b) => compareSectionNumbers(a.sectionNumber, b.sectionNumber))
}

/** Numeric-aware section-number compare — "2.10" > "2.9" even though strcmp
 *  says otherwise. Matches how the Sections list orders rows. */
function compareSectionNumbers(a: string, b: string): number {
  const partsA = a.split('.').map(p => parseInt(p, 10))
  const partsB = b.split('.').map(p => parseInt(p, 10))
  const len = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < len; i++) {
    const ai = Number.isFinite(partsA[i]) ? partsA[i]! : 0
    const bi = Number.isFinite(partsB[i]) ? partsB[i]! : 0
    if (ai !== bi) return ai - bi
  }
  return a.localeCompare(b)
}

export function countAllTbds(groups: TbdGroup[]): number {
  return groups.reduce((n, g) => n + g.totalCount, 0)
}
