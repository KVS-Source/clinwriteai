// Pure helpers for the publisher-profile distiller (migration 127,
// 2026-12-04). Nothing here imports the Anthropic SDK or Prisma — the
// same functions are unit-tested against fixtures and reused by the
// worker's Claude pipeline.
//
// The distiller extracts four fields from an uploaded exemplar / signed
// package PDF:
//
//   formatRules:      Record<sectionKey, string>   — per-section NL rules
//   wordCountCaps:    Record<sectionKey, number>   — positive integer caps
//   citationStyle:    enum | null                   — 'numbered', 'ama', etc.
//   sectionOverrides: Record<sectionKey, Override> — rename / insert / hide
//
// This file owns:
//   - stripJsonFence           — tolerate ```json fences around responses
//   - parsePublisherExtractResponse — JSON parse + shape sanity check
//   - scrubPublisherFactStrings — deterministic regex fact scrubber over
//                                 formatRules values + any string field
//
// Downstream the worker calls validation.ts :: validatePublisherParsedOutput
// (Zod schemas, discriminated union). Nothing in here throws — every helper
// returns `{ ok } | { fail }` so failure paths stay explicit.

// ────────────────────────────────────────────────────────────────────────
// Raw-response parsing.

export interface PublisherExtractRaw {
  formatRules?:      unknown
  wordCountCaps?:    unknown
  citationStyle?:    unknown
  sectionOverrides?: unknown
}

/** Strip a leading / trailing ```json fence if Claude wrapped the
 *  response in Markdown despite being asked for raw JSON. Pure. */
export function stripJsonFence(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text.trim())
  return (m ? m[1]! : text).trim()
}

/** Parse the Claude response. Returns the raw shape (unvalidated — the
 *  deep validation happens in validatePublisherParsedOutput). Returns
 *  { fail: reason } if the text can't be parsed as JSON OR the top-level
 *  shape is not an object. */
export function parsePublisherExtractResponse(
  raw: string,
): { ok: PublisherExtractRaw } | { fail: string } {
  const stripped = stripJsonFence(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch (err) {
    return { fail: `json_parse: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { fail: 'shape: expected a top-level JSON object' }
  }
  const obj = parsed as Record<string, unknown>
  return {
    ok: {
      formatRules:      obj.formatRules,
      wordCountCaps:    obj.wordCountCaps,
      citationStyle:    obj.citationStyle,
      sectionOverrides: obj.sectionOverrides,
    },
  }
}

// ────────────────────────────────────────────────────────────────────────
// Fact scrubber — defence-in-depth for formatRules strings.
//
// Publishers describe LAYOUT + STYLE, never study content. If the model
// copied a dose / date / trial ID into a formatting rule, we tokenise it
// before the row hits the DB. Mirrors the TEMPLATE_STRIP_PATTERNS set
// template-distill-common.ts uses on template guidance strings. The one
// nuance: numeric style metadata that's legitimately part of formatting
// ("12pt Arial", "1.5 line height", "150% spacing") must NOT be stripped —
// so plain integers ≥ 3 digits + decimals are LEFT ALONE here. We still
// strip dates, trial IDs, CAS numbers, doses, and patient-count shapes
// because none of those belong in a publisher style guide.

export interface PublisherScrubReport {
  totalMatches: number
  /** Per-field-path count ('formatRules.<key>') and per-pattern count
   *  ('pattern:<name>'). */
  byKey: Record<string, number>
}

const PUBLISHER_STRIP_PATTERNS: ReadonlyArray<{ name: string; re: RegExp; replace: string }> = [
  { name: 'date-iso',   re: /\b(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g, replace: '[DATE]' },
  { name: 'date-eu',    re: /\b(0?[1-9]|[12]\d|3[01])[\/\-.](0?[1-9]|1[0-2])[\/\-.](19|20)\d{2}\b/g, replace: '[DATE]' },
  { name: 'nct-id',     re: /\bNCT\d{6,10}\b/g,                replace: '[TRIAL-ID]' },
  { name: 'eudract-id', re: /\b20\d{2}-\d{6}-\d{2}\b/g,        replace: '[TRIAL-ID]' },
  { name: 'cas',        re: /\b\d{2,7}-\d{2}-\d\b/g,           replace: '[CAS]' },
  // Letter-based units require `\b` at the end so "1.5 line" does NOT
  // match (would match "l" alone). `%` has no `\b` since `%` is already
  // non-word and the terminal boundary is automatic.
  { name: 'dose-conc',  re: /\b\d+(?:\.\d+)?\s?(?:(?:mg|g|µg|mcg|ug|kg|ml|mL|l|L|mol|mmol|IU|U)\b|%)(?:\/(?:kg|day|d|h|hr|mL|ml|m2))?/g, replace: '[QTY]' },
  { name: 'patient-n',  re: /\bn\s?[=:]\s?\d+\b/gi,            replace: 'n=[N]' },
] as const

function stripFactString(input: string, fieldPath: string, acc: PublisherScrubReport): string {
  let out = input
  for (const { name, re, replace } of PUBLISHER_STRIP_PATTERNS) {
    const matches = out.match(re)
    if (matches) {
      acc.totalMatches += matches.length
      acc.byKey[fieldPath]        = (acc.byKey[fieldPath]        ?? 0) + matches.length
      acc.byKey[`pattern:${name}`] = (acc.byKey[`pattern:${name}`] ?? 0) + matches.length
      out = out.replace(re, replace)
    }
  }
  return out
}

/** Scrub fact-shaped substrings from a formatRules map. Returns a
 *  cleaned copy (never mutates input) + a report of what was tokenised.
 *  Pure. */
export function scrubPublisherFormatRules(
  formatRules: Record<string, string>,
): { formatRules: Record<string, string>; report: PublisherScrubReport } {
  const report: PublisherScrubReport = { totalMatches: 0, byKey: {} }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(formatRules)) {
    out[k] = stripFactString(v, `formatRules.${k}`, report)
  }
  return { formatRules: out, report }
}

// ────────────────────────────────────────────────────────────────────────
// Lenient sanitise — the worker's analogue of validatePublisherParsedOutput
// in apps/api/src/modules/platform/publisher-profiles/validation.ts.
//
// The API's validator is STRICT (fail-whole on any shape error) because it
// runs defensively from createDraft for signed-package imports + hand-
// authored rows. The worker's path is DIFFERENT: we just paid tokens to
// parse the exemplar, and one bad field from Claude shouldn't discard the
// whole result. So this helper DROPS bad keys/values and keeps the rest,
// returning a report of what was dropped for the admin review UI.
//
// Kept in lock-step with validation.ts — same shape, same enum values,
// same bounds. If you change one, change both.

export const PUBLISHER_CITATION_STYLES = [
  'numbered', 'author_year', 'ama', 'vancouver', 'apa', 'chicago',
] as const
export type PublisherCitationStyle = typeof PUBLISHER_CITATION_STYLES[number]

const SECTION_KEY_RE = /^[a-zA-Z0-9_.\-§]+$/
const MAX_SECTION_KEY_LEN = 80
const MAX_RULE_CHARS = 2_000
const MAX_SECTION_KEYS = 200
const MIN_WORD_CAP = 1
const MAX_WORD_CAP = 100_000
const MAX_RENAME_CHARS = 200

export interface PublisherSanitiseReport {
  droppedFormatRuleKeys:      string[]
  droppedWordCapKeys:         string[]
  droppedSectionOverrideKeys: string[]
  /** Set if citationStyle was present but unrecognised (post-synonym normalisation). */
  droppedCitationStyle:       boolean
}

export interface PublisherSectionOverride {
  rename?:          string
  insertBeforeKey?: string
  insertAfterKey?:  string
  hide?:            boolean
}

export interface PublisherSanitisedPayload {
  formatRules:      Record<string, string>
  wordCountCaps:    Record<string, number>
  citationStyle:    PublisherCitationStyle | null
  sectionOverrides: Record<string, PublisherSectionOverride>
  report:           PublisherSanitiseReport
}

function isValidSectionKey(k: string): boolean {
  return typeof k === 'string' && k.length > 0 && k.length <= MAX_SECTION_KEY_LEN && SECTION_KEY_RE.test(k)
}

function sanitiseFormatRules(raw: unknown, report: PublisherSanitiseReport): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidSectionKey(k) || typeof v !== 'string' || v.length === 0 || v.length > MAX_RULE_CHARS) {
      report.droppedFormatRuleKeys.push(k)
      continue
    }
    if (Object.keys(out).length >= MAX_SECTION_KEYS) {
      report.droppedFormatRuleKeys.push(k)
      continue
    }
    out[k] = v
  }
  return out
}

function sanitiseWordCountCaps(raw: unknown, report: PublisherSanitiseReport): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidSectionKey(k) || typeof v !== 'number' || !Number.isInteger(v) || v < MIN_WORD_CAP || v > MAX_WORD_CAP) {
      report.droppedWordCapKeys.push(k)
      continue
    }
    out[k] = v
  }
  return out
}

function sanitiseCitationStyle(raw: unknown, report: PublisherSanitiseReport): PublisherCitationStyle | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'string') { report.droppedCitationStyle = true; return null }
  const normalised = raw.trim().toLowerCase().replace(/[-\s]/g, '_')
  const mapped = normalised === 'author_date' ? 'author_year'
               : normalised === 'harvard'     ? 'author_year'
               : normalised
  if ((PUBLISHER_CITATION_STYLES as readonly string[]).includes(mapped)) {
    return mapped as PublisherCitationStyle
  }
  report.droppedCitationStyle = true
  return null
}

function sanitiseOneOverride(raw: unknown): PublisherSectionOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const out: PublisherSectionOverride = {}
  if (typeof obj.rename === 'string' && obj.rename.length > 0 && obj.rename.length <= MAX_RENAME_CHARS) {
    out.rename = obj.rename
  }
  if (typeof obj.insertBeforeKey === 'string' && isValidSectionKey(obj.insertBeforeKey)) {
    out.insertBeforeKey = obj.insertBeforeKey
  }
  if (typeof obj.insertAfterKey === 'string' && isValidSectionKey(obj.insertAfterKey)) {
    out.insertAfterKey = obj.insertAfterKey
  }
  if (obj.hide === true) out.hide = true
  // At least one directive required.
  if (out.rename === undefined && out.insertBeforeKey === undefined && out.insertAfterKey === undefined && out.hide !== true) {
    return null
  }
  return out
}

function sanitiseSectionOverrides(
  raw: unknown,
  report: PublisherSanitiseReport,
): Record<string, PublisherSectionOverride> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, PublisherSectionOverride> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidSectionKey(k)) { report.droppedSectionOverrideKeys.push(k); continue }
    const one = sanitiseOneOverride(v)
    if (!one) { report.droppedSectionOverrideKeys.push(k); continue }
    out[k] = one
  }
  return out
}

/** Turn Claude's parsed response into a persistable PublisherProfile
 *  parsed-payload. Bad fields are dropped and reported; the rest is
 *  stored. Pure — does not scrub facts (scrubber runs separately). */
export function sanitisePublisherExtract(raw: PublisherExtractRaw): PublisherSanitisedPayload {
  const report: PublisherSanitiseReport = {
    droppedFormatRuleKeys:      [],
    droppedWordCapKeys:         [],
    droppedSectionOverrideKeys: [],
    droppedCitationStyle:       false,
  }
  return {
    formatRules:      sanitiseFormatRules(raw.formatRules, report),
    wordCountCaps:    sanitiseWordCountCaps(raw.wordCountCaps, report),
    citationStyle:    sanitiseCitationStyle(raw.citationStyle, report),
    sectionOverrides: sanitiseSectionOverrides(raw.sectionOverrides, report),
    report,
  }
}
