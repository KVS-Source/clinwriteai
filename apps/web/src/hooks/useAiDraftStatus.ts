// useAiDraftStatus — React Query wrapper around GET /documents/:id/ai-draft-status
// with conditional polling.
//
// Polls every 3s while the server-side state is in-flight
// (pending / drafting / validating). Stops polling once the state
// settles (complete / failed / null) — reduces load once there's
// nothing to watch.
//
// Also exposes a derived `summary` object so the chip + toast don't
// each have to recompute the same roll-ups.

import { confidenceLevel } from '../utils/confidence'
import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { aiDrafterApi, type AiDraftActivity, type AiDraftState, type AiDraftStatusResponse } from '../api/ai-drafter'

/** States that mean the worker chain is still running — keep polling. */
const IN_FLIGHT: ReadonlySet<AiDraftState> = new Set<AiDraftState>([
  'pending', 'drafting', 'validating',
])

export interface AiDraftSummary {
  /** True while the server chain is active (any in-flight state). */
  inFlight:         boolean
  /** 0-100 roll-up — 0 for null, so chips/badges can render without null guards. */
  confidence:       number
  /** True when confidenceOverall is set (first pass finished). */
  hasConfidence:    boolean
  /** The level (utils/confidence.ts). Null when hasConfidence is false. */
  tone:             'green' | 'amber' | 'rose' | null
  /** All sections of the document. */
  totalSections:    number
  /** Sections the drafter has written into so far (0 until the first one is committed). */
  draftedSections:  number
  /** 0-100: draftedSections out of totalSections. */
  draftedPercent:   number
  /** Of totalSections: built by code (table of contents, abbreviations, references), and how many are built. */
  builtByCodeSections: number
  builtByCodeDone:     number
  /** Every section the AI drafts is written (the code-built ones may still be to come). */
  aiDraftingDone:   boolean
  flaggedSections:  number
  /** 1-5 while running, final iteration number once settled. 0 before anything runs. */
  currentPass:      number
  /** What the worker is doing now (re-drafting flagged sections, or a validation pass); null when not known. */
  activity:         AiDraftActivity | null
}

export function useAiDraftStatus(documentId: string | undefined): UseQueryResult<AiDraftStatusResponse> & { summary: AiDraftSummary } {
  const qc = useQueryClient()
  const result = useQuery<AiDraftStatusResponse>({
    queryKey: ['ai-draft-status', documentId],
    queryFn:  () => aiDrafterApi.status(documentId!),
    enabled:  !!documentId,
    // Poll while in-flight, stop otherwise. 3s is the tested cadence —
    // fast enough that the toast feels live, slow enough that a 20-user
    // tenant doesn't thrash the status endpoint.
    refetchInterval: (query) => {
      const state = query.state.data?.state
      if (state && IN_FLIGHT.has(state)) return 3_000
      return false
    },
    // Mild staleness so a quick nav back to the editor doesn't fire an
    // extra call — the polling interval covers freshness during drafts.
    staleTime: 2_000,
  })

  const data = result.data

  // Invalidate ['document', documentId] whenever we see the drafter has
  // written new content — the TBDs tab, the section list, and the editor
  // body all key off that query, so writers watching the drafter work see
  // sections stream in without clicking Refresh. Detected via:
  //   - any transition into a settled state (complete/failed/cancelled)
  //   - a change in the number of sections the drafter has written so far
  //     (`draftedSections` grows as the worker commits each one; the
  //     section list itself is the same length from the start, since every
  //     section row exists when the document is created)
  // Debounced to once per unique signal so we don't re-render on every poll.
  const lastSignalRef = useRef<string | null>(null)
  useEffect(() => {
    if (!documentId || !data) return
    // lastSectionWrittenId: a re-draft during validation rewrites sections without changing the drafted count.
    const signal = `${data.state}:${data.draftedSections ?? data.sections.length}:${data.lastPassNumber ?? 0}:${data.lastSectionWrittenId ?? ''}`
    if (signal === lastSignalRef.current) return
    lastSignalRef.current = signal
    void qc.invalidateQueries({ queryKey: ['document', documentId] })
  }, [documentId, data, qc])
  const inFlight = !!(data?.state && IN_FLIGHT.has(data.state))
  const confidenceOverall = data?.confidenceOverall ?? null
  const hasConfidence = confidenceOverall !== null
  const confidence = confidenceOverall ?? 0
  const tone: AiDraftSummary['tone'] = hasConfidence
    ? confidenceLevel(confidence)
    : null
  // The server's own count of all sections; older servers only send the list, whose length is the same number.
  const totalSections = data?.totalSections ?? data?.sections.length ?? 0
  const draftedSections = Math.min(data?.draftedSections ?? 0, totalSections)
  const draftedPercent = totalSections > 0 ? Math.round((draftedSections / totalSections) * 100) : 0
  const builtByCodeSections = data?.builtByCodeSections ?? 0
  const builtByCodeDone = data?.builtByCodeDone ?? 0
  const aiDraftingDone = totalSections > 0 && draftedSections - builtByCodeDone >= totalSections - builtByCodeSections
  const flaggedSections = data?.sections.filter(s => (s.flags?.length ?? 0) > 0).length ?? 0
  const currentPass = data?.lastPassNumber ?? 0

  const summary: AiDraftSummary = {
    inFlight, confidence, hasConfidence, tone,
    totalSections, draftedSections, draftedPercent, builtByCodeSections, builtByCodeDone, aiDraftingDone, flaggedSections, currentPass,
    activity: inFlight ? (data?.activity ?? null) : null,
  }

  return { ...result, summary }
}
