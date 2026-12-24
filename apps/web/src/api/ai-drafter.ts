// Client bindings for the AI drafter status surface (AI-1 backend).
//
// The SPA polls aiDrafterApi.status(docId) while a doc's draft/validate
// chain is in flight; the response feeds the AiConfidenceChip (document
// header), AiSectionConfidenceBadge (section navigator), and
// AiDraftingProgressToast (floating).

import { api } from './client'

export type AiDraftState =
  | 'pending'      // enqueued; worker hasn't started yet
  | 'drafting'     // initial draft worker is running
  | 'validating'   // validation-pass loop is running
  | 'complete'     // loop ended cleanly (may have residual flags; see confidence)
  | 'failed'       // worker threw; writer should regenerate from the editor
  | 'cancelled'    // writer hit Stop on the toast; worker exits at next section boundary
  | 'paused'       // writer hit Pause on the toast; loop exits cleanly, Resume picks up where it left off
  | 'not_configured' // legacy: no AI provider set up; replaced by 'blocked' with preflight issue
  | 'blocked'      // preflight found missing inputs (policy / checklist / sources / AI); AI Debug panel shows Blockers + Continue

export interface AiDraftSectionStatus {
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  /** 0-100; null until the first validation pass evaluates this section. */
  confidence:    number | null
  /** Flag codes written by the pass; empty = clean. */
  flags:         string[]
}

export interface AiDraftingPassSummary {
  passNumber:       number
  startedAt:        string
  finishedAt:       string | null
  sectionsFlagged:  number
  confidenceAfter:  number | null
  modelUsed:        string | null
  flagsJson:        unknown           // snapshot — rendered by Report panel
}

export type AiDraftActivity =
  | { kind: 'redraft'; nextPass: number | null; done: number; total: number; current: string | null }
  | { kind: 'validation'; pass: number | null }

export interface AiDraftStatusResponse {
  /** True when this deployment has no AI provider key and runs the placeholder drafter (dev/CI only). */
  aiStubMode?:        boolean
  /** null when the doc was never AI-drafted (e.g. created without the opt-in). */
  state:              AiDraftState | null
  /** 0-100 roll-up; null until the first pass runs. */
  confidenceOverall:  number | null
  lastPassNumber:     number | null
  lastPassAt:         string | null
  /** Sections the drafter has written into so far, and all sections of the document (optional: older servers
   *  and mock data don't send them). */
  draftedSections?:   number
  totalSections?:     number
  /** Of totalSections: the sections built by code rather than drafted by the AI, and how many code has built. */
  builtByCodeSections?: number
  builtByCodeDone?:     number
  /** Why a failed or stopped draft ended (its last error or warning); null otherwise. */
  stopReason?:        string | null
  /** What the worker is doing now: re-drafting the sections a validation pass flagged, or running a pass. */
  activity?:          AiDraftActivity | null
  /** Changes whenever the drafter writes a section (also a re-draft during validation): the editor reloads. */
  lastSectionWrittenId?: string | null
  sections:           AiDraftSectionStatus[]
  passes:             AiDraftingPassSummary[]
}

export const aiDrafterApi = {
  status: (documentId: string) =>
    api.get<AiDraftStatusResponse>(`/documents/${encodeURIComponent(documentId)}/ai-draft-status`),
  // Verbose provenance dump for support + debugging — returns the policy
  // stack, template, sources (with worker-drop reasons), section state +
  // confidence, drafting passes, and the AI audit tail. The client
  // renders this as JSON with a Copy button.
  debug: (documentId: string) =>
    api.get<Record<string, unknown>>(`/documents/${encodeURIComponent(documentId)}/ai-debug`),
  // Stop an in-flight draft or validation chain. Flips the document's
  // aiDraftState to 'cancelled' so the worker bails at the next
  // section boundary. Safe to call while state is 'pending', 'drafting',
  // or 'validating'; no-op otherwise.
  stopDraft: (documentId: string) =>
    api.post<{ state: AiDraftState; cancelled: boolean }>(
      `/documents/${encodeURIComponent(documentId)}/ai-draft/stop`, {},
    ),
  // Pause an in-flight draft. Worker exits the loop cleanly at the
  // next section boundary; already-drafted sections stay intact.
  // Resume re-enqueues from where it left off.
  pauseDraft: (documentId: string) =>
    api.post<{ state: AiDraftState; paused: boolean }>(
      `/documents/${encodeURIComponent(documentId)}/ai-draft/pause`, {},
    ),
  // Resume a paused draft. Re-runs preflight (422 draft_blocked if
  // inputs changed) then re-enqueues the worker. Only legal when
  // state === 'paused'.
  resumeDraft: (documentId: string) =>
    api.post<{ state: AiDraftState; resumed: boolean }>(
      `/documents/${encodeURIComponent(documentId)}/ai-draft/resume`, {},
    ),
  // Preflight: reports structured blockers (missing policy / checklist /
  // sources / AI key). Drives the Blockers section + Continue button in
  // the AI Debug panel. Pure read, safe to call any time.
  preflight: (documentId: string) =>
    api.get<AiDraftPreflightResponse>(
      `/documents/${encodeURIComponent(documentId)}/ai-draft/preflight`,
    ),
  // Manual "Continue drafting" from the AI Debug panel. Runs preflight
  // server-side; 422 { issues } when still blocked, 200 { state: 'pending' }
  // once the job is enqueued, 409 when a draft is already in flight.
  // mode 'fill_empty': draft only the sections with no text, with no checking pass afterwards.
  startDraft: (documentId: string, mode?: 'fill_empty') =>
    api.post<{ state: AiDraftState; enqueued: boolean }>(
      `/documents/${encodeURIComponent(documentId)}/ai-draft/start`, mode ? { mode } : {},
    ),
}

export type PreflightIssueCode =
  | 'ai_not_configured'
  | 'no_policy_for_doctype'
  | 'no_template'
  | 'no_checklist'
  | 'no_sources'
  | 'all_sources_dropped'
  | 'no_purpose'
  | 'no_evidence_sources'
  | 'source_parse_pending'
  | 'source_parse_failed'
  | 'source_distillation_pending'
  | 'source_distillation_awaiting_review'
  | 'source_distillation_failed'
  | 'source_distillation_rejected'

export interface PreflightIssue {
  code:     PreflightIssueCode
  severity: 'block'
  message:  string
  fixPath?: string
}

export interface AiDraftPreflightResponse {
  ok:     boolean
  issues: PreflightIssue[]
}
