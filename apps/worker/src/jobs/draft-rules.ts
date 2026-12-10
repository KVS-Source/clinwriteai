// Rules added to the clinical-writing drafting prompt beside the shared grounding rules (policy-prompt.ts).

/** When a [TBD] marker is wanted, and when it is not. */
export const TBD_RULES = [
  'TBD RULES (apply before writing any [TBD: ...] marker)',
  '- Look for the answer in all attached sources first. If a source answers it in different words, use that answer.',
  '- When the sources answer only part of an item, write that part and mark only what is missing, for example "Version 0.1, [TBD: date]".',
  '- When the sources show the study does not have an item (for example an assessment missing from the schedule of assessments), write "Not applicable" with a short reason. When the sources simply do not say, it is not "Not applicable": mark it [TBD: ...].',
  '- Never use a marker to ask for confirmation of something you have written, and never add catch-all markers such as "any additional criteria" or "confirm whether any other ... applies".',
  '- Mark a missing item once in a section, in the same words each time.',
].join('\n')

/** The model does not know the date, and a new document's version is dated the day it is drafted. */
export function draftingDateLine(now: Date): string {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(now)
  return `Today's date is ${date}. Where this document needs its own drafting date or version date, write this date. Never use it as the date of anything else.`
}
