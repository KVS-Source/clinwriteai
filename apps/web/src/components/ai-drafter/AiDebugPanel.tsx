// AI draft debug panel — opened from the document editor header.
//
// Renders GET /documents/:id/ai-debug as a verbose natural-language
// narrative: what the AI is working on, what it found, what went wrong,
// in plain English so authors + support can analyse without reading
// raw JSON. The structured snapshot stays reachable under an "Advanced
// — raw JSON" disclosure for bug reports.
//
// Sections (top → bottom):
//   1. Status card — one-line state + confidence
//   2. Setup — what AI is configured with (policy, prompt, sources, template)
//   3. Timeline — audit + pass events as narrative lines, newest first
//   4. Sections below target — flagged rows that still need work
//   5. Issues to investigate — actionable summary
//   6. Advanced: raw JSON — collapsed, Copy-to-clipboard

import { CONFIDENCE_TARGET } from '../../utils/confidence'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  aiDrafterApi,
  type AiDraftPreflightResponse,
  type PreflightIssue,
} from '../../api/ai-drafter'
import { ApiError } from '../../api/client'
import { documentsApi } from '../../api/documents'
import { ResumeDraftCard } from './ResumeDraftCard'
import {
  useAiDebugLayout,
  AI_DEBUG_COLLAPSED_PX,
  AI_DEBUG_MIN_WIDTH,
  AI_DEBUG_MAX_WIDTH,
} from './AiDebugLayoutContext'
import { useAiDraftStatus } from '../../hooks/useAiDraftStatus'
import {
  cutOffWhere, finishingGroups, finishingReportOf, groupByDesignSkips, isAtLimit, keptSectionNotes, notDraftedSummary, rewrittenAfter,
  sectionsAtLimit, validationCutOff, type FinishingGroup,
} from './aiDebugSteps'
import { useDocumentStore } from '../../store'
import { ConfirmDialog } from '../ui/ConfirmDialog'
import { usePlatformStore } from '../../platform/store'
import { ADMIN_ROLES, holdsRole } from '../../config/roles'

interface Props {
  documentId: string
  open:       boolean
  onClose:    () => void
}

// Migration 105 Package B-7: this panel is Module A (Clinical) only.
// The equivalent step-log data for Module B publications is written to
// the SAME ai_draft_steps table by the publication ai-suggest route
// (keyed by publicationId; documentId column is a plain String, no FK).
// A dedicated PublicationAiDebugPanel is a follow-up workstream — the
// Module A panel's dependencies on the Clinical /ai-debug rollup
// endpoint (sources, passes, build summary) make a single-component
// dual-mode unsafe. Consumers who want publication step visibility
// should call publicationsApi.aiDebugSteps(publicationId) directly
// and render the step log with WorkerActivityList or equivalent.

// ---- Loose shape of the /ai-debug response -----------------------------

interface DebugSection {
  sectionId: string; sectionNumber: string; sectionTitle: string
  aiConfidence: number | null; aiFlags?: string[]
  aiSuggestCount?: number
  lastAiAt?: string | null; lastAiModel?: string | null; lastAiIntent?: string | null
  lastEditedAt?: string | null
  wordCount?: number
}

interface DebugSource {
  uploadId: string; title?: string | null; fileName?: string
  contentType?: string | null
  willDrop?: boolean; dropReason?: string | null; dropDetail?: string | null
  linkedAt?: string
  /** evidence: facts are drawn from it; example: style and layout only. Absent from an older API. */
  role?: string
}

interface DebugPass {
  passNumber?: number
  startedAt?: string | null
  finishedAt?: string | null
  sectionsFlagged?: number | null
  confidenceAfter?: number | null
  modelUsed?: string | null
}

interface DebugAudit {
  auditId?:  string
  action:    string
  timestamp: string
  details?:  Record<string, unknown>
}

/** The audit-event timeline in AI Debug; hidden (see where it renders). */
const SHOW_TIMELINE = false

interface DebugData {
  snapshotTakenAt?: string
  aiStubMode?:      boolean
  /** Live preflight check at snapshot time — same shape as GET /ai-draft/preflight. */
  preflight?:       AiDraftPreflightResponse
  document?: {
    id?: string; type?: string; title?: string; status?: string
    aiDraftState?: string | null
    smePrompt?: string | null
    aiConfidenceOverall?: number | null
    aiLastPassNumber?: number | null
    aiLastPassAt?: string | null
    createdAt?: string; updatedAt?: string
  }
  policy?: {
    pinnedVersionAtCreate?: number | null
    current?: {
      version?: number; isCurrent?: boolean
      smePromptChars?: number; sectionRuleGroupCount?: number
      templateId?: string | null; checklistTemplateId?: string | null
      guidelineKey?: string | null
    } | null
  }
  aiPromptRecord?:    { version?: number; status?: string; smePromptChars?: number } | null
  bestPracticeRecord?: { version?: number; status?: string; principleCount?: number } | null
  template?:          { label?: string; type?: string; sectionCount?: number } | null
  // Server wraps the source items inside a sources object with counters —
  // NOT a plain array. The field we want to filter + render is
  // `data.sources.items`.
  sources?: {
    totalLinked?:      number
    usableByDrafter?:  number
    droppedByDrafter?: number
    nonPdfDropped?:    number
    items?:            DebugSource[]
  }
  sections?:          DebugSection[]
  draftingPasses?:    DebugPass[]
  // Per-section AI drafting traces (migration 98) — one entry per commit
  // the drafter made, newest first. Grouped by sectionId in the UI so
  // writers can expand a section and see every source that was in
  // Claude's context when that section was produced.
  sectionDraftTraces?: DebugSectionTrace[]
  /** The study fact sheet the sections were drafted with (build plan); null without one. */
  factSheet?: DebugFactSheet | null
  /** AI spend so far and the document's cost limit, in the install's currency. */
  cost?: DebugCost
  draftSteps?:        DebugDraftStep[]
  /** Worked out by the API over every step; draftSteps holds only the latest 500. Absent from older API builds. */
  /** Sections a "Draft the empty sections" run would draft. Absent from an older API, which has no such run. */
  emptySectionIds?: string[]
  stepFacts?: {
    aiDraftedSectionIds:  string[]
    latestResponses:      DebugDraftStep[]
    latestValidationCall: DebugDraftStep | null
  }
  buildSummary?:      DebugBuildSummary
  auditTail?:         DebugAudit[]
}

interface DebugSectionTrace {
  id:              string
  sectionId:       string
  sectionNumber:   string
  sectionTitle:    string
  model:           string
  sourceIds:       string[]
  sourceTitles:    string[]
  /** False/absent: sourceTitles is everything attached; which of them the section used is unknown. */
  sourceUsageRecorded?: boolean
  promptCharCount: number
  outputCharCount: number
  draftedAt:       string
}

// Fine-grained worker step (migration 103). The AI Debug panel renders
// these oldest-first as a play-by-play so a writer can see exactly
// what the drafter did and spot the broken step.
interface DebugDraftStep {
  id:         string
  kind:       string
  message:    string
  sectionId:  string | null
  details?:   Record<string, unknown>
  elapsedMs:  number | null
  timestamp:  string
}

// Rolled-up build summary — aggregated by the API from draftSteps +
// the active rate card. Powers the header "Build summary" card.
interface DebugBuildSummary {
  totalInputTokens:   number
  totalOutputTokens:  number
  totalCostUsd:       number
  /** The same cost in the install's currency (as the AI cost box). Absent from an older API. */
  totalCostLocal?:    number
  currency?:          string
  aiCallCount:        number
  draftingCalls:      number
  validationCalls:    number
  autofillCalls:      number
  sectionsDrafted:    number
  sectionsErrored:    number
  sectionsSkipped:    number
  runs?:              number
  elapsedMs:          number | null
  startedAt:          string | null
  lastStepAt:         string | null
  rateCardVersion:    string | null
  perModel: Array<{
    model:        string
    inputTokens:  number
    outputTokens: number
    calls:        number
    costUsd:      number
  }>
  sources?: {
    attached:        number
    loaded:          number
    skipped:         number
    totalBytes:      number
    totalChars?:     number
    skippedByReason: Array<{ reason: string; count: number }>
    items: Array<{
      sourceId:  string | null
      title:     string | null
      status:    'loaded' | 'skipped'
      reason?:   string
      bytes?:    number
      chars?:    number
      category?: string | null
    }>
  }
}

// ---- Human-readable label tables ---------------------------------------

const ACTION_LABELS: Record<string, string> = {
  ai_initial_draft_enqueued:    'Initial draft enqueued',
  ai_initial_draft_skipped:     'Initial draft skipped',
  ai_initial_draft_blocked:     'Initial draft blocked — inputs missing',
  ai_initial_draft_completed:   'Initial draft completed',
  ai_initial_draft_cancelled:   'Initial draft stopped by writer',
  ai_initial_draft_paused:      'Initial draft paused by writer',
  ai_initial_draft_resumed:     'Initial draft resumed',
  ai_validation_pass_completed: 'Validation pass completed',
  ai_validation_pass_skipped:   'Validation pass skipped',
  ai_suggestion_requested:      'Section AI rewrite requested',
  ai_prompt_undone:             'Section AI rewrite reverted',
  ai_tbd_autofill_run:          'TBD auto-fill run from sources',
  section_marked_complete:      'Section marked complete',
  section_reverted:             'Section reverted',
  section_lock_acquired:        'Section opened for editing',
  section_lock_stolen:          'Section lock taken over',
  section_lock_force_released:  'Section lock force-released',
}

const FLAG_LABELS: Record<string, string> = {
  'completeness:too_short':   'Section body is too short',
  'ai:self_critique':         'AI self-critique raised a concern',
  'ai:template_mismatch':     'Does not match the template structure',
  'ai:coherence_issue':       'Internal consistency problem',
  'ai:unsupported_claim':     'Claim not supported by attached sources',
  // Post-generation validator flags (migration 104, Package 5).
  'dropped_cross_ref':        'Dropped a cross-reference or citation present in the previous draft',
  'invented_citation':        'Introduced a citation not grounded in attached sources',
  'number_drift':             'A numeric value from the previous draft is not present in the rewrite',
  'undefined_acronym':        'Used an acronym that was never defined in this document',
  'ai:regen_cap_reached':     'The AI reached its re-write limit for this section: correct it by hand',
  // Module C FK regression (migration 105 Package C-5).
  'fk_score_raised':          'Flesch-Kincaid grade rose above the patient-facing target (8.0) after rewrite',
  // Module C MCQ + expiry (Packages D-3 + D-4).
  'mcq_structure_invalid':    'CME assessment section is missing a correct-answer marker or has fewer than 4 options per question',
  'content_past_expiry':      'Content item is past its expiry date — re-approve before the next MLR submission',
  // Module D HA response structure (Package R-5).
  'ha_response_structure_invalid': 'HA response is missing conventional labels (Question / Response / Rationale / Dossier Impact / References)',
  // Module D CTD invented cross-ref (Package RD-2).
  'ctd_invalid_cross_ref':         'AI invented a §X.Y.Z cross-reference that is not on the ICH canonical subsection list for this CTD module',
  // Module E content-type-aware soft flags (Package E-5).
  'consent_disclosure_missing':    'Patient story is missing a recognisable Consent / Disclosure section',
  'disclaimer_missing':            'Scientific-exchange or congress content is missing the non-promotional / sponsor-views disclaimer',
  'press_release_structure_invalid': 'Press-release conventions dropped (fewer than 3 of 5 of headline / dateline / body / boilerplate / contact)',
}

const DROP_REASON_LABELS: Record<string, string> = {
  unsupported_type:     'File type not supported (the drafter reads PDF, Word and text files)',
  exceeds_cap:          'File too large to attach to the model',
  status_not_confirmed: 'Upload status is not confirmed yet',
  virus_scan_failed:    'Virus scan failed',
  upload_not_found:     'Upload record is missing',
}

const STATE_META: Record<string, { label: string; chip: string; dot: string }> = {
  not_started: { label: 'No draft started yet',  chip: 'bg-slate-50 text-slate-700', dot: 'bg-slate-400' },
  blocked:     { label: 'Drafting blocked',       chip: 'bg-rose-50 text-rose-900',   dot: 'bg-rose-500'  },
  drafting:    { label: 'Drafting in progress',   chip: 'bg-sky-50 text-sky-900',     dot: 'bg-sky-500'  },
  validating:  { label: 'Validating in progress', chip: 'bg-amber-50 text-amber-900', dot: 'bg-amber-500' },
  complete:    { label: 'Draft complete',         chip: 'bg-emerald-50 text-emerald-900', dot: 'bg-emerald-500' },
  failed:      { label: 'Draft failed',           chip: 'bg-rose-50 text-rose-900',   dot: 'bg-rose-500' },
  // Every other state the API sets (AiDraftState): without these a paused or queued draft read "No draft started yet".
  pending:        { label: 'Draft queued, waiting for the worker', chip: 'bg-sky-50 text-sky-900',     dot: 'bg-sky-500' },
  paused:         { label: 'Drafting paused',                      chip: 'bg-amber-50 text-amber-900', dot: 'bg-amber-500' },
  cancelled:      { label: 'Draft stopped',                        chip: 'bg-slate-50 text-slate-700', dot: 'bg-slate-500' },
  not_configured: { label: 'No AI engine configured',              chip: 'bg-rose-50 text-rose-900',   dot: 'bg-rose-500' },
}

/** The API sends at most this many per-section drafting traces (the newest). */
const TRACE_LIMIT = 200

/** States from which "Continue drafting" may start a run. Not a finished or paused draft (Resume serves a paused
 *  one): pressing it on a complete draft started a new run and, when refused, marked the document "blocked". */
const CAN_START_STATES = new Set<string | null>([null, 'not_started', 'blocked', 'failed', 'cancelled', 'not_configured'])
const IN_FLIGHT_STATES = new Set<string | null>(['pending', 'drafting', 'validating'])

const ISSUE_LABELS: Record<string, string> = {
  ai_not_configured:     'No AI engine is configured',
  no_policy_for_doctype: 'No policy anchored for this doc type',
  no_template:           'No template locked for this doc type',
  no_checklist:          'No checklist locked for this doc type',
  no_sources:            'No source documents attached',
  all_sources_dropped:   'Every attached source would be dropped by the drafter',
  no_purpose:            'Document purpose is missing',
  // Every code the API's preflight sends (ai-draft-preflight.ts); without a title these showed as raw codes.
  no_evidence_sources:                 'No evidence sources, only examples',
  source_parse_pending:                'A source is still being read',
  source_parse_failed:                 'A source could not be read',
  source_distillation_pending:         'A source is still being summarised',
  source_distillation_awaiting_review: 'A source summary is waiting for review',
  source_distillation_failed:          'A source summary failed',
  source_distillation_rejected:        'A source summary was rejected',
}

// ---- Time helpers -------------------------------------------------------

function relative(iso?: string | null): string {
  if (!iso) return 'unknown'
  const then = new Date(iso).getTime()
  const now  = Date.now()
  const s    = Math.max(0, Math.round((now - then) / 1000))
  if (s < 10)         return 'just now'
  if (s < 60)         return `${s}s ago`
  if (s < 3_600)      return `${Math.round(s / 60)} min ago`
  if (s < 86_400)     return `${Math.round(s / 3_600)} hr ago`
  return `${Math.round(s / 86_400)} day${Math.round(s / 86_400) === 1 ? '' : 's'} ago`
}

function errMessage(err: unknown, fallback = 'Request failed'): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.message) return body.message
    if (body?.error)   return body.error
    return String(err.status)
  }
  return err instanceof Error ? err.message : fallback
}

// ---- Narrative line builders -------------------------------------------

/** Turn an audit event's action + details into a 1-2 line narrative. */
function narrateAudit(e: DebugAudit): { line: string; detail?: string } {
  const details = (e.details ?? {}) as Record<string, unknown>
  switch (e.action) {
    case 'ai_initial_draft_completed': {
      const sections = typeof details.sectionsDrafted === 'number' ? details.sectionsDrafted : null
      const engine   = typeof details.engine === 'string' ? details.engine : null
      return {
        line: `Initial draft completed${sections !== null ? ` for ${sections} section${sections === 1 ? '' : 's'}` : ''}.`,
        detail: engine ? `Engine: ${engine}` : undefined,
      }
    }
    case 'ai_initial_draft_enqueued': {
      const target = typeof details.sectionsTarget === 'number' ? details.sectionsTarget : null
      return {
        line: `Initial draft enqueued${target !== null ? ` for ${target} section${target === 1 ? '' : 's'}` : ''}.`,
      }
    }
    case 'ai_initial_draft_skipped': {
      const reason = typeof details.reason === 'string' ? details.reason : 'unknown reason'
      return { line: `Initial draft skipped — ${reason}.` }
    }
    case 'ai_initial_draft_blocked': {
      const codes = Array.isArray(details.issueCodes) ? details.issueCodes as string[] : []
      const src   = typeof details.source === 'string' ? details.source : 'create'
      const where = src === 'continue' ? 'on Continue' : 'at document create'
      return {
        line:   `Initial draft blocked ${where} — ${codes.length} missing input${codes.length === 1 ? '' : 's'}.`,
        detail: codes.length > 0 ? codes.join(', ') : undefined,
      }
    }
    case 'ai_initial_draft_cancelled': {
      const prev = typeof details.previousState === 'string' ? details.previousState : null
      return { line: `Initial draft stopped by writer${prev ? ` (was ${prev})` : ''}.` }
    }
    case 'ai_initial_draft_paused': {
      const prev = typeof details.previousState === 'string' ? details.previousState : null
      return { line: `Initial draft paused by writer${prev ? ` (was ${prev})` : ''}. Resume re-enqueues from here.` }
    }
    case 'ai_initial_draft_resumed': {
      const n = typeof details.sourcesTarget === 'number' ? details.sourcesTarget : null
      return { line: `Initial draft resumed${n !== null ? ` with ${n} source${n === 1 ? '' : 's'}` : ''}.` }
    }
    case 'ai_tbd_autofill_run': {
      const scanned      = typeof details.scanned          === 'number' ? details.scanned          : 0
      const filled       = typeof details.filledCount      === 'number' ? details.filledCount      : 0
      const unresolvable = typeof details.unresolvableCount === 'number' ? details.unresolvableCount : 0
      const missed       = typeof details.missedCount      === 'number' ? details.missedCount      : 0
      const model        = typeof details.model            === 'string' ? details.model            : null
      return {
        line:   `TBD auto-fill scanned ${scanned} — filled ${filled}, unresolvable ${unresolvable}, missed ${missed}.`,
        detail: model ? `Model: ${model}` : undefined,
      }
    }
    case 'ai_validation_pass_completed': {
      const n           = typeof details.iteration === 'number' ? details.iteration : null
      const confidence  = typeof details.overallConfidence === 'number' ? details.overallConfidence : null
      const failing     = typeof details.sectionsFailing === 'number' ? details.sectionsFailing : null
      const parts: string[] = []
      if (n !== null)           parts.push(`pass ${n}`)
      if (confidence !== null)  parts.push(`${confidence}% overall`)
      if (failing !== null)     parts.push(`${failing} section${failing === 1 ? '' : 's'} still below target`)
      return { line: `Validation pass completed${parts.length ? ` — ${parts.join(' · ')}` : ''}.` }
    }
    case 'ai_suggestion_requested': {
      const intent  = typeof details.intent === 'string' ? details.intent : 'rewrite'
      const section = typeof details.sectionId === 'string' ? details.sectionId : null
      const scope   = typeof details.scope === 'string' ? details.scope : null
      return {
        line: `Section AI ${intent}${section ? ` on §${section}` : ''}${scope ? ` (${scope})` : ''}.`,
      }
    }
    case 'section_lock_stolen': {
      const section = typeof details.sectionId === 'string' ? details.sectionId : null
      return { line: `Section lock taken over${section ? ` on §${section}` : ''}.` }
    }
    case 'section_lock_force_released': {
      const section = typeof details.sectionId === 'string' ? details.sectionId : null
      return { line: `Section lock force-released${section ? ` on §${section}` : ''}.` }
    }
    case 'section_marked_complete':
    case 'section_reverted': {
      const section = typeof details.sectionId === 'string' ? details.sectionId : null
      const label   = e.action === 'section_marked_complete' ? 'Section marked complete' : 'Section reverted'
      return { line: `${label}${section ? ` on §${section}` : ''}.` }
    }
    default: {
      // Generic fallback uses the humanised action name.
      return { line: ACTION_LABELS[e.action] ?? e.action.replace(/_/g, ' ') + '.' }
    }
  }
}

/** Format a flag code to a human sentence. */
function flagLabel(flag: string): string {
  return FLAG_LABELS[flag] ?? flag
}

// ---- Component ----------------------------------------------------------

export function AiDebugPanel({ documentId, open, onClose }: Props) {
  const qc = useQueryClient()
  // Shared layout context — the editor shell shifts its content left by
  // `effectivePx` so the panel can dock without covering sections. We
  // sync the `open` prop into the context so other consumers (toast,
  // keyboard shortcuts) can read a single source of truth.
  const layout = useAiDebugLayout()
  useEffect(() => { layout.setOpen(open) }, [open, layout])
  const { width, collapsed, setWidth, setCollapsed } = layout
  // A section named in the panel (e.g. an item to check after finishing) opens in the editor; the panel
  // collapses to its strip so the section is in view, and expands again from there.
  const setActiveSection = useDocumentStore(s => s.setActiveSection)
  const openSection = (sectionId: string) => { setActiveSection(sectionId); setCollapsed(true) }
  // Drag-to-resize (option B). Pointer-events keep the drag alive even
  // if the cursor leaves the handle. Clamped to [MIN, MAX] in context.
  const dragStartRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const onDragStart = (e: React.PointerEvent) => {
    if (collapsed) return
    dragStartRef.current = { startX: e.clientX, startWidth: width }
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
  }
  const onDragMove = (e: React.PointerEvent) => {
    const start = dragStartRef.current
    if (!start) return
    // Panel is anchored right — dragging LEFT widens it.
    const nextWidth = start.startWidth + (start.startX - e.clientX)
    setWidth(nextWidth)
  }
  const onDragEnd = (e: React.PointerEvent) => {
    dragStartRef.current = null
    try { (e.target as HTMLElement).releasePointerCapture(e.pointerId) } catch { /* no-op */ }
  }
  // The snapshot follows a running draft; it stops refreshing once the draft settles.
  const { summary: draftStatus, data: draftStatusData } = useAiDraftStatus(open ? documentId : undefined)
  const { data, isLoading, error, refetch, isFetching } = useQuery<DebugData>({
    queryKey: ['ai-debug', documentId],
    queryFn:  () => aiDrafterApi.debug(documentId) as Promise<DebugData>,
    enabled:  open,
    refetchInterval: query => {
      const state = query.state.data?.document?.aiDraftState
      return draftStatus.inFlight || state === 'pending' || state === 'drafting' || state === 'validating' ? 15_000 : false
    },
  })
  // Preflight blockers — drives the top "Blockers" section + Continue
  // button. Refetched by the panel so it stays in sync as the writer
  // fixes issues in other tabs/panels.
  const preflightQ = useQuery<AiDraftPreflightResponse>({
    queryKey: ['ai-draft-preflight', documentId],
    queryFn:  () => aiDrafterApi.preflight(documentId),
    enabled:  open,
  })
  const startMutation = useMutation({
    mutationFn: () => aiDrafterApi.startDraft(documentId),
    onSuccess:  () => {
      // Draft is now in flight — refresh debug + status consumers so
      // the chip + toast pick up 'pending' without waiting for poll.
      qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
    },
    onError: () => {
      // On 422 draft_blocked, refetch preflight so the panel shows the
      // fresh issue list, and the snapshot: the refused start flipped the
      // state to blocked, and the panel kept showing the old one.
      qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
    },
  })
  // "Draft the empty sections": its own mutation, so Continue's state and errors are untouched by it.
  const fillMutation = useMutation({
    mutationFn: () => aiDrafterApi.startDraft(documentId, 'fill_empty'),
    onSettled:  () => {
      qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
    },
  })
  // The draft state shown everywhere in the panel: the live status (refetched the moment Pause / Stop / Continue
  // answer) before the snapshot, which only refreshes every 15 s while a draft runs and not at all once it stops.
  const liveState: string | null = draftStatusData?.state ?? data?.document?.aiDraftState ?? null
  // Blockers from the live check first: the snapshot's copy is only as new as the last Refresh.
  const preflight = preflightQ.data ?? data?.preflight
  // The snapshot refreshes every 15 s while a draft runs and stops once it ends, so its last copy can predate the
  // end: the panel said "Draft complete" beside a partial build summary. Take a fresh one the moment the live
  // state leaves running.
  const wasRunning = useRef(false)
  useEffect(() => {
    const running = IN_FLIGHT_STATES.has(liveState)
    if (wasRunning.current && !running) void qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
    wasRunning.current = running
  }, [liveState, qc, documentId])
  // Over every step when the API sends them (stepFacts), else over the 500 listed.
  const emptyCount      = data?.emptySectionIds?.length ?? 0
  const responseSteps   = data?.stepFacts?.latestResponses ?? data?.draftSteps ?? []
  const validationSteps = data?.stepFacts ? (data.stepFacts.latestValidationCall ? [data.stepFacts.latestValidationCall] : []) : data?.draftSteps ?? []
  const [confirmRedraft, setConfirmRedraft] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [copied, setCopied]   = useState(false)
  const [showRaw, setShowRaw] = useState(false)

  // Built only while the raw JSON section is open: it was rebuilt on every update (every few seconds while a draft
  // runs), even closed. Copy JSON builds its own copy.
  const prettyJson = useMemo(() => (data && showRaw ? JSON.stringify(data, null, 2) : ''), [data, showRaw])
  // "... ago" labels: re-render every 30 s while the panel is open, so they don't stay at "just now".
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!open) return
    const id = window.setInterval(() => setTick(n => n + 1), 30_000)
    return () => window.clearInterval(id)
  }, [open])

  // The clipboard API needs permission and a secure page; when it's refused, copy through a hidden text box, and if
  // that fails too, select the JSON and say so. The old fallback called select() on a <pre>, which threw, so
  // nothing was copied and nothing was said.
  const onCopy = async () => {
    if (!data) return
    const json = JSON.stringify(data, null, 2)
    setCopyFailed(false)
    const done = () => { setCopied(true); setTimeout(() => setCopied(false), 1800) }
    try {
      await navigator.clipboard.writeText(json)
      return done()
    } catch { /* fall through */ }
    const box = document.createElement('textarea')
    box.value = json
    box.setAttribute('readonly', '')
    box.style.position = 'fixed'; box.style.opacity = '0'; box.style.left = '-9999px'
    document.body.appendChild(box)
    box.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { ok = false }
    box.remove()
    if (ok) return done()
    setCopyFailed(true)
    const pre = document.querySelector('[data-ai-debug-json]')
    if (pre) {
      const range = document.createRange(); range.selectNodeContents(pre)
      const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(range)
    }
  }

  // Computed views over the raw data. Array.isArray guards are belt-and-
  // braces: if the server ever reshapes any of these into a non-array
  // (as `sources` is today — it's an object wrapper with items[]), a
  // plain `?? []` fallback does nothing and the first `.filter` throws
  // "h.filter is not a function".
  const sections = useMemo<DebugSection[]>(
    () => (Array.isArray(data?.sections) ? data.sections : []),
    [data],
  )
  const sources = useMemo<DebugSource[]>(
    () => (Array.isArray(data?.sources?.items) ? data.sources.items : []),
    [data],
  )
  // passes (DebugPass[]) is in the response but not rendered yet — the
  // timeline derives everything from auditTail today. Kept as a type
  // for forward compatibility; drop the useMemo until a consumer needs it.
  const audits = useMemo<DebugAudit[]>(
    () => (Array.isArray(data?.auditTail) ? data.auditTail : []),
    [data],
  )

  const sectionsBelow = useMemo(
    () => sections.filter(s => typeof s.aiConfidence === 'number' && s.aiConfidence < CONFIDENCE_TARGET)
                  .sort((a, b) => (a.aiConfidence ?? 0) - (b.aiConfidence ?? 0)),
    [sections],
  )
  const droppedSources = useMemo(() => sources.filter(s => s.willDrop), [sources])
  // Skipped when the worker ran, beyond those Setup already lists as dropped.
  const unreadSources = useMemo(() => {
    const dropped = new Set(droppedSources.map(s => s.uploadId))
    return (data?.buildSummary?.sources?.items ?? []).filter(s => s.status === 'skipped' && !dropped.has(s.sourceId ?? ''))
  }, [data, droppedSources])
  const sectionsWithFlags = useMemo(() => sections.filter(s => (s.aiFlags?.length ?? 0) > 0), [sections])

  if (!open) return null

  // (D) Collapsed state — render a thin vertical tab only. Writer clicks
  // it to expand. Keeps the panel reachable without hiding the editor.
  if (collapsed) {
    return (
      <aside
        className="fixed right-0 top-0 bottom-0 z-40 flex flex-col items-center justify-center border-l border-slate-200 bg-white shadow-md"
        style={{ width: AI_DEBUG_COLLAPSED_PX }}
        role="complementary"
        aria-label="AI debug panel (collapsed)"
        data-ai-debug-panel
        data-ai-debug-collapsed
      >
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-label="Expand AI Debug panel"
          title="Expand AI Debug"
          className="flex h-8 w-8 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          data-action="expand-ai-debug"
        >
          <span aria-hidden="true" className="text-[14px]">⟨</span>
        </button>
        <p
          className="mt-3 font-mono text-[9px] uppercase tracking-widest text-slate-400"
          style={{ writingMode: 'vertical-rl', transform: 'rotate(180deg)' }}
        >
          AI Debug
        </p>
      </aside>
    )
  }

  // Docked to the right side of the viewport (no backdrop, no dimming
  // of the editor). Writers can keep editing the document while the
  // panel is open; close is via X in the header, collapse via ⟩,
  // resize via the left-edge drag handle.
  return (
    <aside
      className="fixed right-0 top-0 bottom-0 z-40 flex flex-col bg-white shadow-2xl max-w-[95vw]"
      style={{ borderLeft: '1px solid #E2E8F0', width }}
      role="complementary"
      aria-label="AI debug panel"
      data-ai-debug-panel
    >
      {/* (B) Drag handle — thin vertical stripe on the left edge. */}
      <div
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        className="absolute left-0 top-0 bottom-0 w-1.5 cursor-col-resize select-none hover:bg-blue-300/40 active:bg-blue-500/40"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize AI Debug panel"
        aria-valuemin={AI_DEBUG_MIN_WIDTH}
        aria-valuemax={AI_DEBUG_MAX_WIDTH}
        aria-valuenow={width}
        data-ai-debug-resize
      />
        {/* Header */}
        <header className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div className="min-w-0">
            <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
              AI draft debug
            </p>
            <h2 className="mt-1 truncate text-[16px] font-semibold text-slate-900">
              {data?.document?.title ?? `Document ${documentId.slice(0, 10)}…`}
            </h2>
            <p className="mt-0.5 font-mono text-[11px] text-slate-500">
              {documentId}{data?.snapshotTakenAt ? ` · snapshot ${relative(data.snapshotTakenAt)}` : ''}
            </p>
          </div>
          <div className="flex flex-none items-center gap-1.5">
            <button
              type="button"
              onClick={() => refetch()}
              disabled={isFetching}
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              data-action="refresh-ai-debug"
            >
              {isFetching ? 'Refreshing…' : 'Refresh'}
            </button>
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              data-action="collapse-ai-debug"
              aria-label="Collapse debug panel to a tab"
              title="Collapse to tab"
            >
              ⟩
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-300 bg-white px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              data-action="close-ai-debug"
              aria-label="Close debug panel"
            >
              ✕
            </button>
          </div>
        </header>

        <div className="min-h-0 flex-1 overflow-auto bg-slate-50">
          {isLoading && <p className="p-5 text-[13px] text-slate-500">Loading snapshot…</p>}
          {error && (
            <p className="p-5 text-[13px] text-rose-700">
              Could not load debug snapshot: {errMessage(error, 'request failed')}
            </p>
          )}

          {data && (
            <div className="flex flex-col gap-4 p-5">

              {/* RESUME — a draft that failed picks up where it left off, keeping what was drafted. A draft the writer stopped
                  offers no resume: Stop is final (Pause is the one that resumes). */}
              {(() => {
                const p = preflight
                const state = liveState
                if (p && !p.ok) return null
                if (state !== 'failed') return null
                return <ResumeDraftCard documentId={documentId} status={{ ...draftStatusData, state }} />
              })()}

              {/* BLOCKERS — missing policy / checklist / sources / AI key.
                  Prefer the snapshot's inline preflight (always in sync with
                  the rest of the Setup card) and fall back to the dedicated
                  endpoint for older API builds that didn't inline it. */}
              {(() => {
                const p = preflight
                // Nothing to block while a draft runs; it already passed the check.
                if (!p || p.ok || IN_FLIGHT_STATES.has(liveState)) return null
                return (
                  <BlockersCard
                    issues={p.issues}
                    state={liveState}
                    canContinue={CAN_START_STATES.has(liveState)}
                    starting={startMutation.isPending}
                    startError={startMutation.error}
                    onContinue={() => startMutation.mutate()}
                    onRefresh={() => {
                      preflightQ.refetch()
                      refetch()
                    }}
                  />
                )
              })()}

              {/* PAUSED BANNER — says the draft is paused and where to go on. The Resume button itself is in the bottom
                  bar only (it was also here, so a paused draft showed two or three Resume buttons). */}
              {liveState === 'paused' && (
                <section
                  className="rounded-lg border border-amber-200 bg-amber-50 p-4"
                  data-ai-debug-paused
                >
                  <p className="text-[14px] font-semibold text-amber-900">Drafting is paused</p>
                  <p className="mt-0.5 text-[12px] text-amber-800">
                    {data.cost?.reached
                      ? (data.cost.canSetLimit
                          ? 'The AI cost limit is reached. Raise it under AI cost below to continue. Sections already drafted are kept.'
                          : 'The AI cost limit is reached. A project manager or admin can raise it in this panel to continue. Sections already drafted are kept.')
                      : 'The worker stopped at a section boundary. Press Resume at the bottom of this panel to pick up where it left off. Sections already drafted are kept.'}
                  </p>
                </section>
              )}

              {/* BUILD SUMMARY — token totals, estimated cost, elapsed */}
              {data.buildSummary && data.buildSummary.aiCallCount > 0 && (
                <BuildSummaryCard summary={data.buildSummary} />
              )}

              {/* STATUS CARD */}
              <StatusCard data={data} state={liveState} sectionsBelow={sectionsBelow.length} validationSteps={validationSteps} />

              {/* DRAFT THE EMPTY SECTIONS — a finished or stopped draft, nothing blocking a run, and at least one section
                  left empty (not a main heading or a code-built section). The run drafts only those and skips the
                  checking pass, so no section with text is rewritten. Hidden against an older API, which would ignore
                  the mode and run the checking pass. */}
              {(liveState === 'complete' || liveState === 'cancelled') && preflight?.ok && emptyCount > 0 && (
                <section className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-4 py-3" data-ai-debug-redraft>
                  <p className="min-w-0 flex-1 text-[12px] text-slate-700">
                    {emptyCount === 1 ? '1 section is' : `${emptyCount} sections are`} still empty. The AI can draft {emptyCount === 1 ? 'it' : 'them'} without changing any section that has text.
                  </p>
                  <button
                    type="button"
                    onClick={() => setConfirmRedraft(true)}
                    disabled={fillMutation.isPending}
                    className="flex-none rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                    data-action="draft-empty-sections"
                  >
                    {fillMutation.isPending ? 'Starting…' : `Draft the ${emptyCount} empty section${emptyCount === 1 ? '' : 's'}`}
                  </button>
                  {fillMutation.error != null && (
                    <p role="alert" className="w-full text-[12px] text-rose-700">{errMessage(fillMutation.error, 'Could not start drafting')}</p>
                  )}
                </section>
              )}
              <ConfirmDialog
                open={confirmRedraft}
                title={`Draft the ${emptyCount} empty section${emptyCount === 1 ? '' : 's'}?`}
                message={`The AI drafts only the ${emptyCount === 1 ? 'section that is' : `${emptyCount} sections that are`} still empty. Sections that already have text, including template text, are not changed. The AI then checks the new ${emptyCount === 1 ? 'section' : 'sections'} and flags any problems, but rewrites nothing. Code then updates the contents, lists of tables, references and abbreviations, and fills in section cross-references. This uses AI credit.`}
                confirmLabel="Draft them"
                busy={fillMutation.isPending}
                onConfirm={() => { setConfirmRedraft(false); fillMutation.mutate() }}
                onCancel={() => setConfirmRedraft(false)}
              />

              {/* COST — spent so far against the document's limit; a PM can change the limit */}
              {data.cost && (
                <Section title="AI cost">
                  <CostLimitBox documentId={documentId} cost={data.cost} paused={liveState === 'paused'} />
                </Section>
              )}

              {/* STUDY FACT SHEET — the checked facts every section was drafted with */}
              {data.factSheet && data.factSheet.facts.length > 0 && (
                <Section collapsible title={`Study fact sheet (${data.factSheet.facts.filter(f => f.status === 'verified' && !f.context).length} of ${data.factSheet.facts.filter(f => !f.context).length} checked)`}>
                  <FactSheetList sheet={data.factSheet} />
                </Section>
              )}

              {/* SETUP */}
              <Section title="Setup">
                <SetupList data={data} droppedSources={droppedSources} purposeRequired={!!preflight?.issues?.some(i => i.code === 'no_purpose')} />
              </Section>

              {/* WORKER ACTIVITY — fine-grained play-by-play (migration 103) */}
              {(data.draftSteps?.length ?? 0) > 0 && (
                <Section collapsible title={`Worker activity (${data.draftSteps!.length} step${data.draftSteps!.length === 1 ? '' : 's'})`}>
                  <p className="mb-2 text-[11px] text-slate-500">
                    Every step the drafter took, oldest first — use this to see where a hung draft got stuck or why a section came out wrong.
                  </p>
                  <WorkerActivityList steps={data.draftSteps!} sections={sections} aiDrafted={data.stepFacts?.aiDraftedSectionIds} onOpenSection={openSection} />
                </Section>
              )}

              {/* TIMELINE: hidden. It listed every audit event ("Section opened for editing" …), which buried the
                  drafting information; Worker activity above covers the draft. Set SHOW_TIMELINE to bring it back. */}
              {SHOW_TIMELINE && (
              <Section title="Timeline (newest first)">
                {audits.length === 0 && (
                  <p className="text-[12px] text-slate-500">No AI activity recorded yet.</p>
                )}
                {audits.length > 0 && (
                  <ul className="flex flex-col gap-2">
                    {audits.map((e, i) => {
                      const { line, detail } = narrateAudit(e)
                      return (
                        <li key={e.auditId ?? String(i)} className="flex items-start gap-3 text-[12px]" title={e.timestamp}>
                          <span className="mt-0.5 flex-none font-mono text-[10px] text-slate-500 w-[72px]">
                            {relative(e.timestamp)}
                          </span>
                          <div className="min-w-0">
                            <p className="text-slate-800">{line}</p>
                            {detail && <p className="mt-0.5 font-mono text-[10px] text-slate-500">{detail}</p>}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </Section>
              )}

              {/* SECTIONS BELOW TARGET */}
              {sectionsBelow.length > 0 && (
                <Section collapsible title={`Sections below ${CONFIDENCE_TARGET}% confidence (${sectionsBelow.length})`}>
                  <ul className="flex flex-col gap-1.5">
                    {sectionsBelow.map(s => (
                      <li key={s.sectionId} className="rounded border border-amber-200 bg-amber-50/60 px-3 py-1.5 text-[12px]">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-amber-900">§{s.sectionNumber} {s.sectionTitle}</span>
                          <span className="font-mono text-[11px] text-amber-900">{s.aiConfidence}%</span>
                        </div>
                        {(s.aiFlags?.length ?? 0) > 0 && (
                          <ul className="mt-1 ml-2 list-disc text-[11px] text-amber-800">
                            {(s.aiFlags ?? []).map(f => <li key={f}>{flagLabel(f)}</li>)}
                          </ul>
                        )}
                      </li>
                    ))}
                  </ul>
                </Section>
              )}

              {/* PER-SECTION DRAFTING TRACE */}
              {(data.sectionDraftTraces?.length ?? 0) > 0 && (
                <Section collapsible title={`Per-section drafting trace (${data.sectionDraftTraces!.length >= TRACE_LIMIT ? `latest ${TRACE_LIMIT} commits` : `${data.sectionDraftTraces!.length} commits`})`}>
                  <p className="mb-1 text-[11px] text-slate-500">
                    What the drafter was looking at each time it committed a section. Expand a section to see every commit, which source documents that section used, and how big the prompt + output were.
                  </p>
                  <p className="mb-3 text-[10px] text-slate-400">
                    1 commit = drafted once and passed the checks. 2–3 commits = the AI's self-check flagged it and it was rewritten; the newest is shown.
                  </p>
                  <SectionDraftTraceList traces={data.sectionDraftTraces!} />
                </Section>
              )}

              {/* ISSUES TO INVESTIGATE */}
              <IssuesPanel
                stubMode={!!data.aiStubMode}
                droppedSources={droppedSources}
                sectionsBelow={sectionsBelow.length}
                sectionsWithFlags={sectionsWithFlags.length}
                sectionsTotal={sections.length}
                unreadSources={unreadSources}
                sourcesTried={data.buildSummary?.sources?.attached ?? 0}
                cutOffSections={sectionsAtLimit(responseSteps)}
                validationCutOff={validationCutOff(validationSteps)}
              />

              {/* ADVANCED — RAW JSON */}
              <details
                className="rounded border border-slate-200 bg-white"
                open={showRaw}
                onToggle={e => setShowRaw((e.target as HTMLDetailsElement).open)}
              >
                <summary className="cursor-pointer select-none px-3 py-2 text-[12px] font-semibold text-slate-700">
                  Advanced — raw JSON (for support bug reports)
                </summary>
                <div className="border-t border-slate-200 bg-slate-900 p-3">
                  <button
                    type="button"
                    onClick={onCopy}
                    disabled={!data}
                    className="mb-2 inline-flex items-center gap-1.5 rounded-md border border-slate-500 bg-slate-800 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-slate-700"
                    data-action="copy-ai-debug"
                  >
                    {copied ? 'Copied!' : 'Copy JSON'}
                  </button>
                  {copyFailed && (
                    <p role="alert" className="mb-2 text-[11px] text-amber-300" data-ai-debug-copy-failed>
                      Couldn’t copy automatically. The JSON below is selected: press Ctrl+C (⌘C on a Mac) to copy it.
                    </p>
                  )}
                  <pre
                    className="whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-slate-100"
                    data-ai-debug-json
                  >{prettyJson}</pre>
                </div>
              </details>
            </div>
          )}
        </div>
        {/* (Z) Drafting status footer — equivalent of the floating
             "Drafting document" toast, rendered inside the panel so it
             never gets covered by the docked panel's own position. Only
             appears when there's something actionable (in-flight / paused). */}
        <AiDebugDraftingFooter documentId={documentId} state={liveState} />
    </aside>
  )
}

/** In-panel equivalent of the floating AiDraftingProgressToast. Shown
 *  at the bottom of the AI Debug panel when a draft is in flight or
 *  paused, so the writer has Pause / Resume / Stop reachable without
 *  the floating toast colliding with the docked panel. Mirrors the
 *  toast's section-count + progress bar so no info is lost on the
 *  swap. */
function AiDebugDraftingFooter({
  documentId, state,
}: {
  documentId: string
  state:      string | null | undefined
}) {
  const qc = useQueryClient()
  const { summary } = useAiDraftStatus(documentId)
  const inFlight = state === 'pending' || state === 'drafting' || state === 'validating'
  const paused   = state === 'paused'
  // Pause and Stop refresh the snapshot as well as the status: the footer kept offering Pause / Stop for up to
  // 15 s after either, and a second Stop was refused.
  const refreshAfterControl = () => {
    qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
    qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
  }
  const pauseMut = useMutation({
    mutationFn: () => aiDrafterApi.pauseDraft(documentId),
    onSuccess:  refreshAfterControl,
  })
  const resumeMut = useMutation({
    mutationFn: () => aiDrafterApi.resumeDraft(documentId),
    onSuccess:  () => {
      qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
      qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
    },
  })
  const stopMut = useMutation({
    mutationFn: () => aiDrafterApi.stopDraft(documentId),
    onSuccess:  refreshAfterControl,
  })
  // Stop / Discard ask in the app's own Yes / No pop-up (was the browser's OK / Cancel box).
  const [confirmStop, setConfirmStop] = useState<'stop' | 'discard' | null>(null)

  if (!inFlight && !paused) return null

  // Build a section-count sub-line that matches the floating toast:
  //   drafting   → "Drafted X of Y sections · N%"
  //   validating → "Validation pass P · N% overall"
  //   paused     → "Paused after X of Y sections"
  const total   = summary.totalSections
  const drafted = summary.draftedSections
  const percent = summary.draftedPercent
  const redraft = state === 'validating' && summary.activity?.kind === 'redraft' ? summary.activity : null
  const subLine = paused
    ? (total > 0 ? `Paused after ${drafted} of ${total} sections` : 'Paused — ready to resume')
    : redraft
      ? `Re-drafting the sections pass ${Math.max(1, (redraft.nextPass ?? 2) - 1)} flagged: ${redraft.done} of ${redraft.total} done${redraft.current ? ` · now ${redraft.current}` : ''}`
    : state === 'validating'
      ? (summary.currentPass > 0
          ? `Validation pass ${summary.currentPass}${summary.hasConfidence ? ` · ${summary.confidence}% overall` : ''}`
          : 'Validation running…')
      : (total > 0 ? `Drafted ${drafted} of ${total} sections · ${percent}%` : 'Waiting for the worker…')

  // Progress bar — drafting shows draftedPercent; validating shows the
  // overall confidence once a pass has completed. Paused freezes at
  // whatever drafted% reached before the pause.
  const barPercent = redraft ? (redraft.total > 0 ? Math.round((redraft.done / redraft.total) * 100) : 0)
    : state === 'validating' && summary.hasConfidence ? summary.confidence : percent
  const barColor   = paused ? '#D97706' : redraft ? '#2563EB' : state === 'validating' ? '#15803D' : '#2563EB'

  return (
    <div
      className={`flex flex-none flex-col gap-1.5 border-t px-4 py-2 text-[12px] ${
        paused ? 'border-amber-200 bg-amber-50' : 'border-sky-200 bg-sky-50'
      }`}
      data-ai-debug-footer
    >
      {/* Row 1 — headline + action buttons */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex items-center gap-2">
          {paused
            ? <span className="inline-block h-2 w-2 flex-none rounded-full bg-amber-500" />
            : <span className="inline-block h-2 w-2 flex-none animate-pulse rounded-full bg-sky-500" />
          }
          <span className={`font-semibold ${paused ? 'text-amber-900' : 'text-sky-900'}`}>
            {paused ? 'Draft paused' : redraft ? 'Re-drafting flagged sections' : state === 'validating' ? 'Validating' : 'Drafting document'}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
        {inFlight && (
          <>
            <button
              type="button"
              onClick={() => pauseMut.mutate()}
              disabled={pauseMut.isPending}
              className="rounded border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-amber-800 hover:bg-amber-50 disabled:opacity-50"
              data-action="pause-ai-draft"
            >
              {pauseMut.isPending ? 'Pausing…' : 'Pause'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmStop('stop')}
              disabled={stopMut.isPending}
              className="rounded border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              data-action="stop-ai-draft"
            >
              {stopMut.isPending ? 'Stopping…' : 'Stop'}
            </button>
          </>
        )}
        {paused && (
          <>
            <button
              type="button"
              onClick={() => resumeMut.mutate()}
              disabled={resumeMut.isPending}
              className="rounded border border-emerald-600 bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              data-action="resume-ai-draft"
            >
              {resumeMut.isPending ? 'Resuming…' : 'Resume'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmStop('discard')}
              disabled={stopMut.isPending}
              className="rounded border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
              data-action="stop-ai-draft"
            >
              Discard
            </button>
          </>
        )}
        </div>
      </div>

      {/* Row 2 — section-count sub-line, same text the floating toast shows */}
      <p className={`ml-4 text-[11px] ${paused ? 'text-amber-800' : 'text-sky-800'}`}>
        {subLine}
      </p>
      <ConfirmDialog
        open={confirmStop !== null}
        title={confirmStop === 'discard' ? 'Discard the paused draft?' : 'Stop the AI draft?'}
        message={confirmStop === 'discard'
          ? 'The paused draft is cancelled and cannot be resumed. Sections already drafted are kept.'
          : 'The AI stops after the section it is writing. Sections already drafted are kept.'}
        confirmLabel="Yes"
        cancelLabel="No"
        tone="danger"
        busy={stopMut.isPending}
        onConfirm={() => { setConfirmStop(null); stopMut.mutate() }}
        onCancel={() => setConfirmStop(null)}
      />
      {/* A refused Resume says why (e.g. the AI cost limit is still reached): it used to fail silently here. */}
      {paused && resumeMut.error && (
        <p className="ml-4 text-[11px] leading-snug text-rose-700" role="alert" data-resume-error>
          {errMessage(resumeMut.error, 'Resume failed')}
        </p>
      )}

      {/* Row 3 — progress bar. Matches the toast's bar: fills as the
          worker commits sections (drafting) or jumps to overall
          confidence (validating). Hidden when there's no meaningful
          progress to show (no sections known yet). */}
      {total > 0 && (
        <div className="ml-4 flex items-center gap-2">
          <span className="h-1 flex-1 overflow-hidden rounded-full bg-slate-200">
            <span
              className="block h-full"
              style={{
                width: `${barPercent}%`,
                backgroundColor: barColor,
                transition: 'width 300ms ease-out',
              }}
            />
          </span>
          <span className="font-mono text-[10px] text-slate-600 tabular-nums">{barPercent}%</span>
        </div>
      )}
    </div>
  )
}

// ---- Sub-components ----------------------------------------------------

interface DebugCost {
  currency: string
  rateMissing: boolean
  spent: number
  spentUsd: number
  limit: { amount: number; usd: number } | null
  /** Spent plus a call like the last one would pass the limit: the draft pauses before its next AI call. */
  reached?: boolean
  canSetLimit: boolean
}

/** Spent so far against the limit. A PM sets, raises or removes the limit; the draft pauses before passing it. */
function CostLimitBox({ documentId, cost, paused }: { documentId: string; cost: DebugCost; paused: boolean }) {
  const qc = useQueryClient()
  // Pre-filled with a suggested new limit (half as much again), not just shown as a placeholder: a greyed-out
  // suggestion read as a filled-in amount, the Raise button stayed disabled, and Continue was refused at the old limit.
  const suggested = cost.limit ? String(Math.ceil(cost.limit.amount * 1.5)) : ''
  const [draft, setDraft] = useState(suggested)
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
    qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
  }
  const resume = useMutation({ mutationFn: () => aiDrafterApi.resumeDraft(documentId), onSuccess: refresh })
  // One step: raising the limit while the draft is paused for it also continues the draft.
  const raise = useMutation({
    mutationFn: (amount: number) => documentsApi.setAiCostLimit(documentId, amount),
    onSuccess: () => { setDraft(''); refresh(); if (paused) resume.mutate() },
  })
  const money = (n: number) => `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cost.currency}`
  const amount = Number(draft)
  const valid = draft.trim() !== '' && Number.isFinite(amount) && amount > (cost.limit?.amount ?? 0)
  const reached = cost.reached ?? (!!cost.limit && cost.spent >= cost.limit.amount)
  const errorText = (e: unknown) => e instanceof ApiError ? ((e.body as { message?: string } | null)?.message ?? `HTTP ${e.status}`) : 'Request failed.'
  return (
    <div className="text-[12px]" data-cost-limit>
      <p className="text-slate-800">
        Spent so far: <span className="font-semibold">{money(cost.spent)}</span>
        {cost.limit ? <> of a <span className="font-semibold">{money(cost.limit.amount)}</span> limit</> : ' (no limit)'}
      </p>
      {cost.rateMissing && <p className="mt-1 text-[11px] text-slate-500">Shown in US dollars: no exchange rate is set for the install’s currency.</p>}
      {paused && reached && (
        <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2.5" data-cost-limit-reached>
          <p className="font-semibold text-amber-900">Drafting is paused: the cost limit is reached.</p>
          {cost.canSetLimit ? (
            <>
              <p className="mt-0.5 text-amber-900">Enter a higher limit and press Raise limit and continue. Sections already drafted are kept.</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={draft}
                  onChange={e => setDraft(e.currentTarget.value)}
                  placeholder={cost.limit ? String(Math.ceil(cost.limit.amount * 1.5)) : ''}
                  aria-label={`New cost limit in ${cost.currency}`}
                  className="w-32 rounded-md border border-slate-300 px-2 py-1 text-[12px]"
                  data-field="new-cost-limit"
                />
                <button type="button" disabled={!valid || raise.isPending || resume.isPending} onClick={() => raise.mutate(amount)}
                  className="rounded-md bg-blue-600 px-2.5 py-1 text-[12px] font-semibold text-white disabled:opacity-50" data-action="raise-cost-limit">
                  {raise.isPending ? 'Raising…' : resume.isPending ? 'Continuing…' : 'Raise limit and continue'}
                </button>
              </div>
              {draft.trim() !== '' && !valid && <p className="mt-1 text-rose-700">Enter an amount higher than the current limit.</p>}
              {raise.isError && <p className="mt-1 text-rose-700">{errorText(raise.error)}</p>}
              {resume.isError && <p className="mt-1 text-rose-700">{errorText(resume.error)}</p>}
            </>
          ) : (
            <p className="mt-0.5 text-amber-900">A project manager or admin can raise the limit here and continue the draft.</p>
          )}
        </div>
      )}
    </div>
  )
}

interface DebugFactSheet {
  extractedAt: string
  model: string
  facts: Array<{
    key: string; label: string; value: string; status: 'verified' | 'not_stated' | 'failed_check'
    source?: { id: string; title: string; page: number | null }; quote?: string; reason?: string; claimed?: string; appValue?: string; context?: boolean
  }>
}

/** Each fact with where it came from. Only checked facts reach the sections; the rest are [TBD] there. */
function FactSheetList({ sheet }: { sheet: DebugFactSheet }) {
  return (
    <div>
      <p className="mb-2 text-[11px] text-slate-500">
        Extracted from the evidence sources on {new Date(sheet.extractedAt).toLocaleString()}. Each quote was looked up in its source by code;
        only facts that passed are used, the rest are written as [TBD] in every section.
      </p>
      <ul className="flex flex-col gap-1.5" data-fact-sheet>
        {sheet.facts.map(f => (
          <li
            key={f.key}
            data-fact={f.key}
            data-fact-status={f.status}
            className={`rounded-md border px-2.5 py-1.5 text-[12px] ${
              f.status === 'verified' ? 'border-slate-200 bg-white' : f.status === 'not_stated' ? 'border-slate-200 bg-slate-50' : 'border-amber-200 bg-amber-50'
            }`}
          >
            <span className="font-semibold text-slate-900">{f.label}{f.context ? ' (working label, context only)' : ''}: </span>
            <span className={f.status === 'verified' ? 'text-slate-800' : 'text-slate-500'}>
              {f.status === 'verified' ? f.value : f.status === 'not_stated' ? '[TBD] not stated in the evidence' : '[TBD] failed the check'}
            </span>
            {f.source && (
              <span className="block text-[11px] text-slate-500">
                {f.source.title}{f.source.page ? `, page ${f.source.page}` : ''}{f.quote ? ` — “${f.quote}”` : ''}
              </span>
            )}
            {f.appValue && (
              <span className="block text-[11px] text-amber-800">The project record says “{f.appValue}”. The source's value is used.</span>
            )}
            {f.status === 'failed_check' && (
              <span className="block text-[11px] text-amber-800">
                {f.claimed ? `The AI gave “${f.claimed}”. ` : ''}{f.reason}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** `collapsible`: starts closed and opens from its title. */
function Section({ title, collapsible, children }: { title: string; collapsible?: boolean; children: React.ReactNode }) {
  const heading = 'font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500'
  if (collapsible) {
    return (
      <details className="rounded-lg border border-slate-200 bg-white p-4">
        <summary className={`cursor-pointer select-none ${heading}`}>{title}</summary>
        <div className="mt-2">{children}</div>
      </details>
    )
  }
  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4">
      <h3 className={`mb-2 ${heading}`}>{title}</h3>
      {children}
    </section>
  )
}

/** Who can act on a blocker's Fix page: the Admin panel is for admins, and Master Library policies, templates and
 *  checklists are changed by project managers. Anything else (the document's own sources, instructions) is the
 *  writer's to fix. */
function fixOwner(path: string): 'admin' | 'pm' | null {
  if (path === '/admin' || path.startsWith('/admin?') || path.startsWith('/admin/')) return 'admin'
  if (/^\/master-library\/(policies|templates|checklists)(\/|\?|#|$)/.test(path)) return 'pm'
  return null
}

function BlockersCard({
  issues, state, canContinue, starting, startError, onContinue, onRefresh,
}: {
  issues:      PreflightIssue[]
  state:       string | null
  /** False for a complete or paused draft: the items are shown as what would block the next run, without Continue. */
  canContinue: boolean
  starting:    boolean
  startError:  unknown
  onContinue:  () => void
  onRefresh:   () => void
}) {
  const currentUser = usePlatformStore(s => s.currentUser)
  const canFix = (owner: 'admin' | 'pm') => owner === 'admin'
    ? holdsRole(currentUser, ...ADMIN_ROLES)
    : holdsRole(currentUser, 'pm')
  const blockedMessage = startError instanceof ApiError && startError.status === 422
    ? 'Still blocked — fix the items below and press Continue again.'
    : startError
      ? errMessage(startError, 'Could not start drafting')
      : null
  return (
    <section
      className="rounded-lg border border-rose-200 bg-rose-50 p-4"
      data-ai-debug-blockers
      aria-label="Drafting blockers"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-mono text-[10px] font-semibold uppercase tracking-widest text-rose-800">
          {canContinue ? 'Drafting is blocked' : 'The next AI run would be blocked'} ({issues.length})
        </h3>
        <button
          type="button"
          onClick={onRefresh}
          className="rounded-md border border-rose-200 bg-white px-2 py-0.5 text-[10px] font-semibold text-rose-700 hover:bg-rose-50"
          data-action="refresh-blockers"
        >
          Re-check
        </button>
      </div>
      {canContinue ? (
        <p className="mb-2 text-[12px] text-rose-900">
          The drafter needs every input below before it can run. Fix each
          item in the linked tab, then press <strong>Continue drafting</strong>.
        </p>
      ) : (
        <p className="mb-2 text-[12px] text-rose-900" data-blockers-next-run>
          {state === 'paused'
            ? 'The draft is paused. Resume checks these inputs again, so fix each item below before resuming.'
            : 'The current draft is finished and its sections are kept. Fix each item below before starting another AI run.'}
        </p>
      )}
      <ul className="mb-3 flex flex-col gap-1.5">
        {/* One issue per source for the source_* codes, so the code alone doesn't tell them apart. */}
        {issues.map((it, i) => (
          <li
            key={`${it.code}-${i}`}
            className="flex items-start gap-2 rounded border border-rose-200 bg-white px-3 py-1.5 text-[12px]"
            data-blocker={it.code}
          >
            <span aria-hidden="true" className="mt-0.5 flex-none text-rose-600">●</span>
            <div className="min-w-0 flex-1">
              <p className="font-semibold text-rose-900">{ISSUE_LABELS[it.code] ?? it.code}</p>
              <p className="mt-0.5 text-rose-800">{it.message}</p>
            </div>
            {it.fixPath && (() => {
              const owner = fixOwner(it.fixPath)
              return owner && !canFix(owner) ? (
                <span className="flex-none text-[11px] font-semibold text-rose-800" data-blocker-owner={owner}>
                  {owner === 'admin' ? 'An admin can fix this' : 'A project manager can fix this'}
                </span>
              ) : (
                <Link
                  to={it.fixPath}
                  className="flex-none rounded border border-rose-300 bg-rose-100 px-2 py-0.5 text-[11px] font-semibold text-rose-800 hover:bg-rose-200"
                  data-action="fix-blocker"
                >
                  Fix →
                </Link>
              )
            })()}
          </li>
        ))}
      </ul>
      {blockedMessage && (
        <p className="mb-2 rounded border border-rose-300 bg-white px-3 py-1.5 text-[12px] text-rose-800">
          {blockedMessage}
        </p>
      )}
      {canContinue && (
      <div className="flex items-center justify-end gap-2">
        <span className="text-[11px] text-rose-700">
          {state === 'blocked' ? 'Document is marked "blocked".' : state ? `Current state: ${STATE_META[state]?.label ?? state}.` : ''}
        </span>
        <button
          type="button"
          onClick={onContinue}
          disabled={starting}
          className="rounded-md border border-rose-700 bg-rose-700 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
          data-action="continue-drafting"
        >
          {starting ? 'Starting…' : 'Continue drafting'}
        </button>
      </div>
      )}
    </section>
  )
}

// Build summary header — answers "what did this draft cost + how long
// did it take + how many Claude calls fell into each bucket" at a
// glance. Numbers come from the server-side rollup over draftSteps so
// they stay in sync with the Worker activity list below.
function BuildSummaryCard({ summary }: { summary: DebugBuildSummary }) {
  const totalTokens = summary.totalInputTokens + summary.totalOutputTokens
  const costDisplay = typeof summary.totalCostLocal === 'number' && summary.currency
    ? (summary.totalCostLocal < 0.01 && summary.totalCostUsd > 0
        ? `< 0.01 ${summary.currency}`
        : `${summary.totalCostLocal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${summary.currency}`)
    : summary.totalCostUsd < 0.01
      ? `$${summary.totalCostUsd.toFixed(4)}`
      : `$${summary.totalCostUsd.toFixed(3)}`
  const elapsedDisplay = summary.elapsedMs === null
    ? '—'
    : summary.elapsedMs < 60_000
      ? `${(summary.elapsedMs / 1000).toFixed(1)}s`
      : `${Math.floor(summary.elapsedMs / 60_000)}m ${Math.floor((summary.elapsedMs % 60_000) / 1000)}s`
  const srcTotalMB = (summary.sources?.totalBytes ?? 0) / (1024 * 1024)
  const srcTotalChars = summary.sources?.totalChars ?? 0
  // Sources read from their stored text report characters, not bytes.
  const srcSize = [
    srcTotalMB > 0 || srcTotalChars === 0 ? (srcTotalMB < 1 ? `${(srcTotalMB * 1024).toFixed(0)}KB` : `${srcTotalMB.toFixed(1)}MB`) : null,
    srcTotalChars > 0 ? `${srcTotalChars.toLocaleString()} chars` : null,
  ].filter(Boolean).join(' + ')
  return (
    <section
      className="rounded-lg border border-indigo-200 bg-indigo-50/60 p-4"
      data-ai-debug-build-summary
      aria-label="Build summary"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-mono text-[10px] font-semibold uppercase tracking-widest text-indigo-900">
          Build summary
        </h3>
        {summary.rateCardVersion && (
          <span className="font-mono text-[10px] text-indigo-700">rate card {summary.rateCardVersion}</span>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <SummaryRow label="Est. cost"   value={costDisplay}                          sub={`${summary.aiCallCount} Claude call${summary.aiCallCount === 1 ? '' : 's'}`} />
        <SummaryRow label="Tokens"      value={`${(totalTokens / 1000).toFixed(1)}K`} sub={`${summary.totalInputTokens.toLocaleString()} in · ${summary.totalOutputTokens.toLocaleString()} out`} />
        <SummaryRow label="Sources"     value={`${summary.sources?.loaded ?? 0}/${summary.sources?.attached ?? 0}`}
                    sub={summary.sources
                      ? `${srcSize} loaded${summary.sources.skipped ? ` · ${summary.sources.skipped} skipped` : ''}`
                      : 'no source data'} />
        <SummaryRow label="Sections"    value={`${summary.sectionsDrafted}`}
                    sub={`${summary.sectionsErrored} errored · ${summary.sectionsSkipped} skipped`} />
        <SummaryRow label="Elapsed"     value={elapsedDisplay}
                    sub={`${(summary.runs ?? 0) > 1 ? `${summary.runs} runs · ` : ''}${summary.draftingCalls} draft · ${summary.validationCalls} validate · ${summary.autofillCalls} TBD-fill`} />
      </div>

      {summary.sources && summary.sources.attached > 0 && (
        <details className="mt-3 border-t border-indigo-200 pt-2" data-debug-sources>
          {/* Closed at first; the skipped-source warning stays visible on the title line. */}
          <summary className="cursor-pointer select-none font-mono text-[10px] font-semibold uppercase tracking-widest text-indigo-900">
            Source documents ({summary.sources.attached})
            {summary.sources.skipped > 0 && (
              <span className="ml-2 font-sans text-[11px] font-normal normal-case tracking-normal text-amber-800">
                {summary.sources.skippedByReason.map(r => `${r.count} ${r.reason}`).join(' · ')}
              </span>
            )}
          </summary>
          <ul className="mt-1 flex flex-col divide-y divide-indigo-100 overflow-hidden rounded border border-indigo-100 bg-white">
            {summary.sources.items.map((s, i) => (
              <li key={s.sourceId ?? `src-${i}`} className="flex items-center gap-2 px-2 py-1 text-[11px]" data-source-item={s.sourceId ?? ''}>
                <span
                  className={`flex-none rounded-full px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider ${
                    s.status === 'loaded' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                  }`}
                >
                  {s.status}
                </span>
                <span className="min-w-0 flex-1 truncate font-mono text-slate-700" title={s.title ?? s.sourceId ?? 'untitled'}>
                  {s.title ?? s.sourceId ?? 'untitled'}
                </span>
                {s.category && (
                  <span className="hidden flex-none rounded border border-slate-200 bg-slate-50 px-1 text-[10px] text-slate-600 md:inline">
                    {s.category}
                  </span>
                )}
                {s.status === 'loaded' && typeof s.bytes === 'number' && (
                  <span className="flex-none font-mono text-[10px] text-slate-500">
                    {s.bytes < 1024 * 1024 ? `${(s.bytes / 1024).toFixed(0)}KB` : `${(s.bytes / (1024 * 1024)).toFixed(1)}MB`}
                  </span>
                )}
                {s.status === 'loaded' && typeof s.bytes !== 'number' && typeof s.chars === 'number' && (
                  <span className="flex-none font-mono text-[10px] text-slate-500">
                    {s.chars.toLocaleString()} chars
                  </span>
                )}
                {s.status === 'skipped' && (
                  <span className="flex-none text-[10px] text-amber-800" title={s.reason}>
                    {s.reason}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}

      {summary.perModel.length > 0 && (
        <div className="mt-3 border-t border-indigo-200 pt-2">
          <p className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-widest text-indigo-900">
            Per model
          </p>
          <ul className="flex flex-col gap-0.5">
            {summary.perModel.map(m => (
              <li key={m.model} className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-mono text-slate-700">{m.model}</span>
                <span className="font-mono text-slate-600">
                  {m.calls} call{m.calls === 1 ? '' : 's'} · {m.inputTokens.toLocaleString()}/{m.outputTokens.toLocaleString()} tok · <strong className="text-indigo-900">${m.costUsd.toFixed(m.costUsd < 0.01 ? 4 : 3)}</strong>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}

function SummaryRow({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex items-baseline gap-2 rounded border border-indigo-200 bg-white px-2.5 py-1.5">
      <p className="w-20 flex-none font-mono text-[10px] font-semibold uppercase tracking-widest text-indigo-700">{label}</p>
      <p className="flex-none text-[13px] font-semibold text-indigo-900">{value}</p>
      {sub && (
        <p className="min-w-0 flex-1 truncate text-right text-[11px] text-slate-600" title={sub}>
          {sub}
        </p>
      )}
    </div>
  )
}

function StatusCard({ data, state: liveState, sectionsBelow, validationSteps }: { data: DebugData; state: string | null; sectionsBelow: number; validationSteps: DebugDraftStep[] }) {
  const state  = liveState ?? 'not_started'
  const meta   = STATE_META[state] ?? STATE_META.not_started!
  const overall = data.document?.aiConfidenceOverall
  const lastPassNumber = data.document?.aiLastPassNumber
  const sectionsTotal  = data.sections?.length ?? 0
  return (
    <section className={`rounded-lg px-4 py-3 ${meta.chip}`}>
      <div className="flex items-center gap-2">
        <span className={`inline-block h-2 w-2 rounded-full ${meta.dot}`} />
        <p className="text-[14px] font-semibold">{meta.label}</p>
      </div>
      <p className="mt-1 text-[12px] opacity-90">
        {typeof overall === 'number' ? <>Overall confidence <strong>{overall}%</strong></> : 'No confidence score yet'}
        {typeof lastPassNumber === 'number' && <> · last pass {lastPassNumber}</>}
        {sectionsTotal > 0 && <> · {sectionsTotal} section{sectionsTotal === 1 ? '' : 's'}</>}
        {sectionsBelow > 0 && <> · <strong>{sectionsBelow}</strong> still below {CONFIDENCE_TARGET}%</>}
        {data.aiStubMode && <> · <span className="font-semibold">stub mode (no API key)</span></>}
      </p>
      {typeof overall === 'number' && validationCutOff(validationSteps) && (
        <p className="mt-1.5 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-[12px] font-semibold text-amber-900" data-ai-debug-validation-cut-off>
          Validation may be incomplete: its answer reached the length limit. Don’t rely on this score.
        </p>
      )}
    </section>
  )
}

function SetupList({ data, droppedSources, purposeRequired }: { data: DebugData; droppedSources: DebugSource[]; purposeRequired: boolean }) {
  const instructions   = data.document?.smePrompt?.trim() ?? ''
  const sourceItems    = data.sources?.items ?? []
  const exampleCount   = sourceItems.filter(s => s.role === 'example').length
  const hasRoles       = sourceItems.some(s => typeof s.role === 'string')
  const policyVersion  = data.policy?.pinnedVersionAtCreate ?? data.policy?.current?.version
  const policyPinned   = data.policy?.pinnedVersionAtCreate !== null && data.policy?.pinnedVersionAtCreate !== undefined
  const promptVersion  = data.aiPromptRecord?.version
  const promptChars    = data.aiPromptRecord?.smePromptChars
  const bpVersion      = data.bestPracticeRecord?.version
  const bpPrinciples   = data.bestPracticeRecord?.principleCount
  const templateLabel  = data.template?.label ?? data.template?.type
  const templateCount  = data.template?.sectionCount
  const totalSources   = data.sources?.totalLinked ?? data.sources?.items?.length ?? 0
  const usableSources  = data.sources?.usableByDrafter ?? 0
  const droppedCount   = data.sources?.droppedByDrafter ?? droppedSources.length
  // What the worker really read, once it has run; "usable" only says the records look fine.
  const readSources    = data.buildSummary?.sources && data.buildSummary.sources.attached > 0 ? data.buildSummary.sources : null
  return (
    <ul className="flex flex-col gap-1.5 text-[12px] text-slate-700">
      {policyVersion !== undefined && (
        <li>
          <span className="text-slate-500">Policy:</span> <strong>v{policyVersion}</strong>
          {policyPinned ? ' (pinned at document create)' : ' (current)'}
        </li>
      )}
      <li data-ai-debug-instructions>
        <span className="text-slate-500">Document's AI instructions:</span>{' '}
        {instructions
          ? <>{instructions.length.toLocaleString()} chars · <span className="italic text-slate-600">“{instructions.length > 140 ? `${instructions.slice(0, 140)}…` : instructions}”</span></>
          : <span className={purposeRequired ? 'font-semibold text-rose-700' : 'text-slate-500'}>{purposeRequired ? 'none, and this document type requires them' : 'none'}</span>}
      </li>
      {promptVersion !== undefined && (
        <li>
          <span className="text-slate-500">Policy prompt:</span> AiPromptRecord v{promptVersion}
          {typeof promptChars === 'number' && <> · {promptChars.toLocaleString()} chars</>}
        </li>
      )}
      {bpVersion !== undefined && (
        <li>
          <span className="text-slate-500">Best-practice digest:</span> v{bpVersion}
          {typeof bpPrinciples === 'number' && <> · {bpPrinciples} principle{bpPrinciples === 1 ? '' : 's'}</>}
          <span className="ml-1 text-slate-400">(author guidance only — retired as AI steering)</span>
        </li>
      )}
      {templateLabel && (
        <li>
          <span className="text-slate-500">Template:</span> {templateLabel}
          {typeof templateCount === 'number' && <> · {templateCount} section{templateCount === 1 ? '' : 's'}</>}
        </li>
      )}
      <li>
        <span className="text-slate-500">Sources:</span> {totalSources} attached
        {hasRoles && totalSources > 0 && <span data-ai-debug-source-roles> ({totalSources - exampleCount} evidence{exampleCount > 0 ? `, ${exampleCount} example${exampleCount === 1 ? '' : 's'} for style only` : ''})</span>}
        {readSources
          ? <> · <span className={readSources.loaded < readSources.attached ? 'text-amber-700' : undefined}>{readSources.loaded} of {readSources.attached} read by the drafter</span></>
          : usableSources > 0 && <> · {usableSources} usable</>}
        {droppedCount > 0 && <> · <span className="text-amber-700">{droppedCount} dropped</span></>}
      </li>
      {droppedSources.length > 0 && (
        <li className="ml-4">
          <ul className="list-disc text-[11px] text-amber-800">
            {droppedSources.map(s => (
              <li key={s.uploadId}>
                <span className="font-mono">{s.title ?? s.fileName ?? s.uploadId}</span>
                {' — '}
                {DROP_REASON_LABELS[s.dropReason ?? ''] ?? s.dropReason ?? 'unknown reason'}
              </li>
            ))}
          </ul>
        </li>
      )}
    </ul>
  )
}

function IssuesPanel(props: {
  stubMode: boolean
  droppedSources: DebugSource[]
  sectionsBelow: number
  sectionsWithFlags: number
  sectionsTotal: number
  unreadSources: ReadonlyArray<{ title: string | null; sourceId: string | null }>
  sourcesTried: number
  cutOffSections: string[]
  validationCutOff: boolean
}) {
  const issues: Array<{ severity: 'high' | 'med'; text: string }> = []
  if (props.stubMode)        issues.push({ severity: 'high', text: 'Stub mode is active — no ANTHROPIC_API_KEY set. AI drafts are placeholder text, not real model output.' })
  if (props.droppedSources.length > 0) {
    issues.push({ severity: 'high', text: `${props.droppedSources.length} source${props.droppedSources.length === 1 ? ' was' : 's were'} dropped. The AI never saw their content (see Setup for reasons).` })
  }
  if (props.unreadSources.length > 0) {
    const names = props.unreadSources.slice(0, 5).map(s => s.title ?? s.sourceId ?? 'untitled').join(', ')
    const more = props.unreadSources.length - 5
    issues.push({ severity: 'high', text: `${props.unreadSources.length} of ${props.sourcesTried} sources could not be read when the drafter ran: ${names}${more > 0 ? ` and ${more} more` : ''}.` })
  }
  if (props.validationCutOff) {
    issues.push({ severity: 'high', text: 'The validation answer reached the length limit and gave no flags, so its list was probably cut off. Don’t rely on the confidence score.' })
  }
  if (props.cutOffSections.length > 0) {
    const n = props.cutOffSections.length
    issues.push({ severity: 'med', text: `${n} section${n === 1 ? '’s answer' : 's’ answers'} reached the length limit and ${n === 1 ? 'was' : 'were'} cut off: ${props.cutOffSections.join('; ')}. The end of ${n === 1 ? 'this section is' : 'these sections are'} missing; complete or redraft ${n === 1 ? 'it' : 'them'} (marked in Worker activity).` })
  }
  if (props.sectionsBelow > 0) {
    issues.push({
      severity: props.sectionsBelow > props.sectionsTotal / 2 ? 'high' : 'med',
      text: `${props.sectionsBelow} section${props.sectionsBelow === 1 ? '' : 's'} still below the ${CONFIDENCE_TARGET}% confidence target. Run another validation pass or review flagged items manually.`,
    })
  }
  if (props.sectionsWithFlags > 0 && props.sectionsBelow === 0) {
    issues.push({ severity: 'med', text: `${props.sectionsWithFlags} section${props.sectionsWithFlags === 1 ? ' has' : 's have'} AI flags but are above target — review if the flagged concerns are false positives.` })
  }
  if (issues.length === 0) return null
  return (
    <Section title={`Issues to investigate (${issues.length})`}>
      <ul className="flex flex-col gap-1.5 text-[12px]">
        {issues.map((it, i) => (
          <li
            key={i}
            className={`rounded px-3 py-1.5 ${it.severity === 'high' ? 'border border-rose-200 bg-rose-50 text-rose-900' : 'border border-amber-200 bg-amber-50 text-amber-900'}`}
          >
            {it.text}
          </li>
        ))}
      </ul>
    </Section>
  )
}

// Per-section trace list — groups raw commit rows by sectionId so writers
// can expand a section and see every commit the drafter made for it, along
// with the source documents that were attached each time.
const elapsedLabel = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? '—' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`

// Fine-grained worker activity — one row per emitted step. Tone comes
// from the step kind (sky = in-progress, emerald = success, amber =
// warning, rose = error) so skimming the list highlights trouble.
// Rows with a details object expand to a monospace JSON pane for
// bug-report capture.
function WorkerActivityList({ steps, sections, aiDrafted, onOpenSection }: {
  steps: DebugDraftStep[]
  sections: DebugSection[]
  aiDrafted?: string[]
  onOpenSection?: (sectionId: string) => void
}) {
  // Sections left alone because they already had text: nothing is wrong, so they aren't amber.
  const kept = useMemo(() => keptSectionNotes(steps, sections, aiDrafted ?? []), [steps, sections, aiDrafted])
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const toneForKind = (kind: string): { bg: string; dot: string; fg: string } => {
    switch (kind) {
      case 'job_started':           return { bg: 'bg-slate-50',   dot: 'bg-slate-500',   fg: 'text-slate-800' }
      case 'policy_loaded':
      case 'prompt_assembled':
      case 'source_loaded':         return { bg: 'bg-sky-50',     dot: 'bg-sky-500',     fg: 'text-sky-900' }
      case 'section_start':
      case 'section_ai_call':
      case 'section_response':
      case 'section_tbds':
      case 'validation_pass_start': return { bg: 'bg-indigo-50',  dot: 'bg-indigo-500',  fg: 'text-indigo-900' }
      case 'section_committed':
      case 'job_complete':
      case 'validation_pass_end':   return { bg: 'bg-emerald-50', dot: 'bg-emerald-500', fg: 'text-emerald-900' }
      case 'section_skipped':
      case 'source_skipped':
      case 'warning':
      case 'job_paused':            return { bg: 'bg-amber-50',   dot: 'bg-amber-600',   fg: 'text-amber-900' }
      case 'section_errored':
      case 'job_cancelled':         return { bg: 'bg-rose-50',    dot: 'bg-rose-600',    fg: 'text-rose-900' }
      case 'tbd_autofill_run':      return { bg: 'bg-teal-50',    dot: 'bg-teal-500',    fg: 'text-teal-900' }
      // Post-generation validator steps (migration 104, Package 9):
      //   manifest_extracted     — informational (same tone as policy_loaded)
      //   validator_check_result — informational
      //   validator_retry        — warning tone (attempt 1 failed, retrying)
      case 'manifest_extracted':
      case 'validator_check_result': return { bg: 'bg-violet-50',  dot: 'bg-violet-500',  fg: 'text-violet-900' }
      case 'validator_retry':        return { bg: 'bg-amber-50',   dot: 'bg-amber-600',   fg: 'text-amber-900' }
      default:                      return { bg: 'bg-white',      dot: 'bg-slate-400',   fg: 'text-slate-700' }
    }
  }
  return (
    <ol className="flex flex-col divide-y divide-slate-100 rounded border border-slate-200 bg-white" data-worker-activity>
      {groupByDesignSkips(steps).map(entry => {
        if ('notDrafted' in entry) {
          const first = entry.notDrafted[0]!
          const open = expandedId === first.id
          return (
            <li key={first.id} className="flex flex-col bg-slate-50" data-step-kind="not_ai_drafted">
              <button
                type="button"
                onClick={() => setExpandedId(open ? null : first.id)}
                aria-expanded={open}
                className="flex w-full cursor-pointer items-start gap-2 px-3 py-1.5 text-left text-[12px] hover:bg-slate-100"
              >
                <span className="mt-0.5 h-2 w-2 flex-none rounded-full bg-slate-400" aria-hidden="true" />
                <span className="flex-none font-mono text-[10px] text-slate-500 w-[64px] text-right">
                  {elapsedLabel(first.elapsedMs)}
                </span>
                <span className="flex-none font-mono text-[10px] uppercase tracking-wider text-slate-500 w-[140px] truncate">
                  not AI drafted
                </span>
                <span className="min-w-0 flex-1 text-slate-600">{notDraftedSummary(entry.notDrafted, sections)}</span>
                <span
                  aria-hidden="true"
                  className="flex-none text-slate-400 transition-transform"
                  style={{ transform: open ? 'rotate(90deg)' : 'rotate(0deg)' }}
                >▸</span>
              </button>
              {open && (
                <ul className="border-t border-slate-200 bg-white py-1 pl-7 pr-3 text-[11px] text-slate-600">
                  {entry.notDrafted.map(s => <li key={s.id} className="py-0.5">{s.message}</li>)}
                </ul>
              )}
            </li>
          )
        }
        const s = entry
        const keptNote = kept.get(s.id)
        const tone = keptNote ? { bg: 'bg-slate-50', dot: 'bg-slate-400', fg: 'text-slate-600' } : toneForKind(s.kind)
        const hasDetails = s.details && Object.keys(s.details).length > 0
        const isOpen = expandedId === s.id
        const elapsed = elapsedLabel(s.elapsedMs)
        return (
          <li key={s.id} className={`flex flex-col ${tone.bg}`} data-step-kind={s.kind}>
            <button
              type="button"
              onClick={() => hasDetails && setExpandedId(isOpen ? null : s.id)}
              className={`flex w-full items-start gap-2 px-3 py-1.5 text-left text-[12px] ${hasDetails ? 'hover:bg-slate-100 cursor-pointer' : 'cursor-default'}`}
              disabled={!hasDetails}
            >
              <span className={`mt-0.5 h-2 w-2 flex-none rounded-full ${tone.dot}`} aria-hidden="true" />
              <span className="flex-none font-mono text-[10px] text-slate-500 w-[64px] text-right">
                {elapsed}
              </span>
              <span className="flex-none font-mono text-[10px] uppercase tracking-wider text-slate-500 w-[140px] truncate" title={s.kind}>
                {keptNote ? 'section kept' : s.kind.replace(/_/g, ' ')}
              </span>
              <span className={`min-w-0 flex-1 ${tone.fg}`}>
                {keptNote ?? s.message}
                {isAtLimit(s) && <span className="ml-1 font-semibold text-amber-800" data-step-at-limit>Reached the length limit, cut off{cutOffWhere(s)}.</span>}
              </span>
              {hasDetails && (
                <span
                  aria-hidden="true"
                  className="flex-none text-slate-400 transition-transform"
                  style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
                >▸</span>
              )}
            </button>
            {isOpen && hasDetails && (() => {
              const finishing = finishingReportOf(s)
              const raw = (
                <pre className="whitespace-pre-wrap break-words border-t border-slate-200 bg-slate-900 px-3 py-2 font-mono text-[10px] leading-relaxed text-slate-100">
                  {JSON.stringify(s.details, null, 2)}
                </pre>
              )
              if (!finishing) return raw
              return (
                <>
                  <FinishingDetails
                    groups={finishingGroups(finishing)}
                    sections={sections}
                    rewritten={rewrittenAfter(s, steps)}
                    onOpenSection={onOpenSection}
                  />
                  <details className="border-t border-slate-200 bg-white" data-finishing-raw>
                    <summary className="cursor-pointer px-3 py-1 text-[10px] font-mono uppercase tracking-wider text-slate-500">Raw details</summary>
                    {raw}
                  </details>
                </>
              )
            })()}
          </li>
        )
      })}
    </ol>
  )
}

// The "Finished by code" step's items to check, grouped (cross-references, references, abbreviations, fact sheet),
// each with its section: clicking one opens that section in the editor. A section the drafter wrote again after
// finishing is marked, since what finishing found there may no longer be in the text.
const SECTION_MARK = /^§\s*/
function FinishingDetails({ groups, sections, rewritten, onOpenSection }: {
  groups:    FinishingGroup[]
  sections:  DebugSection[]
  rewritten: Set<string>
  onOpenSection?: (sectionId: string) => void
}) {
  const idByNumber = new Map(sections.map(s => [s.sectionNumber.replace(SECTION_MARK, '').trim(), s.sectionId]))
  const anyStale = groups.some(g => g.items.some(i => i.sections.some(n => rewritten.has(idByNumber.get(n.replace(SECTION_MARK, '').trim()) ?? ''))))
  if (groups.length === 0) {
    return <p className="border-t border-slate-200 bg-white px-3 py-2 text-[12px] text-slate-600" data-finishing-items="none">Nothing to check.</p>
  }
  return (
    <div className="flex flex-col gap-2.5 border-t border-slate-200 bg-white px-3 py-2.5" data-finishing-items>
      {groups.map(g => (
        <section key={g.key} data-finishing-group={g.key}>
          <h5 className="mb-1 font-mono text-[10px] font-semibold uppercase tracking-wider text-amber-900">
            {g.label} · {g.items.reduce((n, i) => n + i.count, 0)}
          </h5>
          <ul className="flex flex-col gap-1">
            {g.items.map((item, i) => (
              <li key={i} className="flex items-start gap-2 text-[12px] text-slate-700" data-finishing-item>
                <span className="flex flex-none flex-wrap gap-1">
                  {item.sections.map(n => {
                    const id = idByNumber.get(n.replace(SECTION_MARK, '').trim())
                    const stale = !!id && rewritten.has(id)
                    return (
                      <button
                        key={n}
                        type="button"
                        disabled={!id || !onOpenSection}
                        onClick={() => id && onOpenSection?.(id)}
                        title={id ? `Open §${n} in the editor` : undefined}
                        data-finishing-section={n}
                        className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-700 hover:border-blue-400 hover:bg-blue-50 disabled:cursor-default disabled:text-slate-500 disabled:hover:border-slate-300 disabled:hover:bg-white"
                      >
                        §{n}{stale && <span className="ml-1 font-normal text-slate-500" data-finishing-stale>· may be out of date</span>}
                      </button>
                    )
                  })}
                </span>
                <span className="min-w-0 flex-1">
                  {item.text}
                  {item.count > 1 && <span className="ml-1 font-semibold text-slate-500">{item.count}×</span>}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ))}
      {anyStale && (
        <p className="text-[11px] italic text-slate-500">
          “May be out of date”: the drafter wrote that section again after this check, so the item may no longer be in its text.
        </p>
      )}
    </div>
  )
}

function SectionDraftTraceList({ traces }: { traces: DebugSectionTrace[] }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const grouped = useMemo(() => {
    const by = new Map<string, DebugSectionTrace[]>()
    for (const t of traces) {
      const arr = by.get(t.sectionId) ?? []
      arr.push(t)
      by.set(t.sectionId, arr)
    }
    // Sort sections by the number-aware compare used elsewhere, keep the
    // per-section list newest-first (the server already sorted DESC by
    // draftedAt so we just slot-in).
    return Array.from(by.entries())
      .map(([sectionId, items]) => ({
        sectionId,
        sectionNumber: items[0]?.sectionNumber ?? '',
        sectionTitle:  items[0]?.sectionTitle  ?? '',
        items,
      }))
      .sort((a, b) => compareSectionNumbers(a.sectionNumber, b.sectionNumber))
  }, [traces])

  return (
    <div className="flex flex-col divide-y divide-slate-100 rounded border border-slate-200 bg-white">
      {grouped.map(g => {
        const isOpen = expanded === g.sectionId
        return (
          <div key={g.sectionId} data-trace-section={g.sectionId}>
            <button
              type="button"
              onClick={() => setExpanded(isOpen ? null : g.sectionId)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] hover:bg-slate-50"
            >
              <span className="font-semibold text-slate-800">§{g.sectionNumber}</span>
              <span className="flex-1 truncate text-slate-600">{g.sectionTitle}</span>
              <span className="rounded-full bg-slate-100 px-2 text-[10px] font-bold text-slate-600">
                {g.items.length} commit{g.items.length === 1 ? '' : 's'}
              </span>
              <span
                aria-hidden="true"
                className="text-slate-400 transition-transform"
                style={{ transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }}
              >▸</span>
            </button>
            {isOpen && (
              <div className="flex flex-col gap-3 bg-slate-50 px-3 pb-3 pt-1">
                {g.items.map(t => (
                  <div key={t.id} className="rounded border border-slate-200 bg-white p-2 text-[11px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-700">{t.model}</span>
                      <span className="font-mono text-[10px] text-slate-500">{relative(t.draftedAt)}</span>
                      <span className="ml-auto font-mono text-[10px] text-slate-500">
                        prompt {t.promptCharCount.toLocaleString()} ch · output {t.outputCharCount.toLocaleString()} ch
                      </span>
                    </div>
                    <div className="mt-1.5 text-[10px] font-mono uppercase tracking-wider text-slate-500">
                      {t.sourceUsageRecorded ? `Sources in context (${t.sourceTitles.length})` : 'Sources in context'}
                    </div>
                    {!t.sourceUsageRecorded && t.sourceTitles.length > 0 ? (
                      <p className="mt-0.5 text-[11px] italic text-slate-500" data-trace-usage-unknown>
                        Not recorded for this draft: {t.sourceTitles.length} source{t.sourceTitles.length === 1 ? ' was' : 's were'} attached, but which of them this section used is unknown. Re-draft the section to see it.
                      </p>
                    ) : t.sourceTitles.length === 0 ? (
                      <p className="mt-0.5 text-[11px] italic text-slate-500">
                        {t.sourceUsageRecorded ? 'This section used none of the attached source documents.' : 'No source documents were attached to this call.'}
                      </p>
                    ) : (
                      <div className="mt-1 flex flex-wrap gap-1" data-trace-sources>
                        {t.sourceTitles.map((title, i) => (
                          <span
                            key={`${t.id}-${i}`}
                            className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] text-blue-800"
                            title={t.sourceIds[i] ?? ''}
                          >
                            {title}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/** Numeric-aware section-number compare — "2.10" > "2.9". */
/** Value of a lower-case roman numeral (front matter: i, ii … xx), or null. Upper-case letters are appendices. */
function frontMatterValue(part: string): number | null {
  if (!/^(x{0,3})(ix|iv|v?i{0,3})$/.test(part) || part === '') return null
  const v: Record<string, number> = { i: 1, v: 5, x: 10 }
  let n = 0
  for (let i = 0; i < part.length; i++) {
    const cur = v[part[i]!]!, next = v[part[i + 1] ?? ''] ?? 0
    n += cur < next ? -cur : cur
  }
  return n
}

/** Orders front matter (i, ii … by value) first, then "2.9" before "2.10", then lettered parts ("A.1", appendices),
 *  instead of treating anything not numeric as 0. A leading "§" is ignored. */
export function compareSectionNumbers(a: string, b: string): number {
  const parts = (s: string) => s.replace(/^\s*§\s*/, '').split('.').filter(p => p !== '')
  const pa = parts(a), pb = parts(b)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i], y = pb[i]
    if (x === undefined) return -1          // "2" before "2.1"
    if (y === undefined) return 1
    const rx = frontMatterValue(x), ry = frontMatterValue(y)
    if (rx !== null && ry !== null) { if (rx !== ry) return rx - ry; continue }
    if (rx !== null) return -1               // front matter before everything else
    if (ry !== null) return 1
    const nx = /^\d+$/.test(x) ? Number(x) : null
    const ny = /^\d+$/.test(y) ? Number(y) : null
    if (nx !== null && ny !== null) { if (nx !== ny) return nx - ny; continue }
    if (nx !== null) return -1               // numbered before lettered
    if (ny !== null) return 1
    const c = x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true })
    if (c !== 0) return c
  }
  return a.localeCompare(b)
}
