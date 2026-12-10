// Rules added to the drafting prompt beside the shared grounding rules (policy-prompt.ts).
// Template-agnostic: these guards describe WHEN to emit / strip a TBD, never the
// section structure, so they apply equally to Clinical Writing, Scientific Writing,
// Medical Affairs, Regulatory, and Ideation document types.

/** When a [TBD] marker is wanted, and when it is not. */
export const TBD_RULES = [
  'TBD RULES (apply before writing any [TBD: ...] marker)',
  '- Look for the answer in all attached sources first. If a source answers it in different words, use that answer.',
  '- When the sources answer only part of an item, write that part and mark only what is missing, for example "Version 0.1, [TBD: date]".',
  '- When the sources show the study does not have an item (for example an assessment missing from the schedule of assessments), write "Not applicable" with a short reason. When the sources simply do not say, it is not "Not applicable": mark it [TBD: ...].',
  '- In a schedule, grid, or activity table, a cell for a row that does NOT occur at a given column (visit, timepoint, period, arm) must be an em-dash "—", never "[TBD: confirm]" or "[TBD]". The Schedule of Activities in an attached source is the authoritative answer — read it and write "X" or "—" accordingly.',
  '- Never use a marker to ask for confirmation of something you have written, and never add catch-all markers such as "any additional criteria" or "confirm whether any other ... applies".',
  '- Mark a missing item once in a section, in the same words each time.',
].join('\n')

/** One-line variant of the schedule-table rule for drafters that don't inject
 *  the full TBD_RULES block (pub / regulatory / medical-content / ideation).
 *  Keeps the prompt-side guidance aligned with what `cleanTbdPlaceholders`
 *  strips deterministically so model + linter don't disagree. Template- and
 *  document-type-agnostic by design. */
export const TABLE_CELL_TBD_RULE =
  'In a schedule, grid, or activity table, a cell for a row that does NOT occur at a given column (visit, timepoint, period, arm) must be an em-dash "—", never "[TBD: confirm]" or "[TBD]". The attached source\'s schedule table is the authoritative answer — read it and write "X" or "—" accordingly.'

/** Strip post-draft TBD anti-patterns the LLM sometimes leaves behind.
 *
 *  Deterministic, HTML-shape-agnostic cleanup — runs against the drafted
 *  HTML regardless of the template or document type. Catches two known
 *  rule violations the model produces under source-rich contexts:
 *
 *  1. Bare "[TBD: confirm]" / "[TBD: confirm whether required]" inside a
 *     table cell. These appear in Schedule of Activities grids where the
 *     correct answer is "—" (not scheduled) — the source table already
 *     answers it. We only strip SHORT confirm placeholders (≤ 40 chars
 *     after the word "confirm"); long substantive TBDs are preserved
 *     verbatim since they may be legitimate real-gap asks.
 *
 *  2. Only #1 is handled deterministically today. Pattern #2 ("confirm
 *     with statistician that no multiplicity adjustment is required…") is
 *     left to the prompt rule — it needs paragraph context to judge and
 *     a regex would strip legitimate TBDs too aggressively.
 *
 *  Idempotent: running twice yields the same HTML. Returns the input
 *  unchanged when no placeholders match. */
export function cleanTbdPlaceholders(html: string): string {
  if (typeof html !== 'string' || html.length === 0) return html
  return html.replace(
    /(<td\b[^>]*>)\s*\[TBD:\s*confirm[^\]]{0,40}\]\s*(<\/td>)/gi,
    '$1—$2',
  )
}

/** The model does not know the date, and a new document's version is dated the day it is drafted. */
export function draftingDateLine(now: Date): string {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(now)
  return `Today's date is ${date}. Where this document needs its own drafting date or version date, write this date. Never use it as the date of anything else.`
}
