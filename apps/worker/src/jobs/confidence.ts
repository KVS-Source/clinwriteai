// The confidence numbers of every checking loop (clinical, publications, medical, regulatory, ideation), in one place.
// The API (documents/ai-confidence.ts) and the web (utils/confidence.ts) keep their own copy because they can't
// import this package; confidence-numbers.test.ts fails when one of them differs.

/** A section at or above this needs no more work; the loop runs until every section is (or the pass limit). */
export const CONFIDENCE_TARGET = 85
export const MIN_ITERATIONS = 3
export const MAX_ITERATIONS = 5
/** Per-section redraft cap (bug G9). A stubbornly flagged section costs an AI call every pass with no measurable
 *  quality lift. After this many attempts it is not re-drafted again and gets ai:regen_cap_reached, so the author
 *  knows to address it. Separate from MAX_ITERATIONS, which caps overall passes. */
export const MAX_REDRAFTS_PER_SECTION = 3

/** What each flag takes off a section's 100. Each module adds its own flags to these (sectionScorer). */
export const COMMON_FLAG_WEIGHTS: Readonly<Record<string, number>> = {
  'completeness:too_short': 40,
  'ai:self_critique':       30,
  'ai:template_mismatch':   20,
  'ai:coherence_issue':     20,
  'ai:unsupported_claim':   30,
}
/** A flag with no weight of its own. */
export const UNKNOWN_FLAG_WEIGHT = 15

export function sectionScorer(moduleWeights: Readonly<Record<string, number>>): (flags: ReadonlyArray<string>) => number {
  const weights = { ...COMMON_FLAG_WEIGHTS, ...moduleWeights }
  return flags => Math.max(0, Math.min(100, 100 - flags.reduce((n, f) => n + (weights[f] ?? UNKNOWN_FLAG_WEIGHT), 0)))
}

export function overallConfidence(scores: ReadonlyArray<number>): number {
  return scores.length === 0 ? 0 : Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
}
