// Layer A — deterministic post-filters for example-source distillation.
// Runs over every distilled record before it is stored. Three independent
// checks; each returns its own report so the caller can show the Author
// exactly what was stripped / anchored / rejected.
//
//   1. schema  — the distilled JSON must conform to a fixed per-section
//                shape. No stray fields; no missing required keys.
//   2. strip   — numeric-like strings are stripped from every text field.
//                Even if the AI leaks a patient count, dosage, or trial
//                ID, it never reaches the drafter.
//   3. TOC anchor — the distilled section list must be a subset of the
//                   source PDF's extracted TOC. If the AI invents a
//                   section the source does not have, that invented
//                   section is dropped.
//
// Pure. No AI. No DB. Fully unit-testable.

// ---------------------------------------------------------------------------
// 1. Schema — the distilled record shape
// ---------------------------------------------------------------------------

export interface DistilledSection {
  id:            string
  number:        string
  title:         string
  // Writing style the AI should mimic. Short NL — no quotes from the example.
  style?:        string
  // Table structures observed — headers only, never cell contents.
  tables?:       Array<{ headers: string[]; rowPatternHint?: string }>
  // Topics the section should mention (lifted from the example's own outline).
  mustMention?:  string[]
  // Anti-patterns to avoid.
  avoid?:        string[]
  // Evidence-kind distillation only (Commit 2c, 2026-12-10). Facts preserved
  // verbatim with optional page refs. The drafter cites these when writing
  // the corresponding section. Not populated for example-kind distillations
  // (which strip numbers and don't carry facts).
  keyFacts?:     Array<{ claim: string; page?: number }>
  // Evidence-kind summary — 1-3 sentences on what this section of the source
  // says. Supplements `style` which is example-focused.
  summary?:      string
}

export interface DistilledRecord {
  // Section-level entries only — one per section the distiller extracted.
  sections: DistilledSection[]
  // Document-level style hints that apply across every section (tense,
  // voice, citation style). Kept short.
  wholeDocStyle?: string[]
}

export interface SchemaReport {
  ok: boolean
  /** Specific keys / sections the schema rejected (reasons readable by the Author). */
  errors: string[]
}

const SECTION_ID_RE = /^[a-zA-Z0-9_.\-§]{1,80}$/
const MAX_SECTIONS   = 200
const MAX_STYLE_LEN  = 2000
const MAX_TOPIC_LEN  = 300
const MAX_HEADER_LEN = 120

/** Returns { value, errors } — `value` is the distilled record with
 *  any invalid sections / fields dropped, and `errors` is a human-readable
 *  trail of what was dropped and why. A record with ZERO valid sections
 *  is a hard failure (errors[] non-empty, value.sections = []). */
export function validateSchema(raw: unknown): { value: DistilledRecord; report: SchemaReport } {
  const errors: string[] = []
  const out: DistilledRecord = { sections: [] }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { value: out, report: { ok: false, errors: ['root must be an object'] } }
  }
  const obj = raw as Record<string, unknown>

  // sections[]
  const rawSections = obj.sections
  if (!Array.isArray(rawSections)) {
    return { value: out, report: { ok: false, errors: ['sections must be an array'] } }
  }
  if (rawSections.length > MAX_SECTIONS) {
    errors.push(`sections truncated: ${rawSections.length} > ${MAX_SECTIONS}`)
  }

  const seenIds = new Set<string>()
  for (const [i, raw] of rawSections.slice(0, MAX_SECTIONS).entries()) {
    const label = `sections[${i}]`
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${label}: not an object — dropped`)
      continue
    }
    const sec = raw as Record<string, unknown>
    const id     = typeof sec.id     === 'string' ? sec.id.trim()     : ''
    const number = typeof sec.number === 'string' ? sec.number.trim() : ''
    const title  = typeof sec.title  === 'string' ? sec.title.trim()  : ''
    if (!SECTION_ID_RE.test(id)) { errors.push(`${label}: id invalid — dropped`); continue }
    // A non-empty title is required (we match the TOC on title when number is
    // missing). The number itself is optional: front-matter sections (title
    // page, TOC, abbreviations, protocol approval) legitimately carry no
    // numeric section number in ICH E3 / M11 formats. Preserving them lets
    // the drafter see them in the source outline + match by title.
    if (title.length === 0)      { errors.push(`${label} (${id}): title empty — dropped`); continue }
    if (seenIds.has(id))         { errors.push(`${label}: duplicate id ${id} — dropped`); continue }
    seenIds.add(id)

    const clean: DistilledSection = { id, number, title }
    if (typeof sec.style === 'string' && sec.style.trim()) {
      clean.style = sec.style.trim().slice(0, MAX_STYLE_LEN)
    }
    if (Array.isArray(sec.mustMention)) {
      clean.mustMention = sec.mustMention
        .filter((s): s is string => typeof s === 'string')
        .map(s => s.trim().slice(0, MAX_TOPIC_LEN))
        .filter(s => s.length > 0)
        .slice(0, 50)
      if (clean.mustMention.length === 0) delete clean.mustMention
    }
    if (Array.isArray(sec.avoid)) {
      clean.avoid = sec.avoid
        .filter((s): s is string => typeof s === 'string')
        .map(s => s.trim().slice(0, MAX_TOPIC_LEN))
        .filter(s => s.length > 0)
        .slice(0, 50)
      if (clean.avoid.length === 0) delete clean.avoid
    }
    if (Array.isArray(sec.tables)) {
      const cleanTables: Array<{ headers: string[]; rowPatternHint?: string }> = []
      for (const t of sec.tables.slice(0, 20)) {
        if (!t || typeof t !== 'object' || !Array.isArray((t as { headers?: unknown }).headers)) continue
        const headers = (t as { headers: unknown[] }).headers
          .filter((h): h is string => typeof h === 'string')
          .map(h => h.trim().slice(0, MAX_HEADER_LEN))
          .filter(h => h.length > 0)
        if (headers.length === 0) continue
        const entry: { headers: string[]; rowPatternHint?: string } = { headers }
        const hint = (t as { rowPatternHint?: unknown }).rowPatternHint
        if (typeof hint === 'string' && hint.trim()) {
          entry.rowPatternHint = hint.trim().slice(0, MAX_STYLE_LEN)
        }
        cleanTables.push(entry)
      }
      if (cleanTables.length > 0) clean.tables = cleanTables
    }
    // Evidence-kind fields (Commit 2c). Both are optional and simply pass
    // through; the validator accepts them when the evidence prompt populates
    // them, and ignores them for example distillations (where they'd be absent).
    if (typeof sec.summary === 'string' && sec.summary.trim()) {
      clean.summary = sec.summary.trim().slice(0, MAX_STYLE_LEN)
    }
    if (Array.isArray(sec.keyFacts)) {
      const cleanFacts: Array<{ claim: string; page?: number }> = []
      for (const f of sec.keyFacts.slice(0, 100)) {
        if (!f || typeof f !== 'object') continue
        const claim = (f as { claim?: unknown }).claim
        const page  = (f as { page?: unknown }).page
        if (typeof claim !== 'string' || !claim.trim()) continue
        const entry: { claim: string; page?: number } = { claim: claim.trim().slice(0, MAX_STYLE_LEN) }
        if (typeof page === 'number' && Number.isFinite(page) && page > 0) entry.page = Math.floor(page)
        cleanFacts.push(entry)
      }
      if (cleanFacts.length > 0) clean.keyFacts = cleanFacts
    }
    out.sections.push(clean)
  }

  if (out.sections.length === 0) {
    errors.push('no valid sections survived schema check')
    return { value: out, report: { ok: false, errors } }
  }

  // wholeDocStyle
  if (Array.isArray(obj.wholeDocStyle)) {
    const clean = obj.wholeDocStyle
      .filter((s): s is string => typeof s === 'string')
      .map(s => s.trim().slice(0, MAX_STYLE_LEN))
      .filter(s => s.length > 0)
      .slice(0, 40)
    if (clean.length > 0) out.wholeDocStyle = clean
  }

  return { value: out, report: { ok: errors.length === 0, errors } }
}

// ---------------------------------------------------------------------------
// 2. Numeric strip — belt-and-braces guard against fact bleed-through
// ---------------------------------------------------------------------------

export interface StripReport {
  totalMatches: number
  /** Per field path, how many matches were stripped. Useful for debugging a
   *  distillation that leaked a lot — probably means the prompt wasn't clear. */
  byField: Record<string, number>
}

/** Patterns stripped from every text field of the distilled record.
 *  Each matches a token the drafter must not inherit from an example.
 *
 *  Order matters — more-specific patterns first so their matches aren't
 *  swallowed by the generic number rule. */
const STRIP_PATTERNS: Array<{ name: string; re: RegExp; replace: string }> = [
  // ISO-ish and common date formats
  { name: 'date-iso',      re: /\b(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g, replace: '[DATE]' },
  { name: 'date-eu',       re: /\b(0?[1-9]|[12]\d|3[01])[\/\-.](0?[1-9]|1[0-2])[\/\-.](19|20)\d{2}\b/g, replace: '[DATE]' },
  // Study / trial / protocol identifiers (e.g. NCT01234567, EudraCT 2024-001234-56)
  { name: 'nct-id',        re: /\bNCT\d{6,10}\b/g,                replace: '[TRIAL-ID]' },
  { name: 'eudract-id',    re: /\b20\d{2}-\d{6}-\d{2}\b/g,        replace: '[TRIAL-ID]' },
  // CAS registry number (e.g. 15687-27-1)
  { name: 'cas',           re: /\b\d{2,7}-\d{2}-\d\b/g,           replace: '[CAS]' },
  // Doses and concentrations (e.g. 400 mg, 2.5 mg/kg, 100 mL, 7.5 %)
  { name: 'dose-conc',     re: /\b\d+(?:\.\d+)?\s?(?:mg|g|µg|mcg|ug|kg|ml|mL|l|L|mol|mmol|%|IU|U)(?:\/(?:kg|day|d|h|hr|mL|ml|m2))?\b/g, replace: '[QTY]' },
  // Patient counts / enrolment (e.g. "n = 128", "n=128")
  { name: 'patient-n',     re: /\bn\s?[=:]\s?\d+\b/gi,            replace: 'n=[N]' },
  // Decimals (p-values, percentages, CIs). MUST run before integer-3plus so
  // e.g. "0.023" is consumed whole as a decimal rather than letting
  // integer-3plus eat only the "023" fragment.
  { name: 'decimal',       re: /\b\d+\.\d+\b/g,                   replace: '[NUM]' },
  // Plain integers ≥ 3 digits (patient counts, pages cited, sample sizes)
  { name: 'integer-3plus', re: /\b\d{3,}\b/g,                     replace: '[NUM]' },
]

function stripString(input: string, field: string, acc: StripReport): string {
  let out = input
  for (const { name, re, replace } of STRIP_PATTERNS) {
    const matches = out.match(re)
    if (matches) {
      acc.totalMatches += matches.length
      acc.byField[field] = (acc.byField[field] ?? 0) + matches.length
      acc.byField[`pattern:${name}`] = (acc.byField[`pattern:${name}`] ?? 0) + matches.length
      out = out.replace(re, replace)
    }
  }
  return out
}

/** Walks every text field of the distilled record and replaces matches of
 *  the STRIP_PATTERNS with safe tokens. Returns a cleaned copy — input is
 *  not mutated. */
export function stripNumerics(input: DistilledRecord): { value: DistilledRecord; report: StripReport } {
  const report: StripReport = { totalMatches: 0, byField: {} }
  const value: DistilledRecord = {
    sections: input.sections.map(sec => {
      const clean: DistilledSection = { id: sec.id, number: sec.number, title: sec.title }
      if (sec.style !== undefined)       clean.style       = stripString(sec.style, `sections.${sec.id}.style`, report)
      if (sec.mustMention !== undefined) clean.mustMention = sec.mustMention.map((s, i) => stripString(s, `sections.${sec.id}.mustMention[${i}]`, report))
      if (sec.avoid !== undefined)       clean.avoid       = sec.avoid.map((s, i) => stripString(s, `sections.${sec.id}.avoid[${i}]`, report))
      if (sec.tables !== undefined) {
        clean.tables = sec.tables.map((t, ti) => {
          const entry: { headers: string[]; rowPatternHint?: string } = {
            headers: t.headers.map((h, hi) => stripString(h, `sections.${sec.id}.tables[${ti}].headers[${hi}]`, report)),
          }
          if (t.rowPatternHint !== undefined) {
            entry.rowPatternHint = stripString(t.rowPatternHint, `sections.${sec.id}.tables[${ti}].rowPatternHint`, report)
          }
          return entry
        })
      }
      return clean
    }),
  }
  if (input.wholeDocStyle !== undefined) {
    value.wholeDocStyle = input.wholeDocStyle.map((s, i) => stripString(s, `wholeDocStyle[${i}]`, report))
  }
  return { value, report }
}

// ---------------------------------------------------------------------------
// 3. TOC anchor — distilled sections must be a subset of the source's own TOC
// ---------------------------------------------------------------------------

export interface TocAnchorReport {
  ok: boolean
  /** How many distilled sections matched a TOC entry. */
  matched: number
  /** Distilled section ids that had no TOC match — they will be dropped. */
  unmatched: string[]
  /** TOC entries we couldn't match any distilled section to. Informational
   *  only; a smaller distillation isn't a failure. */
  tocMissed: number
}

/** Normalise a TOC/distilled section title+number for comparison.
 *  Casefold + collapse whitespace + strip trailing punctuation + strip the
 *  §-sign prefix some documents use on numbers. */
function normalise(s: string): string {
  return s.toLowerCase()
    .replace(/§/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Each distilled section must be matchable to a TOC entry — either by the
 *  numbering (e.g. "2.3.1") or by the title. Anything the TOC doesn't carry
 *  is dropped (likely a hallucinated section). Caller receives the pruned
 *  record + the drop report.
 *
 *  Empty TOC: we can't anchor at all, so pass everything through with a
 *  note. Otherwise any source without an extractable TOC would always
 *  fail Layer A — defeating the purpose. */
export function checkTocAnchor(
  input:       DistilledRecord,
  tocEntries:  Array<{ number?: string; title: string }>,
): { value: DistilledRecord; report: TocAnchorReport } {
  if (tocEntries.length === 0) {
    return {
      value: input,
      report: { ok: true, matched: input.sections.length, unmatched: [], tocMissed: 0 },
    }
  }

  // Build two keysets we can probe quickly. Both normalised.
  const byNumber = new Map<string, true>()
  const byTitle  = new Map<string, true>()
  for (const entry of tocEntries) {
    if (entry.number) byNumber.set(normalise(entry.number), true)
    if (entry.title)  byTitle.set(normalise(entry.title),   true)
  }

  const kept: DistilledSection[] = []
  const unmatched: string[] = []
  for (const sec of input.sections) {
    const numKey   = normalise(sec.number)
    const titleKey = normalise(sec.title)
    const anchored = byNumber.has(numKey) || byTitle.has(titleKey)
    if (anchored) kept.push(sec)
    else unmatched.push(sec.id)
  }

  const value: DistilledRecord = { ...input, sections: kept }

  return {
    value,
    report: {
      ok:        unmatched.length === 0,
      matched:   kept.length,
      unmatched,
      tocMissed: Math.max(0, tocEntries.length - kept.length),
    },
  }
}

// ---------------------------------------------------------------------------
// 4. Full Layer A pipeline
// ---------------------------------------------------------------------------

export interface LayerAResults {
  schema:    SchemaReport
  strip:     StripReport
  tocAnchor: TocAnchorReport
  /** Hard pass? False triggers hold-queue routing. True allows automatic
   *  progression to Layer B. */
  pass:      boolean
}

/** Convenience: run all three Layer A checks in sequence. Caller passes
 *  the raw AI JSON and the source document's extracted TOC. */
export function runLayerA(
  raw:        unknown,
  tocEntries: Array<{ number?: string; title: string }>,
  // Commit 2c: evidence distillations preserve numbers (they ARE the facts
  // the drafter needs to cite). Example distillations continue to strip
  // facts. Defaults to 'example' for backward compat with existing callers.
  kind:       'evidence' | 'example' = 'example',
): { value: DistilledRecord; results: LayerAResults } {
  const schema    = validateSchema(raw)
  // Skip numeric strip for evidence — the facts ARE the point. Example
  // distillations still strip so that any fact leak the AI produced never
  // reaches the drafter.
  const stripped  = kind === 'evidence'
    ? { value: schema.value, report: { totalMatches: 0, byField: {} } as StripReport }
    : stripNumerics(schema.value)
  const anchored  = checkTocAnchor(stripped.value, tocEntries)
  return {
    value: anchored.value,
    results: {
      schema:    schema.report,
      strip:     stripped.report,
      tocAnchor: anchored.report,
      pass:      schema.report.ok && anchored.report.ok,
    },
  }
}
