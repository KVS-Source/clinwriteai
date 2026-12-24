// Section counts and elapsed time for the AI Debug build summary, over all worker runs of a document.
// A restarted or resumed draft logs the same sections again, so the steps can't simply be counted.
// Elapsed is working time: the wait between a pause (or Stop) and the run that resumes it is left out, so a draft
// that sat paused at its cost limit until a PM raised it doesn't show hours of drafting.

export interface RollupStep {
  kind:      string
  sectionId: string | null
  timestamp: Date
}

/** Steps the draft/validation worker writes (not TBD auto-fill or a section rewrite, which can come days later). */
const WORKER_STEP = /^(job_|source_|policy_loaded$|prompt_assembled$|section_|validation_pass_)/

/** Steps oldest first. Each section counts once: drafted if any run wrote it, else by its latest outcome. */
export function draftRollup(steps: ReadonlyArray<RollupStep>): {
  sectionsDrafted: number
  sectionsErrored: number
  sectionsSkipped: number
  runs:            number
  startedAt:       Date | null
  elapsedMs:       number | null
} {
  const outcome = new Map<string, 'drafted' | 'errored' | 'skipped'>()
  let runs = 0
  let startedAt: Date | null = null
  let endedAt: Date | null = null
  let heldSince: Date | null = null
  let heldMs = 0
  for (const [i, s] of steps.entries()) {
    if (s.kind === 'job_started') {
      runs += 1
      startedAt ??= s.timestamp
    }
    if (WORKER_STEP.test(s.kind)) {
      if (heldSince && s.kind !== 'job_paused' && s.kind !== 'job_cancelled') {
        heldMs += Math.max(0, s.timestamp.getTime() - heldSince.getTime())
        heldSince = null
      }
      if ((s.kind === 'job_paused' || s.kind === 'job_cancelled') && !heldSince) heldSince = s.timestamp
      endedAt = s.timestamp
    }
    const id = s.sectionId ?? `step-${i}`
    if (s.kind === 'section_committed') outcome.set(id, 'drafted')
    else if (outcome.get(id) === 'drafted') continue
    else if (s.kind === 'section_errored') outcome.set(id, 'errored')
    else if (s.kind === 'section_skipped') outcome.set(id, 'skipped')
  }
  const count = (o: string) => [...outcome.values()].filter(v => v === o).length
  return {
    sectionsDrafted: count('drafted'),
    sectionsErrored: count('errored'),
    sectionsSkipped: count('skipped'),
    runs,
    startedAt,
    elapsedMs: startedAt && endedAt ? Math.max(0, endedAt.getTime() - startedAt.getTime() - heldMs) : null,
  }
}

// ---------------------------------------------------------------- facts over every step

/** A step as the AI Debug panel reads it (its DebugStepLike), with only the details these facts need. */
export interface FactStep {
  id:        string
  kind:      string
  message:   string
  sectionId: string | null
  details:   Record<string, unknown>
  timestamp: string
}

export interface StepFacts {
  /** Sections the AI committed in any run: a later run that keeps one says "already drafted by AI", not "had text". */
  aiDraftedSectionIds: string[]
  /** Sections whose latest skip was by design (main heading, built by code): empty on purpose, not left to draft. */
  byDesignSkippedSectionIds: string[]
  /** Each section's latest drafted answer: which ones stopped at the output limit, and where. */
  latestResponses: FactStep[]
  /** The latest validation answer: whether its list of flags was cut off. */
  latestValidationCall: FactStep | null
}

const RESPONSE_DETAILS   = ['outputTokens', 'outputLimit', 'cutOff', 'cutOffIn', 'sectionNumber', 'sectionTitle'] as const
const VALIDATION_DETAILS = ['outputTokens', 'outputLimit', 'sectionsFlagged'] as const

const pick = (details: unknown, keys: readonly string[]): Record<string, unknown> => {
  const d = (details ?? {}) as Record<string, unknown>
  return Object.fromEntries(keys.filter(k => d[k] !== undefined).map(k => [k, d[k]]))
}
const factStep = (s: { id: bigint | number | string; kind: string; message: string; sectionId: string | null; details: unknown; timestamp: Date }, keys: readonly string[]): FactStep => ({
  id: String(s.id), kind: s.kind, message: s.message, sectionId: s.sectionId, details: pick(s.details, keys), timestamp: s.timestamp.toISOString(),
})

/**
 * What the AI Debug panel says about drafted and cut-off sections, over every step of the document (oldest first).
 * The panel lists only the latest 500 steps, and worked these out from those alone, so on a long document a section
 * the AI wrote in an older run read "kept, it already had text", and an older cut-off answer went unreported.
 */
export function stepFacts(steps: ReadonlyArray<{ id: bigint | number | string; kind: string; message: string; sectionId: string | null; details: unknown; timestamp: Date }>): StepFacts {
  const drafted = new Set<string>()
  // Sections the drafter leaves empty on purpose: main headings and sections built by code after drafting.
  const byDesign = new Set<string>()
  const responses = new Map<string, FactStep>()
  let validation: FactStep | null = null
  for (const s of steps) {
    if (s.kind === 'section_committed' && s.sectionId) drafted.add(s.sectionId)
    else if (s.kind === 'section_response') responses.set(s.sectionId ?? String(s.id), factStep(s, RESPONSE_DETAILS))
    else if (s.kind === 'section_ai_call') validation = factStep(s, VALIDATION_DETAILS)
    else if (s.kind === 'section_skipped' && s.sectionId) {
      const reason = (s.details && typeof s.details === 'object') ? (s.details as { reason?: unknown }).reason : undefined
      if (reason === 'main_heading' || reason === 'built_by_code') byDesign.add(s.sectionId)
      else byDesign.delete(s.sectionId)
    }
  }
  return {
    aiDraftedSectionIds: [...drafted], byDesignSkippedSectionIds: [...byDesign],
    latestResponses: [...responses.values()], latestValidationCall: validation,
  }
}
