// Validation rails for PublisherProfile parsed output (migration 127,
// 2026-12-04). Three independent gates sit between the distiller's raw
// Claude output and the DB row:
//
//   1. parsePublisherFormatRules(…)      — Zod shape on per-section rules
//   2. parsePublisherWordCountCaps(…)    — numeric caps, 0 < cap <= 100_000
//   3. parsePublisherSectionOverrides(…) — per-section renames / inserts
//   4. parsePublisherBuildPlanDelta(…)   — optional patch over Policy plan
//
// Plus the shared template-distill-common gates applied by the distiller
// before this module sees the output: the Phase 4 verifier
// (drops unsupported claims) + the Phase 3.5 fact scrubber (strips
// dates / trial IDs / patient counts / doses).
//
// Every parse function returns a discriminated union { ok } | { fail }
// so the caller can surface a specific validation error back to the
// admin instead of corrupting the row. Nothing here throws.

import { z } from 'zod'

// ---- common helpers --------------------------------------------------

const SECTION_KEY_RE = /^[a-zA-Z0-9_.\-§]+$/
const MAX_RULE_CHARS = 2_000
const MAX_SECTION_KEYS = 200

const sectionKeySchema = z.string().min(1).max(80).regex(SECTION_KEY_RE, 'section key must be a slug')

// ---- formatRules -----------------------------------------------------
//
// Shape: Record<sectionKey, string> — one plain-NL block of formatting
// rules per section. Example:
//   {
//     "abstract":  "Max 250 words. Single paragraph. Structured: Background / Methods / Results / Conclusions.",
//     "methods":   "Past tense. Reference pre-registration. Vancouver-numbered citations.",
//     "whole_doc": "Double-spaced. Arial 12pt. Numbered pages in top-right."
//   }

const formatRulesSchema = z.record(
  sectionKeySchema,
  z.string().min(1).max(MAX_RULE_CHARS),
).refine(
  v => Object.keys(v).length <= MAX_SECTION_KEYS,
  { message: `formatRules exceeds ${MAX_SECTION_KEYS} section keys` },
)

export function parsePublisherFormatRules(
  raw: unknown,
): { ok: Record<string, string> } | { fail: string } {
  if (raw === null || raw === undefined) return { ok: {} }
  const parsed = formatRulesSchema.safeParse(raw)
  if (!parsed.success) {
    return { fail: `formatRules: ${parsed.error.issues[0]?.message ?? 'invalid shape'}` }
  }
  return { ok: parsed.data }
}

// ---- wordCountCaps ---------------------------------------------------
//
// Shape: Record<sectionKey, number> — positive integer word caps.
// 0 means "no cap"; anything beyond 100_000 is almost certainly a parser
// hallucination (NEJM's body cap is 3000; a 50_000-word body doesn't
// exist). Values outside the range are dropped individually, not
// rejected wholesale — one bad cap shouldn't fail the whole profile.

const MIN_CAP = 1
const MAX_CAP = 100_000

const wordCountCapsSchema = z.record(sectionKeySchema, z.number().int())

export function parsePublisherWordCountCaps(
  raw: unknown,
): { ok: Record<string, number>; droppedKeys: string[] } | { fail: string } {
  if (raw === null || raw === undefined) return { ok: {}, droppedKeys: [] }
  const parsed = wordCountCapsSchema.safeParse(raw)
  if (!parsed.success) {
    return { fail: `wordCountCaps: ${parsed.error.issues[0]?.message ?? 'invalid shape'}` }
  }
  const out: Record<string, number> = {}
  const droppedKeys: string[] = []
  for (const [k, v] of Object.entries(parsed.data)) {
    if (v < MIN_CAP || v > MAX_CAP) {
      droppedKeys.push(k)
      continue
    }
    out[k] = v
  }
  return { ok: out, droppedKeys }
}

// ---- citationStyle ---------------------------------------------------

export const PUBLISHER_CITATION_STYLES = [
  'numbered',
  'author_year',
  'ama',
  'vancouver',
  'apa',
  'chicago',
] as const
export type PublisherCitationStyle = typeof PUBLISHER_CITATION_STYLES[number]

const citationStyleSchema = z.enum(PUBLISHER_CITATION_STYLES).nullable()

export function parsePublisherCitationStyle(
  raw: unknown,
): { ok: PublisherCitationStyle | null } | { fail: string } {
  if (raw === null || raw === undefined) return { ok: null }
  if (typeof raw === 'string') {
    // Normalise common synonyms before validating.
    const normalised = raw.trim().toLowerCase().replace(/[-\s]/g, '_')
    const mapped = normalised === 'author_date' ? 'author_year'
                 : normalised === 'harvard'     ? 'author_year'
                 : normalised
    const parsed = citationStyleSchema.safeParse(mapped)
    if (parsed.success) return { ok: parsed.data }
  }
  return { fail: `citationStyle: expected one of ${PUBLISHER_CITATION_STYLES.join('/')}, got ${JSON.stringify(raw)}` }
}

// ---- sectionOverrides ------------------------------------------------
//
// Shape: Record<sectionKey, { rename?: string; insertBeforeKey?: string }>
// When a publisher renames a section ("Methods" → "Materials and Methods")
// or inserts a new section ("Acknowledgments" before "References") that
// the base Template didn't include. Kept narrow so the drafter prompt
// stays interpretable.

const sectionOverrideShape = z.object({
  rename:          z.string().min(1).max(200).optional(),
  insertBeforeKey: sectionKeySchema.optional(),
  insertAfterKey:  sectionKeySchema.optional(),
  hide:            z.boolean().optional(),                    // 'hide this section for this publisher'
}).refine(
  v => v.rename !== undefined || v.insertBeforeKey !== undefined || v.insertAfterKey !== undefined || v.hide === true,
  { message: 'sectionOverride must specify at least one of rename / insertBeforeKey / insertAfterKey / hide' },
)

const sectionOverridesSchema = z.record(sectionKeySchema, sectionOverrideShape)

export interface SectionOverride {
  rename?:          string
  insertBeforeKey?: string
  insertAfterKey?:  string
  hide?:            boolean
}

export function parsePublisherSectionOverrides(
  raw: unknown,
): { ok: Record<string, SectionOverride> } | { fail: string } {
  if (raw === null || raw === undefined) return { ok: {} }
  const parsed = sectionOverridesSchema.safeParse(raw)
  if (!parsed.success) {
    return { fail: `sectionOverrides: ${parsed.error.issues[0]?.message ?? 'invalid shape'}` }
  }
  return { ok: parsed.data }
}

// ---- buildPlanDelta --------------------------------------------------
//
// Optional patch applied over the Policy's build plan when drafting. Only
// the fields a publisher is likely to override are permitted — headings
// style + references gating. More exotic deltas (sectionOrder swaps,
// new fact-sheet opt-ins) stay on Policy / Template where they belong.

const buildPlanDeltaSchema = z.object({
  headings:                 z.enum(['none', 'lead_in', 'full']).optional(),
  referencesBuiltByCode:    z.boolean().optional(),
  tocBuiltByCode:           z.boolean().optional(),
  additionalGuidance:       z.string().max(2_000).optional(),
}).strict()

export function parsePublisherBuildPlanDelta(
  raw: unknown,
): { ok: Record<string, unknown> | null } | { fail: string } {
  if (raw === null || raw === undefined) return { ok: null }
  const parsed = buildPlanDeltaSchema.safeParse(raw)
  if (!parsed.success) {
    return { fail: `buildPlanDelta: ${parsed.error.issues[0]?.message ?? 'invalid shape'}` }
  }
  return { ok: parsed.data }
}

// ---- top-level validator ---------------------------------------------
//
// One entry point the service calls after the distiller returns. Runs
// every per-field gate; returns a structured result the service can
// store + the admin can review.

export interface PublisherParseInput {
  formatRules?:      unknown
  wordCountCaps?:    unknown
  citationStyle?:    unknown
  sectionOverrides?: unknown
  buildPlanDelta?:   unknown
}

export interface PublisherParseOk {
  ok:               true
  formatRules:      Record<string, string>
  wordCountCaps:    Record<string, number>
  citationStyle:    PublisherCitationStyle | null
  sectionOverrides: Record<string, SectionOverride>
  buildPlanDelta:   Record<string, unknown> | null
  droppedWordCapKeys: string[]                                // for admin-review surface
}

export interface PublisherParseFail {
  ok:   false
  errors: string[]                                            // one per failed field
}

export function validatePublisherParsedOutput(
  input: PublisherParseInput,
): PublisherParseOk | PublisherParseFail {
  const errors: string[] = []
  const fmt  = parsePublisherFormatRules(input.formatRules)
  const wcc  = parsePublisherWordCountCaps(input.wordCountCaps)
  const cit  = parsePublisherCitationStyle(input.citationStyle)
  const sec  = parsePublisherSectionOverrides(input.sectionOverrides)
  const bpd  = parsePublisherBuildPlanDelta(input.buildPlanDelta)

  if ('fail' in fmt) errors.push(fmt.fail)
  if ('fail' in wcc) errors.push(wcc.fail)
  if ('fail' in cit) errors.push(cit.fail)
  if ('fail' in sec) errors.push(sec.fail)
  if ('fail' in bpd) errors.push(bpd.fail)

  if (errors.length > 0) return { ok: false, errors }

  // All gates passed — assemble the sanitised output.
  return {
    ok:               true,
    formatRules:      (fmt as { ok: Record<string, string> }).ok,
    wordCountCaps:    (wcc as { ok: Record<string, number>; droppedKeys: string[] }).ok,
    citationStyle:    (cit as { ok: PublisherCitationStyle | null }).ok,
    sectionOverrides: (sec as { ok: Record<string, SectionOverride> }).ok,
    buildPlanDelta:   (bpd as { ok: Record<string, unknown> | null }).ok,
    droppedWordCapKeys: (wcc as { ok: Record<string, number>; droppedKeys: string[] }).droppedKeys,
  }
}
