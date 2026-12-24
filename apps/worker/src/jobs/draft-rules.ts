// Rules added to the drafting prompt beside the shared grounding rules (policy-prompt.ts).
// Template-agnostic: these guards describe WHEN to emit / strip a TBD, never the
// section structure, so they apply equally to Clinical Writing, Scientific Writing,
// Medical Affairs, Regulatory, and Ideation document types.

import {
  COMPLETED_EVENT_VERBS, ITEMS_A_STUDY_CAN_LACK, MARKETED_PRODUCT_ITEMS, MARKETED_PRODUCT_REASON, MARKETED_PRODUCT_STATEMENTS,
  NOT_CLEARLY_MARKETED, NOT_SETTLED, NOT_THIS_WHOLE_STUDY, PLANNED_WORDS, REDACTION_MARKS, STUDY_PRODUCT, THIS_DOCUMENT_WORDS,
} from './draft-rules-config.js'

/** Tables that list individual subjects, patients, samples or events (a "by-patient listing", a data listing, a
 *  per-subject grid). The template names the columns; when a source does not give a value the AI must not put a
 *  placeholder in every cell (one such table left 300+ of them in a single section). Keeps the template's columns. Its
 *  deterministic backstop is collapsePlaceholderTables. Template- and document-type-agnostic. */
export const LISTING_TABLE_RULE =
  'In a table that lists individual subjects, patients, samples or events (a by-patient listing, a data listing, a per-subject grid), keep the template\'s columns and copy each row\'s values from the matching Listing or Table in an attached source (for example the TLF), in the source\'s row order. Where the sources do not give a value, write "—" in that cell, never a [TBD] or [TBD: ...] in each cell, and add ONE [TBD: ...] under the table saying which values are missing. Where a source masks the subject identifier, write "—" in that cell: never invent identifiers.'

/** When a [TBD] marker is wanted, and when it is not. */
export const TBD_RULES = [
  'TBD RULES (apply before writing any [TBD: ...] marker)',
  '- Look for the answer in all attached sources first. If a source answers it in different words, use that answer.',
  '- When the sources answer only part of an item, write that part and mark only what is missing, for example "Version 0.1, [TBD: date]".',
  '- When the sources show the study does not have an item (for example an assessment missing from the schedule of assessments), write "Not applicable" with a short reason. When the sources simply do not say, it is not "Not applicable": mark it [TBD: ...].',
  '- Before writing that the study has none of something or that it does not apply ("None", "Not applicable", "No ... are collected"), check the schedule of assessments and the visit descriptions in the sources. Anything they show being done, given or collected (for example a test or a sample that only the schedule shows) must be described here, never denied.',
  '- The section template may use its own markers, such as "[Information Required]", "[Pending]" or "[As applicable]". They mean the same as [TBD: ...]: write the answer when the sources give it, otherwise write [TBD: what is needed]. Never leave the template\'s own marker in the text.',
  '- Who signs this document, their signature and its date are not missing information: they are given when the document is signed. In a signature table (who signs, name, signature), write SIGN in the signature and date cells, and "Name and title" in the name cell when the sources do not name the person, never a [TBD: ...].',
  '- The template\'s list of what a section covers ("What to write", "Content requirements", "Writing guidance") names the topics to cover. It is not a checklist of markers: write a [TBD: ...] for a listed topic only when no source says anything that answers it, and never for a topic the sources answer in other words.',
  '- In a schedule, grid, or activity table, a cell for a row that does NOT occur at a given column (visit, timepoint, period, arm) must be an em-dash "—", never "[TBD: confirm]" or "[TBD]". The Schedule of Activities in an attached source is the authoritative answer — read it and write "X" or "—" accordingly.',
  '- When a source says the study itself did not define or specify an item (for example "no formal sample size calculation was performed", or a condition given only in words, without a value), that is the answer: write it as a fact of the study, in the source\'s terms. Never turn it into a [TBD] asking for the missing value. A source that says only "Not provided" or "not stated" is different: the information exists but is missing, and that is a [TBD].',
  `- ${LISTING_TABLE_RULE}`,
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
 *  into historical study events (e.g. a 2015 study got `IEC approved 2026`).
 *  This block is explicit about EVERY type of date and what to do when a
 *  source doesn't give one. Template/document-type agnostic. */
export const DATE_RULES = [
  'DATE RULES',
  "- The ONLY date that may be today's date is the document's own drafting date / version date (e.g. \"Version 0.1 dated <today>\"). Use it at most twice in a document (title page + version history).",
  '- Every OTHER date — study start, study completion, IEC/IRB approval, protocol signature, amendment date, visit day, SAE date, database lock, enrolment date, consent date, the protocol\'s own version date — MUST come verbatim from an attached source. Copy the date character for character including format.',
  '- If no source gives a particular study-event date, write [TBD: date] — never today\'s date, never a guess from general knowledge.',
  '- When a source gives a year only (e.g. "2015"), write the year only; do not fabricate month or day.',
  '- A date in the future (after today) for a historical study event is always wrong — mark it [TBD: date].',
  '- A planned, expected or estimated date (for example first participant enrolled, study completion, data cut-off) may be in the future. When a source gives one, write it as given.',
].join('\n')

/** When an item may be called "Not applicable": a source says so. Never because of the kind of study. */
export const NOT_APPLICABLE_RULES = [
  'NOT APPLICABLE RULES',
  '- Mark an item "Not applicable" only when an attached source clearly shows that this study does not have or need it. Give the reason in the source\'s terms.',
  `- This holds for items such as ${ITEMS_A_STUDY_CAN_LACK.map(i => i.label).join(', ')}, stopping rules, overdose management and adverse events of special interest. A study being short, single-dose, exploratory or early-phase is not a reason by itself.`,
  `- When a source states that this study's own investigational product is a marketed (authorised) product and nothing says it is studied outside its authorised use, ${MARKETED_PRODUCT_ITEMS.map(i => i.label).join(' and ')}: write "${MARKETED_PRODUCT_REASON}", unless a source gives the item itself. Statements about a comparator, a drug class or post-marketing reports of other products do not show this.`,
  '- Never use "Not applicable" to avoid a legitimate [TBD]. Only mark "Not applicable" when the sources make it clear the item is categorically outside the scope of the study.',
].join('\n')

/** What the sources prove, worked out once per draft (draftEvidence). */
export interface DraftEvidence {
  /** Text of every attached source that has any, example sources too. */
  allText:      string
  /** Every attached source could be read as text. When false, a fact may sit in the unread one: the rules that depend on silence are skipped. */
  complete:     boolean
  /** The items the sources show this study does not need, with the text to write for each. */
  notApplicable: ReadonlyArray<{ label: string; term: string; reason: string }>
}

export const NO_EVIDENCE: DraftEvidence = { allText: '', complete: false, notApplicable: [] }

const DONE = String.raw`(?:established|constituted|appointed|convened|formed|set\s+up|planned|used|required|needed|performed|conducted|done|collected|taken|scheduled|included|foreseen|applicable)`
const NO_PROOF = new RegExp(`${NOT_THIS_WHOLE_STUDY}|${NOT_SETTLED}`, 'i')
const NOT_OWN_PRODUCT = /\b(?:comparators?|reference\s+(?:product|drug)|active\s+control|placebo|competitors?|not|no|never|if|once|after|before|until|planned|intended|will\s+be\s+marketed)\b/i
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const sentencesOf = (text: string) => text.replace(/["“”*]/g, '').split(/(?<=[.!?;])\s+|[\n\r|]+/)

const itemRe = (term: string, flags: string) => new RegExp(String.raw`\b(?:${term})(?!\w)`, flags)

const idForm = (s: string) => ` ${s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
/** A code that can single out a study: it has a digit and at least 5 letters and digits. */
const usableIds = (ids: readonly string[]) => ids.map(idForm).filter(i => /\d/.test(i) && i.replace(/ /g, '').length >= 5)

/** True when the statement is made, undisputed, in a source that names this study. `sentences` are those of every
 *  evidence source (any of them can dispute it), `naming` those of the sources that name the study. */
function statesNone(sentences: readonly string[], naming: ReadonlySet<string>, term: string): boolean {
  const named  = itemRe(term, 'i')
  const none   = new RegExp(String.raw`\bno\s+(?:${term})(?:\s+\w+)?\s+(?:(?:is|are|was|were|has\s+been|have\s+been|will\s+be)\s+)${DONE}\b|\b(?:${term})\s+(?:is|are|was|were|will|has|have)\s+not\s+(?:be\s+|been\s+)?${DONE}\b`, 'i')
  const exists = new RegExp(String.raw`\b(?:${term})(?:\s+\w+)?\s+(?:will|shall|is|are|was|were|has|have|met|reviews?|reviewed|recommended)\b`, 'i')
  let found = false
  for (const s of sentences) {
    if (!named.test(s)) continue
    if (none.test(s)) { if (naming.has(s) && !NO_PROOF.test(s)) found = true }
    else if (exists.test(s) && !/\bno[rt]?\b/i.test(s)) return false   // the sources disagree
  }
  return found
}

function statesMarketed(sentences: readonly string[], naming: ReadonlySet<string>, productName: string | null | undefined): boolean {
  const name = productName?.trim()
  const product = name && name.length > 2 ? `(?:${STUDY_PRODUCT}|${escapeRegExp(name)})` : STUDY_PRODUCT
  const statements = MARKETED_PRODUCT_STATEMENTS.map(s => new RegExp(s.replaceAll('{product}', () => product), 'i'))
  const against = new RegExp(NOT_CLEARLY_MARKETED, 'i')
  if (sentences.some(s => against.test(s))) return false
  const ownName = name && name.length > 2 ? new RegExp(`\\b${escapeRegExp(name)}(?!\\w)`, 'i') : null
  return sentences.some(s => {
    // "The study drug" is this study's only in a source that names this study; the product's own name always is.
    if (!naming.has(s) && !ownName?.test(s)) return false
    // What the statement says is judged on the statement's own clause, not on a longer sentence around it.
    const hit = statements.map(re => re.exec(s)).find(Boolean)
    return !!hit && !new RegExp(NOT_SETTLED, 'i').test(s) && !NOT_OWN_PRODUCT.test(s.slice(Math.max(0, hit.index - 60), hit.index + hit[0].length + 30))
  })
}

/** Reads the evidence from the sources. A statement about "the study" counts only in a source that names this study
 *  by its protocol or registry number (`studyIds`): an attached report of an earlier study says "no DSMB was used"
 *  about that one. With no known number, only a statement that names this study's product counts. Example sources
 *  show structure only, so they never prove anything about this study; they only count where a mention means "leave
 *  it alone" (dates). */
export function draftEvidence(
  sources: ReadonlyArray<{ title?: string; text?: string | null; role?: string }>,
  opts: { attached: number; studyIds?: readonly string[]; productName?: string | null; given?: string | null },
): DraftEvidence {
  const complete = sources.length > 0 && sources.length === opts.attached && sources.every(s => !!s.text?.trim())
  const allText = [...sources.map(s => s.text ?? ''), opts.given ?? ''].join('\n')
  if (!complete) return { ...NO_EVIDENCE, allText }
  const own = sources.filter(s => s.role !== 'example')
  const sentences = own.flatMap(s => sentencesOf(s.text!))
  const ids = usableIds(opts.studyIds ?? [])
  const naming = new Set(own.filter(s => ids.length > 0 && ids.some(i => idForm(`${s.title ?? ''} ${s.text}`).includes(i))).flatMap(s => sentencesOf(s.text!)))
  const given = (term: string) => {
    const withVersion = new RegExp(String.raw`\b(?:${term})(?!\w).{0,30}\b(?:version|edition|dated|v\.?\s?\d)`, 'i')
    return own.some(s => itemRe(term, 'i').test(s.title ?? '')) || sentences.some(s => withVersion.test(s) && !/\bno[tr]?\b/i.test(s))
  }
  const marketed = statesMarketed(sentences, naming, opts.productName)
  return {
    allText, complete,
    notApplicable: [
      ...ITEMS_A_STUDY_CAN_LACK.filter(i => statesNone(sentences, naming, i.term)).map(i => ({ ...i, reason: `Not applicable — this study has no ${i.label}` })),
      ...(marketed ? MARKETED_PRODUCT_ITEMS.filter(i => !given(i.term)).map(i => ({ ...i, reason: MARKETED_PRODUCT_REASON })) : []),
    ],
  }
}

/** A cell marked as done at a visit ("X", "✓", "X (a)"): what makes a table a schedule of activities. */
const SCHEDULE_MARK = /<td\b[^>]*>(?:\s|&nbsp;|<[^>]+>)*[X✓✔●•](?:\s|&nbsp;|<[^>]+>|\([a-z\d*†‡, ]{1,5}\)|[*†‡,]|[a-z\d](?![a-z\d]))*<\/td>/i
/** A marker that only asks whether the activity is done at that visit. One that names what is missing ("confirm
 *  sponsor address") is a real gap, wherever it is. */
const ASKS_ONLY_IF_DONE = new RegExp(
  String.raw`(<td\b[^>]*>)\s*\[TBD:\s*confirm(?:\s+(?:if|whether)(?:\s+(?:it|this|the\s+(?:assessment|activity|procedure)))?(?:\s+(?:is|was))?\s+(?:required|applicable|scheduled|performed|needed|done|planned|collected))?`
  + String.raw`(?:\s+(?:at|for|in)\s+this\s+(?:visit|period|arm|time\s?point))?\s*\]\s*(<\/td>)`, 'gi')

/** In a schedule of activities, turns a cell that only says "[TBD: confirm]" or "[TBD: confirm whether required]" into
 *  "—" (not done at that visit): the source's schedule already answers it. Every other table, and every marker that
 *  names what is missing, is left alone. Idempotent. */
export function cleanTbdPlaceholders(html: string): string {
  if (typeof html !== 'string' || html.length === 0) return html
  return html.replace(/<table\b[\s\S]*?<\/table>/gi, table =>
    (SCHEDULE_MARK.test(table) ? table.replace(ASKS_ONLY_IF_DONE, '$1—$2') : table))
}

/** A table cell that holds nothing but a placeholder: "[TBD]", "[TBD: age]", "[TBC]", "[Information Required]",
 *  "[Pending]". Not a "[Redacted in source: ...]" cell: that one names whom to ask. */
const PLACEHOLDER_CELL = /^\[(?:TBD|TBC|Information(?:\s|&nbsp;)+Required|Pending|INSERT)\b[^\]]*\]$/i
/** How many placeholder cells, and what share of a table's cells, make it a table the sources did not fill. */
const COLLAPSE_MIN_CELLS = 6
const COLLAPSE_MIN_SHARE = 0.3
/** The one marker left under a table whose cells were collapsed. Same words every time, so the TBD panel groups them. */
export const COLLAPSED_TABLE_NOTE = '[TBD: values shown as "—" in the table above are not in the attached sources]'

/** A table the drafter filled mostly with placeholders (a by-patient listing for which the sources give no values, one
 *  "[TBD]" per cell) keeps its rows and columns, but each placeholder cell becomes "—" and ONE marker is added under
 *  the table. The gap stays visible, and the signing check still sees it, without hundreds of cells to fill by hand.
 *  A table with only a few placeholders, a schedule of activities (where "—" means "not done"), and every cell that
 *  holds real text are left alone. Run after the signature-table step, so unsigned signature cells say SIGN.
 *  Idempotent. Template- and document-type-agnostic. */
export function collapsePlaceholderTables(html: string): string {
  if (typeof html !== 'string' || html.length === 0) return html
  const CELL = /(<td\b[^>]*>)([\s\S]*?)(<\/td>)/gi
  const text = (cell: string) => cell.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
  return html.replace(/<table\b[\s\S]*?<\/table>/gi, table => {
    if (SCHEDULE_MARK.test(table)) return table
    // A signature table (its first row names a signature) is filled when the document is signed, not here.
    if (/signature/i.test(text(/<tr\b[\s\S]*?<\/tr>/i.exec(table)?.[0] ?? ''))) return table
    const cells = [...table.matchAll(CELL)]
    const placeholders = cells.filter(c => PLACEHOLDER_CELL.test(text(c[2]!)))
    if (placeholders.length < COLLAPSE_MIN_CELLS || placeholders.length / cells.length < COLLAPSE_MIN_SHARE) return table
    const emptied = table.replace(CELL, (whole, open: string, inner: string, close: string) => (PLACEHOLDER_CELL.test(text(inner)) ? `${open}—${close}` : whole))
    return `${emptied}<p>${COLLAPSED_TABLE_NOTE}</p>`
  })
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December'
const MONTH_LIST = MONTHS.toLowerCase().split('|')
/** Full dates only: "15 April 2026", "15-Apr-2026", "April 15, 2026", "2026-04-15". A year or month alone is never enough to judge. */
const FULL_DATE_RE = new RegExp(
  String.raw`\b(?:(\d{1,2})(?:st|nd|rd|th)?[\s-]+(${MONTHS}|[A-Z][a-z]{2}|[A-Z]{3})\.?,?[\s-]+(\d{4})|(${MONTHS})\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})|(\d{4})-(\d{2})-(\d{2}))\b`, 'gi')
const COMPLETED_RE = new RegExp(
  String.raw`(?:\b(?:was|were|has\s+been|have\s+been)\s+(?:\w+ly\s+)?(?:${COMPLETED_EVENT_VERBS})\b[^.;:,]{0,60}|\b(?:${COMPLETED_EVENT_VERBS})\s+the\s[^.;:,]{1,60})\bon\s*$`, 'i')
const LEAVE_DATE_RE = new RegExp(String.raw`\b(?:${PLANNED_WORDS}|${THIS_DOCUMENT_WORDS})\b`, 'i')

function dayNumber(g: readonly (string | undefined)[]): number | null {
  const month = (m: string) => MONTH_LIST.findIndex(x => x.startsWith(m.toLowerCase().slice(0, 3))) + 1
  const [y, m, d] = g[0] ? [+g[2]!, month(g[1]!), +g[0]] : g[3] ? [+g[5]!, month(g[3]), +g[4]!] : [+g[6]!, +g[7]!, +g[8]!]
  return m >= 1 && m <= 12 && d >= 1 && d <= 31 ? y * 10_000 + m * 100 + d : null
}

/** A year named anywhere in what the AI was given, in full or as the year of a short date ("14-DEC-26", "14/12/26"). */
function mentionsYear(text: string, year: number): boolean {
  return new RegExp(String.raw`\b${year}(?!\d)|[a-z]${year}\b|\b${year}\d{4}\b|\d{1,2}[./-](?:\d{1,2}|[a-z]{3})[./-]${String(year).slice(2)}\b`, 'i').test(text)
}

/** Finds dates that look wrong: an event the text says has already happened, dated today or later, when no source
 *  names that year. The model is told today's date for the document's own version date and sometimes stamps it on a
 *  past study event. Returns the words around each one, for a warning in the AI Debug panel: the draft itself is
 *  never changed, whatever the date.
 *
 *  Not reported, in any document type: planned and estimated dates, data cut-offs, version history, dates in tables
 *  and lists without such a sentence, years or months on their own, and other numbers. Nothing is reported when any
 *  source could not be read, because the date may come from that one. */
export function findImpossibleDates(html: string, evidence: DraftEvidence, now: Date = new Date(), timeZone?: string): string[] {
  if (typeof html !== 'string' || html.length === 0 || !evidence.complete) return []
  const part = (p: 'year' | 'month' | 'day') => Number(new Intl.DateTimeFormat('en-US', { [p]: 'numeric', timeZone }).format(now))
  const today = part('year') * 10_000 + part('month') * 100 + part('day')
  const plain = (s: string) => s.replace(/<\/?(?:strong|em|b|i|u|span|a|sup|sub)\b[^>]*>/gi, '').replace(/&nbsp;/g, ' ')
  const found: string[] = []
  for (const m of html.matchAll(FULL_DATE_RE)) {
    const day = dayNumber(m.slice(1))
    if (day === null || day < today || mentionsYear(evidence.allText, Math.floor(day / 10_000))) continue
    const end    = m.index + m[0].length
    const before = plain(html.slice(Math.max(0, m.index - 400), m.index)).split(/[.!?;]\s|<[^>]*>/).pop() ?? ''
    const after  = plain(html.slice(end, end + 400)).split(/[.!?;](?:\s|$|<)|<[^>]*>/)[0] ?? ''
    if (COMPLETED_RE.test(before) && !LEAVE_DATE_RE.test(`${before} ${after}`)) found.push(`${before}${m[0]}`.replace(/\s+/g, ' ').trim().slice(-200))
  }
  return found
}

/** True when a [TBD] asks for this item alone. A marker that also asks for something else must stay. */
function asksOnlyFor(body: string, term: string): boolean {
  if (!itemRe(term, 'i').test(body)) return false
  const rest = body.replace(itemRe(term, 'gi'), ' ')
  return rest.trim().length <= 60 && !/[,;/&]|\b(?:and|or)\b/i.test(rest)
}

/** Turns a [TBD] for an item into "Not applicable" when the sources state that this study does not have it, or that
 *  its product is marketed (draftEvidence). Without that statement the [TBD] stays. Idempotent. */
export function cleanTemplateNotApplicable(html: string, evidence: DraftEvidence): string {
  if (typeof html !== 'string' || html.length === 0) return html
  if (evidence.notApplicable.length === 0) return html
  return html.replace(/\[TBD:\s*([^\]]+)\]/gi, (match, body: string) =>
    evidence.notApplicable.find(i => asksOnlyFor(body, i.term))?.reason ?? match)
}

/** A [TBD] that asks only for a subject, patient or participant identifier: "subject identifier", "Subject 03 ID", "patient number". */
const SUBJECT_IDENTIFIER = /^(?:the\s+)?(?:subject|patient|participant)\s*\d*\s*(?:identifier|id|number)s?$/i

/** Relabels a [TBD] for a value the sponsor removed from the source ("SAE fax number (PPD)") as "Redacted in source —
 *  request from sponsor", so a reviewer knows whom to ask. Only when the sources carry that mark, and the mark has
 *  no clinical meaning there (PPD skin test). A value that is simply not in the sources stays a [TBD]. Idempotent. */
export function cleanRedactionMarkers(html: string, evidence: DraftEvidence): string {
  if (typeof html !== 'string' || html.length === 0) return html
  const marks = REDACTION_MARKS.filter(m => new RegExp(String.raw`\b${m.mark}\b`).test(evidence.allText))
  const redactedInSources = marks.length > 0 || /\bredacted\b/i.test(evidence.allText)
  return html.replace(/\[TBD:\s*([^\]]*?)\s*\]/g, (match, body: string) => {
    const byMark = marks.some(m => {
      const other = new RegExp(m.otherMeanings, 'i')
      return new RegExp(String.raw`(?:\(${m.mark}\)|[—–:-]\s*${m.mark}\b|\b${m.mark}$)`).test(body) && !other.test(body) && !other.test(evidence.allText)
    })
    const byWord = redactedInSources && /(?:[(—–:-]\s*redacted\b|\bredacted(?:\s+in\s+(?:the\s+)?sources?)?\)?$)/i.test(body)
    // "masked as PPD in source", "PPD-masked", "masked in source": the writer says the source masks it, in a context that
    // is about redaction (not "double-masked", which is blinding), and the sources do carry such a mark.
    const byMasked = marks.length > 0 && (/\bmasked\s+in\s+(?:the\s+)?sources?\b/i.test(body)
      || marks.some(m => new RegExp(String.raw`\bmasked\s+(?:as|by|with|\()\s*${m.mark}\b|\b${m.mark}[\s-]+masked\b`, 'i').test(body)))
    // A subject / patient identifier (also "Subject 03 ID"): when the sources mask values with such a mark, an
    // identifier the sources do not give is one they masked, not one nobody collected.
    const byIdentifier = marks.length > 0 && SUBJECT_IDENTIFIER.test(body)
    return byMark || byWord || byMasked || byIdentifier ? `[Redacted in source: ${body} — request from sponsor]` : match
  })
}

/** Strips scaffolding diagnostics the drafter sometimes emits as if they were legitimate inline flags —
 *  "[TBD: reference for 'source' — source 5 is not attached]", "source N is not attached",
 *  "source not loaded", "evidence missing" and sibling variants. These are internal
 *  drafter conventions for "I can't cite anything here", NOT one of the 4 allowed §2D flag
 *  codes ([Information Required:], [Reference Verification Required], [Conflict:], [TLF Required:]).
 *
 *  Template-agnostic: works on any doc type's body because the forbidden patterns are
 *  literal strings the drafter emits regardless of section numbering.
 *
 *  Policy: when a leak is found inside a bracketed [TBD:] marker, remove the ENTIRE
 *  marker (the sentence re-reads cleanly without it). When the leak appears as bare
 *  text ("source 3 is not attached"), remove just the phrase + any surrounding
 *  parentheses/brackets. Idempotent. */
const SCAFFOLDING_MARKER_RE = new RegExp(
  // Match any bracketed [TBD: ... <scaffolding phrase> ...] where the body mentions missing-source diagnostics
  String.raw`\[\s*TBD\s*:\s*[^\]]*?(?:source\s+\d+\s+is\s+not\s+attached|source\s+not\s+loaded|evidence\s+missing|not\s+attached|not\s+loaded|not\s+in\s+(?:the\s+)?evidence|not\s+found\s+in\s+(?:the\s+)?evidence)[^\]]*\]`,
  'gi',
)
const BARE_SCAFFOLDING_RE = new RegExp(
  // Bare phrases outside brackets — strip the phrase + any leading punctuation/space
  String.raw`\s*(?:[—–\-,;:(\[]?\s*)?(?:source\s+\d+\s+is\s+not\s+attached|source\s+not\s+loaded|evidence\s+missing)(?:\s*[\])])?`,
  'gi',
)
export function stripScaffoldingLeaks(html: string): string {
  if (typeof html !== 'string' || html.length === 0) return html
  return html
    .replace(SCAFFOLDING_MARKER_RE, '')
    .replace(BARE_SCAFFOLDING_RE, '')
    // Tidy double spaces + leading punctuation left by the removals
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.;,:])/g, '$1')
    .replace(/[\s]+<\/(p|td|li|div)>/gi, '</$1>')
}

/** Collapse a drafted section to the two words "Not applicable." when the ONLY content
 *  is a zero-event / N/A statement. Role-based classification by heading words + content
 *  signals — no section-number lookup, no doc-type hardcoding.
 *
 *  Triggers (ALL must hold):
 *    - Section heading contains one of: narratives of / listing of / analysis of / listings of
 *      — these are roles whose content is a list of events; when there are no events, "Not
 *      applicable." is the canonical response.
 *    - The visible text (tags stripped) contains at least one zero-event phrase:
 *      "no deaths", "no SAEs", "no adverse events", "no AEs", "no events", "none occurred",
 *      "N/A", "not applicable", "not performed", "no significant AEs".
 *    - The visible text contains NO digits that look like data (patient counts, p-values,
 *      doses). This guards against collapsing a section that mixes zero-event prose with
 *      real tabulated data.
 *
 *  When the triggers fire, replace the entire body with the single line "Not applicable."
 *  (wrapped in a <p>).
 *
 *  Idempotent. Template- and document-type-agnostic. */
const NA_HEADING_RE = /(?:^|\s|>)(?:narratives?\s+of|listings?\s+of|analysis\s+(?:and\s+discussion\s+)?of|discussion\s+of\s+(?:deaths?|SAEs?|serious\s+adverse\s+events?|adverse\s+events?|significant\s+adverse\s+events?))/i
const ZERO_EVENT_RE = /\b(?:no\s+(?:deaths?|SAEs?|serious\s+adverse\s+events?|adverse\s+events?|AEs?|significant\s+adverse\s+events?|events?\s+were\s+(?:reported|observed)|events?\s+occurred|clinically[\s-]significant)|none\s+occurred|not\s+applicable|not\s+performed|n\/a|zero\s+(?:deaths?|events?|SAEs?|AEs?))/i
// Data-signal patterns that mean the section is NOT a pure zero-event narrative
// and should not be collapsed. Deliberately narrow: pure digits (study IDs,
// section numbers, "No deaths occurred during Study 204663") must not trigger
// this. Only actual data patterns do: percentages, p-values, "N of M" counts,
// mean±SD, confidence intervals, "N subjects", "N patients".
const DATA_DIGITS_RE = /\b\d+(?:\.\d+)?\s*%|\bp\s*[<=]\s*0?\.\d+|\b\d+\s+of\s+\d+\b|\b(?:95|90|99)\s*%\s*CI\b|\b\d+(?:\.\d+)?\s*(?:±|\+\/-)\s*\d+(?:\.\d+)?|\b\d+\s+(?:subjects?|patients?|events?|deaths?|SAEs?|AEs?)\b/i
export function collapseZeroEventSection(html: string, sectionTitle: string | null | undefined): string {
  if (typeof html !== 'string' || html.length === 0) return html
  const title = (sectionTitle ?? '').trim()
  if (title.length === 0) return html
  if (!NA_HEADING_RE.test(title)) return html
  const visibleText = html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim()
  if (visibleText.length === 0) return html
  // Don't collapse if visible text already exactly matches "Not applicable."
  if (/^Not applicable\.?$/i.test(visibleText)) return html
  if (!ZERO_EVENT_RE.test(visibleText)) return html
  if (DATA_DIGITS_RE.test(visibleText)) return html
  return '<p>Not applicable.</p>'
}

/** The time zone an administrator set (Settings → Localisation); UTC when none is set or it is not a real one. */
export function draftingTimeZone(localisation: unknown): string {
  const zone = (localisation as { timezone?: unknown } | null | undefined)?.timezone
  if (typeof zone !== 'string' || !zone.trim()) return 'UTC'
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: zone.trim() }).resolvedOptions().timeZone
  } catch {
    return 'UTC'
  }
}

/** The model does not know the date, and a new document's version is dated the day it is drafted, where it is
 *  drafted: near midnight the day differs between time zones. */
export function draftingDateLine(now: Date, timeZone: string): string {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(now)
  return `Today's date is ${date}. Where this document needs its own drafting date or version date, write this date. Never use it as the date of anything else.`
}

/** The checking pass's rule for gaps the sources already fill. Without it the check only looks for invented facts,
 *  so a [TBD] (or a "None") that an evidence source answers passes every time. The reason names the marker and
 *  the source, because the re-draft is given the reason (reviewNotesBlock). A fact the fact sheet leaves as [TBD]
 *  is exempt: the drafter is told to keep it, so flagging it would only loop until the re-draft cap. */
export const ANSWERABLE_TBD_CHECK =
  'Answerable gaps: a [TBD: ...] marker, or a statement that the study has none of something or that it does not apply, where an attached EVIDENCE source does give the answer (in any words) is a gap the sources fill. So is a [TBD: ...] for a value the source says the study never defined or did not do (for example "no formal sample size calculation was performed"): the answer is that it was not defined. In the reason, quote the marker or statement and name the source and what it says. Do not flag a fact the STUDY FACT SHEET lists as [TBD].'

/** What the checking pass must not flag. Each of these was flagged in a finished draft although it was right, cost two
 *  re-drafts and stayed as a red tag for the writer (2026-12-16). `dateLine`: the line the drafter is given. */
export function notAProblemRules(dateLine: string): string {
  return [
    'Flag a section ONLY for a real problem the author must correct. When you are not sure, do not flag it. A section with no such problem is left out of the answer. These are NOT problems; never flag them:',
    `  - This document's own version number and drafting date. ${dateLine} That date (or one a few days earlier) next to the version, on the title page or in the version history, is correct and is never in the sources or the fact sheet.`,
    '  - A [TBD: ...] marker whose answer no EVIDENCE source gives, however many there are. It is how a draft shows missing information.',
    '  - SIGN and "Name and title" in an approval table: people fill them in when they sign.',
    '  - [Conflict: ...], [Redacted in source: ...], [REF: ...] and [XREF: ...] markers: they are handled later.',
    '  - Wording, style, capital letters, order or level of detail, when the meaning agrees with the sources (a title in sentence case instead of capitals is the same title).',
    '  - General good-clinical-practice or regulatory duties that state no study-specific fact, and text the section template itself gives.',
    '  - Something covered in another section of this document or by a cross-reference.',
    'Before flagging a missing or wrong fact, find the passage in the EVIDENCE source that shows it. If you cannot name the source and what it says, do not flag it; for an unsupported claim, check every EVIDENCE source first.',
  ].join('\n')
}

const flat = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/&(?:[a-z]+|#\d+);/gi, ' ').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** Is the quoted text really in the section? A check that quotes something the section does not say is not about this
 *  section. An empty quote (something is missing) passes. A quote copied loosely still counts: only one with less than
 *  half of its word groups in the section is refused, so a real problem is not lost over a marker or a typo. */
export function quoteIsInSection(quote: string, html: string): boolean {
  const text = ` ${flat(html)} `
  const words = flat(quote).split(' ').filter(Boolean)
  if (words.length === 0) return true
  if (words.length < 3) return text.includes(` ${words.join(' ')} `)
  const groups = words.slice(0, -2).map((_, i) => words.slice(i, i + 3).join(' '))
  return groups.filter(g => text.includes(` ${g} `)).length * 2 >= groups.length
}

/** A flag about nothing but this document's own version and drafting date ("Version 0.1, 16 December 2026"), dated
 *  today or in the week before. */
export function isOwnVersionDate(quote: string, now: Date, timeZone: string): boolean {
  const q = flat(quote)
  if (!/\b(?:version|draft)\b/.test(q)) return false
  for (let back = 0; back <= 7; back++) {
    const day = flat(new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone }).format(new Date(now.getTime() - back * 86_400_000)))
    const at = ` ${q} `.indexOf(` ${day} `)
    if (at < 0) continue
    return q.replace(day, ' ').split(/\s+/).filter(w => w && !/^(?:v?\d+|v|version|versions|date|dated|draft|drafting|initial|document|of|the|and|summary|changes)$/.test(w)).length === 0
  }
  return false
}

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
