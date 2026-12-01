// How far an AI draft has got: how many of the document's sections the drafter has written into.
//
// Every section row exists from the moment the document is created (seeded from the template), so the row count
// is the total. The initial-draft worker sets `aiSpanCount` to 1 when it commits a section (even a section it
// left with placeholders), so a section counts as drafted once that is above 0 — whether it was written in this
// run or an earlier one that was paused. A section a person typed into before the drafter reached it is skipped
// by the worker and isn't counted.

export interface DraftProgress {
  draftedSections: number
  totalSections:   number
  /** Of totalSections: the sections built by code rather than drafted by the AI, and how many code has built. */
  builtByCodeSections?: number
  builtByCodeDone?:     number
}

export function draftProgress(rows: ReadonlyArray<{ aiSpanCount: number | null }>): DraftProgress {
  return {
    draftedSections: rows.filter(r => (r.aiSpanCount ?? 0) > 0).length,
    totalSections:   rows.length,
  }
}

const TOC_TITLE = /^\s*table of contents\s*$/i

/**
 * Progress over every section of the document, the ones built by code included. A section the plan builds by code
 * (or the table of contents, which code always builds from the headings once drafting ends) counts as done once
 * code has written it (it sets aiSpanCount too). Main headings a plan keeps as template headings are never written,
 * so they stay out of the count.
 */
export function draftProgressWithCode(
  rows: ReadonlyArray<{ aiSpanCount: number | null; sectionNumber: string; sectionTitle?: string | null }>,
  notDraftedByAi: ReadonlySet<string>,
  builtByCode: ReadonlySet<string>,
): Required<DraftProgress> {
  const isCode = (r: (typeof rows)[number]) => builtByCode.has(r.sectionNumber.trim()) || TOC_TITLE.test(r.sectionTitle ?? '')
  const counted = rows.filter(r => isCode(r) || !notDraftedByAi.has(r.sectionNumber.trim()))
  const code = counted.filter(isCode)
  return {
    ...draftProgress(counted),
    builtByCodeSections: code.length,
    builtByCodeDone:     code.filter(r => (r.aiSpanCount ?? 0) > 0).length,
  }
}
