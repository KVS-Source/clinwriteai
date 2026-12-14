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
  '- Before writing that the study has none of something or that it does not apply ("None", "Not applicable", "No ... are collected"), check the schedule of assessments and the visit descriptions in the sources. Anything they show being done, given or collected (for example a urine pregnancy test at screening) must be described here, never denied.',
  '- The section template may use its own markers, such as "[Information Required]", "[Pending]" or "[As applicable]". They mean the same as [TBD: ...]: write the answer when the sources give it, otherwise write [TBD: what is needed]. Never leave the template\'s own marker in the text.',
  '- The template\'s list of what a section covers ("What to write", "Content requirements", "Writing guidance") names the topics to cover. It is not a checklist of markers: write a [TBD: ...] for a listed topic only when no source says anything that answers it, and never for a topic the sources answer in other words.',
  '- In a schedule, grid, or activity table, a cell for a row that does NOT occur at a given column (visit, timepoint, period, arm) must be an em-dash "—", never "[TBD: confirm]" or "[TBD]". The Schedule of Activities in an attached source is the authoritative answer — read it and write "X" or "—" accordingly.',
  '- When a source says the study itself did not define or specify an item (for example "no numeric severity scale was defined", "no formal sample size calculation was performed", a condition given only in words such as "humidity must not cause perspiration"), that is the answer: write it as a fact of the study, in the source\'s terms, for example "No grading scale was defined for this study; findings were recorded as present or absent." Never turn it into a [TBD] asking for the missing value. A source that says only "Not provided" or "not stated" is different: the information exists but is missing, and that is a [TBD].',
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

/** Dating rules (2026-12-14). The drafter's draftingDateLine tells the model
 *  "today's date is X; use it only for this document's own drafting date".
 *  Under source-rich contexts the model ignores that and writes today's year
 *  into historical study events (e.g. GSK 2015 study got `IEC approved 2026`).
 *  This block is explicit about EVERY type of date and what to do when a
 *  source doesn't give one. Template/document-type agnostic. */
export const DATE_RULES = [
  'DATE RULES',
  "- The ONLY date that may be today's date is the document's own drafting date / version date (e.g. \"Version 0.1 dated <today>\"). Use it at most twice in a document (title page + version history).",
  '- Every OTHER date — study start, study completion, IEC/IRB approval, protocol signature, amendment date, visit day, SAE date, database lock, enrolment date, consent date, the protocol\'s own version date — MUST come verbatim from an attached source. Copy the date character for character including format.',
  '- If no source gives a particular study-event date, write [TBD: date] — never today\'s date, never a guess from general knowledge.',
  '- When a source gives a year only (e.g. "2015"), write the year only; do not fabricate month or day.',
  '- A date in the future (after today) for a historical study event is always wrong — mark it [TBD: date].',
].join('\n')

/** Not-applicable rules (2026-12-14). Many ICH M11-style template fields
 *  (Investigator's Brochure, DSUR, IDMC, PK samples, AESIs, overdose plan)
 *  don't apply to a marketed-product claim-support study, but the drafter
 *  marks them [TBD] because the sources are silent. This block lets the
 *  model mark them "Not applicable" with a short reason when the study
 *  shape makes them obviously inapplicable. Template/document-type agnostic. */
export const NOT_APPLICABLE_RULES = [
  'NOT APPLICABLE RULES',
  '- When the attached sources describe the investigational product as a marketed product (phrases like "marketed in India", "currently available", "post-marketing", "approved for sale", "launched"), items that only exist for pre-approval development must be marked "Not applicable — marketed product" with a brief reason:',
  '    • Investigator\'s Brochure (IB) — use the Summary of Product Characteristics (SmPC) / prescribing information if a source has it.',
  '    • Development Safety Update Report (DSUR) — marketed products use PSUR / PBRER.',
  '    • Reference Safety Information (RSI) — use the SmPC safety section if a source has it.',
  '- When the sources describe a short, single-dose or single-application claim-support study with no pharmacokinetic endpoint, mark "Not applicable" with a brief reason for items the study does not need:',
  '    • Independent Data Monitoring Committee (IDMC/DSMB), Study-level stopping rules, Pharmacokinetic sampling schedule, Adverse Events of Special Interest (AESIs) when none are defined, Overdose management plan (single-application/topical), Long-term follow-up, Dose titration/modification.',
  '- Never use "Not applicable" to avoid a legitimate [TBD]. Only mark "Not applicable" when the sources make it clear the item is categorically outside the scope of the study.',
].join('\n')

/** Common redaction markers found in regulatory PDFs. When the SOURCE itself
 *  has redacted a value (and the sources have that explicit marker), the
 *  drafter should not emit a plain [TBD] that looks like a drafter gap.
 *  Instead surface it as "Redacted in source — request from sponsor" so
 *  reviewers know this is a sponsor-release item, not an unclosed drafter
 *  question. */
const REDACTION_MARKERS = ['PPD', 'CCI', 'redacted', 'Redacted', 'REDACTED', 'Not provided in source materials']
const REDACTION_RE = new RegExp(
  `\\[TBD:\\s*([^\\]]*?(?:${REDACTION_MARKERS.map(m => m.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')).join('|')})[^\\]]*)\\]`,
  'g',
)

/** Future-dated year linter. Replaces any 4-digit year strictly greater than
 *  the study's latest year with [TBD: date]. The study max-year is computed
 *  from the sources at draft start and threaded through. Dates in the current
 *  year are preserved only inside a short allow-list of document-dating
 *  contexts (drafting date, version date), detected by the preceding words. */
const YEAR_RE = /\b(19|20)(\d{2})\b/g
const DRAFTING_DATE_CONTEXT_RE = /(date of draft|drafting date|version date|version\s+\d+\.\d+|drafted on|this draft|this version|document version|v0\.\d+)[^<]{0,120}$/i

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

/** Options for cleanFuturisticDates.
 *
 *  studyMaxYear: the latest year the study's own events are allowed to touch.
 *  Usually derived by scanning the attached sources for 4-digit years and
 *  taking the maximum. When omitted, defaults to (currentYear - 1) — that is,
 *  no study event may be dated today or in the future. */
export interface FuturisticDateOptions {
  studyMaxYear?: number
  /** Overridable for tests so the linter is deterministic across years. */
  nowYear?: number
}

/** Strip future-dated study events.
 *
 *  Scans drafted HTML for 4-digit years. Any year strictly greater than
 *  `studyMaxYear` (or, when that is not provided, strictly greater than or
 *  equal to today's year) is replaced with [TBD: date — year outside study
 *  window] UNLESS the year immediately follows a short list of document-
 *  dating contexts (drafting date, version date, drafted on, "Version
 *  0.1 (<today>)"). Idempotent; returns input unchanged when no violation.
 *
 *  Template- and document-type-agnostic: it operates on HTML regardless of
 *  section shape. */
export function cleanFuturisticDates(html: string, opts: FuturisticDateOptions = {}): string {
  if (typeof html !== 'string' || html.length === 0) return html
  const nowYear = opts.nowYear ?? new Date().getFullYear()
  // The hard floor: never allow a year strictly greater than today. That
  // catches the pathology where the drafter writes 2026 into a 2015 study.
  // When a studyMaxYear is given (e.g. 2015 from the sources), the window
  // tightens further.
  const hardCap = opts.studyMaxYear !== undefined ? opts.studyMaxYear : nowYear - 1
  return html.replace(YEAR_RE, (match, century: string, lastTwo: string, offset: number) => {
    const year = parseInt(century + lastTwo, 10)
    if (year <= hardCap) return match
    // Allow-list: the year follows a document-dating phrase in the recent
    // preceding context (last 120 chars, same tag).
    const windowStart = Math.max(0, offset - 120)
    const preceding = html.slice(windowStart, offset)
    if (DRAFTING_DATE_CONTEXT_RE.test(preceding)) return match
    return '[TBD: date]'
  })
}

/** Options for cleanTemplateNotApplicable. `isMarketedProduct` and
 *  `isSingleApplicationStudy` are per-draft hints; the caller derives them
 *  once by scanning source text. Both default to false (conservative — no
 *  automatic Not Applicable rewrites). */
export interface NotApplicableOptions {
  isMarketedProduct?:          boolean
  isSingleApplicationStudy?:   boolean
}

/** ICH M11 template items that don't apply to a marketed product. When the
 *  drafter marks one of these [TBD] AND the sources confirm the product is
 *  marketed, replace with a "Not applicable — marketed product" phrase. */
const MARKETED_PRODUCT_NA_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\[TBD:[^\]]*investigator[’']?s?\s+brochure[^\]]*\]/gi, reason: 'Not applicable — marketed product (use SmPC)' },
  { re: /\[TBD:[^\]]*investigators[’']?\s+brochure[^\]]*\]/gi,  reason: 'Not applicable — marketed product (use SmPC)' },
  { re: /\[TBD:[^\]]*\bIB\s+(?:reference|version|title|edition)[^\]]*\]/gi, reason: 'Not applicable — marketed product (use SmPC)' },
  { re: /\[TBD:[^\]]*development\s+safety\s+update\s+report[^\]]*\]/gi, reason: 'Not applicable — marketed product (DSUR is pre-approval; use PSUR / PBRER)' },
  { re: /\[TBD:[^\]]*\bDSUR\b[^\]]*\]/gi, reason: 'Not applicable — marketed product (DSUR is pre-approval; use PSUR / PBRER)' },
  { re: /\[TBD:[^\]]*reference\s+safety\s+information[^\]]*\]/gi, reason: 'Not applicable — marketed product (use the SmPC safety section)' },
  { re: /\[TBD:[^\]]*nonclinical\s+(?:pharmacology|pharmacokinetic|toxicology)[^\]]*\]/gi, reason: 'Not applicable — marketed product (nonclinical package predates authorisation)' },
]

/** Template items that don't apply to a short, single-application topical
 *  claim-support study. Only applied when the caller signals this study
 *  shape. */
const SINGLE_APPLICATION_NA_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\[TBD:[^\]]*(?:IDMC|DSMB|independent\s+data\s+monitoring\s+committee|data\s+safety\s+monitoring\s+board)[^\]]*\]/gi, reason: 'Not applicable — short single-application study, no IDMC needed' },
  { re: /\[TBD:[^\]]*pharmacokinetic\s+sampl(?:ing|e)[^\]]*\]/gi, reason: 'Not applicable — topical single-application, no systemic PK sampling' },
  { re: /\[TBD:[^\]]*overdose\s+management[^\]]*\]/gi, reason: 'Not applicable — single topical application, overdose not relevant' },
  { re: /\[TBD:[^\]]*dose\s+titrat(?:ion|e)[^\]]*\]/gi, reason: 'Not applicable — single-application study, no titration' },
  { re: /\[TBD:[^\]]*long[\s-]term\s+follow[\s-]up[^\]]*\]/gi, reason: 'Not applicable — short acute study, no long-term follow-up planned' },
]

/** Replace [TBD: ...] placeholders that ask for items categorically outside
 *  the scope of the study (marketed product's IB/DSUR, single-application
 *  study's IDMC/PK/overdose) with "Not applicable" + reason. Takes down a
 *  large chunk of SME-pile TBDs that are actually template artefacts.
 *  Idempotent. */
export function cleanTemplateNotApplicable(html: string, opts: NotApplicableOptions = {}): string {
  if (typeof html !== 'string' || html.length === 0) return html
  let out = html
  if (opts.isMarketedProduct) {
    for (const { re, reason } of MARKETED_PRODUCT_NA_PATTERNS) {
      out = out.replace(re, reason)
    }
  }
  if (opts.isSingleApplicationStudy) {
    for (const { re, reason } of SINGLE_APPLICATION_NA_PATTERNS) {
      out = out.replace(re, reason)
    }
  }
  return out
}

/** Relabel TBDs whose body names a redaction marker (PPD, CCI, Redacted,
 *  "Not provided in source materials") as "Redacted in source — request from
 *  sponsor". Keeps the same information to the drafter but makes it clear
 *  to a reviewer that this is a sponsor-release item, not an unclosed
 *  drafter question. Idempotent. */
export function cleanRedactionMarkers(html: string): string {
  if (typeof html !== 'string' || html.length === 0) return html
  return html.replace(REDACTION_RE, (_, body: string) => {
    return `[Redacted in source: ${body.trim()} — request from sponsor]`
  })
}

/** Scan source text(s) for 4-digit years and return the largest year found.
 *  The caller passes this as `studyMaxYear` to cleanFuturisticDates so dates
 *  in a 2015 study that leak into 2026 are caught. Returns null when the
 *  sources contain no years at all. */
export function studyMaxYearFromSources(sourceTexts: Array<string | null | undefined>): number | null {
  let maxYear: number | null = null
  for (const t of sourceTexts) {
    if (!t) continue
    const found = t.match(YEAR_RE)
    if (!found) continue
    for (const raw of found) {
      const y = parseInt(raw, 10)
      if (y >= 1900 && y <= 2100 && (maxYear === null || y > maxYear)) maxYear = y
    }
  }
  return maxYear
}

/** Detect "is this a marketed product" from source text. Hits any of a short
 *  list of marketed-product phrases. Used by the drafter to decide whether
 *  to apply the marketed-product Not-Applicable patterns. */
const MARKETED_PRODUCT_PHRASES = [
  /\bmarketed\s+(?:product|in\s+India|in\s+\w+\s+since)/i,
  /\bpost[\s-]?marketing\b/i,
  /\b(?:currently|already)\s+(?:available|marketed|on\s+the\s+market)/i,
  /\bapproved\s+for\s+sale\b/i,
  /\bin\s+the\s+Indian\s+market\s+for\s+more\s+than\b/i,
]
export function detectMarketedProduct(sourceTexts: Array<string | null | undefined>): boolean {
  return sourceTexts.some(t => t && MARKETED_PRODUCT_PHRASES.some(re => re.test(t)))
}

/** Detect "is this a single-application topical claim-support study" from
 *  source text. Conservative: requires BOTH a topical/single-application
 *  phrase AND a claim-support or non-regulatory phrase. */
const SINGLE_APPLICATION_PHRASES = [
  /\bsingle\s+(?:topical\s+)?(?:application|dose)\b/i,
  /\btopical\s+application\b/i,
  /\bapplied\s+(?:topically|to\s+the\s+skin)\b/i,
]
const CLAIM_SUPPORT_PHRASES = [
  /\bclaim[\s-]support\b/i,
  /\bno\s+intent\s+or\s+obligation\s+to\s+submit\b/i,
  /\bexploratory\s+study\b/i,
]
export function detectSingleApplicationStudy(sourceTexts: Array<string | null | undefined>): boolean {
  const hasTopical = sourceTexts.some(t => t && SINGLE_APPLICATION_PHRASES.some(re => re.test(t)))
  const hasClaimSupport = sourceTexts.some(t => t && CLAIM_SUPPORT_PHRASES.some(re => re.test(t)))
  return hasTopical && hasClaimSupport
}

/** The model does not know the date, and a new document's version is dated the day it is drafted. */
export function draftingDateLine(now: Date): string {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(now)
  return `Today's date is ${date}. Where this document needs its own drafting date or version date, write this date. Never use it as the date of anything else.`
}

/** The checking pass's rule for gaps the sources already fill. Without it the check only looks for invented facts,
 *  so a [TBD] (or a "None") that an evidence source answers passes every time. The reason names the marker and
 *  the source, because the re-draft is given the reason (reviewNotesBlock). A fact the fact sheet leaves as [TBD]
 *  is exempt: the drafter is told to keep it, so flagging it would only loop until the re-draft cap. */
export const ANSWERABLE_TBD_CHECK =
  'Answerable gaps: a [TBD: ...] marker, or a statement that the study has none of something or that it does not apply, where an attached EVIDENCE source does give the answer (in any words) is a gap the sources fill. So is a [TBD: ...] for a value the source says the study never defined (for example "no numeric severity scale was defined"): the answer is that it was not defined. In the reason, quote the marker or statement and name the source and what it says. Do not flag a fact the STUDY FACT SHEET lists as [TBD].'

/** What the checking pass said about this section's previous draft, for its re-draft. Without it a flagged
 *  section is re-drafted with the same prompt and usually comes back the same. Empty when there is nothing. */
export function reviewNotesBlock(reasons: readonly string[] | undefined): string {
  const notes = (reasons ?? []).map(r => r.trim()).filter(Boolean)
  if (notes.length === 0) return ''
  return [
    'REVIEWER NOTES on the previous draft of this section (fix each one in this draft):',
    ...notes.map(r => `- ${r}`),
  ].join('\n')
}
