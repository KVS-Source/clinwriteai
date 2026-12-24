// Documents routes — Module A core.
//
// Endpoints landed in this batch (API contract §3):
//   GET    /projects/:projectId/documents          — list
//   GET    /documents/:documentId                  — get with sections
//   POST   /projects/:projectId/documents          — create
//   PATCH  /documents/:documentId/sections/:sectionId
//   GET    /documents/:documentId/versions
//   POST   /documents/:documentId/restore
//   POST   /documents/:documentId/submit-for-review
//   POST   /documents/:documentId/transition       — explicit status change
//
// Mounted twice from server.ts: once under /projects and once under /documents
// so a single plugin file owns both URL shapes without rewriting the handlers.
// Not landed yet (future Module A sessions): upload + classify (needs S3),
// ai-suggest / ai-accept (needs Anthropic connector + prompt-cache service),
// signature chain (Part 11 — compliance review).

import { createHash, randomUUID } from 'node:crypto'
import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { noteAuthoringStarted } from '../../projects/auto-status.js'
import { actorCanReadFinalDocument, FINAL_DOCUMENT_FORBIDDEN } from '../signatures/access.js'
import { z } from 'zod'
import { requireAuth, type AuthenticatedUser, hasAnyRole, onlyRolesIn } from '../../../auth/rbac.js'
import { PASSWORD_MAX_LENGTH } from '../../../auth/password.js'
import { DATE_IN_PAST, isPastDay } from '../../platform/past-date.js'
import { resolveAnthropicKey } from '../../platform/ai-gateway/resolve-anthropic-key.js'
import { hasCurrentPolicy, policyRequiredError } from '../../platform/policies/require-policy.js'
import { canSeeDocument, documentVisibilityWhere, visibleProjectIdsForUser } from '../../projects/visibility.js'
import { notifyRaciAssigned } from '../../platform/document-raci/notify-assigned.js'
import { lettersForTransition, transitionForbidden } from './transition-roles.js'
import { actorCanEditDocumentContent, actorCanViewChecklist, actorHoldsLetter, actorCanUseAiChat, actorCanViewVersions, commentsUnresolved, countUnresolvedComments, actorIsDocumentAuthor, actorIsLeadAuthor, REVERT_FORBIDDEN, actorIsOnlyInformed, INFORMED_READ_ONLY, resetRaciRound, userCanBeAssignee, AI_CHAT_FORBIDDEN, ASSIGNEE_NOT_ELIGIBLE, DOCUMENT_EDIT_FORBIDDEN, NEVER_AUTHOR_ROLES, SUBMIT_FORBIDDEN, VERSION_VIEW_FORBIDDEN } from '../../platform/document-raci/access.js'
import { findActiveTaLabel, invalidTaBody, sameTa } from '../../platform/taxonomy/validate.js'
import { addTemplateSections, resolveTemplateSections, SIGNATURE_BOUND_STATUSES } from './template-sections.js'
import { actorManagesProject } from '../../projects/project-managers.js'
import { DocumentService, SectionsBeingEditedError, hashSections } from './service.js'
import { refreshListAfterSave } from './list-of-tables-refresh.js'
import { approversSignedByDocument, lifecycleStageOf } from './lifecycle-stage.js'
import { activeWorkflowChain, authorReviewerEsignEnabled, checkSignerCredential, hasSigned, recordWorkflowSignature, signatureAuditEntry, WORKFLOW_CHAIN_TYPE } from '../signatures/workflow-chain.js'
import { extractManifest, renderForPrompt as renderMustPreserve } from './must-preserve.js'
import { sourceKind } from './source-inspect.js'
import { callWithValidation, type StepEmitter } from './ai-suggest-retry.js'
import { scoreSection } from './ai-confidence.js'
import { DocumentTypePolicyService } from '../../platform/document-type-policy/service.js'
import { resolveForDocument as resolvePolicyForDocument, renderPolicyPromptBlock, SECTION_GROUNDING_RULES } from '../../platform/document-type-policy/resolve.js'
import { resolvePolicyAssets } from '../../platform/document-type-policy/resolve-assets.js'
import { computeDraftPreflight } from './ai-draft-preflight.js'
import { readsFromStoredText } from './stored-source-text.js'
import { sectionHasContent } from './section-has-content.js'
import { numbersBuiltByCode, numbersNotDraftedByAi } from '../../platform/policy-packages/build-plan.js'
import { asCostLimit, costLimitAllowed, documentSpend, documentSpendUsd, spendFromSteps, estimateDraftCost, limitReached, localCurrency, toLocal, toUsd, type AiCostLimit } from './ai-cost.js'
import { runSourceCheck, SOURCE_ROLES, type SourceRole } from './source-check.js'
import {
  alreadyAsked,
  buildAutofillPrompt,
  checkAnswers,
  factSheetSource,
  LIMITS,
  loadAutofillSources,
  parseAutofillResponse,
  planAutofill,
  questionKey,
  sourceKeyOf,
  type TbdAutofillItem,
} from './ai-tbd-autofill.js'
import { containsAiPlaceholder, AI_PLACEHOLDER_REFUSAL } from './ai-placeholder.js'
import { checkSectionRefs, headingContextBlock, loadHeadingSubSections } from './heading-intro.js'
import { stubAllowed } from '../../platform/ai-gateway/service.js'
import { getActiveRateCard, computeCostUsdWithCard } from '../../platform/ai-gateway/rate-card.js'
import { buildComplianceSummary } from '../checklist/compliance-summary.js'
import { pdfFileName } from '../../platform/library/pdf-renderer.js'
import { contentDisposition } from './source-routes.js'
import { renderFinalDocumentPdf } from './final-pdf-renderer.js'
import { chooseModelFor } from '../../platform/config/ai-engine-settings.js'
import {
  authoringLockReason,
  crmReviewLockReason,
  canTransitionDocument,
  DOCUMENT_STATUSES,
  InvalidDocumentTransitionError,
  type DocumentStatus,
} from '../document-status.js'
import {
  dbStageToUi,
  isDbStage,
  nextStage,
  StageAdvanceError,
  STAGE_LABELS,
  type DbStage,
} from '../document-stage.js'
import {
  requireLockHeldBy,
  SECTION_LOCK_STALE_SECONDS,
} from '../section-locks/service.js'
import { sessionizeHistory } from './edit-history-sessions.js'
import { compactChange } from './word-diff.js'
import { htmlExcerpt } from './html-excerpt.js'
import { deriveBeforeHtml, enrichWithDerivedBefore } from './edit-history-before.js'
import {
  blockedBody,
  checkStageAdvanceGate,
} from '../checklist/gates.js'
import { moveToReview } from './move-to-review.js'
import { runAutocheckForDocument } from '../checklist/autocheck/runner.js'
import { buildSectionSources, citedSourceIds, filesToSend, type SectionSources } from './section-sources.js'
import { AI_ANSWER_INCOMPLETE, aiAnswerIncomplete, answerRecord, askForAnswer, manifestFor, rewriteOf, saveAnswerRecord, sectionPrompt, selectionPrompt, UnusableAnswer, type SectionAnswer } from './section-answer.js'
import { acceptOnto, cleanHtml, splitBlocks } from './section-blocks.js'
import { textCutOff } from './answer-checks.js'
import { outputLimit, tooLongToRewrite } from './rewrite-limit.js'
import { PROJECT_CLOSED, documentProjectIsClosed } from '../../projects/closed.js'
import { DocumentBriefService, regenBriefInBackground } from '../document-brief/service.js'
import { OpenFlagService } from '../document-brief/open-flags-service.js'
import { buildCarryPrompt } from '../carry-prompt/build.js'
import { carryPromptEnabledFor } from '../carry-prompt/decide.js'
import { intentToAsk, type CarrySuggestIntent } from '../carry-prompt/intent-to-ask.js'
import { parseFlagTokens, summariseFlagTokens } from '../carry-prompt/parse.js'
import { providerAccountProblem } from './provider-account-problem.js'
import { draftActivity, draftProgressWithCode } from './ai-draft-progress.js'
import { failStalledDraft } from './ai-draft-stalled.js'
import { markSignatureCells } from './gap-markers.js'
import { draftRollup, stepFacts } from './ai-draft-rollup.js'
import { findResumePoint } from './ai-draft-resume-point.js'

const createSchema = z.object({
  type: z.string().min(1),
  title: z.string().min(1),
  therapeuticArea: z.string().min(1).optional(),
  assigneeId: z.string().min(1),
  templateId: z.string().optional(),
  targetCompletionDate: z.string().datetime().optional(),
  // Source documents (uploads in this project) the document is written from.
  sourceUploadIds: z.array(z.string().min(1)).max(100).optional(),
  // Master Library documents attached to this document (migration 137). Each id is a
  // LibrarySection row (whole-document entry, type:document tag). The drafter reads both
  // sourceUploadIds and these at draft time; preflight counts them together. A Master
  // Library link stays tenant-scoped and auto-tracks the LibrarySection's current version
  // via its supersededBy chain — no shadow DocumentUpload is created.
  masterLibraryItemIds: z.array(z.string().min(1)).max(50).optional(),
  // What each source is for: evidence (this study's facts) or example (structure and wording only).
  // A source left out is evidence.
  sourceRoles: z.record(z.enum(SOURCE_ROLES)).optional(),
  // When true + sources attached, enqueue clinical.ai_initial_draft to
  // let the worker draft every section from the sources. Document still
  // creates immediately — the draft fills in asynchronously.
  aiDraft: z.boolean().optional(),
  // Author's free-text prompt to the AI drafter — language, tone,
  // structure or house-style directives. Flows into the system prompt
  // of every AI call for this doc (initial draft, validation re-drafts,
  // future per-section regenerate). Capped at 2000 chars to bound the
  // token spend per section + keep audit entries readable.
  smePrompt: z.string().max(2000).optional(),
  // AI drafting cost limit, in the install's currency (ai-cost.ts). Only taken when the policy's cost estimate is on.
  aiCostLimit: z.object({ amount: z.number().positive().max(1_000_000_000) }).optional(),
  // Batch-mode opt-in (migration 130, 2026-12-08). When true + the admin has
  // left platform_settings.aiExecution.batchAvailable=true, the validation
  // worker routes to the Anthropic Message Batches API (~50% off, up to 24h).
  // Defaults false — PM has to pick batch mode in the New Document wizard.
  useBatchValidation: z.boolean().optional(),
})

// "```html\n…\n```" → "…"
export function stripCodeFence(text: string): string {
  const m = /^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text)
  return (m ? m[1]! : text).trim()
}

const sectionUpdateSchema = z.object({
  contentHtml: z.string(),
  sectionNumber: z.string().optional(),
  sectionTitle: z.string().optional(),
  aiDrafted: z.boolean().optional(),
  aiModel: z.string().optional(),
  sourceRef: z.string().optional(),
  // When the edit originates from Accept-AI-response, the UI passes the
  // AiCallRecord id. The route stamps that record with
  // postCallDocumentVersionId so AI History can later tie prompt → version +
  // show Undo on the last non-undone one on the current version.
  aiCallRecordId: z.string().optional(),
  // The section's `lastEditedAt` (ISO, or null if never edited) as the editor loaded it. When
  // sent, the save is refused if someone saved the section since, so a stale editor can't
  // overwrite their edits. Left out by callers that don't hold a copy (live-collab server).
  baseLastEditedAt: z.string().nullable().optional(),
}).refine(
  v => !v.aiDrafted || !!v.aiModel,
  { message: 'aiModel is required when aiDrafted is true (Part 11 provenance)' },
)

// POST /:documentId/tbd-replace body. `find` is the exact placeholder text
// (including the brackets, e.g. "[TBD: protocol number]") so the server
// doesn't guess format; `replace` is the user's chosen value. Length caps
// match the section-edit protection against pathological payloads.
// `sectionId` limits the replace to one section; `occurrence` (from 0) to one match in it.
// `match: 'text'` is the editor Search tab: any text, visible text only (never inside tags), `caseSensitive`
// as the writer chose, `expected` = the total they saw. Left out, it is the TBD placeholder replace as before.
const tbdReplaceSchema = z.object({
  find:          z.string().min(1).max(500),
  replace:       z.string().max(2_000),
  sectionId:     z.string().min(1).optional(),
  occurrence:    z.number().int().min(0).optional(),
  expected:      z.number().int().min(0).optional(),
  match:         z.enum(['placeholder', 'text']).optional(),
  caseSensitive: z.boolean().optional(),
}).refine(v => v.occurrence === undefined || !!v.sectionId, { message: 'occurrence needs a sectionId' })
  .refine(v => v.match !== 'text' || v.occurrence === undefined, { message: 'occurrence is not used with match text' })

const tbdReplaceUndoSchema = z.object({
  historyIds: z.array(z.string().min(1)).min(1).max(500),
})

// Shape doc rows for the UI's packages/types `Document` interface.
// Prisma stores version + sections on currentVersion; UI flattens them
// onto the document itself with aliased section field names:
//   Prisma sectionNumber → UI Section.number
//   Prisma sectionTitle  → UI Section.title
//   Prisma ichStatus     → UI Section.status
// List-shape excludes sections (UI's list view only wants metadata); detail
// shape includes them.

// DB persists enum-ish strings in snake_case (seed converts fixture
// hyphens → underscores so the Postgres rows match the ADR 0001 enum
// convention). The TS types in @platform/types + the UI colour maps
// use hyphen-case, so unmap here before the JSON leaves the API.
// Section text recorded in a section-edit audit entry (before / after). Plain
// text, capped so one autosave can't bloat the hash-chained audit row; the
// full HTML lives in the section edit history.
const AUDIT_TEXT_MAX_CHARS = 4000
const auditText = (html: string | null | undefined) => htmlExcerpt(html, AUDIT_TEXT_MAX_CHARS)

function hyphenate(v: string | null | undefined): string {
  return (v ?? '').replace(/_/g, '-')
}

// Stage needs an extra reverse step because the seed maps post-study →
// reporting (and nothing else). Hyphenate alone would leave 'reporting'
// which isn't in the UI's DocumentStage enum → STAGE_LABELS lookup
// returns undefined → render crash.
const DB_STAGE_TO_UI: Record<string, string> = {
  reporting: 'post-study',
}
function uiStage(v: string | null | undefined): string {
  const raw = v ?? ''
  return DB_STAGE_TO_UI[raw] ?? hyphenate(raw)
}

// editors: user id → name, for the section's last editor.
function sectionShape(
  s: { id: string; sectionId: string; sectionNumber: string; sectionTitle: string; ichStatus: string; contentHtml?: string | null; lastEditedBy?: string | null; lastEditedAt?: Date | null; aiSpanCount?: number | null; humanSpanCount?: number | null },
  editors?: Map<string, string>,
) {
  return {
    // The stable section key ('s11_4', 'sae4'), NOT the row uuid: rows are
    // re-created on every version, and PATCH /sections/:sectionId matches
    // on this key. Sending the uuid made every save append a new section.
    id: s.sectionId,
    number: s.sectionNumber,
    title: s.sectionTitle,
    status: hyphenate(s.ichStatus),
    // contentHtml is lazy — detail route includes it, list route omits
    // it. UI editor pane reads this directly instead of fetching per-
    // section separately.
    contentHtml: s.contentHtml ?? '',
    // Who last saved this section, and when (set on every section save). Null for a section nobody has edited.
    lastEditedAt: s.lastEditedAt ?? null,
    lastEditedByName: s.lastEditedBy ? (editors?.get(s.lastEditedBy) ?? null) : null,
    // Provenance counts (FR-A-021): saves of this section that were AI-drafted vs. human-authored.
    aiSpanCount: s.aiSpanCount ?? 0,
    humanSpanCount: s.humanSpanCount ?? 0,
  }
}

// Protocol-metadata fields echoed back on every Document shape. Pulled
// out of the inline spread so the mapper reads cleanly and both list +
// detail paths carry the same 8 columns (small, text-only; the list
// route pays ~a few hundred bytes extra per row, well under the
// 400-doc page response budget).
const PROTOCOL_METADATA_FIELDS = [
  'studyTitle', 'protocolNumber', 'protocolVersion', 'sponsor',
  'investigationalProduct', 'studyDesign', 'targetPopulation', 'regulatoryRegion',
] as const

function protocolMetadataShape(d: Record<string, unknown>): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const k of PROTOCOL_METADATA_FIELDS) {
    const v = d[k]
    out[k] = typeof v === 'string' ? v : v === null || v === undefined ? null : null
  }
  return out
}

// A template's body and heading fonts (spec.format.fonts), as font names safe to put in CSS: letters, digits, spaces,
// dot, hyphen and underscore only. Anything else, or no name, is null.
const FONT_NAME = /^[A-Za-z0-9 ._-]{1,64}$/
export function templateFontsOf(spec: unknown): { body: string | null; heading: string | null } {
  const fonts = (spec as { format?: { fonts?: { body?: unknown; heading?: unknown } } } | null | undefined)?.format?.fonts
  const clean = (v: unknown) => (typeof v === 'string' && FONT_NAME.test(v.trim()) ? v.trim() : null)
  return { body: clean(fonts?.body), heading: clean(fonts?.heading) }
}

function documentShapeMeta(d: { version?: string; type?: string; status?: string; stage?: string } & Record<string, unknown>) {
  // Metadata-only shape for list views. version is already a column on
  // Document? No — version lives on DocumentVersion. For list view, we
  // return 'v0.0' when no current version is set. Detail route overrides.
  return {
    ...d,
    type:    hyphenate(d.type),
    status:  hyphenate(d.status),
    stage:   uiStage(d.stage),
    version: d.version ?? 'v0.0',
    // Protocol metadata appears in both list + detail so the home row's
    // protocol-number badge + the row-menu's Protocol panel can read it
    // without a second round-trip.
    ...protocolMetadataShape(d),
    sections: [] as Array<ReturnType<typeof sectionShape>>,
  }
}

function documentShapeFull(d: { type?: string; status?: string; stage?: string; currentVersion?: { versionNumber: string; sections: Array<Parameters<typeof sectionShape>[0]> } | null } & Record<string, unknown>, editors?: Map<string, string>) {
  const { currentVersion, ...rest } = d
  return {
    ...rest,
    type:    hyphenate(d.type),
    status:  hyphenate(d.status),
    stage:   uiStage(d.stage),
    version: currentVersion?.versionNumber ?? 'v0.0',
    ...protocolMetadataShape(d),
    sections: (currentVersion?.sections ?? []).map(sec => sectionShape(sec, editors)),
  }
}

// Submit-for-review body. The due date is stored. A sequential review puts the document's Reviewers (C)
// in a line, in the order of the panel's reviewer list (see review-order.ts); who reviews still comes
// from the RACI. Both are also recorded on the audit trail.
// A malformed value is dropped, never a reason to refuse the submit.
const submitBodySchema = z.object({
  dueDate:    z.string().trim().min(1).optional(),
  reviewType: z.enum(['parallel', 'sequential']).optional().catch(undefined),
  reviewers:  z.array(z.object({ userId: z.string(), raci: z.string() }).strip()).max(200).optional().catch(undefined),
  // Submitting signs the document as its Author (signatures/workflow-chain.ts): the Author's login password,
  // and their own local time / device for the record.
  password:   z.string().max(PASSWORD_MAX_LENGTH).optional().catch(undefined),
  localTime:  z.string().trim().min(1).max(100).optional().catch(undefined),
  deviceInfo: z.string().max(500).optional().catch(undefined),
}).passthrough()

// A calendar day, 'YYYY-MM-DD'. The round trip refuses days that don't exist, such as 2026-02-31.
const deadlineDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => {
  const d = new Date(`${v}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v)
}, 'Not a real date')
const targetDateSchema = z.object({ date: deadlineDate.nullable() })
const reviewDueSchema = z.object({ date: deadlineDate })

const dayOf = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null)
// A day's grace, since the person setting the date may be ahead of UTC.

const DEADLINE_LOCKED = {
  error: 'deadline_locked',
  message: "This document's dates can't be changed because it is signed or its project is closed.",
} as const
const DEADLINE_IN_PAST = { error: 'deadline_in_past', message: 'Choose today or a later date.' } as const

// Same limit as the Create wizard's field (createSchema.smePrompt). Empty clears them.
const aiInstructionsSchema = z.object({ instructions: z.string().max(2000) })

const restoreSchema = z.object({
  sections: z.array(z.object({
    sectionId: z.string(),
    fromVersionId: z.string(),
  })).min(1),
  reason: z.string().min(1),
})

const transitionSchema = z.object({
  to: z.enum(DOCUMENT_STATUSES),
  reason: z.string().max(500).optional(),
})

export const documentsProjectScopedRoutes: FastifyPluginAsync = async (app) => {
  const svc = new DocumentService(app.prisma)
  const policySvc = new DocumentTypePolicyService(app.prisma)

  // List all documents under a project.
  // Returns metadata-only shape — section bodies are too heavy for a list.
  // UI's Document interface expects `sections: []` + `version: string`;
  // documentShapeMeta fills both with defaults the UI can live with.
  app.get('/:projectId/documents', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    // Project visibility — users who can't see the project can't list its
    // documents. Return 404 (not 403) so non-visible project ids don't leak.
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(projectId)) {
      return reply.code(404).send({ error: 'project_not_found' })
    }

    // Contributors and guests only see the documents they work on.
    const docScope = await documentVisibilityWhere(app.prisma, request.user!)
    const rows = await app.prisma.document.findMany({
      where: { projectId, deletedAt: null, ...(docScope ?? {}) },
      orderBy: { updatedAt: 'desc' },
      include: { currentVersion: { select: { versionNumber: true } } },
    })

    // Batch-fetch assignee display info so the UI's "Assigned To" column
    // resolves for every caller — not just admins who can hit /admin/users.
    // Without this a contributor viewing the project list sees "— —" in
    // every row because the user-id → name map is empty.
    const assigneeIds = Array.from(new Set(rows.map(r => r.assigneeId).filter((v): v is string => !!v)))
    const assignees = assigneeIds.length
      ? await app.prisma.user.findMany({
          where: { id: { in: assigneeIds } },
          select: { id: true, name: true, initials: true },
        })
      : []
    const assigneeById = new Map(assignees.map(u => [u.id, u]))

    // The assignee's and the caller's RACI letters on each document (active, whole-document rows), for the "Assigned To" column.
    const raciRows = rows.length
      ? await app.prisma.documentRaci.findMany({
          where: { documentId: { in: rows.map(r => r.id) }, removedAt: null, sectionId: null },
          select: { documentId: true, userId: true, letter: true },
        })
      : []
    const RACI_ORDER = 'RACIQ'
    const lettersFor = (documentId: string, userId: string | null) =>
      userId
        ? Array.from(new Set(raciRows.filter(x => x.documentId === documentId && x.userId === userId).map(x => x.letter)))
            .sort((x, y) => RACI_ORDER.indexOf(x) - RACI_ORDER.indexOf(y))
        : []

    // Documents with a scheduled or running CRM meeting the caller is invited to: an Approver gets that
    // document's CRM while the meeting is open.
    const invited = rows.length
      ? await app.prisma.crmAttendee.findMany({
          where:  { userId: request.user!.id, meeting: { documentId: { in: rows.map(r => r.id) }, status: { in: ['scheduled', 'in_progress'] } } },
          select: { meeting: { select: { documentId: true } } },
        })
      : []
    const invitedDocIds = new Set(invited.map(i => i.meeting.documentId))

    // Lifecycle stage: only a document awaiting signature needs to know how many Approvers have signed.
    const approversSigned = await approversSignedByDocument(app.prisma, rows.filter(r => r.status === 'pending_signature').map(r => r.id))

    return rows.map(r => {
      const a = r.assigneeId ? assigneeById.get(r.assigneeId) : null
      return documentShapeMeta({
        ...r,
        lifecycleStage: lifecycleStageOf(r.status, approversSigned.get(r.id) ?? 0),
        version: r.currentVersion?.versionNumber,
        assigneeName: a?.name ?? null,
        assigneeInitials: a?.initials ?? null,
        assigneeRaci: lettersFor(r.id, r.assigneeId),
        // The caller's own letters on this document — contributors see their role per document.
        myRaci: lettersFor(r.id, request.user!.id),
        myCrmInvite: invitedDocIds.has(r.id),
      })
    })
  })

  // The New Document wizard's source check (source-check.ts): can the chosen files be drafted from, and what will
  // be missing. Read-only for the caller; inspects (and remembers) files uploaded before the upload-time checks.
  const sourceCheckSchema = z.object({
    type: z.string().min(1),
    sources: z.array(z.object({ uploadId: z.string().min(1), role: z.enum(SOURCE_ROLES) })).max(100),
  })
  app.post('/:projectId/documents/source-check', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = sourceCheckSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(projectId)) return reply.code(404).send({ error: 'project_not_found' })
    return runSourceCheck(app, { projectId, docType: parsed.data.type, sources: parsed.data.sources })
  })

  // The AI drafting cost estimate shown at New Document with the limit field, when the document type's policy allows
  // a cost limit (ai-cost.ts).
  // Rough by nature: a range, from the sources' size, the sections the AI drafts and the rate card.
  const costEstimateSchema = z.object({
    type: z.string().min(1),
    sources: z.array(z.object({ uploadId: z.string().min(1), role: z.enum(SOURCE_ROLES) })).max(100),
  })
  app.post('/:projectId/documents/cost-estimate', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = costEstimateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(projectId)) return reply.code(404).send({ error: 'project_not_found' })
    const docType = parsed.data.type.replace(/-/g, '_')
    const policy = await app.prisma.documentTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
      select: { costLimitEnabled: true, buildPlan: true, templateId: true },
    })
    if (!costLimitAllowed(policy)) return { enabled: false }

    // Readable sources only (the check also records each file's size the first time).
    await runSourceCheck(app, { projectId, docType: parsed.data.type, sources: parsed.data.sources })
    const uploads = parsed.data.sources.length
      ? await app.prisma.documentUpload.findMany({ where: { id: { in: parsed.data.sources.map(s => s.uploadId) }, projectId }, select: { classification: true } })
      : []
    let chars = 0, pages = 0, scanned = 0
    for (const u of uploads) {
      const i = ((u.classification ?? {}) as { inspection?: { usable?: boolean; chars?: number; pages?: number | null; scannedPages?: number | null } }).inspection
      if (!i?.usable) continue
      chars += i.chars ?? 0
      pages += i.pages ?? 0
      scanned += i.scannedPages ?? 0
    }
    const template = (policy?.templateId ? await app.prisma.documentTemplate.findUnique({ where: { id: policy.templateId }, select: { sections: true } }) : null)
      ?? await app.prisma.documentTemplate.findFirst({ where: { type: { in: [parsed.data.type, docType] }, isCurrent: true, retiredAt: null }, select: { sections: true } })
    const numbers = (Array.isArray(template?.sections) ? template!.sections as Array<{ number?: string }> : []).map(s => String(s.number ?? '')).filter(Boolean)
    const sections = numbers.length - numbersNotDraftedByAi(policy?.buildPlan, numbers).size
    const plan = (policy?.buildPlan ?? {}) as { factSheet?: unknown; sourcePages?: { budgetChars?: number } }
    const model = await chooseModelFor(app.prisma, request.user?.tenantId)
    const card = await getActiveRateCard(app.prisma)
    const rate = card.rates.find(r => r.model === model) ?? card.rates.find(r => r.model === 'unknown')
    if (!rate || sections <= 0) return { enabled: true, available: false }
    const estimate = estimateDraftCost({
      sections, sourceChars: chars, sourcePages: pages, scannedPages: scanned,
      pagesBudgetChars: plan.sourcePages ? (plan.sourcePages.budgetChars ?? 80_000) : null,
      factSheet: !!plan.factSheet, rate,
    })
    const cur = await localCurrency(app.prisma)
    return {
      enabled: true,
      available: true,
      currency: cur.currency,
      rateMissing: cur.rateMissing,
      low: toLocal(estimate.lowUsd, cur),
      high: toLocal(estimate.highUsd, cur),
      lowUsd: estimate.lowUsd,
      highUsd: estimate.highUsd,
      minutesLow: estimate.minutesLow,
      minutesHigh: estimate.minutesHigh,
      model,
      rateCardVersion: card.version,
      basis: estimate.basis,
    }
  })

  // Create a new document for a project. PM-only (also covers Duplicate,
  // which goes through the same wizard + route), and only in a project the
  // PM can see — same gate shape as POST /projects.
  app.post('/:projectId/documents', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (parsed.data.targetCompletionDate && isPastDay(parsed.data.targetCompletionDate)) return reply.code(422).send(DATE_IN_PAST)

    // Policy required gate (2026-12-07) — a doc type without an authored policy
    // can no longer be created. Enforced at the API edge so UI bugs or direct
    // curl calls can't bypass. The wizard disables the dropdown option too.
    if (!(await hasCurrentPolicy(app.prisma, 'A', parsed.data.type))) {
      const err = policyRequiredError('A', parsed.data.type)
      return reply.code(err.statusCode).send(err.body)
    }

    // Hard-block "Draft with AI" when the platform has no AI configured:
    // without this guard the worker enqueue succeeds, the document stamps
    // aiDraftState='not_configured', and the author only finds out when
    // they open an empty document. Refuse at request time instead so the
    // wizard can show a direct "Set up AI" link. Blank-document creation
    // (aiDraft=false) stays allowed — hand-authoring doesn't need AI.
    if (parsed.data.aiDraft) {
      const modelForCheck = await chooseModelFor(app.prisma, request.user?.tenantId)
      if (!app.aiGateway.isConfigured(modelForCheck)) {
        return reply.code(422).send({
          error:     'ai_not_configured',
          message:   'AI is not set up on this platform. Uncheck "Draft with AI" to create a blank document, or ask an admin to configure the AI engine.',
          setupPath: '/admin',
        })
      }
    }

    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })
    if (project.status === 'closed') return reply.code(423).send(PROJECT_CLOSED)
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(projectId)) return reply.code(404).send({ error: 'project_not_found' })
    if (!(await userCanBeAssignee(app.prisma, parsed.data.assigneeId))) return reply.code(422).send(ASSIGNEE_NOT_ELIGIBLE)

    // The project's therapeuticArea is copied in and immutable per FR-A-002.
    // Inheriting it is always allowed; anything else must be an active TA.
    const requestedTa = parsed.data.therapeuticArea
    let therapeuticArea = project.therapeuticArea
    if (requestedTa && !sameTa(requestedTa, project.therapeuticArea)) {
      const canonical = await findActiveTaLabel(app.prisma, requestedTa)
      if (!canonical) return reply.code(400).send(invalidTaBody(requestedTa))
      therapeuticArea = canonical
    }

    // Sources must be this project's own, saved to the library and usable.
    const sourceUploadIds = [...new Set(parsed.data.sourceUploadIds ?? [])]
    if (sourceUploadIds.length) {
      const found = await app.prisma.documentUpload.findMany({ where: { id: { in: sourceUploadIds }, projectId } })
      const byId = new Map(found.map(u => [u.id, u]))
      const bad = sourceUploadIds.find(id => {
        const u = byId.get(id)
        return !u || u.status !== 'confirmed' || u.virusScanStatus === 'failed'
      })
      if (bad) {
        return reply.code(422).send({ error: 'source_unusable', uploadId: bad, message: 'A selected source document is not in this project, not saved to the library, or failed the virus scan.' })
      }
    }
    // Master Library picks: each id must be a whole-document LibrarySection the tenant can see,
    // currently live (not retired), and carrying a doctype the drafter accepts (project-side TA
    // is advisory — matched by the wizard's filter, not re-enforced here so a PM retains the
    // option to pull a cross-TA reference in edge cases). supersededBy resolution happens at
    // draft time so picks stay pinned to the LibrarySection row the PM selected.
    const masterLibraryItemIds = [...new Set(parsed.data.masterLibraryItemIds ?? [])]
    if (masterLibraryItemIds.length) {
      const libRows = await app.prisma.librarySection.findMany({
        where: {
          id: { in: masterLibraryItemIds },
          retiredAt: null,
          tags: { has: 'type:document' },
          OR: [{ tenantId: null }, ...(request.user!.tenantId ? [{ tenantId: request.user!.tenantId }] : [])],
        },
        select: { id: true },
      })
      const foundSet = new Set(libRows.map(r => r.id))
      const badMaster = masterLibraryItemIds.find(id => !foundSet.has(id))
      if (badMaster) {
        return reply.code(422).send({ error: 'master_library_item_unavailable', librarySectionId: badMaster, message: 'A selected Master Library document is not accessible to this tenant, or has been retired.' })
      }
    }
    const roleOf = (uploadId: string): SourceRole => parsed.data.sourceRoles?.[uploadId] ?? 'evidence'
    // An AI draft starts only from sources it can use (the same check the wizard shows).
    if (parsed.data.aiDraft && sourceUploadIds.length) {
      const check = await runSourceCheck(app, {
        projectId, docType: parsed.data.type, sources: sourceUploadIds.map(uploadId => ({ uploadId, role: roleOf(uploadId) })),
      })
      if (!check.ok) {
        return reply.code(422).send({
          error: 'source_check_failed',
          message: check.issues.filter(i => i.severity === 'block').map(i => i.message).join(' '),
          issues: check.issues,
        })
      }
    }

    // Resolve starter sections. Prefer the DB-backed DocumentTemplate row
    // (platform-managed, admin-editable per M2 of the New Document rework);
    // fall back to the hardcoded templateSections() for deployments
    // predating the migration-53 seed. Section-level usOnly filtering stays
    // in templateSections() for the DB path so §16.4 only appears on US
    // submissions regardless of where the skeleton came from.
    const sections = await resolveTemplateSections(app.prisma, parsed.data.type, project.submissionCountries, (err) => {
      app.log.warn({ err, type: parsed.data.type }, 'document template lookup failed — using built-in sections (run `npm --workspace=apps/api run db:migrate`)')
    })

    // DocumentTypePolicy lookup — one row per doc type carrying the SME
    // prompt, best-practice digest, section rules, and the preferred
    // templateId / checklistTemplateId. Resolution order for the template
    // (2026-11-10 auto-match):
    //   1. caller's explicit templateId
    //   2. policy's explicit pin (admin overrode)
    //   3. auto-matched template whose `type == policy.docType` (no pin
    //      needed — admins maintain templates in their own tab and the
    //      wizard picks up the current one automatically)
    //   4. undefined (no template seeded)
    // Policy version is pinned on the Document so later bumps don't
    // rewrite which rules this document was authored under.
    const policyDocType = parsed.data.type.replace(/-/g, '_')
    const policy = await policySvc.getCurrent(policyDocType)
    const resolved = policy
      ? await resolvePolicyAssets(app.prisma, policy)
      : null
    //   5. the current template of the document's own type, when there is no policy for the type (the protocol has
    //      none): the document still records which template it came from, and gets that template's plain-language
    //      rules for every section.
    const effectiveTemplateId =
      parsed.data.templateId
      ?? policy?.templateId
      ?? resolved?.template.auto?.id
      ?? (await app.prisma.documentTemplate.findFirst({
        where:  { type: parsed.data.type, isCurrent: true, retiredAt: null },
        select: { id: true },
      }).catch(() => null))?.id
      ?? undefined

    // Phase-1 pointer refactor (migration 73): pin the latest-approved
    // AiPromptRecord for this docType at creation so AI assembly reads a
    // stable row even after admins approve newer prompt versions. Null
    // when no approved row exists yet — the resolver falls back to the
    // policy row's body in that case.
    const promptPin = await app.prisma.aiPromptRecord.findFirst({
      where:   { docType: policyDocType, status: 'approved' },
      orderBy: { version: 'desc' },
      select:  { id: true, version: true },
    })

    const { document, version } = await svc.create({
      projectId,
      type: parsed.data.type,
      title: parsed.data.title,
      therapeuticArea,
      sections,
      assigneeId: parsed.data.assigneeId,
      createdBy: request.user!.id,
      templateId: effectiveTemplateId,
      targetCompletionDate: parsed.data.targetCompletionDate ? new Date(parsed.data.targetCompletionDate) : undefined,
      smePrompt: parsed.data.smePrompt?.trim() || undefined,
      policyVersionAtCreate: policy?.version,
      aiPromptRecordId:       promptPin?.id      ?? undefined,
      aiPromptVersionAtCreate: promptPin?.version ?? undefined,
    })

    // Persist the PM's per-document batch-mode choice (migration 130, 2026-12-08).
    // The validation worker reads this + platform_settings.aiExecution.batchAvailable
    // to decide between the sync and the batch validation queue.
    if (parsed.data.useBatchValidation) {
      await app.prisma.document.update({
        where: { id: document.id },
        data:  { useBatchValidation: true },
      }).catch((err: unknown) => {
        app.log.warn({ err, documentId: document.id }, 'useBatchValidation flag save failed — defaulting to sync queue')
      })
    }

    // The AI cost limit the PM set, kept in USD (what the provider bills) with the amount as entered.
    let aiCostLimit: AiCostLimit | null = null
    if (parsed.data.aiCostLimit && costLimitAllowed(policy)) {
      const cur = await localCurrency(app.prisma)
      aiCostLimit = {
        usd: toUsd(parsed.data.aiCostLimit.amount, cur), amount: parsed.data.aiCostLimit.amount,
        currency: cur.currency, usdRate: cur.usdRate, setBy: request.user!.id, setAt: new Date().toISOString(),
      }
      await app.prisma.document.update({ where: { id: document.id }, data: { aiCostLimit: aiCostLimit as unknown as object } })
    }

    if (sourceUploadIds.length) {
      await app.prisma.documentSource.createMany({
        data: sourceUploadIds.map(uploadId => ({ documentId: document.id, uploadId, linkedBy: request.user!.id, role: roleOf(uploadId) })),
        skipDuplicates: true,
      })
    }
    if (masterLibraryItemIds.length) {
      await app.prisma.documentMasterSource.createMany({
        data: masterLibraryItemIds.map(librarySectionId => ({
          documentId:       document.id,
          librarySectionId,
          linkedBy:         request.user!.id,
          // Master Library picks are always evidence — they're approved docs the drafter grounds on.
          // sourceRoles isn't keyed by LibrarySection id, so there's no per-master override today.
          role:             'evidence' as const,
        })),
        skipDuplicates: true,
      })
    }

    // Auto-seed the assignee as the Responsible (R) RACI row. Without
    // this the newly-created doc has no owner in the unified RBAC table,
    // so the RACI editor opens blank and the stage transition engine
    // treats the doc as "no R" — blocking submit. The explicit RACI
    // picker still works to add co-Rs or replace this one.
    //
    // Idempotent: ProjectMember-style uniqueness isn't enforced on
    // DocumentRaci but duplicates would show as two R chips. If a
    // caller already pre-created the R (rare — only the creation flow
    // hits this route today), skip the insert.
    if (parsed.data.assigneeId) {
      const existing = await app.prisma.documentRaci.findFirst({
        where: { documentId: document.id, userId: parsed.data.assigneeId, letter: 'R', removedAt: null },
        select: { id: true },
      })
      if (!existing) {
        await app.prisma.documentRaci.create({
          data: {
            documentId:        document.id,
            userId:            parsed.data.assigneeId,
            letter:            'R',
            signatureRequired: false,
            assignedBy:        request.user!.id,
          },
        })
        // A PM creating the document for someone else: tell that person they are its Author.
        await notifyRaciAssigned(app, {
          recipientId: parsed.data.assigneeId, actorId: request.user!.id, documentId: document.id, letter: 'R',
          newDocument: true, doc: { title: document.title, projectId, status: document.status },
        })
      }
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_created',
      entityType: 'document',
      entityId: document.id,
      details: {
        projectId,
        type:                 document.type,
        title:                document.title,
        initialVersion:       version.versionNumber,
        sourceUploadIds,
        exampleSourceIds:     sourceUploadIds.filter(id => roleOf(id) === 'example'),
        ...(aiCostLimit ? { aiCostLimit: { amount: aiCostLimit.amount, currency: aiCostLimit.currency, usd: aiCostLimit.usd } } : {}),
        policyVersion:        policy?.version         ?? null,
        policyTemplateApplied: !parsed.data.templateId && !!policy?.templateId,
      },
      ipAddress: request.ip ?? null,
    })

    // M3 of the New Document rework — fire-and-forget: if the caller
    // opted into AI drafting, run the preflight gate before enqueueing.
    // Preflight checks every input the worker needs (AI key, policy,
    // checklist, usable sources). When any blocker is present we flip
    // aiDraftState → 'blocked' so the editor opens the AI Debug panel
    // on arrival and the writer can fix + hit Continue. The document
    // itself is always created — preflight only gates the drafting job.
    if (parsed.data.aiDraft) {
      const preflight = await computeDraftPreflight(app.prisma, document.id)
      if (!preflight.ok) {
        await app.prisma.document.update({
          where: { id: document.id },
          data:  { aiDraftState: 'blocked' },
        }).catch(() => undefined)
        // Audit breadcrumb so the AI Debug timeline shows WHY the doc
        // started blocked instead of silently entering the state.
        await app.audit.append({
          timestamp:  new Date().toISOString(),
          actorId:    request.user!.id,
          action:     'ai_initial_draft_blocked',
          entityType: 'document',
          entityId:   document.id,
          details:    {
            source: 'create',
            issueCodes: preflight.issues.map(i => i.code),
            issues:     preflight.issues,
          },
          ipAddress:  request.ip ?? null,
        }).catch(() => undefined)
      } else {
        // Mark the document as 'pending' BEFORE the enqueue so the SPA's
        // first poll of /ai-draft-status returns something meaningful even
        // if BullMQ hasn't picked the job up yet.
        await app.prisma.document.update({
          where: { id: document.id },
          data:  { aiDraftState: 'pending' },
        }).catch(() => undefined)
        try {
          await app.queue.enqueue('clinical.ai_initial_draft', {
            documentId:      document.id,
            versionId:       version.id,
            projectId,
            type:            parsed.data.type,
            sourceUploadIds,
            masterLibraryItemIds,
            assigneeId:      parsed.data.assigneeId,
            actorId:         request.user!.id,
          }, { jobId: `ai-initial-draft-${document.id}` })
        } catch (err) {
          app.log.warn({ err, documentId: document.id }, 'ai_initial_draft enqueue failed — document created without AI draft')
          await app.prisma.document.update({
            where: { id: document.id },
            data:  { aiDraftState: 'failed' },
          }).catch(() => undefined)
        }
      }
    }

    // Fire-and-forget: generate the Document Brief so the first AI
    // section rewrite doesn't pay a lazy-regen latency cost. Failures
    // are non-fatal — the brief route lazy-regens on first GET if
    // this missed. See document-brief/service.ts.
    regenBriefInBackground(app.prisma, document.id, app.log)

    return reply.code(201).send(documentShapeMeta({ ...document, version: version.versionNumber }))
  })
}

export const documentsRoutes: FastifyPluginAsync = async (app) => {
  const svc = new DocumentService(app.prisma)

  // 409 body when the document is locked for authoring (in review, awaiting
  // signature, signed, or its project is closed) — null when content may change
  // or the document doesn't exist (the route's own lookup 404s). Guards every
  // route that writes section content.
  async function authoringLock(documentId: string) {
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { status: true, projectId: true } })
    if (!doc) return null
    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true } })
    return authoringLockReason(doc.status, project?.status) ?? crmReviewLockReason(app.prisma, documentId, doc.status)
  }

  // "Section 8.3 is being edited by Alex" — for a replace or undo that would be overwritten.
  async function beingEditedMessage(err: SectionsBeingEditedError) {
    const users = await app.prisma.user.findMany({ where: { id: { in: err.sections.map(s => s.userId) } }, select: { id: true, name: true } })
    const names = new Map(users.map(u => [u.id, u.name]))
    return err.sections.map(s => `Section ${s.sectionNumber} is being edited by ${names.get(s.userId) ?? 'another user'}`).join('; ')
  }

  // Changing a section — by hand or through AI (suggest, accept, undo, revert) —
  // follows one rule, the same as a section save: the actor's editing rights
  // (an active R row on the document, or its assignee), the document's status
  // lock, and nobody else holding the section's live lock. Returns the refusal
  // to send, or null when the change may go ahead.
  async function sectionEditRefusal(user: AuthenticatedUser, documentId: string, sectionKey: string | null) {
    if (!(await actorCanEditDocumentContent(app.prisma, user, documentId))) {
      return { code: 403, body: DOCUMENT_EDIT_FORBIDDEN as unknown }
    }
    const locked = await authoringLock(documentId)
    if (locked) return { code: 409, body: locked as unknown }
    if (sectionKey) {
      const holder = await requireLockHeldBy(app.prisma, { documentId, sectionId: sectionKey, userId: user.id })
      if (holder) return { code: 423, body: { error: 'locked', holder, staleSeconds: SECTION_LOCK_STALE_SECONDS } as unknown }
    }
    return null
  }

  // The full document (sections and their content), audited as a PHI read.
  // Shared by GET /:documentId and GET /:documentId/final, which differ only in
  // who may read. `view` tells the two apart in the audit trail.
  async function sendFullDocument(request: FastifyRequest, doc: NonNullable<Awaited<ReturnType<DocumentService['getWithSections']>>>, view: 'document' | 'final_document') {
    // HIPAA minimum-necessary logging: tag every full-body document read
    // as PHI access. The list route (/projects/:id/documents) is NOT tagged
    // because it returns metadata only — no section content. Audit volume
    // trade-off: a user opening 50 docs/day generates 50 phi_document_accessed
    // events; retention policy (indefinite for audit_events) catches these.
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'phi_document_accessed',
      entityType: 'document',
      entityId: doc.id,
      details: {
        module: 'A',
        view,
        documentType: doc.type,
        sectionCount: doc.currentVersion?.sections.length ?? 0,
      },
      ipAddress: request.ip ?? null,
    })

    // Names of the people who last edited each section, in one query.
    const editorIds = Array.from(new Set((doc.currentVersion?.sections ?? []).map(sec => sec.lastEditedBy).filter((v): v is string => !!v)))
    const editorUsers = editorIds.length ? await app.prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, name: true } }) : []
    const approversSigned = await approversSignedByDocument(app.prisma, doc.status === 'pending_signature' ? [doc.id] : [])
    return {
      ...documentShapeFull(doc, new Map(editorUsers.map(u => [u.id, u.name]))),
      lifecycleStage: lifecycleStageOf(doc.status, approversSigned.get(doc.id) ?? 0),
    }
  }

  // The fonts the document's template sets (spec.format.fonts: body text and headings), for the Editor, Reviewer View
  // and Final Document to show the text in. The document's own template (templateId); an older document without one
  // uses the current template of its type. null where the template names none (the screens keep their usual font).
  // Read live, not snapshotted: changing the template's font changes it on every document made from it.
  app.get('/:documentId/template-format', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { type: true, templateId: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const template = (doc.templateId
      ? await app.prisma.documentTemplate.findUnique({ where: { id: doc.templateId }, select: { spec: true } })
      : null)
      ?? await app.prisma.documentTemplate.findFirst({ where: { type: doc.type, isCurrent: true, retiredAt: null }, select: { spec: true } })
    return { fonts: templateFontsOf(template?.spec) }
  })

  app.get('/:documentId', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await svc.getWithSections(documentId)
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    // 404, not 403, so documents outside the caller's work don't leak.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    return sendFullDocument(request, doc, 'document')
  })

  // GET /:documentId/sections/:sectionId/context — the rule-set AI will
  // see on this section's next draft or rewrite. Surfaces, in one shape:
  //   - the DocumentTypePolicy row that applies (pinned-at-create first,
  //     else current) with version + SME prompt + separated
  //     whole-doc / section-digest / section-rules principle lists
  //   - the author's smePrompt from the Document
  //   - the rendered system-prompt block exactly as the worker + the
  //     /ai-suggest route will inject it (character-identical, so an
  //     author sees what AI sees — no interpretation layer)
  // Access: anyone who can see the document. No PHI tagged — this route
  // returns no section body, just policy metadata + the author's prompt.
  app.get('/:documentId/sections/:sectionId/context', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: {
        id: true, type: true, templateId: true, smePrompt: true, policyVersionAtCreate: true,
        aiPromptRecordId: true, deletedAt: true,
        currentVersion: {
          select: {
            sections: {
              where:  { OR: [{ sectionId }, { id: sectionId }] },
              select: {
                sectionId: true, sectionNumber: true, sectionTitle: true,
                templateFormatRules: true,
              },
            },
          },
        },
      },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const section = doc.currentVersion?.sections[0]
    if (!section) return reply.code(404).send({ error: 'section_not_found' })

    const policy = await resolvePolicyForDocument(app.prisma, {
      docType:               doc.type,
      policyVersionAtCreate: doc.policyVersionAtCreate ?? null,
      aiPromptRecordId:      doc.aiPromptRecordId ?? null,
    }).catch((err) => {
      app.log.warn({ err, documentId }, 'section-context: policy resolve failed — returning no-policy shape')
      return null
    })

    // Section template formatRules — prefer the snapshot pinned on the
    // section at create time (migration 94). Fall back to reading the
    // live template's matching section for documents created before
    // the snapshot column was populated. Wrapped in try/catch so
    // test mocks without documentTemplate still pass.
    let sectionTemplateFormatRules: string | null = section.templateFormatRules ?? null
    if (!sectionTemplateFormatRules && doc.templateId) {
      try {
        const tpl = await app.prisma.documentTemplate.findUnique({
          where:  { id: doc.templateId },
          select: { sections: true },
        })
        if (tpl?.sections && Array.isArray(tpl.sections)) {
          const match = (tpl.sections as Array<Record<string, unknown>>).find(
            s => typeof s.id === 'string' && s.id === section.sectionId,
          )
          if (match && typeof match.formatRules === 'string' && match.formatRules.trim().length > 0) {
            sectionTemplateFormatRules = match.formatRules.trim()
          }
        }
      } catch { /* template missing or test mock — fine */ }
    }

    const renderedPromptBlock = renderPolicyPromptBlock(policy, section.sectionId, sectionTemplateFormatRules)

    const wholeDocPrinciples = policy
      ? policy.bestPracticeDigest.principles
          .filter(p => p.scope === 'whole-doc')
          .map(p => ({ severity: p.severity, text: p.text }))
      : []
    const sectionPrinciples = policy
      ? policy.bestPracticeDigest.principles
          .filter(p => p.scope === `section:${section.sectionId}`)
          .map(p => ({ severity: p.severity, text: p.text }))
      : []
    const sectionRules = policy
      ? (policy.sectionRules[section.sectionId] ?? []).map(r => ({ severity: r.severity, text: r.text }))
      : []

    return {
      document: {
        id:            doc.id,
        type:          doc.type,
        policyVersion: doc.policyVersionAtCreate ?? null,
      },
      section: {
        sectionId:     section.sectionId,
        sectionNumber: section.sectionNumber,
        sectionTitle:  section.sectionTitle,
      },
      policy: policy
        ? {
            id:                  policy.id,
            version:             policy.version,
            isPinned:            doc.policyVersionAtCreate === policy.version,
            smePrompt:           policy.smePrompt,
            wholeDocPrinciples,
            sectionPrinciples,
            sectionRules,
          }
        : null,
      smePrompt:           doc.smePrompt ?? null,
      renderedPromptBlock,
    }
  })

  // The Final Document screen's read. Same content as GET /:documentId, but only
  // for those who may read the Final Document: any RACI letter on the document,
  // its assignee, a PM who can see the project, or an auditor — never an admin or
  // a guest, and not QC (Q) on its own. The screen is hidden in the UI for the
  // same people (useSignatureAccess.canViewFinal); this makes the API agree.
  app.get('/:documentId/final', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await svc.getWithSections(documentId)
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanReadFinalDocument(app.prisma, request.user!, doc))) return reply.code(403).send(FINAL_DOCUMENT_FORBIDDEN)
    return sendFullDocument(request, doc, 'final_document')
  })

  // The Final Document as a server-made PDF, for the same people who may read it. A signed copy
  // needs a completed signature chain and content that still matches the hash every signer
  // signed; otherwise it's refused, never printed as signed. Anything not signed is a watermarked
  // draft. Each file gets an export id, printed on every page, and its own SHA-256 goes on the audit trail.
  app.get('/:documentId/final/pdf', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await svc.getWithSections(documentId)
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    const actor = request.user!
    if (!(await actorCanReadFinalDocument(app.prisma, actor, doc))) return reply.code(403).send(FINAL_DOCUMENT_FORBIDDEN)

    const signed = doc.status === 'signed'
    const sections = doc.currentVersion?.sections ?? []
    const chain = signed
      ? await app.prisma.signatureChain.findFirst({
          where: { documentId, status: 'complete' },
          orderBy: { completedAt: 'desc' },
          include: { records: { where: { status: 'signed' }, orderBy: { step: 'asc' } } },
        })
      : null
    const signatures = chain?.records ?? []
    if (signed && signatures.length === 0) {
      return reply.code(409).send({
        error: 'signature_records_missing',
        message: "This document is marked as signed, but no completed signature chain is on record, so it can't be exported as a signed document. Ask an administrator to check how its status was set.",
      })
    }
    const documentHash = signatures[signatures.length - 1]?.documentHash ?? null
    if (signed) {
      const current = hashSections(sections.map(s => ({ sectionId: s.sectionId, contentHtml: s.contentHtml })))
      // Signed as work finishes: each Author signs at their own submit, while other Authors may still be
      // writing, so an Author's signature is bound to the content at their submit, not the final content
      // (SME decision, 2026-12-01). Reviewers and Approvers sign the locked content, so theirs must match.
      const mustMatch = chain?.chainType === WORKFLOW_CHAIN_TYPE ? signatures.filter(s => s.meaning !== 'authored') : signatures
      if (mustMatch.some(s => s.documentHash !== current)) {
        await app.audit.append({
          timestamp: new Date().toISOString(),
          actorId: actor.id,
          action: 'final_document_export_refused',
          entityType: 'document',
          entityId: documentId,
          details: { reason: 'signed_content_changed', currentHash: current, signedHashes: [...new Set(signatures.map(s => s.documentHash))] },
          ipAddress: request.ip ?? null,
        })
        return reply.code(409).send({
          error: 'signed_content_changed',
          message: "This document's content no longer matches what was signed, so it can't be exported as a signed document. Ask an administrator to investigate.",
        })
      }
    }

    const [project, generatedBy, compliance, signerProfiles] = await Promise.all([
      app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { shortTitle: true, name: true, therapeuticArea: true, phase: true } }),
      app.prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } }),
      buildComplianceSummary(app.prisma, doc),
      // Each signer's department and job title as they are now, so an edit shows in the next export.
      signatures.length === 0 ? Promise.resolve([]) : app.prisma.user.findMany({
        where:  { id: { in: [...new Set(signatures.map(s => s.signerId))] } },
        select: { id: true, title: true, department: true },
      }),
    ])
    const profileOf = new Map(signerProfiles.map(u => [u.id, u]))
    // An Approver who is also an Author or Reviewer on this document: the signature block says so.
    const printedSignatures = signatures.map(s => ({
      ...s,
      signerDepartment: profileOf.get(s.signerId)?.department ?? null,
      signerTitle:      profileOf.get(s.signerId)?.title ?? null,
    }))
    const version = doc.currentVersion?.versionNumber ?? 'v0.0'
    const mode = signed ? 'signed' as const : 'draft' as const
    const exportId = randomUUID()
    const { pdf, pageCount, undrawableCharacters } = await renderFinalDocumentPdf({
      exportId,
      generatedAt: new Date(),
      generatedBy: generatedBy?.name ?? actor.email,
      mode,
      document: { id: doc.id, title: doc.title, version, statusLabel: doc.status.replace(/_/g, ' '), signedAt: doc.signedAt ?? chain?.completedAt ?? null },
      project,
      sections: sections.map(s => ({ number: s.sectionNumber, title: s.sectionTitle, contentHtml: s.contentHtml })),
      compliance,
      signatures: printedSignatures,
      documentHash,
    })

    // Written before the file leaves: no audit entry, no copy.
    const fileName = `${pdfFileName(doc.title).replace(/\.pdf$/, '')}_${version}_${signed ? 'Final' : 'DRAFT'}.pdf`
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: actor.id,
      action: 'final_document_exported',
      entityType: 'document',
      entityId: documentId,
      details: {
        exportId, mode, format: 'pdf', fileName, versionNumber: version, documentHash, watermarked: !signed, pages: pageCount,
        pdfSha256: createHash('sha256').update(pdf).digest('hex'), pdfBytes: pdf.length, undrawableCharacters,
      },
      ipAddress: request.ip ?? null,
    })

    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', contentDisposition(fileName))
      .header('Content-Length', String(pdf.length))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('X-Export-Id', exportId)
      .send(pdf)
  })

  app.patch('/:documentId/sections/:sectionId', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    const parsed = sectionUpdateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    // AI-origin text that is really a "no AI configured" placeholder never goes into a section.
    if (parsed.data.aiDrafted && containsAiPlaceholder(parsed.data.contentHtml)) {
      return reply.code(422).send(AI_PLACEHOLDER_REFUSAL)
    }
    // Nor does an AI answer that stopped part-way: saving it would delete the end of the section.
    if (await aiAnswerIncomplete(app.prisma, parsed.data.aiCallRecordId)) return reply.code(422).send(AI_ANSWER_INCOMPLETE)

    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    // Autosave precondition (sPM-autosave): block the write when another user
    // holds a live lock on this section. A missing or stale lock passes — the
    // write still succeeds (legacy clients + first-save-after-reconnect paths),
    // and the client is responsible for re-acquiring if it means to keep
    // writing. See section-locks/service.ts.
    const foreignHolder = await requireLockHeldBy(app.prisma, {
      documentId, sectionId, userId: request.user!.id,
    })
    if (foreignHolder) {
      return reply.code(423).send({
        error:        'locked',
        holder:       foreignHolder,
        staleSeconds: SECTION_LOCK_STALE_SECONDS,
      })
    }

    // The section's content before this edit, for the audit entry's before/after.
    const previous = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { currentVersion: { select: { sections: {
        where:  { OR: [{ sectionId }, { id: sectionId }] },
        select: { contentHtml: true, lastEditedAt: true, lastEditedBy: true },
        take:   1,
      } } } },
    })
    const beforeSection = previous?.currentVersion?.sections?.[0]
    const beforeHtml = beforeSection?.contentHtml ?? ''

    // Lost-update guard: the editor says which saved copy it started from. If someone saved the
    // section since, refuse — the editor reloads — instead of silently replacing their edit.
    if (parsed.data.baseLastEditedAt !== undefined && parsed.data.contentHtml !== beforeHtml) {
      const baseMs = parsed.data.baseLastEditedAt === null ? null : Date.parse(parsed.data.baseLastEditedAt)
      const currentMs = beforeSection?.lastEditedAt ? beforeSection.lastEditedAt.getTime() : null
      if (baseMs !== currentMs) {
        const editor = beforeSection?.lastEditedBy
          ? await app.prisma.user.findUnique({ where: { id: beforeSection.lastEditedBy }, select: { name: true } })
          : null
        return reply.code(409).send({
          error:            'section_changed',
          message:          'This section was changed by someone else since you opened it. Reload to see the latest version.',
          lastEditedAt:     beforeSection?.lastEditedAt?.toISOString() ?? null,
          lastEditedByName: editor?.name ?? null,
        })
      }
    }

    const result = await svc.updateSection({
      documentId,
      sectionId,
      sectionNumber: parsed.data.sectionNumber,
      sectionTitle: parsed.data.sectionTitle,
      contentHtml: parsed.data.contentHtml,
      editorUserId: request.user!.id,
      aiDrafted: parsed.data.aiDrafted,
      aiModel: parsed.data.aiModel,
      sourceRef: parsed.data.sourceRef,
      aiCallRecordId: parsed.data.aiCallRecordId,
    }).catch((err: Error) => {
      if (err.message.includes('not found')) return 'notfound' as const
      throw err
    })

    if (result === 'notfound') return reply.code(404).send({ error: 'not_found' })

    // AI-origin acceptance: stamp the AiCallRecord with the version that was
    // just created so the AI History panel can tie prompt → version and show
    // Undo on the latest non-undone row.
    if (parsed.data.aiCallRecordId) {
      await app.prisma.aiCallRecord.updateMany({
        where: { id: parsed.data.aiCallRecordId },
        data:  { postCallDocumentVersionId: result.version.id },
      })
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: parsed.data.aiDrafted ? 'ai_draft_accepted' : 'section_edited',
      entityType: 'document',
      entityId: documentId,
      details: {
        sectionId,
        versionCreated: result.created,
        versionNumber: result.version.versionNumber,
        aiCallRecordId: parsed.data.aiCallRecordId ?? null,
        // FR-A-021: an AI-drafted save names the model that generated it (the
        // AiCallRecord above links to the prompt, cost and generation time).
        aiModel: parsed.data.aiDrafted ? (parsed.data.aiModel ?? null) : null,
        // Previous and new content (plain text, capped) so the trail shows what changed.
        before: auditText(beforeHtml),
        after:  auditText(parsed.data.contentHtml),
      },
      ipAddress: request.ip ?? null,
    })

    // Fire-and-forget autocheck — content-presence and references-complete
    // strategies may flip now that this section's text/word-count changed.
    // Skip when content didn't change (e.g. title-only tweak via the same
    // endpoint). Errors are logged but don't fail the user's save.
    if (parsed.data.contentHtml !== beforeHtml) {
      void runAutocheckForDocument(app.prisma, {
        documentId,
        triggeredBy: `system:autocheck-section-save:${request.user!.id}`,
        audit: app.audit,
      }).catch((err: unknown) => {
        app.log.warn({ err, documentId, sectionId }, 'autocheck after section save failed')
      })
    }

    if (result.created || result.mutated) {
      await noteAuthoringStarted(app, { documentId, actorId: request.user!.id, ipAddress: request.ip ?? null })
    }

    // The list of tables follows the document; awaited so the response carries the new list.
    await refreshListAfterSave(app, { documentId, savedSectionIds: [sectionId], actorId: request.user!.id, addTitles: true, ipAddress: request.ip ?? null })

    // Fire-and-forget: refresh the Document Brief. Outline word counts
    // + lastEditedAt changed; the next AI section rewrite needs the
    // fresh brief. Non-fatal on failure (lazy regen on GET).
    regenBriefInBackground(app.prisma, documentId, app.log)

    return svc.getWithSections(documentId)
  })

  // POST /:documentId/tbd-replace — swap an exact placeholder (e.g.
  // "[TBD: protocol number]") with a user-chosen value in the current
  // version: everywhere, in one section, or one occurrence. One transaction,
  // one hash recompute, one audit line. Powers the TBD panel's Replace.
  app.post('/:documentId/tbd-replace', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = tbdReplaceSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    const result = await svc.replaceAcrossSections({
      documentId,
      find:         parsed.data.find,
      replace:      parsed.data.replace,
      editorUserId: request.user!.id,
      sectionId:    parsed.data.sectionId,
      occurrence:   parsed.data.occurrence,
      expected:     parsed.data.expected,
      match:        parsed.data.match,
      caseSensitive: parsed.data.caseSensitive,
    }).catch((err: Error) => {
      if (err instanceof SectionsBeingEditedError) return err
      if (err.message === 'content_changed') return 'changed' as const
      if (err.message === 'version_sealed') return 'sealed' as const
      if (err.message.includes('not found')) return 'notfound' as const
      throw err
    })

    if (result instanceof SectionsBeingEditedError) {
      return reply.code(423).send({ error: 'locked', message: `Nothing was replaced. ${await beingEditedMessage(result)}. Try again when they have left it.` })
    }
    if (result === 'notfound') return reply.code(404).send({ error: 'not_found' })
    if (result === 'sealed')   return reply.code(409).send({ error: 'version_sealed', message: 'The current version is signed and cannot be edited.' })
    if (result === 'changed')  return reply.code(409).send({ error: 'content_changed', message: parsed.data.match === 'text' && !parsed.data.sectionId
      ? 'The document changed since you searched it, so nothing was replaced. Search again and retry.'
      : 'The section changed since you looked at it. Refresh and try again.' })

    const totalOccurrences = result.updated.reduce((n, u) => n + u.occurrences, 0)
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'section_tbd_replaced',
      entityType: 'document',
      entityId:   documentId,
      details:    {
        find:              parsed.data.find,
        replace:           parsed.data.replace,
        sectionsAffected:  result.updated.length,
        totalOccurrences,
        sectionIds:        result.updated.map(u => u.sectionId),
        // Only for the Search tab's text replace, so a TBD replace's audit line is unchanged.
        ...(parsed.data.match === 'text' && { match: 'text', caseSensitive: parsed.data.caseSensitive === true }),
      },
      ipAddress:  request.ip ?? null,
    })

    // Autocheck may change outcome (references-complete etc.) when any
    // section's text changed. Fire-and-forget, same pattern as section edit.
    if (result.updated.length > 0) {
      void runAutocheckForDocument(app.prisma, {
        documentId,
        triggeredBy: `system:autocheck-tbd-replace:${request.user!.id}`,
        audit:       app.audit,
      }).catch((err: unknown) => {
        app.log.warn({ err, documentId }, 'autocheck after tbd replace failed')
      })
      // The list only: a title added to a section here would block this replace's undo.
      await refreshListAfterSave(app, { documentId, savedSectionIds: result.updated.map(u => u.sectionId), actorId: request.user!.id, addTitles: false, ipAddress: request.ip ?? null })
    }

    return {
      sectionsAffected: result.updated.length,
      totalOccurrences,
      updated:          result.updated,
    }
  })

  // POST /:documentId/tbd-replace/undo — put back what one replace changed.
  app.post('/:documentId/tbd-replace/undo', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = tbdReplaceUndoSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    let sectionIds: string[]
    try {
      ({ sectionIds } = await svc.undoReplace({ documentId, historyIds: parsed.data.historyIds, editorUserId: request.user!.id }))
    } catch (err) {
      if (err instanceof SectionsBeingEditedError) {
        return reply.code(423).send({ error: 'locked', message: `Nothing was undone. ${await beingEditedMessage(err)}. Try again when they have left it.` })
      }
      const message = (err as Error).message
      if (message === 'version_sealed') return reply.code(409).send({ error: 'version_sealed', message: 'The current version is signed and cannot be edited.' })
      if (message === 'undo_unavailable') return reply.code(409).send({ error: 'undo_unavailable', message: 'This replace can no longer be undone.' })
      if (message.startsWith('sections_changed:')) {
        return reply.code(409).send({ error: 'sections_changed', message: `Nothing was undone: section ${message.slice('sections_changed:'.length)} was edited after the replace. Revert from its section history instead.` })
      }
      if (message.includes('not found')) return reply.code(404).send({ error: 'not_found' })
      throw err
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'section_tbd_replace_undone',
      entityType: 'document',
      entityId:   documentId,
      details:    { sectionsAffected: sectionIds.length, sectionIds },
      ipAddress:  request.ip ?? null,
    })
    void runAutocheckForDocument(app.prisma, {
      documentId,
      triggeredBy: `system:autocheck-tbd-undo:${request.user!.id}`,
      audit:       app.audit,
    }).catch((err: unknown) => {
      app.log.warn({ err, documentId }, 'autocheck after tbd undo failed')
    })
    await refreshListAfterSave(app, { documentId, savedSectionIds: sectionIds, actorId: request.user!.id, addTitles: false, ipAddress: request.ip ?? null })

    return { sectionsAffected: sectionIds.length }
  })

  // POST /:documentId/tbd-autofill — ask Claude to resolve every [TBD: X]
  // in the current version against the attached source PDFs. Items the
  // sources can answer are applied via replaceAcrossSections; items they
  // can't come back with a one-line diagnostic (missing source,
  // conflicting values, decision required, etc.) so the writer sees
  // exactly what to fix next.
  app.post('/:documentId/tbd-autofill', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, type: true, projectId: true, currentVersionId: true, deletedAt: true, factSheet: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!doc.currentVersionId) return reply.code(409).send({ error: 'no_version', message: 'No current version to scan.' })

    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    // Collect unique TBD markers across every section of the current version.
    const sections = await app.prisma.sectionContent.findMany({
      where:  { documentVersionId: doc.currentVersionId },
      select: { contentHtml: true },
    })
    // What a marker asks for. [Conflict: …], [Redacted in source: …] and the like are not questions the sources answer.
    const MARKER = /\[\s*(?:TBD|TBC|Information\s+Required)\b\s*:?\s*([^\]]*)\]/gi
    const uniqueByTbd = new Map<string, TbdAutofillItem>()
    for (const sec of sections) {
      // A signature, its date and the signer's name are never looked up in a source: signing fills them.
      const html = markSignatureCells(sec.contentHtml ?? '')
      const text = html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ')
      for (const m of text.matchAll(MARKER)) {
        const tbd = (m[1] ?? '').replace(/\s+/g, ' ').trim()
        if (!tbd) continue
        if (!uniqueByTbd.has(tbd.toLowerCase())) {
          uniqueByTbd.set(tbd.toLowerCase(), { tbd, marker: m[0]! })
        }
      }
    }
    const allItems = Array.from(uniqueByTbd.values())
    const nothingAsked = { scanned: 0, filled: [], missed: [], sectionsAffected: 0 }
    if (allItems.length === 0) return { ...nothingAsked, unresolvable: [], remaining: 0, alreadyChecked: 0, unreadable: [] }

    // The same number of questions and the same amount of source text every time, whatever the number of TBDs and
    // sources (ai-tbd-autofill.ts LIMITS). Questions already asked about these sources are not paid for twice.
    const allSources  = await loadAutofillSources(app.prisma, app.blob, documentId)
    if (!allSources.some(s => s.text)) {
      const why = allSources.map(s => `${s.title}: ${s.reason ?? 'no text'}`).join('; ')
      return reply.code(409).send({ error: 'no_readable_source', message: `This document has no linked source the AI can read${why ? ` (${why})` : ''}. Link its evidence sources, then run Auto-fill.` })
    }
    const sourceKey   = sourceKeyOf(allSources)
    const earlierRuns = await app.prisma.aiDraftStep.findMany({ where: { documentId, kind: 'tbd_autofill_run' }, select: { details: true } }).catch(() => [])
    const asked       = alreadyAsked(earlierRuns, sourceKey)
    const open        = allItems.filter(i => !asked.has(questionKey(i.tbd)))
    const plan        = planAutofill(open, [...factSheetSource(doc.factSheet), ...allSources])
    const unmentioned = [
      ...plan.unmentioned.map(i => ({ ...i, reason: 'No source mentions this.' })),
      ...plan.vague.map(i => ({ ...i, reason: 'It does not say what is needed, so it can\'t be looked up. Replace it by hand.' })),
    ]
    const summary     = {
      remaining:      plan.remaining,
      alreadyChecked: allItems.length - open.length,
      unreadable:     allSources.filter(s => s.reason).map(s => ({ title: s.title, reason: s.reason! })),
    }
    const items = plan.ask
    const sourceSnapshots = plan.sources
    if (items.length === 0) return { ...nothingAsked, unresolvable: unmentioned, ...summary }

    const model = await chooseModelFor(app.prisma, request.user?.tenantId)
    if (!app.aiGateway.isConfigured(model)) {
      return reply.code(503).send({ error: 'ai_not_configured', message: 'No AI engine is configured — paste a key in Admin → AI engine first.' })
    }

    // Fine-grained step emit so the AI Debug "Worker activity" shows
    // the autofill run with token + cost context. Uses the same
    // AiDraftStep table the drafter worker writes to so the summary
    // rollup picks it up.
    const autofillStartMs = Date.now()
    await app.prisma.aiDraftStep.create({
      data: {
        documentId,
        versionId: doc.currentVersionId,
        kind:      'tbd_autofill_run',
        message:   `TBD auto-fill starting — scanning ${items.length} TBD${items.length === 1 ? '' : 's'} against ${sourceSnapshots.length} source${sourceSnapshots.length === 1 ? '' : 's'}.`,
        details:   {
          scanned: items.length, sources: sourceSnapshots.length, model,
          sourceTitles: sourceSnapshots.map(s => s.title),
        } as unknown as object,
        elapsedMs: 0,
      },
    }).catch(() => undefined)

    const prompt = buildAutofillPrompt(items, sourceSnapshots)
    let rawResponse = ''
    let inputTokens = 0, outputTokens = 0
    try {
      const res = await app.aiGateway.chat({
        tenantId:   request.user!.tenantId,
        projectId:  doc.projectId,
        actorId:    request.user!.id,
        module:     'A',
        intent:     'edit',
        model,
        prompt,
        maxOutputTokens: LIMITS.outputTokens,
        documentId,
      })
      rawResponse = res.responseText
      inputTokens  = res.inputTokens  ?? 0
      outputTokens = res.outputTokens ?? 0
    } catch (err) {
      app.log.warn({ err, documentId }, 'tbd_autofill: AI call failed')
      await app.prisma.aiDraftStep.create({
        data: {
          documentId, versionId: doc.currentVersionId,
          kind: 'warning',
          message: `TBD auto-fill AI call failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown'}`,
          details: {} as unknown as object,
          elapsedMs: Date.now() - autofillStartMs,
        },
      }).catch(() => undefined)
      return reply.code(502).send({ error: 'ai_call_failed', message: err instanceof Error ? err.message : 'unknown' })
    }

    const parsed = checkAnswers(parseAutofillResponse(rawResponse, items), sourceSnapshots)

    // Apply each resolvable answer via the existing replaceAcrossSections
    // service — one pass per marker so a bad individual answer doesn't
    // wreck the whole batch. Accumulate counts for the audit line.
    const appliedUpdates: Array<{ tbd: string; occurrences: number; sectionIds: string[] }> = []
    const blocked: Array<{ tbd: string; marker: string; reason: string }> = []
    for (const ans of parsed.filled) {
      if (!ans.value) continue
      try {
        const result = await svc.replaceAcrossSections({
          documentId,
          find:         ans.marker,
          replace:      ans.value,
          editorUserId: request.user!.id,
        })
        const occ = result.updated.reduce((n, u) => n + u.occurrences, 0)
        appliedUpdates.push({ tbd: ans.tbd, occurrences: occ, sectionIds: result.updated.map(u => u.sectionId) })
      } catch (err) {
        if (err instanceof SectionsBeingEditedError) {
          blocked.push({ tbd: ans.tbd, marker: ans.marker, reason: `Not filled: ${await beingEditedMessage(err)}.` })
          continue
        }
        app.log.warn({ err, documentId, tbd: ans.tbd }, 'tbd_autofill: apply failed for a filled item')
      }
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_tbd_autofill_run',
      entityType: 'document',
      entityId:   documentId,
      details:    {
        scanned:            items.length,
        filledCount:        appliedUpdates.length,
        unresolvableCount:  parsed.unresolvable.length,
        missedCount:        parsed.missed.length,
        totalOccurrences:   appliedUpdates.reduce((n, u) => n + u.occurrences, 0),
        model,
      },
      ipAddress: request.ip ?? null,
    })

    // Step-log completion so the AI Debug "Worker activity" shows the
    // result alongside the initial-draft steps. Token totals feed the
    // build-summary rollup.
    await app.prisma.aiDraftStep.create({
      data: {
        documentId, versionId: doc.currentVersionId,
        kind:    'tbd_autofill_run',
        message: `TBD auto-fill done — filled ${appliedUpdates.length}, unresolvable ${parsed.unresolvable.length}, missed ${parsed.missed.length}. Tokens: ${inputTokens.toLocaleString()} in / ${outputTokens.toLocaleString()} out.`,
        details: {
          scanned:           items.length,
          filled:            appliedUpdates.length,
          unresolvable:      parsed.unresolvable.length,
          missed:            parsed.missed.length,
          totalOccurrences:  appliedUpdates.reduce((n, u) => n + u.occurrences, 0),
          model,
          inputTokens, outputTokens,
          // So the next run takes the next questions (alreadyAsked). One the AI skipped is asked again.
          sourceKey, unanswered: parsed.unresolvable.map(u => questionKey(u.tbd)),
        } as unknown as object,
        elapsedMs: Date.now() - autofillStartMs,
      },
    }).catch(() => undefined)

    // Autocheck — same pattern as tbd-replace. The references-complete
    // rule may flip now that TBDs are gone.
    if (appliedUpdates.length > 0) {
      void runAutocheckForDocument(app.prisma, {
        documentId,
        triggeredBy: `system:autocheck-tbd-autofill:${request.user!.id}`,
        audit:       app.audit,
      }).catch((err: unknown) => {
        app.log.warn({ err, documentId }, 'autocheck after tbd autofill failed')
      })
      await refreshListAfterSave(app, { documentId, actorId: request.user!.id, addTitles: false, ipAddress: request.ip ?? null })
    }

    return {
      scanned:          items.length,
      filled:           parsed.filled.filter(f => !blocked.some(b => b.marker === f.marker)).map(f => ({
        ...f,
        occurrences: appliedUpdates.find(u => u.tbd === f.tbd)?.occurrences ?? 0,
      })),
      unresolvable:     [...parsed.unresolvable, ...unmentioned],
      missed:           [...parsed.missed, ...blocked],
      ...summary,
      sectionsAffected: new Set(appliedUpdates.flatMap(u => u.sectionIds)).size,
    }
  })

  // Whether the caller may see versions — lets the screens hide the tab and menu instead of failing them.
  app.get('/:documentId/versions/access', { preHandler: requireAuth({ modules: ['A'] }) }, async (request) => {
    const { documentId } = request.params as { documentId: string }
    return { canView: await actorCanViewVersions(app.prisma, request.user!, documentId) }
  })

  app.get('/:documentId/versions', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanViewVersions(app.prisma, request.user!, documentId))) return reply.code(403).send(VERSION_VIEW_FORBIDDEN)

    const versions = await app.prisma.documentVersion.findMany({
      where: { documentId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, versionNumber: true, label: true, contentHash: true,
        isCurrent: true, createdBy: true, createdAt: true, restoreSource: true,
      },
    })
    // Creator names in one lookup (CW-103): the Version Diff used to name them from the admin-only
    // user list, so everyone else saw a raw user id.
    const creatorIds = [...new Set(versions.map(v => v.createdBy))]
    const creators = creatorIds.length
      ? await app.prisma.user.findMany({ where: { id: { in: creatorIds } }, select: { id: true, name: true } })
      : []
    const nameById = new Map(creators.map(u => [u.id, u.name]))
    return versions.map(v => ({ ...v, createdByName: nameById.get(v.createdBy) ?? null }))
  })

  // One version's sections as stored — the Version Diff compares two of these. Read-only.
  // The text as it was when the document was last sent back to authoring, so the next round's Reviewers and
  // Approvers read the whole document with the changes highlighted. Every return snapshots a new version and
  // freezes the returned one (restoreSource.fromVersionId). baseline is null on a first round.
  app.get('/:documentId/changes-since-return', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await actorCanViewChecklist(app.prisma, request.user!, documentId))) return reply.code(403).send(VERSION_VIEW_FORBIDDEN)
    const versions = await app.prisma.documentVersion.findMany({
      where: { documentId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, restoreSource: true },
    })
    const RETURN_REASONS = ['review_bounce', 'qc_bounce', 'crm_bounce', 'signature_bounce']
    for (const v of versions) {
      const source = v.restoreSource as { reason?: string; fromVersionId?: string } | null
      if (!source?.fromVersionId || !RETURN_REASONS.includes(source.reason ?? '')) continue
      const from = await app.prisma.documentVersion.findFirst({
        where:  { id: source.fromVersionId, documentId },
        select: { versionNumber: true, sections: { select: { sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true } } },
      })
      return { baseline: from ? { ...from, returnedAt: v.createdAt.toISOString() } : null }
    }
    return { baseline: null }
  })

  app.get('/:documentId/versions/:versionId/sections', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, versionId } = request.params as { documentId: string; versionId: string }
    if (!(await actorCanViewVersions(app.prisma, request.user!, documentId))) return reply.code(403).send(VERSION_VIEW_FORBIDDEN)
    const version = await app.prisma.documentVersion.findFirst({
      where:  { id: versionId, documentId },
      select: { id: true, versionNumber: true, sections: {
        select: { sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true },
      } },
    })
    if (!version) return reply.code(404).send({ error: 'not_found' })
    // Numeric-aware, so s3 comes before s10 (a plain text sort gives s1, s10, s11, …, s2, s3).
    version.sections.sort((a, b) => a.sectionId.localeCompare(b.sectionId, undefined, { numeric: true }))
    return version
  })

  // ────────────────────────────────────────────────────────────────────
  // AI drafting status (migration 56, 2026-11-02).
  //
  // The SPA polls this every 3s while a draft/validation chain is in
  // flight to drive the live progress toast, document-header confidence
  // chip, per-section sidebar badge, and the AI Drafting Report panel.
  //
  // Returns:
  //   state                — null | pending | drafting | validating | complete | failed
  //   confidenceOverall    — 0-100 roll-up (null until first pass runs)
  //   lastPassNumber       — 1-5 (null until first pass runs)
  //   lastPassAt           — ISO (null until first pass runs)
  //   sections             — [{ sectionId, sectionNumber, sectionTitle, confidence, flags }]
  //   passes               — [{ passNumber, startedAt, finishedAt, sectionsFlagged, confidenceAfter, modelUsed, flagsJson }]
  //
  // Section + pass arrays are always ordered by number ascending.
  app.get('/:documentId/ai-draft-status', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })

    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: {
        id: true,
        currentVersionId: true,
        aiDraftState: true,
        aiConfidenceOverall: true,
        aiLastPassAt: true,
        aiLastPassNumber: true,
        type: true,
        policyVersionAtCreate: true,
        updatedAt: true,
      },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    // A draft whose worker stopped (no progress for too long) is marked failed, with the reason, instead of showing as
    // running for good. See ai-draft-stalled.ts.
    doc.aiDraftState = await failStalledDraft(app.prisma, doc)

    const sectionRows = doc.currentVersionId
      ? await app.prisma.sectionContent.findMany({
          where:  { documentVersionId: doc.currentVersionId },
          select: {
            sectionId: true, sectionNumber: true, sectionTitle: true,
            aiConfidence: true, aiFlags: true, aiSpanCount: true,
          },
        })
      : []
    const planRow = doc.policyVersionAtCreate != null
      ? await app.prisma.documentTypePolicy.findUnique({
          where:  { docType_version: { docType: doc.type.replace(/-/g, '_'), version: doc.policyVersionAtCreate } },
          select: { buildPlan: true },
        }).catch(() => null)
      : null
    const notDrafted = numbersNotDraftedByAi(planRow?.buildPlan ?? null, sectionRows.map(r => r.sectionNumber))
    // Numeric-aware sort so §3 comes before §10.
    sectionRows.sort((a, b) => a.sectionId.localeCompare(b.sectionId, undefined, { numeric: true }))

    const passRows = await app.prisma.aiDraftingPass.findMany({
      where:   { documentId },
      orderBy: { passNumber: 'asc' },
      select: {
        passNumber: true, startedAt: true, finishedAt: true,
        sectionsFlagged: true, confidenceAfter: true, modelUsed: true,
        flagsJson: true,
      },
    })

    // What the worker is doing now (the steps of its latest run), and the latest section it wrote: the editor reloads
    // the document when that changes, so re-drafted sections show up while validation runs.
    const inFlight = doc.aiDraftState === 'pending' || doc.aiDraftState === 'drafting' || doc.aiDraftState === 'validating'
    const runStart = inFlight
      ? await app.prisma.aiDraftStep.findFirst({
          where: { documentId, kind: { in: ['job_started', 'validation_pass_start'] } }, orderBy: { id: 'desc' }, select: { id: true },
        }).catch(() => null)
      : null
    const runSteps = runStart
      ? await app.prisma.aiDraftStep.findMany({
          where: { documentId, id: { gte: runStart.id }, kind: { in: ['job_started', 'validation_pass_start', 'section_start', 'section_committed'] } },
          orderBy: { id: 'asc' }, select: { kind: true, sectionId: true, message: true, details: true },
        }).catch(() => [])
      : []
    const lastCommit = await app.prisma.aiDraftStep.findFirst({
      where: { documentId, kind: 'section_committed' }, orderBy: { id: 'desc' }, select: { id: true },
    }).catch(() => null)

    const anthropicKey = await resolveAnthropicKey(app.prisma)
    return {
      activity:           draftActivity(runSteps, doc.aiLastPassNumber != null ? doc.aiLastPassNumber + 1 : null),
      lastSectionWrittenId: lastCommit?.id != null ? String(lastCommit.id) : null,
      // True when no AI provider key is set and the dev/CI placeholder drafter is switched on: AI text
      // in this deployment is placeholder text, and the editor says so (CW-095).
      aiStubMode:         stubAllowed() && !anthropicKey,
      state:              doc.aiDraftState,
      // Why a draft that failed or was stopped ended, for the "Resume drafting" card.
      // A provider account problem (out of credit, key refused) is said plainly, with what to do, also for
      // drafts whose steps hold the provider's raw error ('400 {"type":"error",…credit balance is too low…}').
      stopReason:         doc.aiDraftState === 'failed' || doc.aiDraftState === 'cancelled'
        ? (msg => (msg ? providerAccountProblem(msg) ?? msg : null))((await app.prisma.aiDraftStep.findFirst({
            where:   { documentId, kind: { in: ['section_errored', 'warning', 'job_cancelled'] } },
            orderBy: { id: 'desc' },
            select:  { message: true },
          }).catch(() => null))?.message ?? null)
        : null,
      confidenceOverall:  doc.aiConfidenceOverall,
      lastPassNumber:     doc.aiLastPassNumber,
      lastPassAt:         doc.aiLastPassAt?.toISOString() ?? null,
      // How far the draft has got: sections written so far, out of all of them (the toast's "23 of 67"). Sections
      // built by code (table of contents, abbreviations, references) count, and are done once code has written
      // them; only main headings a plan keeps as template headings (never written) are left out.
      ...draftProgressWithCode(sectionRows, notDrafted, numbersBuiltByCode(planRow?.buildPlan ?? null)),
      sections: sectionRows.map(s => ({
        sectionId:     s.sectionId,
        sectionNumber: s.sectionNumber,
        sectionTitle:  s.sectionTitle,
        confidence:    s.aiConfidence,
        flags:         s.aiFlags,
      })),
      passes: passRows.map(p => ({
        passNumber:      p.passNumber,
        startedAt:       p.startedAt.toISOString(),
        finishedAt:      p.finishedAt?.toISOString() ?? null,
        sectionsFlagged: p.sectionsFlagged,
        confidenceAfter: p.confidenceAfter,
        modelUsed:       p.modelUsed,
        flagsJson:       p.flagsJson,
      })),
    }
  })

  // --- GET /:documentId/ai-draft/preflight -------------------------------
  //
  // Reports whether the document is ready to be drafted. Returns a
  // structured issue list (missing policy / checklist / sources / AI key)
  // so the AI Debug panel can render actionable blockers instead of the
  // old modal-error flow. Pure read.
  app.get('/:documentId/ai-draft/preflight', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const result = await computeDraftPreflight(app.prisma, documentId)
    return result
  })

  // --- POST /:documentId/ai-draft/start ----------------------------------
  //
  // User-triggered "Continue drafting" from the AI Debug panel. Runs the
  // same preflight the create flow uses; on fail returns 422 with the
  // issue list so the panel re-renders the blockers. On pass, enqueues
  // the initial-draft job and flips aiDraftState → 'pending'.
  //
  // Only legal when the document is NOT already in flight. If it is, we
  // return 409 so the caller can show "a draft is already running".
  app.post('/:documentId/ai-draft/start', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    // mode 'fill_empty' ("Draft the empty sections"): draft only sections with no text and skip the checking pass,
    // so no section that already has text is rewritten. Anything else is the normal run.
    const rawMode = (request.body && typeof request.body === 'object') ? (request.body as { mode?: unknown }).mode : undefined
    if (rawMode !== undefined && rawMode !== 'fill_empty') {
      return reply.code(400).send({ error: 'invalid_mode', message: "mode must be 'fill_empty' or left out." })
    }
    const fillEmptyOnly = rawMode === 'fill_empty'
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: {
        id: true, type: true, projectId: true, assigneeId: true,
        aiDraftState: true, currentVersionId: true, deletedAt: true,
      },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    // Draft control (start / pause / resume / stop) is deliberately
    // looser than content edits — pause/resume preserve everything;
    // the worst-case Stop just cancels the chain which is fully
    // recoverable. Anyone who can SEE the document can control the
    // draft they're watching: author, PM, admin, QC, reviewer awaiting
    // their turn. The write-heavy edit guard caused a real 403 for
    // PMs who kicked off drafts on behalf of their writers.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({ error: 'draft_control_forbidden', message: 'Only someone with access to this document can control its AI draft.' })
    }

    const inFlight = doc.aiDraftState === 'pending'
                  || doc.aiDraftState === 'drafting'
                  || doc.aiDraftState === 'validating'
    if (inFlight) {
      return reply.code(409).send({ error: 'draft_in_flight', state: doc.aiDraftState })
    }

    const preflight = await computeDraftPreflight(app.prisma, documentId)
    if (!preflight.ok) {
      await app.prisma.document.update({
        where: { id: documentId },
        data:  { aiDraftState: 'blocked' },
      }).catch(() => undefined)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_initial_draft_blocked',
        entityType: 'document',
        entityId:   documentId,
        details:    {
          source: 'continue',
          issueCodes: preflight.issues.map(i => i.code),
          issues:     preflight.issues,
        },
        ipAddress:  request.ip ?? null,
      }).catch(() => undefined)
      return reply.code(422).send({ error: 'draft_blocked', issues: preflight.issues })
    }

    const sourceLinks = await app.prisma.documentSource.findMany({
      where:  { documentId },
      select: { uploadId: true },
    })
    const sourceUploadIds = sourceLinks.map(l => l.uploadId)

    await app.prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'pending' },
    })
    try {
      await app.queue.enqueue('clinical.ai_initial_draft', {
        documentId,
        versionId:       doc.currentVersionId ?? '',
        projectId:       doc.projectId,
        type:            doc.type,
        sourceUploadIds,
        assigneeId:      doc.assigneeId,
        actorId:         request.user!.id,
        ...(fillEmptyOnly ? { fillEmptyOnly: true } : {}),
      }, { jobId: `ai-initial-draft-${documentId}-${Date.now()}` })
    } catch (err) {
      app.log.warn({ err, documentId }, 'ai_initial_draft enqueue failed on manual start')
      await app.prisma.document.update({
        where: { id: documentId },
        data:  { aiDraftState: 'failed' },
      }).catch(() => undefined)
      return reply.code(502).send({ error: 'enqueue_failed' })
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_initial_draft_enqueued',
      entityType: 'document',
      entityId:   documentId,
      details:    { trigger: fillEmptyOnly ? 'manual_fill_empty' : 'manual_continue', sourcesTarget: sourceUploadIds.length, ...(fillEmptyOnly ? { mode: 'fill_empty' } : {}) },
      ipAddress:  request.ip ?? null,
    })
    return { state: 'pending', enqueued: true }
  })

  // --- POST /:documentId/ai-draft/stop -----------------------------------
  //
  // Cancel an in-flight draft / validation chain. Flips the document's
  // aiDraftState to 'cancelled' so the worker exits at the next section
  // boundary (checked between sections in ai-initial-draft.ts). Already-
  // drafted sections are left intact — this is a soft stop, not a wipe.
  //
  // Access: author (RACI Responsible), PM on the project, or admin. Same
  // gate as the write side of the editor.
  app.post('/:documentId/ai-draft/stop', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, aiDraftState: true, projectId: true, deletedAt: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    // Draft control (pause / stop / resume) widens from edit-only to
    // anyone who can edit + the project PM. The PM commonly kicks the
    // draft off for a contributor; blocking them from pausing their
    // own kickoff was a real-world 403.
    // Draft control (start / pause / resume / stop) is deliberately
    // looser than content edits — pause/resume preserve everything;
    // the worst-case Stop just cancels the chain which is fully
    // recoverable. Anyone who can SEE the document can control the
    // draft they're watching: author, PM, admin, QC, reviewer awaiting
    // their turn. The write-heavy edit guard caused a real 403 for
    // PMs who kicked off drafts on behalf of their writers.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({ error: 'draft_control_forbidden', message: 'Only someone with access to this document can control its AI draft.' })
    }

    const inFlight = doc.aiDraftState === 'pending'
                  || doc.aiDraftState === 'drafting'
                  || doc.aiDraftState === 'validating'
    if (!inFlight) {
      // No-op: nothing to stop. Return current state so the client
      // can resync without surfacing an error.
      return { state: doc.aiDraftState, cancelled: false }
    }

    await app.prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'cancelled' },
    })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_initial_draft_cancelled',
      entityType: 'document',
      entityId:   documentId,
      details:    { previousState: doc.aiDraftState },
      ipAddress:  request.ip ?? null,
    })
    return { state: 'cancelled', cancelled: true }
  })

  // --- PUT /:documentId/ai-cost-limit --------------------------------------
  //
  // A project manager raises the AI drafting cost limit of a document, in the install's currency. The limit itself
  // is set at New Document (when the policy allows one); the worker pauses a draft when its next AI call would pass
  // it and notifies the project managers, who raise it here (AI Debug) and press Continue.
  const costLimitSchema = z.object({ amount: z.number().positive().max(1_000_000_000) })
  // A PM or an admin (tenant admins included) may raise it.
  app.put('/:documentId/ai-cost-limit', { preHandler: requireAuth({ roles: ['pm', 'admin'], modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = costLimitSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { aiCostLimit: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    const cur = await localCurrency(app.prisma)
    const before = asCostLimit(doc.aiCostLimit)
    if (!before) {
      return reply.code(409).send({ error: 'no_cost_limit', message: 'This document has no AI cost limit. A limit is set when the document is created.' })
    }
    const after: AiCostLimit = {
      usd: toUsd(parsed.data.amount, cur), amount: parsed.data.amount, currency: cur.currency, usdRate: cur.usdRate,
      setBy: request.user!.id, setAt: new Date().toISOString(),
    }
    if (after.usd <= before.usd) {
      return reply.code(422).send({ error: 'limit_not_raised', message: `The new limit must be higher than the current ${toLocal(before.usd, cur)} ${cur.currency}.` })
    }
    await app.prisma.document.update({ where: { id: documentId }, data: { aiCostLimit: after as unknown as object } })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'document.ai_cost_limit_changed',
      entityType: 'document',
      entityId:   documentId,
      details:    {
        before: before ? { amount: before.amount, currency: before.currency, usd: before.usd } : null,
        after:  { amount: after.amount, currency: after.currency, usd: after.usd },
      },
      ipAddress:  request.ip ?? null,
    })
    const spentUsd = await documentSpendUsd(app.prisma, documentId)
    return { limit: { amount: after.amount, currency: after.currency, usd: after.usd }, spent: toLocal(spentUsd, cur), spentUsd, currency: cur.currency }
  })

  // --- POST /:documentId/ai-draft/pause ----------------------------------
  //
  // Writer hits Pause on the drafting toast. Unlike Stop (which is a
  // full cancel), Pause flips state → 'paused' so the loop exits at
  // the next section boundary AND the UI knows to show a Resume
  // button. Already-drafted sections stay intact; Resume re-enqueues
  // the job and the existing-content filter in the worker skips what
  // was already written.
  app.post('/:documentId/ai-draft/pause', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, aiDraftState: true, projectId: true, deletedAt: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    // Draft control (start / pause / resume / stop) is deliberately
    // looser than content edits — pause/resume preserve everything;
    // the worst-case Stop just cancels the chain which is fully
    // recoverable. Anyone who can SEE the document can control the
    // draft they're watching: author, PM, admin, QC, reviewer awaiting
    // their turn. The write-heavy edit guard caused a real 403 for
    // PMs who kicked off drafts on behalf of their writers.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({ error: 'draft_control_forbidden', message: 'Only someone with access to this document can control its AI draft.' })
    }

    const inFlight = doc.aiDraftState === 'pending'
                  || doc.aiDraftState === 'drafting'
                  || doc.aiDraftState === 'validating'
    if (!inFlight) {
      return { state: doc.aiDraftState, paused: false }
    }

    await app.prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'paused' },
    })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_initial_draft_paused',
      entityType: 'document',
      entityId:   documentId,
      details:    { previousState: doc.aiDraftState },
      ipAddress:  request.ip ?? null,
    })
    return { state: 'paused', paused: true }
  })

  // --- POST /:documentId/ai-draft/resume ---------------------------------
  //
  // Resume a paused draft. Re-runs preflight (inputs may have changed), then picks up where the pause left off
  // (ai-draft-resume-point.ts): a pause during drafting runs the drafter again (it skips sections that already have
  // content); a pause during validation continues that pass, or the re-draft of its flagged sections. Each resume
  // is a new run, so its chained jobs get new ids the queue won't drop as duplicates.
  app.post('/:documentId/ai-draft/resume', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: {
        id: true, type: true, projectId: true, assigneeId: true,
        aiDraftState: true, currentVersionId: true, deletedAt: true,
      },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    // Draft control (start / pause / resume / stop) is deliberately
    // looser than content edits — pause/resume preserve everything;
    // the worst-case Stop just cancels the chain which is fully
    // recoverable. Anyone who can SEE the document can control the
    // draft they're watching: author, PM, admin, QC, reviewer awaiting
    // their turn. The write-heavy edit guard caused a real 403 for
    // PMs who kicked off drafts on behalf of their writers.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({ error: 'draft_control_forbidden', message: 'Only someone with access to this document can control its AI draft.' })
    }
    if (doc.aiDraftState !== 'paused') {
      return reply.code(409).send({ error: 'not_paused', state: doc.aiDraftState })
    }
    // Paused at its cost limit: resuming would pause again straight away, so say so now.
    const limitRow = await app.prisma.document.findUnique({ where: { id: documentId }, select: { aiCostLimit: true } })
    const limit = asCostLimit(limitRow?.aiCostLimit)
    if (limit) {
      const spend = await documentSpend(app.prisma, documentId)
      if (limitReached(spend, limit)) {
        const cur = await localCurrency(app.prisma)
        return reply.code(409).send({
          error: 'cost_limit_reached',
          message: `This draft has spent ${toLocal(spend.totalUsd, cur)} ${cur.currency} of its ${toLocal(limit.usd, cur)} ${cur.currency} AI cost limit, and its next AI call would pass it. A project manager or admin can raise the limit in AI Debug, then Continue.`,
        })
      }
    }
    const preflight = await computeDraftPreflight(app.prisma, documentId)
    if (!preflight.ok) {
      await app.prisma.document.update({
        where: { id: documentId },
        data:  { aiDraftState: 'blocked' },
      }).catch(() => undefined)
      return reply.code(422).send({ error: 'draft_blocked', issues: preflight.issues })
    }

    const sourceLinks = await app.prisma.documentSource.findMany({
      where:  { documentId },
      select: { uploadId: true },
    })
    const sourceUploadIds = sourceLinks.map(l => l.uploadId)

    const point = await findResumePoint(app.prisma, documentId)
    const run = String(Date.now())
    const base = {
      documentId,
      versionId:       doc.currentVersionId ?? '',
      projectId:       doc.projectId,
      type:            doc.type,
      sourceUploadIds,
      assigneeId:      doc.assigneeId,
      actorId:         request.user!.id,
      run,
    }
    const resumedState = point.kind === 'draft' ? 'pending' : 'validating'
    await app.prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: resumedState },
    })
    try {
      if (point.kind === 'validation') {
        // Batch-mode routing (migration 130, 2026-12-08): honour the PM's
        // per-document opt-in + admin availability. Falls back to the sync
        // queue when either is false. Each lookup is wrapped in a try/catch
        // so a mock without `platformSettings` or a stub prisma doesn't crash
        // the resume path — the batch opt-in just becomes false.
        const envForce = (process.env.FEATURE_BATCH_VALIDATION ?? '').trim().toLowerCase()
        const envOn    = envForce === '1' || envForce === 'true' || envForce === 'yes' || envForce === 'on'
        let useBatch = false
        if (!envOn) {
          try {
            const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { useBatchValidation: true } })
            if (doc?.useBatchValidation) {
              const settings = await app.prisma.platformSettings?.findUnique?.({ where: { id: 'default' }, select: { aiExecution: true } }).catch(() => null)
              const adminAllows = ((settings?.aiExecution as { batchAvailable?: boolean } | null)?.batchAvailable) !== false
              if (adminAllows) useBatch = true
            }
          } catch { useBatch = false }
        }
        const queueName: 'clinical.ai_validation_pass' | 'clinical.ai_validation_pass_batch' =
          envOn || useBatch ? 'clinical.ai_validation_pass_batch' : 'clinical.ai_validation_pass'
        await app.queue.enqueue(queueName, {
          ...base, iteration: point.iteration,
          // A "Draft the empty sections" check stays a check: flags only, the same sections.
          ...(point.checkOnly && { checkOnly: true, ...(point.sectionIds && point.sectionIds.length > 0 && { priorRedraftSectionIds: point.sectionIds }) }),
        },
          { jobId: `ai-validation-${documentId}-${run}-${point.iteration}` })
      } else if (point.kind === 'redraft') {
        await app.queue.enqueue('clinical.ai_initial_draft', { ...base, targetSectionIds: point.targetSectionIds, nextIteration: point.nextIteration },
          { jobId: `ai-redraft-${documentId}-${run}-${point.nextIteration - 1}` })
      } else {
        await app.queue.enqueue('clinical.ai_initial_draft', point.fillEmptyOnly ? { ...base, fillEmptyOnly: true } : base, { jobId: `ai-initial-draft-${documentId}-resume-${run}` })
      }
    } catch (err) {
      app.log.warn({ err, documentId }, 'ai_initial_draft enqueue failed on resume')
      await app.prisma.document.update({
        where: { id: documentId },
        data:  { aiDraftState: 'failed' },
      }).catch(() => undefined)
      return reply.code(502).send({ error: 'enqueue_failed' })
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'ai_initial_draft_resumed',
      entityType: 'document',
      entityId:   documentId,
      details:    { sourcesTarget: sourceUploadIds.length, resumedAt: point.kind, ...(point.kind !== 'draft' && { iteration: point.kind === 'validation' ? point.iteration : point.nextIteration }) },
      ipAddress:  request.ip ?? null,
    })
    return { state: resumedState, resumed: true }
  })

  // --- GET /:documentId/ai-debug ------------------------------------------
  //
  // Verbose provenance dump for a single document — intended for support +
  // debugging. Returns the policy stack pinned at create time, the AI
  // prompt + best-practice records chosen, the attached sources with the
  // same "would-drop" filter the worker applies (non-PDF, exceeds cap,
  // blob missing), the current section rows + their aiConfidence + flags,
  // the drafting-pass log, and the last 50 ai-related audit events. The
  // client renders this as JSON with a Copy button so authors + support
  // can paste it into a bug report.
  //
  // Same access gate as /ai-draft-status: canSeeDocument.
  const MAX_SOURCE_BYTES_DEBUG = 20 * 1024 * 1024  // matches ai-initial-draft.ts

  app.get('/:documentId/ai-debug', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })

    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: {
        id: true, type: true, title: true, status: true,
        projectId: true, assigneeId: true, createdBy: true,
        templateId: true,
        currentVersionId: true,
        aiDraftState: true, smePrompt: true,
        aiConfidenceOverall: true, aiLastPassAt: true, aiLastPassNumber: true,
        policyVersionAtCreate: true,
        aiPromptRecordId: true,
        factSheet: true,
        aiCostLimit: true,
        createdAt: true, updatedAt: true,
      },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })

    // Policy stack — resolve the pinned trio + a snapshot of each row.
    const typePolicyRow = doc.policyVersionAtCreate !== null
      ? await app.prisma.documentTypePolicy.findFirst({
          where:  { docType: doc.type.replace(/-/g, '_'), version: doc.policyVersionAtCreate },
        })
      : await app.prisma.documentTypePolicy.findFirst({
          where:  { docType: doc.type.replace(/-/g, '_'), isCurrent: true, retiredAt: null },
        })

    const aiPromptRow = doc.aiPromptRecordId
      ? await app.prisma.aiPromptRecord.findUnique({ where: { id: doc.aiPromptRecordId } })
      : null

    const templateRow = doc.templateId
      ? await app.prisma.documentTemplate.findUnique({
          where: { id: doc.templateId },
          select: { id: true, type: true, label: true, sections: true },
        }).catch(() => null)
      : null

    // Attached sources — mirror the worker's would-drop filter so support
    // can see exactly why a source was ignored.
    const sourceLinks = await app.prisma.documentSource.findMany({
      where: { documentId },
      select: { uploadId: true, createdAt: true, role: true },
    })
    const uploadRows = sourceLinks.length > 0
      ? await app.prisma.documentUpload.findMany({
          where:  { id: { in: sourceLinks.map(l => l.uploadId) } },
          select: {
            id: true, fileName: true, contentType: true, fileSizeBytes: true,
            sourceCategory: true, status: true, virusScanStatus: true,
            title: true, blobKey: true, createdAt: true, parsedContent: true,
          },
        })
      : []
    const uploadsById = new Map(uploadRows.map(u => [u.id, u]))
    const sources = sourceLinks.map(link => {
      const u = uploadsById.get(link.uploadId)
      if (!u) {
        return {
          uploadId:    link.uploadId,
          role:        link.role ?? 'evidence',
          linkedAt:    link.createdAt.toISOString(),
          droppedBy:   'worker' as const,
          dropReason:  'upload_not_found' as const,
          dropDetail:  'DocumentSource row references a missing DocumentUpload.',
        }
      }
      const unsupported = sourceKind(u.fileName, u.contentType) === 'other'
      // The drafter reads a source's stored parse when it has a usable one, and only then skips the file's size
      // limit: a large protocol read from its parse is not dropped (it used to be reported as never seen).
      const exceedsCap  = u.fileSizeBytes > MAX_SOURCE_BYTES_DEBUG && !readsFromStoredText(u.parsedContent)
      const notConfirmed = u.status !== 'confirmed'
      const virusFailed  = u.virusScanStatus === 'failed'

      let dropReason: string | null = null
      let dropDetail: string | null = null
      if (notConfirmed) {
        dropReason = 'status_not_confirmed'
        dropDetail = `Upload status is '${u.status}' (worker only reads status='confirmed').`
      } else if (virusFailed) {
        dropReason = 'virus_scan_failed'
        dropDetail = `Virus scan returned '${u.virusScanStatus}'.`
      } else if (unsupported) {
        dropReason = 'unsupported_type'
        dropDetail = `Worker reads PDF, Word (.docx) and plain-text files (this upload is '${u.contentType}').`
      } else if (exceedsCap) {
        dropReason = 'exceeds_cap'
        dropDetail = `File is ${(u.fileSizeBytes / (1024 * 1024)).toFixed(1)} MB; cap is ${MAX_SOURCE_BYTES_DEBUG / (1024 * 1024)} MB.`
      }
      return {
        uploadId:        u.id,
        title:           u.title ?? null,
        fileName:        u.fileName,
        contentType:     u.contentType,
        fileSizeBytes:   u.fileSizeBytes,
        sourceCategory:  u.sourceCategory,
        status:          u.status,
        virusScanStatus: u.virusScanStatus,
        // Not the storage key or who linked it: the snapshot is shown to anyone who can open the document and
        // copied into bug reports (Copy JSON), and the panel uses neither.
        linkedAt:        link.createdAt.toISOString(),
        // evidence: facts are drawn from it; example: used for style and layout only.
        role:            link.role ?? 'evidence',
        willDrop:        dropReason !== null,
        dropReason,
        dropDetail,
      }
    })

    const pdfSourceCount         = sources.filter(s => !s.willDrop).length
    const droppedSourceCount     = sources.filter(s => s.willDrop).length
    const nonPdfSourceCount      = sources.filter(s => s.dropReason === 'unsupported_type').length

    // Section rows with confidence + flags (same shape the writer screen
    // renders).
    const sectionRows = doc.currentVersionId
      ? await app.prisma.sectionContent.findMany({
          where:  { documentVersionId: doc.currentVersionId },
          select: {
            sectionId: true, sectionNumber: true, sectionTitle: true,
            wordCount: true, aiConfidence: true, aiFlags: true,
            lastEditedBy: true, lastEditedAt: true,
            aiSpanCount: true, humanSpanCount: true,
          },
        })
      : []
    sectionRows.sort((a, b) => a.sectionId.localeCompare(b.sectionId, undefined, { numeric: true }))
    // Empty sections for "Draft the empty sections", by the drafter's own rule (section-has-content.ts: a section
    // cleared in the editor is empty; images and tables are content). Only sections with no words are read.
    const blankSectionIds = doc.currentVersionId
      ? (await app.prisma.sectionContent.findMany({
          where:  { documentVersionId: doc.currentVersionId, wordCount: 0 },
          select: { sectionId: true, contentHtml: true },
        }).catch(() => [] as Array<{ sectionId: string; contentHtml: string | null }>))
          .filter(r => !sectionHasContent(r.contentHtml)).map(r => r.sectionId)
      : []

    // Drafting passes (full log for the chain).
    const passRows = await app.prisma.aiDraftingPass.findMany({
      where:   { documentId },
      orderBy: { passNumber: 'asc' },
    })

    // Per-section drafting traces (migration 98) — most recent 200 for
    // this document, newest first. Grouped by section in the UI.
    const sectionDraftTraces = await app.prisma.aiSectionDraftTrace.findMany({
      where:   { documentId },
      orderBy: { draftedAt: 'desc' },
      take:    200,
    })

    // Fine-grained worker steps (migration 103) — oldest first so the
    // AI Debug panel reads as a story ("source loaded → prompt
    // assembled → §1 drafted → …"). The list sent is capped at the last 500 so a
    // runaway validation loop can't blow the response size; the build summary below
    // counts every step (allStepRows), or a long document's older runs dropped out of
    // its section counts, tokens and cost (seen: 672 steps, 4 of 6 runs counted).
    // Read once: the AI cost box below totals the same steps (spendFromSteps), which
    // used to read them all a second time.
    const allStepRows = await app.prisma.aiDraftStep.findMany({
      where:   { documentId },
      orderBy: { id: 'asc' },
    })
    const draftStepRows = allStepRows.slice(-500)
    const draftSteps = draftStepRows.map(s => ({
      id:        String(s.id),
      kind:      s.kind,
      message:   s.message,
      sectionId: s.sectionId,
      details:   s.details,
      elapsedMs: s.elapsedMs,
      timestamp: s.timestamp.toISOString(),
    }))

    // Build summary — aggregated over every step with token data.
    // Rolls up total tokens, estimated cost (per model via rate card),
    // call counts, sections drafted / errored, and total elapsed time.
    // The panel renders this as a header card so a writer gets the
    // "what did this draft cost" answer at a glance.
    const activeRateCard = await getActiveRateCard(app.prisma)
    const perModelTotals = new Map<string, { inputTokens: number; cachedTokens: number; outputTokens: number; calls: number }>()
    let totalInputTokens = 0
    let totalOutputTokens = 0
    let draftingCalls = 0
    let validationCalls = 0
    let autofillCalls = 0
    let lastStepAt:   Date | null = null
    const rollup = draftRollup(allStepRows)   // oldest first
    const facts = stepFacts(allStepRows)
    const byDesignSkipped = new Set(facts.byDesignSkippedSectionIds)

    // Source document read stats — fed from source_loaded / source_skipped
    // steps. One row per source (loaded or skipped) with its reason,
    // bytes, and category so the UI can show "N/M sources usable, X
    // dropped (non-PDF, exceeds cap, blob failure)" without a separate
    // query. The map dedupes per sourceId in case a resumed draft
    // re-emits the same source, and is cleared at every job_started so
    // it lists only the latest run's sources — a document re-drafted
    // after its sources were replaced would otherwise count old + new.
    interface SourceRead {
      sourceId:    string | null
      title:       string | null
      status:      'loaded' | 'skipped'
      reason?:     string
      bytes?:      number
      chars?:      number
      category?:   string | null
    }
    const sourcesSeen = new Map<string, SourceRead>()

    for (const s of allStepRows) {
      const d = (s.details ?? {}) as Record<string, unknown>
      const model  = typeof d.model         === 'string' ? d.model : null
      const inTok  = typeof d.inputTokens   === 'number' ? d.inputTokens  : 0
      const outTok = typeof d.outputTokens  === 'number' ? d.outputTokens : 0
      if (inTok > 0 || outTok > 0) {
        totalInputTokens  += inTok
        totalOutputTokens += outTok
        const key = model ?? 'unknown'
        const bucket = perModelTotals.get(key) ?? { inputTokens: 0, cachedTokens: 0, outputTokens: 0, calls: 0 }
        bucket.inputTokens  += inTok
        bucket.cachedTokens += typeof d.cachedTokens === 'number' ? d.cachedTokens : 0
        bucket.outputTokens += outTok
        bucket.calls        += 1
        perModelTotals.set(key, bucket)
      }
      if (s.kind === 'section_response')    draftingCalls   += 1
      if (s.kind === 'section_ai_call')     validationCalls += 1
      if (s.kind === 'tbd_autofill_run' && (inTok > 0 || outTok > 0)) autofillCalls += 1
      if (!lastStepAt || s.timestamp > lastStepAt) lastStepAt = s.timestamp

      if (s.kind === 'job_started') sourcesSeen.clear()
      if (s.kind === 'source_loaded' || s.kind === 'source_skipped') {
        const sourceId = typeof d.sourceId === 'string' ? d.sourceId : null
        // The step message starts with `Loaded "title" (…)` or
        // `Skipped "title" — …`. Pull the title between the quotes.
        const titleMatch = /"([^"]+)"/.exec(s.message)
        const title = titleMatch ? titleMatch[1]! : null
        const read: SourceRead = {
          sourceId,
          title,
          status:   s.kind === 'source_loaded' ? 'loaded' : 'skipped',
          bytes:    typeof d.bytes === 'number' ? d.bytes : undefined,
          chars:    typeof d.chars === 'number' ? d.chars : undefined,
          category: typeof d.category === 'string' ? d.category : null,
          reason:   s.kind === 'source_skipped'
            ? (typeof d.reason === 'string' ? d.reason
               : typeof d.contentType === 'string' ? `not a PDF (${d.contentType})`
               : typeof d.err === 'string' ? `blob read failed`
               : 'unknown reason')
            : undefined,
        }
        sourcesSeen.set(sourceId ?? `_${sourcesSeen.size}`, read)
      }
    }
    const sourcesList = Array.from(sourcesSeen.values())
    const loadedSources = sourcesList.filter(s => s.status === 'loaded')
    const skippedSources = sourcesList.filter(s => s.status === 'skipped')
    const skippedByReason = new Map<string, number>()
    for (const s of skippedSources) {
      const key = s.reason ?? 'unknown'
      skippedByReason.set(key, (skippedByReason.get(key) ?? 0) + 1)
    }
    const sourcesSummary = {
      attached:        sourcesList.length,
      loaded:          loadedSources.length,
      skipped:         skippedSources.length,
      totalBytes:      loadedSources.reduce((n, s) => n + (s.bytes ?? 0), 0),
      // Sources read from their stored text record chars, not bytes.
      totalChars:      loadedSources.reduce((n, s) => n + (s.bytes === undefined ? (s.chars ?? 0) : 0), 0),
      skippedByReason: Array.from(skippedByReason.entries()).map(([reason, count]) => ({ reason, count })),
      items:           sourcesList.slice(0, 30),  // cap for the header card
    }
    const perModel = Array.from(perModelTotals.entries()).map(([model, agg]) => ({
      model,
      inputTokens:  agg.inputTokens,
      outputTokens: agg.outputTokens,
      calls:        agg.calls,
      costUsd:      computeCostUsdWithCard(activeRateCard.rates, {
        model, inputTokens: agg.inputTokens, cachedTokens: agg.cachedTokens, outputTokens: agg.outputTokens,
      }),
    }))
    const totalCostUsd = perModel.reduce((n, m) => n + m.costUsd, 0)
    // The install's currency, so the summary's cost matches the AI cost box (it was always in US dollars).
    const cur = await localCurrency(app.prisma)
    const buildSummary = {
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd:  Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      totalCostLocal: toLocal(totalCostUsd, cur),
      currency:       cur.currency,
      aiCallCount:   draftingCalls + validationCalls + autofillCalls,
      draftingCalls,
      validationCalls,
      autofillCalls,
      sectionsDrafted: rollup.sectionsDrafted,
      sectionsErrored: rollup.sectionsErrored,
      sectionsSkipped: rollup.sectionsSkipped,
      runs:          rollup.runs,
      elapsedMs:     rollup.elapsedMs,
      startedAt:     rollup.startedAt?.toISOString() ?? null,
      lastStepAt:    lastStepAt?.toISOString() ?? null,
      rateCardVersion: activeRateCard.version,
      perModel,
      sources: sourcesSummary,
    }

    // Last 50 AI + section audit events for this document. audit_events
    // lives in raw SQL (not Prisma) per ADR 0002, so we read directly.
    // Includes:
    //   - draft chain: enqueued / skipped / completed, validation passes
    //   - section AI rewrite: ai_suggestion_requested, ai_prompt_undone
    //   - section ops: section_marked_complete, section_reverted,
    //     section_lock_* (acquired / stolen / force_released)
    // Each row carries full `details` JSON so support can see model,
    // intent, scope, promptSha256, promptChars for every section rewrite.
    const auditRows = await app.prisma.$queryRawUnsafe<Array<{
      id: bigint; action: string; actor_id: string; timestamp: Date; details: unknown
    }>>(
      `SELECT id, action, actor_id, timestamp, details
         FROM audit_events
        WHERE entity_type = 'document'
          AND entity_id   = $1
          AND action      IN (
            'ai_initial_draft_enqueued',
            'ai_initial_draft_skipped',
            'ai_initial_draft_blocked',
            'ai_initial_draft_completed',
            'ai_initial_draft_cancelled',
            'ai_initial_draft_paused',
            'ai_initial_draft_resumed',
            'ai_validation_pass_completed',
            'ai_validation_pass_skipped',
            'ai_suggestion_requested',
            'ai_prompt_undone',
            'ai_tbd_autofill_run',
            'section_marked_complete',
            'section_reverted',
            'section_lock_acquired',
            'section_lock_stolen',
            'section_lock_force_released'
          )
        ORDER BY timestamp DESC
        LIMIT 50`,
      documentId,
    ).catch(() => [])

    const sectionRules = (typePolicyRow?.sectionRules ?? aiPromptRow?.sectionRules ?? {}) as Record<string, unknown>

    const templateSections = Array.isArray(templateRow?.sections)
      ? (templateRow!.sections as Array<Record<string, unknown>>).length
      : 0

    const anthropicKey = await resolveAnthropicKey(app.prisma)
    // Live preflight snapshot — same checks the drafter runs. Surfaces
    // "what's missing right now" even when the state column isn't
    // 'blocked' (e.g. sources attached before the drafter runs) and
    // keeps the panel honest after an input is fixed in another tab.
    const preflight = await computeDraftPreflight(app.prisma, documentId)
    return {
      snapshotTakenAt: new Date().toISOString(),
      aiStubMode:      stubAllowed() && !anthropicKey,
      preflight,

      document: {
        id:                   doc.id,
        type:                 doc.type,
        title:                doc.title,
        status:               doc.status,
        projectId:            doc.projectId,
        templateId:           doc.templateId,
        currentVersionId:     doc.currentVersionId,
        aiDraftState:         doc.aiDraftState,
        smePrompt:            doc.smePrompt,
        aiConfidenceOverall:  doc.aiConfidenceOverall,
        aiLastPassNumber:     doc.aiLastPassNumber,
        aiLastPassAt:         doc.aiLastPassAt?.toISOString() ?? null,
        createdAt:            doc.createdAt.toISOString(),
        updatedAt:            doc.updatedAt.toISOString(),
      },

      // The study fact sheet the sections were drafted with (worker fact-sheet.ts); null without a build plan.
      factSheet: doc.factSheet ?? null,

      // The AI cost limit and what has been spent, in the install's currency (ai-cost.ts).
      cost: await (async () => {
        const limit = asCostLimit(doc.aiCostLimit)
        const spend = spendFromSteps(allStepRows, activeRateCard.rates)
        return {
          currency: cur.currency, rateMissing: cur.rateMissing, spent: toLocal(spend.totalUsd, cur), spentUsd: spend.totalUsd,
          limit: limit ? { amount: toLocal(limit.usd, cur), usd: limit.usd } : null,
          reached: !!limit && limitReached(spend, limit),
          // Only a PM or an admin, and only to raise a limit the document already has (set at New Document).
          canSetLimit: !!limit && hasAnyRole(request.user!, 'pm', 'admin', 'tenant-admin'),
        }
      })(),

      policy: {
        pinnedVersionAtCreate: doc.policyVersionAtCreate,
        current: typePolicyRow ? {
          id:                 typePolicyRow.id,
          docType:            typePolicyRow.docType,
          version:            typePolicyRow.version,
          isCurrent:          typePolicyRow.isCurrent,
          templateId:         typePolicyRow.templateId,
          checklistTemplateId: typePolicyRow.checklistTemplateId,
          guidelineKey:       (typePolicyRow as { guidelineKey?: string | null }).guidelineKey ?? null,
          smePromptChars:     typePolicyRow.body.length,
          sectionRuleGroupCount: Object.keys(sectionRules).length,
          effectiveDate:      typePolicyRow.effectiveDate.toISOString(),
          retiredAt:          typePolicyRow.retiredAt?.toISOString() ?? null,
        } : null,
      },

      aiPromptRecord: aiPromptRow ? {
        id:                 aiPromptRow.id,
        docType:            aiPromptRow.docType,
        version:            aiPromptRow.version,
        status:             aiPromptRow.status,
        smePromptChars:     aiPromptRow.body.length,
        sectionRuleGroupCount: Object.keys((aiPromptRow.sectionRules ?? {}) as Record<string, unknown>).length,
        approvedAt:         aiPromptRow.approvedAt?.toISOString() ?? null,
        effectiveDate:      aiPromptRow.effectiveDate?.toISOString() ?? null,
      } : null,

      template: templateRow ? {
        id:            templateRow.id,
        type:          templateRow.type,
        label:         templateRow.label,
        sectionCount:  templateSections,
      } : null,

      sources: {
        totalLinked:          sources.length,
        usableByDrafter:      pdfSourceCount,
        droppedByDrafter:     droppedSourceCount,
        nonPdfDropped:        nonPdfSourceCount,
        items:                sources,
      },

      sections: sectionRows.map(s => {
        // Count how many AI rewrites touched this section — reads from
        // the audit tail. Surfaces "which sections did authors touch
        // with AI" without the debug panel having to parse auditTail.
        let aiSuggestCount = 0
        let lastAiModel: string | null = null
        let lastAiAt: string | null    = null
        let lastAiIntent: string | null = null
        for (const a of auditRows) {
          if (a.action !== 'ai_suggestion_requested') continue
          const d = a.details as { sectionId?: string; aiModel?: string; intent?: string } | null
          if (!d || d.sectionId !== s.sectionId) continue
          aiSuggestCount++
          if (!lastAiAt) {
            lastAiAt     = a.timestamp.toISOString()
            lastAiModel  = d.aiModel ?? null
            lastAiIntent = d.intent ?? null
          }
        }
        return {
          sectionId:      s.sectionId,
          sectionNumber:  s.sectionNumber,
          sectionTitle:   s.sectionTitle,
          wordCount:      s.wordCount,
          aiConfidence:   s.aiConfidence,
          aiFlags:        s.aiFlags,
          aiSpanCount:    s.aiSpanCount,
          humanSpanCount: s.humanSpanCount,
          lastEditedBy:   s.lastEditedBy,
          lastEditedAt:   s.lastEditedAt?.toISOString() ?? null,
          aiSuggestCount,
          lastAiAt,
          lastAiModel,
          lastAiIntent,
        }
      }),

      draftingPasses: passRows.map(p => ({
        passNumber:      p.passNumber,
        startedAt:       p.startedAt.toISOString(),
        finishedAt:      p.finishedAt?.toISOString() ?? null,
        sectionsFlagged: p.sectionsFlagged,
        confidenceAfter: p.confidenceAfter,
        modelUsed:       p.modelUsed,
        flagsJson:       p.flagsJson,
      })),

      // Per-section drafting traces (migration 98) — one row per AI section
      // commit, showing which source documents were in the model's context
      // and what model was used. Grouped by sectionId so the UI can expand
      // a section and see every commit for it (most recent first). Capped
      // to 200 rows per document so a long-running validation loop doesn't
      // balloon the response; the UI can also drill into a single section
      // via GET /documents/:id/sections/:sectionId/ai-traces if needed.
      sectionDraftTraces: sectionDraftTraces.map(t => ({
        id:               t.id,
        sectionId:        t.sectionId,
        sectionNumber:    t.sectionNumber,
        sectionTitle:     t.sectionTitle,
        model:            t.model,
        sourceIds:        t.sourceIds,
        sourceTitles:     t.sourceTitles,
        // True: sourceIds are the sources this section used. False (drafts made before usage was recorded, or the
        // drafter didn't say; promptCharCount is 0): sourceIds are everything attached, not what was used.
        sourceUsageRecorded: t.promptCharCount > 0,
        promptCharCount:  t.promptCharCount,
        outputCharCount:  t.outputCharCount,
        draftedAt:        t.draftedAt.toISOString(),
      })),

      // Fine-grained worker activity (migration 103). Oldest first.
      // Rendered as the "Worker activity" play-by-play in AI Debug.
      draftSteps,
      // Over every step, not just the 500 listed (ai-draft-rollup.ts stepFacts).
      stepFacts: facts,
      // Empty sections a "Draft the empty sections" run would draft: blank, and not empty on purpose.
      emptySectionIds: blankSectionIds.filter(id => !byDesignSkipped.has(id)),
      // Rolled-up build summary — token totals, cost estimate, call
      // counts, elapsed — computed from draftSteps + the active rate
      // card. Powers the "Build summary" header card.
      buildSummary,

      auditTail: auditRows.map((a: { id: bigint; action: string; actor_id: string; timestamp: Date; details: unknown }) => ({
        auditId:   String(a.id),
        timestamp: a.timestamp.toISOString(),
        action:    a.action,
        details:   a.details,
      })),
    }
  })

  app.post('/:documentId/restore', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = restoreSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    // Check every requested section exists in the version it is restored from, on this document,
    // before queuing (CW-094): the worker used to fail on it later and the user never saw why.
    const versionIds = [...new Set(parsed.data.sections.map(s => s.fromVersionId))]
    const sourceVersions = await app.prisma.documentVersion.findMany({
      where:  { id: { in: versionIds }, documentId },
      select: { id: true, versionNumber: true, sections: { select: { sectionId: true, contentHtml: true } } },
    })
    const byId = new Map(sourceVersions.map(v => [v.id, v]))
    const missing = parsed.data.sections.filter(s => !byId.get(s.fromVersionId)?.sections.some(x => x.sectionId === s.sectionId))
    if (missing.length > 0) {
      return reply.code(400).send({
        error:   'restore_sections_missing',
        message: `These sections are not in the chosen version: ${missing
          .map(s => `${s.sectionId} (${byId.get(s.fromVersionId)?.versionNumber ?? 'unknown version'})`).join(', ')}.`,
        missing,
      })
    }

    // A section whose content in the chosen version is already what the document holds now has nothing to
    // restore. Without this a restore of it still made a new version, and nothing looked different.
    const docRow = await app.prisma.document.findUnique({ where: { id: documentId }, select: { currentVersionId: true } })
    const current = docRow?.currentVersionId
      ? await app.prisma.documentVersion.findUnique({
          where:  { id: docRow.currentVersionId },
          select: { versionNumber: true, sections: { select: { sectionId: true, contentHtml: true } } },
        })
      : null
    if (current) {
      const currentBySection = new Map(current.sections.map(x => [x.sectionId, x.contentHtml]))
      const same = parsed.data.sections.filter(sec => {
        const chosen = byId.get(sec.fromVersionId)?.sections.find(x => x.sectionId === sec.sectionId)
        return chosen !== undefined && currentBySection.get(sec.sectionId) === chosen.contentHtml
      })
      if (same.length > 0) {
        return reply.code(400).send({
          error:   'restore_sections_unchanged',
          message: `These sections already match the current version (${current.versionNumber}), so there is nothing to restore: ${same
            .map(sec => `${sec.sectionId} (from ${byId.get(sec.fromVersionId)?.versionNumber ?? 'unknown version'})`).join(', ')}. Untick them.`,
          unchanged: same,
        })
      }
    }

    const job = await app.prisma.versionRestoreJob.create({
      data: {
        sourceDocumentId: documentId,
        sectionsRestored: parsed.data.sections as unknown as object,
        reason: parsed.data.reason,
        status: 'pending',
        createdBy: request.user!.id,
      },
    })

    // Enqueue to the worker. Keeps the HTTP response fast + lets the
    // worker reason about chain-of-section-copies without racing other
    // writers (one worker concurrency on this queue).
    await app.queue.enqueue('clinical.restore_version', {
      jobId: job.id,
      documentId,
      actorId: request.user!.id,
    }).catch(err => {
      // Queue unavailable (dev — no Redis). Job stays 'pending'; a manual
      // retry via the admin API can poke it later.
      app.log.warn({ err, jobId: job.id }, 'restore_version enqueue failed — job stays pending')
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'version_restore_initiated',
      entityType: 'document',
      entityId: documentId,
      details: {
        jobId: job.id,
        sections: parsed.data.sections,
        reason: parsed.data.reason,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(202).send({ jobId: job.id, status: 'pending' })
  })

  // Submit for review — each author (R) submits their own part. The caller must
  // hold an active R row on the document (on a document with no R rows yet, its
  // assignee submits alone); anyone else gets 403. Every submission must pass the
  // mandatory-checklist gate (Gate C). The caller's R rows are marked submitted;
  // the document moves to in_review only once every active R has submitted —
  // until then the answer is 202 with the authors still to submit.
  app.post('/:documentId/submit-for-review', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })

    const actor = request.user!
    // Auditors are a view-only role, even if they were given an R row.
    if (onlyRolesIn(actor, ['auditor', 'read-only', 'qc'])) return reply.code(403).send(SUBMIT_FORBIDDEN)
    const authorRows = await app.prisma.documentRaci.findMany({
      where:  { documentId, letter: 'R', removedAt: null },
      select: { id: true, userId: true, sectionId: true, submittedAt: true, rejectedAt: true },
    })
    const ownRows = authorRows.filter(r => r.userId === actor.id)
    const soleAssignee = authorRows.length === 0 && doc.assigneeId === actor.id && !onlyRolesIn(actor, NEVER_AUTHOR_ROLES)
    if (ownRows.length === 0 && !soleAssignee) return reply.code(403).send(SUBMIT_FORBIDDEN)

    const from = doc.status as DocumentStatus
    // Idempotent re-submit: already in review → return the document unchanged.
    if (from === 'in_review') {
      return doc
    }
    if (from !== 'not_started' && !canTransitionDocument(from, 'in_review')) {
      const err = new InvalidDocumentTransitionError(from, 'in_review')
      return reply.code(409).send({ error: 'invalid_transition', message: err.message })
    }
    const locked = await authoringLock(documentId)
    if (locked) return reply.code(409).send(locked)

    // No open comments go into review: the author resolves every one first, so a new round never starts
    // with the last round's backlog (SME decision, 2026-11-25). Applies to each author's submission.
    const openComments = await countUnresolvedComments(app.prisma, documentId)
    if (openComments > 0) return reply.code(409).send(commentsUnresolved(openComments, 'you submit the document for review'))

    // The mandatory checklist no longer blocks Submit for review: submitting signs the document, and in the
    // sign-as-work-finishes flow the checklist blocks no signature (SME decision, 2026-12-01). Pending items
    // stay visible on the checklist and in the Final Document's compliance appendix.

    // This author's part: every active R row they hold (whole document and/or
    // particular sections). Re-submitting an already-submitted part is a no-op.
    const submitBody = submitBodySchema.safeParse(request.body ?? {}).data
    const reviewAssignment = { reviewType: submitBody?.reviewType ?? null, reviewers: submitBody?.reviewers ?? [] }
    const toMark = ownRows.filter(r => !r.submittedAt && !r.rejectedAt).map(r => r.id)

    // A past review due date is refused before anything is submitted or signed.
    const dueRawEarly = submitBody?.dueDate
    if (dueRawEarly) {
      const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(dueRawEarly) ? `${dueRawEarly}T00:00:00.000Z` : dueRawEarly)
      if (!Number.isNaN(d.getTime()) && isPastDay(d.toISOString())) return reply.code(422).send(DATE_IN_PAST)
    }

    // Submitting signs the document as Author (Authored), bound to the content as it is now. The first submit
    // opens the signature chain; an Author who already signed in this round isn't asked again.
    const runningChain = await activeWorkflowChain(app.prisma, documentId)
    // (Not while Author signing is off: authorReviewerEsignEnabled(), workflow-chain.ts. Submitting is still recorded.)
    const needsSignature = authorReviewerEsignEnabled()
      && (toMark.length > 0 || soleAssignee) && !hasSigned(runningChain?.records ?? [], actor.id, 'authored')
    let authorSignature: Awaited<ReturnType<typeof recordWorkflowSignature>> | null = null
    if (needsSignature) {
      const credential = await checkSignerCredential(app, { actor, documentId, password: submitBody?.password, ipAddress: request.ip ?? null })
      if (!credential.ok) return reply.code(credential.status).send(credential.body)
      authorSignature = await recordWorkflowSignature(app, {
        documentId, actorId: actor.id, meaning: 'authored', passwordHash: credential.passwordHash,
        input: { password: submitBody!.password!, localTime: submitBody?.localTime ?? new Date().toISOString(), deviceInfo: submitBody?.deviceInfo },
        ipAddress: request.ip ?? null,
      })
      await app.audit.append(signatureAuditEntry({
        documentId, actorId: actor.id, ipAddress: request.ip ?? null, complete: false, record: authorSignature.record,
        documentHash: authorSignature.documentHash, versionAtSigning: authorSignature.versionAtSigning, extra: { trigger: 'submit_for_review' },
      }))
    }

    const now = new Date()
    if (toMark.length > 0) {
      await app.prisma.documentRaci.updateMany({ where: { id: { in: toMark } }, data: { submittedAt: now } })
      await app.audit.append({
        timestamp: now.toISOString(),
        actorId: actor.id,
        action: 'document_part_submitted',
        entityType: 'document',
        entityId: documentId,
        details: { raciIds: toMark, sections: ownRows.map(r => r.sectionId ?? 'whole_document'), ...reviewAssignment },
        ipAddress: request.ip ?? null,
      })
    }

    // UX gate: not_started is the day-one state for a brand-new document.
    // The strict state machine requires not_started → in_authoring → in_review,
    // but the UI's "Submit for review" button is the only path a writer takes
    // on a demo document, so collapse both hops here. Audit captures the
    // implicit in_authoring step so Part 11 reviewers still see the trail.
    if (from === 'not_started') {
      await app.prisma.document.update({
        where: { id: documentId },
        data: { status: 'in_authoring' },
      })
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: actor.id,
        action: 'document_status_changed',
        entityType: 'document',
        entityId: documentId,
        details: { from: 'not_started', to: 'in_authoring', implicit: true },
        ipAddress: request.ip ?? null,
      })
      await noteAuthoringStarted(app, { documentId, actorId: actor.id, ipAddress: request.ip ?? null })
    }

    // Other authors who still have to submit their part → stay in authoring.
    const pendingIds = Array.from(new Set(
      authorRows.filter(r => r.userId !== actor.id && !r.submittedAt && !r.rejectedAt).map(r => r.userId),
    ))
    if (pendingIds.length > 0) {
      const pendingUsers = await app.prisma.user.findMany({ where: { id: { in: pendingIds } }, select: { id: true, name: true } })
      const nameOf = new Map(pendingUsers.map(u => [u.id, u.name]))
      return reply.code(202).send({
        id:             documentId,
        status:         'in_authoring',
        partSubmitted:  true,
        pendingAuthors: pendingIds.map(id => ({ userId: id, name: nameOf.get(id) ?? id })),
      })
    }

    // Review due date from the Submit-for-review panel ('YYYY-MM-DD' or ISO).
    // Kept only when it parses; stored as UTC midnight of that day.
    const dueRaw = submitBody?.dueDate
    const dueDate = dueRaw ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(dueRaw) ? `${dueRaw}T00:00:00.000Z` : dueRaw) : null
    const reviewDueAt = dueDate && !Number.isNaN(dueDate.getTime()) ? dueDate : null
    if (reviewDueAt && isPastDay(reviewDueAt.toISOString())) return reply.code(422).send(DATE_IN_PAST)

    // Every Author has submitted: into review (shared with a RACI change that leaves every Author submitted).
    const updated = await moveToReview(app, svc, {
      documentId, doc, from, actorId: actor.id, ipAddress: request.ip ?? null, reviewAssignment, reviewDueAt, trigger: 'submit',
    })
    return updated
  })

  // Deadlines after creation and submit. The target completion date is the PM's, and can
  // be cleared because it was optional at creation. The review due date is the authors',
  // and only means something while the document is in review. Both stop once the document
  // is signed or the project closed. Dates are calendar days, stored as UTC midnight.
  const deadlineState = async (documentId: string, actor: AuthenticatedUser) => {
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { projectId: true, status: true, targetCompletionDate: true, reviewDueAt: true },
    })
    if (!doc) return null
    const [project, visible, isAuthor] = await Promise.all([
      app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true } }),
      visibleProjectIdsForUser(app.prisma, actor),
      actorIsDocumentAuthor(app.prisma, actor, documentId),
    ])
    const open = project?.status !== 'closed' && doc.status !== 'signed'
    const pmHere = hasAnyRole(actor, 'pm') && (visible === 'all' || visible.has(doc.projectId))
    const inReview = doc.status === 'in_review' || doc.status === 'crm_in_progress'
    return { doc, pmHere, isAuthor, open, inReview }
  }

  app.get('/:documentId/deadlines/access', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const state = await deadlineState(documentId, request.user!)
    if (!state) return reply.code(404).send({ error: 'not_found' })
    return {
      canEditTarget:    state.pmHere && state.open,
      canEditReviewDue: state.isAuthor && state.open && state.inReview,
    }
  })

  app.patch('/:documentId/target-date', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = targetDateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const state = await deadlineState(documentId, request.user!)
    if (!state || !state.pmHere) return reply.code(404).send({ error: 'not_found' })
    if (!state.open) return reply.code(409).send(DEADLINE_LOCKED)

    const from = dayOf(state.doc.targetCompletionDate)
    const to = parsed.data.date
    if (from === to) return { targetCompletionDate: state.doc.targetCompletionDate?.toISOString() ?? null }
    if (to && isPastDay(to)) return reply.code(422).send(DEADLINE_IN_PAST)

    const updated = await app.prisma.document.update({
      where: { id: documentId },
      data: { targetCompletionDate: to ? new Date(`${to}T00:00:00.000Z`) : null },
      select: { targetCompletionDate: true },
    })
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_target_date_changed',
      entityType: 'document',
      entityId: documentId,
      details: { from, to },
      ipAddress: request.ip ?? null,
    })
    return { targetCompletionDate: updated.targetCompletionDate?.toISOString() ?? null }
  })

  app.patch('/:documentId/review-due-date', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = reviewDueSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const state = await deadlineState(documentId, request.user!)
    if (!state) return reply.code(404).send({ error: 'not_found' })
    if (!state.isAuthor) {
      return reply.code(403).send({ error: 'deadline_forbidden', message: 'Only an author (R) on this document can change the review due date.' })
    }
    if (!state.open) return reply.code(409).send(DEADLINE_LOCKED)
    if (!state.inReview) {
      return reply.code(409).send({ error: 'not_in_review', message: 'The review due date can only be changed while the document is in review.' })
    }

    const from = dayOf(state.doc.reviewDueAt)
    const to = parsed.data.date
    if (from === to) return { reviewDueAt: state.doc.reviewDueAt?.toISOString() ?? null }
    if (isPastDay(to)) return reply.code(422).send(DEADLINE_IN_PAST)

    const updated = await app.prisma.document.update({
      where: { id: documentId },
      data: { reviewDueAt: new Date(`${to}T00:00:00.000Z`) },
      select: { reviewDueAt: true },
    })
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_review_due_changed',
      entityType: 'document',
      entityId: documentId,
      details: { from, to },
      ipAddress: request.ip ?? null,
    })
    return { reviewDueAt: updated.reviewDueAt?.toISOString() ?? null }
  })

  // Generic status transition — the submit-for-review above is a convenience
  // shortcut for the most common path, but reviewers / signers need the
  // full state machine (bounces, approvals, etc.).
  app.post('/:documentId/transition', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (await actorIsOnlyInformed(app.prisma, request.user!, documentId)) return reply.code(403).send(INFORMED_READ_ONLY)
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = transitionSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })

    const from = doc.status as DocumentStatus
    const to = parsed.data.to
    // Into review only through submit-for-review: authors (R) only, each their
    // own part, behind the mandatory-checklist gate.
    if (to === 'in_review') {
      return reply.code(409).send({
        error:   'use_submit_for_review',
        message: "A document goes to review when every author (R) has submitted their part — use Submit for review.",
      })
    }
    // The QC step has its own routes and checks (qc-step.ts, and the QC's Release / Send back on their RACI row).
    if (to === 'in_qc' || to === 'qc_released' || from === 'in_qc' || from === 'qc_released') {
      return reply.code(409).send({
        error:   'use_qc_step',
        message: 'The QC step has its own actions: Send to QC and Send to approval for the lead author, Release and Send back to author for QC.',
      })
    }
    if (!canTransitionDocument(from, to)) {
      const err = new InvalidDocumentTransitionError(from, to)
      return reply.code(409).send({ error: 'invalid_transition', message: err.message })
    }
    // Each move belongs to one role (action table rows 11, 12, 14, 18, 27, 28; CW-006): the generic route
    // is no way around the dedicated routes' own checks. Admins, PMs and auditors never move a document.
    const allowedLetters = lettersForTransition(from, to)
    if (!(await actorHoldsLetter(app.prisma, request.user!, documentId, allowedLetters))) {
      return reply.code(403).send(transitionForbidden(allowedLetters))
    }

    // Approval starts only with every comment resolved, whichever route gets it there.
    if (to === 'pending_signature') {
      const unresolved = await countUnresolvedComments(app.prisma, documentId)
      if (unresolved > 0) return reply.code(409).send(commentsUnresolved(unresolved))
    }

    // A document becomes Signed only through a completed e-signature chain
    // (AC-A-045 / AC-A-046) — the last signature sets it. A status change can't
    // mark it signed without that chain.
    if (to === 'signed') {
      const completeChain = await app.prisma.signatureChain.findFirst({
        where:  { documentId, status: 'complete' },
        select: { id: true },
      })
      if (!completeChain) {
        return reply.code(409).send({
          error:   'signature_chain_incomplete',
          message: 'A document is signed by completing its e-signature chain, not by a status change.',
        })
      }
    }

    const updated = await app.prisma.document.update({
      where: { id: documentId },
      data: { status: to },
    })
    if (from === 'not_started') {
      await noteAuthoringStarted(app, { documentId, actorId: request.user!.id, ipAddress: request.ip ?? null })
    }

    // Review-bounce auto-snapshot: any transition from a non-authoring state
    // *into* in_authoring means the document is "coming back for edits" —
    // from a reviewer bounce, a CRM bounce, or a signer refusal. Per the
    // new versioning policy (Oct 2026), each of these creates a new
    // DocumentVersion so the previous reviewed/signed state is preserved
    // as its own row and the author edits a fresh in-place-mutable version.
    let snapshotVersion: Awaited<ReturnType<DocumentService['createVersionSnapshot']>>['version'] | null = null
    if (to === 'in_authoring' && from !== 'in_authoring' && from !== 'not_started') {
      // A new round: authors submit again, reviewers and approvers review / approve again.
      await resetRaciRound(app.prisma, documentId)
      const reason =
        from === 'in_review'          ? 'review_bounce' :
        from === 'crm_in_progress'    ? 'crm_bounce' :
        from === 'pending_signature'  ? 'signature_bounce' :
        'explicit'                                           // defensive
      const snap = await svc.createVersionSnapshot({
        documentId,
        createdBy: request.user!.id,
        reason,
        note: parsed.data.reason,
      })
      snapshotVersion = snap.version
    }

    // Auto-advance stage on status transitions that imply a stage move.
    // Stage only moves forward: a status bounce never rewinds the stepper.
    //   in_review → crm_in_progress   ⇒ stage → crm
    //   pending_signature → signed    ⇒ stage → final_output
    // The in_review entry itself is handled by /submit-for-review (above).
    let stageMove: { from: string; to: string } | null = null
    if (to === 'crm_in_progress') {
      stageMove = await svc.advanceStageTo({ documentId, target: 'crm' })
    } else if (to === 'signed') {
      stageMove = await svc.advanceStageTo({ documentId, target: 'final_output' })
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_status_changed',
      entityType: 'document',
      entityId: documentId,
      details: {
        from,
        to,
        reason: parsed.data.reason ?? null,
        snapshotVersionId:     snapshotVersion?.id ?? null,
        snapshotVersionNumber: snapshotVersion?.versionNumber ?? null,
        stageFrom:             stageMove?.from ?? null,
        stageTo:               stageMove?.to ?? null,
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // Explicit stage advance — PRD-A-010 linear stage-gated progression.
  // The /submit-for-review and /transition endpoints auto-advance when
  // real status events fire; this endpoint is the manual escape hatch
  // for stage moves that don't line up with a status change (e.g.
  // Study Start-Up → During Study → Post-Study are authoring-time
  // milestones that don't flip the document's status).
  // Adds the template's empty headings to a document created without any. For its authors and the project's
  // PMs: it adds no content, and a PM gets the same headings when creating a document. Not for a document
  // whose hash is bound to signatures, or in a closed project. A document in review is allowed, since
  // nothing written is touched and otherwise it can't be reviewed by section.
  app.post('/:documentId/apply-template', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, type: true, status: true, projectId: true, deletedAt: true, currentVersionId: true, currentVersion: { select: { versionNumber: true, contentHash: true } } },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    const allowed = await actorCanEditDocumentContent(app.prisma, request.user!, documentId)
      || await actorManagesProject(app.prisma, request.user!, doc.projectId)
    if (!allowed) {
      return reply.code(403).send({ error: 'template_apply_forbidden', message: "Only this document's authors or a project manager on its project can apply the template." })
    }
    if (SIGNATURE_BOUND_STATUSES.has(doc.status)) {
      return reply.code(409).send({ error: 'signature_bound', message: 'This document is awaiting signature or signed, so its sections cannot change.' })
    }
    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true, submissionCountries: true } })
    if (project?.status === 'closed') return reply.code(409).send(authoringLockReason(doc.status, project.status))
    if (!doc.currentVersionId || !doc.currentVersion) return reply.code(409).send({ error: 'no_current_version', message: 'This document has no current version.' })

    const sections = await resolveTemplateSections(app.prisma, doc.type, project?.submissionCountries ?? [], (err) => {
      app.log.warn({ err, type: doc.type }, 'document template lookup failed — using built-in sections')
    })
    if (sections.length === 0) return reply.code(422).send({ error: 'no_template', message: 'There is no template for this document type.' })

    const added = await addTemplateSections(app.prisma, doc.currentVersionId, sections)
    if (!added) return reply.code(409).send({ error: 'already_has_sections', message: 'This document already has sections.' })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_template_applied',
      entityType: 'document',
      entityId: documentId,
      details: { source: 'action', versionNumber: doc.currentVersion.versionNumber, sectionCount: added.sectionCount, hashBefore: doc.currentVersion.contentHash, hashAfter: added.contentHash },
      ipAddress: request.ip ?? null,
    })
    return reply.code(201).send({ sectionCount: added.sectionCount })
  })

  app.post('/:documentId/advance-stage', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    // Moving the stepper forward is the Author's act, like submitting for review (action table rows 6
    // and 11; CW-006): admins, PMs and every other letter only read. Informed gets its own message.
    if (await actorIsOnlyInformed(app.prisma, request.user!, documentId)) return reply.code(403).send(INFORMED_READ_ONLY)
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) {
      return reply.code(403).send({ error: 'advance_stage_forbidden', message: 'Only the Author (R) on this document can move it to the next stage.' })
    }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)

    // Gate B — all mandatory items for stages ≤ current must be complete
    // or waived before the stepper moves forward. 409 with the blocking
    // list if not. The underlying advanceStage() does its own stage-order
    // + terminal checks after this.
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { stage: true, status: true, deletedAt: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (doc.status === 'signed') {
      return reply.code(409).send({ error: 'document_signed', message: 'This document is signed, so its stage can no longer be moved.' })
    }
    if (isDbStage(doc.stage)) {
      const gate = await checkStageAdvanceGate(app.prisma, documentId, doc.stage)
      if (!gate.ok) {
        return reply.code(409).send(blockedBody('stage_advance', gate))
      }
    }

    try {
      const result = await svc.advanceStage({
        documentId,
        actorId: request.user!.id,
      })

      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: request.user!.id,
        action: 'document_stage_advanced',
        entityType: 'document',
        entityId: documentId,
        details: {
          from: result.from,
          to: result.to,
          fromLabel: STAGE_LABELS[result.from],
          toLabel: STAGE_LABELS[result.to],
        },
        ipAddress: request.ip ?? null,
      })

      const doc = await app.prisma.document.findUnique({
        where: { id: documentId },
        include: { currentVersion: { select: { versionNumber: true } } },
      })
      if (!doc) return reply.code(404).send({ error: 'not_found' })
      return documentShapeMeta({ ...doc, version: doc.currentVersion?.versionNumber })
    } catch (err: unknown) {
      if (err instanceof StageAdvanceError) {
        if (err.reason === 'terminal') return reply.code(422).send({ error: 'terminal', message: err.message })
        if (err.message === 'document_not_found') return reply.code(404).send({ error: 'not_found' })
        return reply.code(422).send({ error: 'invalid_stage', message: err.message })
      }
      throw err
    }
  })

  // Read-only: what the next stage would be, labels, and whether the
  // document is already terminal. Lets the UI render the Advance button
  // with the right label without hard-coding the stage order on the client.
  app.get('/:documentId/stage', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, stage: true, deletedAt: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })

    const current: DbStage | null = isDbStage(doc.stage) ? doc.stage : null
    const next = current ? nextStage(current) : null
    return {
      documentId: doc.id,
      current:      current ? dbStageToUi(current)  : null,
      currentLabel: current ? STAGE_LABELS[current] : null,
      next:         next    ? dbStageToUi(next)     : null,
      nextLabel:    next    ? STAGE_LABELS[next]    : null,
      terminal:     next === null,
    }
  })

  // Explicit "Create new version" — snapshots the current section set into
  // a brand-new DocumentVersion row. Normal section saves mutate in place;
  // this endpoint is how a user asks for a checkpoint.
  app.post('/:documentId/versions', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (await documentProjectIsClosed(app.prisma, documentId)) return reply.code(423).send(PROJECT_CLOSED)
    const bodySchema = z.object({
      label: z.enum(['Draft', 'For Review', 'Final']).optional(),
      note:  z.string().max(500).optional(),
    })
    const parsed = bodySchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)

    const snap = await svc.createVersionSnapshot({
      documentId,
      createdBy: request.user!.id,
      label: parsed.data.label,
      reason: 'explicit',
      note:   parsed.data.note,
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_version_created',
      entityType: 'document',
      entityId: documentId,
      details: {
        reason: 'explicit',
        versionId:     snap.version.id,
        versionNumber: snap.version.versionNumber,
        label:         snap.version.label,
        note:          parsed.data.note ?? null,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(snap.version)
  })

  // Admin override of a document's TA (FR-A-002: set at creation, changeable
  // only by Admin). The new TA must be an active master-list tag; the change
  // is audited with before/after values.
  const taChangeSchema = z.object({
    therapeuticArea: z.string().min(1),
    reason: z.string().max(500).optional(),
  })

  app.patch('/:documentId/therapeutic-area', { preHandler: requireAuth({ roles: ['admin'], modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = taChangeSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (sameTa(parsed.data.therapeuticArea, doc.therapeuticArea)) return documentShapeMeta({ ...doc })

    const therapeuticArea = await findActiveTaLabel(app.prisma, parsed.data.therapeuticArea)
    if (!therapeuticArea) return reply.code(400).send(invalidTaBody(parsed.data.therapeuticArea))

    const updated = await app.prisma.document.update({
      where: { id: documentId },
      data: { therapeuticArea },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_therapeutic_area_changed',
      entityType: 'document',
      entityId: documentId,
      details: { from: doc.therapeuticArea, to: therapeuticArea, reason: parsed.data.reason ?? null },
      ipAddress: request.ip ?? null,
    })

    return documentShapeMeta({ ...updated })
  })

  // AI Suggest — thin wrapper over AI Gateway. Resolves (projectId,
  // sectionNumber+title) → a prompt and dispatches to the gateway.
  // Returns the raw gateway ChatResult; the UI shows accept/reject.
  // When ANTHROPIC_API_KEY is set, this calls real Anthropic; otherwise
  // deterministic stub (Arc 8.1).
  const aiSuggestSchema = z.object({
    intent: z.enum(['draft_from_source', 'tighten', 'explain', 'custom', 'edit']),
    customPrompt: z.string().min(1).max(2000).optional(),
    // 'edit' (editor prompt box): the section as it stands in the editor, unsaved changes included
    currentContent: z.string().max(200_000).optional(),
    // Selection scope — when the editor has text selected, UI passes the
    // highlighted passage here. If present, the AI returns only the
    // revised passage (not the whole section) and the UI swaps it in
    // place. Keeps edits surgical and avoids collateral changes.
    selectionText: z.string().max(200_000).optional(),
    // Context scope — user-chosen via the scope selector chip. Controls
    // which content the LLM sees for this prompt (one-shot, per prompt).
    // 'section' (default) — just this section's HTML
    // 'document'          — all sections' HTML concatenated with headers
    // 'source'            — list of linked source document titles (full
    //                       text attachment not yet wired; placeholder note)
    scope: z.enum(['section', 'document', 'source']).optional(),
    // When the user attaches specific source files via the composer's
    // paperclip (web/src/panels/AIChatPanel.tsx), their upload ids land
    // here. If present AND non-empty, scope is force-set to 'source' and
    // the context attachment narrows to only these uploads (not every
    // linked SourceDocument on the doc). An empty array behaves like
    // scope='source' with no filter — same as the chip did.
    attachedSourceIds: z.array(z.string().min(1)).max(20).optional(),
    // With attached files: also send the files this section cites (only the attached ones otherwise).
    includeCitedSources: z.boolean().optional(),
    model: z.string().optional(),            // omitted -> the engine saved in Admin Panel -> AI Engine
  }).refine(b => b.intent !== 'edit' || !!b.customPrompt?.trim(), { message: 'Tell the AI what to change', path: ['customPrompt'] })

  app.post('/:documentId/sections/:sectionId/ai-suggest', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    if (!actorCanUseAiChat(request.user!)) return reply.code(403).send(AI_CHAT_FORBIDDEN)
    const parsed = aiSuggestSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    // Load the section so the prompt can carry its current content +
    // the section header. Project id is pulled from the document.
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      // Match the stable section key; the row uuid is still accepted for
      // clients that loaded the document before sectionShape sent the key.
      include: { currentVersion: { include: { sections: { where: { OR: [{ sectionId }, { id: sectionId }] } } } } },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)
    const section = doc.currentVersion?.sections[0]
    if (!section) return reply.code(404).send({ error: 'section_not_found' })
    {
      const refusal = await sectionEditRefusal(request.user!, documentId, section.sectionId)
      if (refusal) return reply.code(refusal.code).send(refusal.body)
    }

    const sectionHeader = `${section.sectionNumber.startsWith('§') ? '' : '§'}${section.sectionNumber} ${section.sectionTitle}`
    const currentContent = (parsed.data.intent === 'edit' ? parsed.data.currentContent : undefined) ?? section.contentHtml ?? ''

    const isEdit = parsed.data.intent === 'edit'
    const instruction = (parsed.data.customPrompt ?? '').trim()
    const selectionText = isEdit && parsed.data.selectionText?.trim() ? parsed.data.selectionText : null

    // --- Source documents (section-sources.ts) ----------------------------
    // The files the author attached; with none attached, the files this section cites. An explanation is about the
    // section's own text, so it only gets attached files. scope 'document' sends the other sections instead.
    const attachedIds = parsed.data.attachedSourceIds ?? []
    const cited = parsed.data.intent === 'explain'
      ? { ids: [] as string[], numbers: new Map<number, string>() }
      : await citedSourceIds(app.prisma, { documentId, versionId: doc.currentVersionId ?? null, section, html: currentContent }, app.log)
    const wantsDocument = attachedIds.length === 0 && parsed.data.scope === 'document'
    const sourceIds = wantsDocument ? [] : filesToSend(attachedIds, cited.ids, parsed.data.includeCitedSources === true)
    const sectionRefUploadIds = sourceIds.filter(id => !attachedIds.includes(id))
    const allSources = sourceIds.length === 0 && parsed.data.scope === 'source'
    const scope = wantsDocument ? 'document' : sourceIds.length > 0 || allSources ? 'source' : 'section'
    let sources: SectionSources = { context: '', images: [], documents: [], used: [], citations: [] }
    let additionalContext = ''
    if (scope === 'document') {
      additionalContext = (doc.currentVersion?.sections ?? [])
        .filter(s => s.sectionId !== section.sectionId)                 // the current section is already in the prompt
        .map(s => `§${s.sectionNumber} ${s.sectionTitle}:\n${s.contentHtml ?? '(empty)'}`)
        .join('\n\n')
    } else {
      try {
        sources = await buildSectionSources(app.prisma, app.blob, {
          documentId,
          uploadIds: allSources ? null : sourceIds,
          numbers:   cited.numbers,
          ask:       `${instruction} ${selectionText ?? ''}`,
          about:     `${section.sectionTitle} ${(section as { templateGuidance?: string | null }).templateGuidance ?? ''} ${currentContent.replace(/<[^>]*>/g, ' ')}`,
        })
      } catch (err) {
        app.log.warn({ err, documentId, sectionId: section.sectionId }, 'section sources could not be read; asking without them')
      }
    }

    // A main heading (a number with sub-sections) is written from its sub-sections; see headingBlock below.
    const writesWholeSection = parsed.data.intent !== 'explain' && !(parsed.data.selectionText ?? '').trim()
    const headingSubs = writesWholeSection && doc.currentVersionId
      ? await loadHeadingSubSections(app.prisma, { versionId: doc.currentVersionId, sectionNumber: section.sectionNumber }).catch(() => null)
      : null
    // Files were sent, or the AI is told there are none. Not for an explanation, nor a heading (its facts come from its sub-sections).
    if (scope === 'source' || (scope === 'section' && isEdit && !headingSubs)) additionalContext = sources.context

    // --- Length (rewrite-limit.ts) ------------------------------------------
    // A whole section goes out as numbered blocks and only the changed ones come back, so a long section can be
    // edited without the AI writing all of it again.
    const tooLong = isEdit && tooLongToRewrite(selectionText ?? currentContent)
    const split = isEdit && !selectionText && !headingSubs && !carryPromptEnabledFor(hyphenate(doc.type)) ? splitBlocks(currentContent) : null
    const blocks = split && split.length > 1 ? split : null
    if (tooLong && !blocks) {
      return reply.code(422).send({ error: 'section_too_long', message: 'This text is too long for one AI answer. Select a smaller part and try again.' })
    }
    const answerLimit = parsed.data.intent === 'explain' ? 2048 : outputLimit(selectionText ?? currentContent, selectionText ? 'selection' : 'section')

    let prompt: string
    switch (parsed.data.intent) {
      case 'draft_from_source':
        prompt = `You are drafting the "${sectionHeader}" section of a Clinical Study Report. Draft the section body in ICH E3 style using the project's linked source documents (CSR, Protocol, IB). Keep it concise; cite the source document where applicable.`
        break
      case 'tighten':
        prompt = `Rewrite the following section for clarity. Preserve every data point and reference. Section: ${sectionHeader}\n\nCurrent content:\n${currentContent}`
        break
      case 'explain':
        prompt = `Summarise the following CSR section in plain English for a non-statistician reviewer. Section: ${sectionHeader}\n\nContent:\n${currentContent}`
        break
      case 'custom':
        prompt = `Section: ${sectionHeader}\n\nCurrent content:\n${currentContent}\n\nUser request:\n${parsed.data.customPrompt ?? ''}`
        break
      case 'edit':
        prompt = selectionText
          ? selectionPrompt({ header: sectionHeader, docType: hyphenate(doc.type), instruction, selection: selectionText, content: currentContent })
          : sectionPrompt({ header: sectionHeader, docType: hyphenate(doc.type), instruction, content: currentContent, blocks, canReturnAll: !tooLong })
        break
    }

    // Append the scope context (if any) to whatever prompt the intent built.
    const withScope = (p: string) => additionalContext ? `${p}\n\n----\nAdditional context (scope=${scope}):\n${additionalContext}` : p

    // ----- DocumentTypePolicy (step 5 of policy wiring) -----------------
    // Pull the policy pinned at document creation time (or the current
    // policy if none was pinned). Inject its SME prompt + whole-doc
    // principles + section-scoped rules into the system prompt so AI
    // answers against the same rule-set the document was authored under.
    // Falls back to '' (no addition) when no policy exists — matches the
    // pre-policy prompt exactly.
    const policy = await resolvePolicyForDocument(app.prisma, {
      docType:               doc.type,
      policyVersionAtCreate: doc.policyVersionAtCreate ?? null,
      aiPromptRecordId:      doc.aiPromptRecordId ?? null,
    }).catch((err) => {
      app.log.warn({ err, documentId }, 'policy resolve failed — falling back to no-policy prompt')
      return null
    })
    // Section template formatRules — snapshot pinned on the section at
    // create time (migration 94) wins; otherwise fall back to the live
    // template's matching section. try/catch keeps test mocks working.
    let sectionTemplateFormatRules: string | null =
      ((section as { templateFormatRules?: string | null }).templateFormatRules) ?? null
    if (!sectionTemplateFormatRules && doc.templateId) {
      try {
        const tpl = await app.prisma.documentTemplate.findUnique({
          where:  { id: doc.templateId },
          select: { sections: true },
        })
        if (tpl?.sections && Array.isArray(tpl.sections)) {
          const match = (tpl.sections as Array<Record<string, unknown>>).find(
            s => typeof s.id === 'string' && s.id === section.sectionId,
          )
          if (match && typeof match.formatRules === 'string' && match.formatRules.trim().length > 0) {
            sectionTemplateFormatRules = match.formatRules.trim()
          }
        }
      } catch { /* template missing or test mock — fine */ }
    }
    const policyBlock = renderPolicyPromptBlock(policy, section.sectionId, sectionTemplateFormatRules)

    // --- Template content guidance (migration 104, Package 7) ------------
    // Instructions + guidance are snapshotted on the section at doc-
    // create (Package 6) from the template's per-section JSON. Rendered
    // as a compact block the AI reads on every regenerate so admin edits
    // to the template after doc-create can't flow through silently. Empty
    // string when both fields are null — skipped in the final prompt
    // assembly via the ternary guard below.
    const tInstructions = ((section as { templateInstructions?: string | null }).templateInstructions ?? '').trim()
    const tGuidance     = ((section as { templateGuidance?:     string | null }).templateGuidance     ?? '').trim()
    const templateGuidanceBlock = tInstructions || tGuidance
      ? [
          `TEMPLATE GUIDANCE for this section (from the template authored for ${doc.type}):`,
          tInstructions ? `  Content requirements:\n    ${tInstructions.replace(/\n/g, '\n    ')}` : '',
          tGuidance     ? `  Writing guidance:\n    ${tGuidance.replace(/\n/g,     '\n    ')}` : '',
          `Follow these precisely — they are the template's authored intent for this section.`,
        ].filter(Boolean).join('\n')
      : ''

    // --- Must-preserve manifest (migration 104, Package 7) ---------------
    // Extracted fresh from the current body so the manifest matches what
    // the model is about to rewrite (the cached section.mustPreserveManifest
    // snapshot can lag behind body edits; the extractor is cheap). The
    // retry wrapper uses the SAME manifest downstream to diff the model's
    // output and catch dropped refs / invented citations.
    // Only the text being rewritten: for a highlighted passage, the rest of the section is not in the answer.
    const manifestBefore = isEdit ? manifestFor(selectionText ?? currentContent, instruction) : extractManifest(currentContent)
    const mustPreserveBlock = renderMustPreserve(manifestBefore)

    // ----- Carry-prompt opt-in (step B of sPM-carry-prompt) -------------
    // When FEATURE_CARRY_PROMPT allowlists this doc type, replace the
    // intent-templated prompt with the Document Brief + compact invariants
    // the carry prompt supplies. Falls back to the legacy prompt on any
    // failure — a missing brief or Prisma hiccup must never fail the
    // user's AI request. See carry-prompt/decide.ts for the rollout
    // mechanic (empty env var = off everywhere).
    // SECTION_GROUNDING_RULES is the product-level guardrail block —
    // always prepended to section AI calls. States that attached source
    // documents are authoritative, prohibits fabrication, scopes the
    // model to single-section rewriting, and preserves reference
    // markers. Admins see this in the AI Prompts preview panel.
    const scaffold = SECTION_GROUNDING_RULES

    // A main heading (a number with sub-sections): the AI gets its sub-sections, the fact sheet and the introduction
    // rules, the same material the heading flag's Redraft uses (heading-intro.ts headingContextBlock), so both
    // buttons write the introduction from the sub-sections instead of inventing one. Not for Explain or a selection.
    const headingBlock = headingSubs
      ? headingContextBlock({
          heading:     { number: section.sectionNumber.trim().replace(/^§/, '') },
          subSections: headingSubs,
          facts:       ((doc as { factSheet?: unknown }).factSheet as { facts?: Array<{ label: string; value: string; status: string }> } | null)?.facts ?? null,
        })
      : ''
    // Prompt assembly order (oldest → newest):
    //   scaffold (SECTION_GROUNDING_RULES)
    //   policyBlock               — doc-type / AI prompt sectionRules + templateFormatRules
    //   templateGuidanceBlock     — new (Package 7): template instructions + guidance
    //   headingBlock              — main headings only: sub-sections + fact sheet + introduction rules
    //   mustPreserveBlock         — new (Package 7): extracted markers / refs / numbers that MUST survive
    //   withScope(prompt)         — intent-templated prompt + current content + attachments context
    const layered = (p: string) => [scaffold, policyBlock, templateGuidanceBlock, headingBlock, mustPreserveBlock, withScope(p)]
      .map(s => s?.trim())
      .filter((s): s is string => !!s && s.length > 0)
      .join('\n\n')
    let promptWithScope = layered(prompt)
    // When an answer in blocks can't be used, the second call asks for the complete section.
    const fullPrompt = blocks && !tooLong
      ? layered(sectionPrompt({ header: sectionHeader, docType: hyphenate(doc.type), instruction, content: currentContent, blocks: null, canReturnAll: true }))
      : null
    let carryPromptUsed = false
    if (carryPromptEnabledFor(hyphenate(doc.type))) {
      try {
        const briefSvc = new DocumentBriefService(app.prisma)
        const stored = await briefSvc.get(documentId)
        const brief = stored?.brief ?? await briefSvc.upsert(documentId)
        const carry = buildCarryPrompt({
          brief,
          section: {
            sectionId:     section.sectionId,
            sectionNumber: section.sectionNumber,
            sectionTitle:  section.sectionTitle,
            contentHtml:   currentContent,
          },
          sources: additionalContext
            ? [{ title: `Linked ${scope} context`, excerpt: additionalContext }]
            : undefined,
          ask: intentToAsk({
            intent:        parsed.data.intent as CarrySuggestIntent,
            customPrompt:  parsed.data.customPrompt,
            selectionText: parsed.data.selectionText,
          }),
        })
        // Carry-prompt path (Package 7): same migration-104 blocks layered
        // into the system prompt so the model gets the full template
        // guidance + must-preserve manifest even when carry mode is on.
        const carrySystemLayers = [scaffold, carry.systemPrompt, policyBlock, templateGuidanceBlock, headingBlock, mustPreserveBlock]
          .map(s => s?.trim())
          .filter((s): s is string => !!s && s.length > 0)
        const systemWithPolicy = carrySystemLayers.join('\n\n')
        promptWithScope = `${systemWithPolicy}\n\n---\n\n${carry.userPrompt}`
        carryPromptUsed = true
      } catch (err) {
        app.log.warn({ err, documentId, sectionId: section.sectionId }, 'carry-prompt assembly failed — falling back to legacy prompt')
      }
    }

    const model = await chooseModelFor(app.prisma, request.user?.tenantId, parsed.data.model)
    const promptTextForHistory = (parsed.data.intent === 'custom' || parsed.data.intent === 'edit')
      ? (parsed.data.customPrompt ?? '')
      : parsed.data.intent

    // Every AI request is recorded in the audit chain ("AI suggestion requested"), whether or
    // not the user later accepts the result — so a rejected or ignored suggestion is still
    // traceable. The prompt is kept as a SHA-256 fingerprint, not as text: the permanent,
    // immutable log must not hold document content or PHI the prompt may quote. The fingerprint
    // identifies exactly what was sent, and aiCallRecordId links to the AI call record that
    // holds the full exchange under its own retention rules.
    const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
    const auditAiRequest = async (outcome: 'completed' | 'quota_reached' | 'failed', extra: Record<string, unknown> = {}) => {
      try {
        await app.audit.append({
          timestamp: new Date().toISOString(),
          actorId: request.user!.id,
          action: 'ai_suggestion_requested',
          entityType: 'document',
          entityId: documentId,
          details: {
            sectionId:         section.sectionId,
            sectionLabel:      sectionHeader,
            aiModel:           model,
            intent:            parsed.data.intent,
            scope,
            selectionScoped:   !!parsed.data.selectionText?.trim(),
            promptSha256:      sha256(promptWithScope),
            promptChars:       promptWithScope.length,
            instructionSha256: sha256(promptTextForHistory),
            instructionChars:  promptTextForHistory.length,
            carryPromptUsed,
            policyVersionUsed: policy?.version ?? null,
            // Auto-attached section references so investigations can trace
            // which source uploads AI was handed when editing this section
            // (independent of the user's Scope toggle).
            autoAttachedRefUploads:    sectionRefUploadIds.length,
            autoAttachedRefUploadIds:  sectionRefUploadIds,
            // Every source file handed to the AI and how much of it.
            sources: sources.used.map(u => ({ uploadId: u.uploadId, how: u.how, chars: u.chars, totalChars: u.totalChars })),
            outcome,
            ...extra,
          },
          ipAddress: request.ip ?? null,
        })
      } catch (err) {
        // The audit log must never break the AI response the user is waiting for.
        request.log.error({ err, documentId, sectionId: section.sectionId }, 'ai_suggestion_requested audit failed')
      }
    }

    try {
      // --- Retry wrapper (migration 104, Package 7) ----------------------
      // One AI call + (optional) one retry when deterministic validators
      // catch a dropped ref / invented citation. Attempt 2 prepends a
      // structured feedback block to the SAME prompt we built above. The
      // caller (this handler) stays in charge of the ai-gateway record
      // shape; the wrapper just orchestrates and returns final HTML +
      // accumulated flags + a per-attempt trace.
      // Step-log emitter — writes to the SAME ai_draft_steps table the
      // worker uses (migration 103). AiDebugPanel's "Worker activity"
      // timeline reads from this table keyed by documentId, so emissions
      // here surface in the author's AI Debug panel without any UI
      // changes. Inline rather than importing the worker helper so we
      // don't pull apps/worker into the API package.
      const stepsEmitter: StepEmitter = {
        async emit(kind, message, opts) {
          await app.prisma.aiDraftStep.create({
            data: {
              documentId,
              versionId:  doc.currentVersionId ?? null,
              kind,
              message:    message.slice(0, 1_000),
              sectionId:  opts?.sectionId ?? null,
              details:    (opts?.details ?? {}) as unknown as object,
              elapsedMs:  0,
            },
          })
        },
      }
      const answers: Array<SectionAnswer<Awaited<ReturnType<typeof app.aiGateway.chat>>>> = []   // one for each attempt
      let calls = 0
      const validation = await callWithValidation({
        manifestBefore,
        // Citations the AI may use: the ones of the source files it was sent, and those in the section or the instruction.
        attachedSources: {
          allowedTokens: [...sources.citations, ...extractManifest(currentContent).citationMarkers, ...extractManifest(instruction).citationMarkers],
        },
        steps:     stepsEmitter,
        sectionId: section.sectionId,
        call: async ({ prependPrompt, attempt }) => {
          const send = (p: string, limit: number) => {
            calls++
            return app.aiGateway.chat({
              tenantId: request.user!.tenantId,
              projectId: doc.projectId,
              actorId: request.user!.id,
              module: 'A',
              intent: parsed.data.intent,
              model,
              prompt: prependPrompt ? `${prependPrompt}\n\n----\n\n${p}` : p,
              maxOutputTokens: limit,
              images: sources.images.length > 0 ? sources.images : undefined,
              documents: sources.documents.length > 0 ? sources.documents : undefined,
              documentId,
              sectionId:          section.sectionId,
              documentVersionId:  doc.currentVersionId ?? undefined,
              preCallSectionHtml: currentContent,
              promptText:         attempt === 2 ? `${promptTextForHistory} · retry:validator_feedback` : promptTextForHistory,
            })
          }
          if (!isEdit) {
            const r = await send(promptWithScope, answerLimit)
            const cutOff = parsed.data.intent !== 'explain' && r.stoppedAtLimit === true
            answers.push({ html: r.responseText, edits: null, cutOff, cutOffAt: null, limit: answerLimit, result: r })
            return { html: r.responseText, final: cutOff, cutOff }
          }
          try {
            const got = await askForAnswer({
              prompt: promptWithScope, fullPrompt, blocks, canReturnAll: !tooLong, content: currentContent, selection: !!selectionText,
              sectionNumber: section.sectionNumber.replace(/^§/, ''), limit: answerLimit, callsLeft: attempt === 1 ? 2 : 1, tidy: stripCodeFence, send,
            })
            answers.push(got.answer)
            return { html: got.answer.html, final: got.answer.cutOff || !got.timeForMore, cutOff: got.answer.cutOff }
          } catch (err) {
            // The second answer can't be used: the first one stays.
            if (attempt === 2 && err instanceof UnusableAnswer) return { html: '', cutOff: true }
            throw err
          }
        },
      })
      const answer = answers[validation.attempt - 1]!
      const result = answer.result
      const record = answerRecord({ answer, calls, content: currentContent, blocks, selectionText, sources: sources.used })
      if (isEdit) {
        await saveAnswerRecord(app.prisma, result.recordId, record)
          .catch((err: unknown) => app.log.warn({ err, documentId, sectionId: section.sectionId }, 'AI answer details could not be saved'))
      }
      // Score + persist aiConfidence / aiFlags on the section row so the
      // existing confidence badge + report panel surface the retry
      // outcome without any UI changes. Non-fatal on write failure.
      try {
        // A cut-off answer can't reach the section, so it says nothing about it.
        if (!answer.cutOff) {
          await app.prisma.sectionContent.update({
            where: { id: section.id },
            data:  { aiConfidence: scoreSection(validation.flags), aiFlags: validation.flags },
          })
        }
      } catch (err) {
        app.log.warn({ err, documentId, sectionId: section.sectionId }, 'section confidence update failed (non-fatal)')
      }

      // --- Write the exchange to the user's conversation thread -----------
      // Two rows: the user's turn + the assistant's turn. The dock + the
      // chat panel both read from here so every AI interaction is visible
      // regardless of where it was initiated.
      // 'incomplete': the answer stopped part-way. It is shown, and can't be accepted.
      const kind = parsed.data.intent === 'explain' ? 'explain' : answer.cutOff ? 'incomplete' : 'suggest'
      let messageId: string | null = null
      // validation.html already has stripCodeFence applied inside the wrapper
      // call for 'edit' intent; everything else matches r.responseText verbatim.
      // On a heading, a reference to a section that isn't one of its sub-sections becomes a TBD (as in Redraft).
      const responseText = headingSubs && !answer.cutOff ? checkSectionRefs(validation.html, new Set(headingSubs.map(s => s.number))) : validation.html
      try {
        await app.prisma.aiConversationMessage.create({
          data: {
            actorId:    request.user!.id,
            documentId,
            sectionId:  section.sectionId,
            role:       'user',
            content:    promptTextForHistory,
            scope:      scope,
            intent:     parsed.data.intent,
          },
        })
        const message = await app.prisma.aiConversationMessage.create({
          data: {
            actorId:        request.user!.id,
            documentId,
            sectionId:      section.sectionId,
            role:           'assistant',
            content:        responseText,
            kind,
            intent:         parsed.data.intent,
            aiCallRecordId: result.recordId,
            aiModel:        result.model,
          },
        })
        messageId = message?.id ?? null
      } catch { /* non-fatal — chat log shouldn't block the AI response */ }

      // ----- Carry-prompt flag parsing (step C of sPM-carry-prompt) ------
      // When the carry prompt was active, scan the model response for the
      // four escape-hatch tokens the system prompt instructs it to emit
      // instead of fabricating ([Information Required: ...] etc.). The
      // tokens stay inline in responseText — the UI gets a parallel
      // structured list for yellow-card rendering + badge counts. When
      // carry mode was off, skip the scan: legacy prompts don't train
      // the model on those tokens and a false positive would mislead.
      const flagTokens = carryPromptUsed ? parseFlagTokens(responseText) : []
      const flagsSummary = summariseFlagTokens(flagTokens)

      // Persist parsed flags into document_brief_open_flags so the next
      // AI call for the same section sees them in brief.openFlags via
      // the overlay in DocumentBriefService.get(). Dedup is handled in
      // the service — the same phrase emitted twice doesn't double-up
      // while the first finding is still open. Non-fatal on failure:
      // the user's AI response has already been computed; a Prisma
      // hiccup here shouldn't 500 the request.
      let flagsPersisted = 0
      if (flagTokens.length > 0) {
        try {
          const persistRes = await new OpenFlagService(app.prisma).appendFromAiCall({
            documentId,
            sectionId:      section.sectionId,
            aiCallRecordId: result.recordId ?? null,
            tokens:         flagTokens,
          })
          flagsPersisted = persistRes.inserted
        } catch (err) {
          app.log.warn({ err, documentId, sectionId: section.sectionId }, 'open-flag persistence failed — flags returned on response but not stored')
        }
      }

      await auditAiRequest('completed', {
        aiModel:        result.model,
        aiCallRecordId: result.recordId,
        flagsSummary,
        flagsPersisted,
        outputLimit:    answer.limit,
        answerChars:    responseText.length,
        aiCalls:        calls,
        cutOff:         answer.cutOff,
        answerMode:     isEdit ? record.mode : null,
        changedBlocks:  answer.edits?.length ?? null,
        // Post-generation validator outcome (migration 104, Package 7).
        // Surfaces retry + validator flag history in the audit chain so
        // investigations can see when AI output was auto-corrected.
        validatorFlags:   validation.flags,
        validatorRetried: validation.retried,
        validatorTrace:   validation.trace.map(t => ({
          attempt: t.attempt,
          flags:   t.flags.map(f => ({ code: f.code, severity: f.severity })),
          retriedBecause: t.retriedBecause,
        })),
      })

      // Models sometimes wrap HTML in a code fence despite being asked not to.
      if (parsed.data.intent === 'edit') {
        return {
          ...result,
          responseText,
          scope: selectionText ? 'selection' : 'section',
          flags: flagTokens,
          messageId,
          mode:     record.mode,
          cutOff:   record.cutOff,
          cutOffAt: record.cutOffAt,
          changes:  record.changes,
          warnings: record.warnings,
          sources:  record.sources,
        }
      }
      return { ...result, ...(headingSubs ? { responseText } : {}), flags: flagTokens }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'RateLimitedError') {
        await auditAiRequest('quota_reached')
        return reply.code(429).send({ error: 'quota_reached', message: err.message })
      }
      await auditAiRequest('failed')
      if (err instanceof UnusableAnswer) return reply.code(502).send({ error: err.code, message: err.message })
      throw err
    }
  })

  // ------------------------------------------------------------------------
  // AI chat thread — per-user, per-section (sPM-ai-chat).
  //
  // GET /documents/:docId/sections/:secId/ai-chat
  //   Returns the current user's conversation thread for this section,
  //   oldest-first (so the UI can append new messages at the bottom
  //   naturally). Private — scoped to request.user!.id.
  //
  // POST /ai-chat-messages/:messageId/accept
  //   Marks an assistant message as applied (user clicked Accept + the
  //   section save flow fired). Lets the panel render the "✓ Applied"
  //   badge on the message without second-guessing.
  // ------------------------------------------------------------------------

  app.get('/:documentId/sections/:sectionId/ai-chat', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      include: { currentVersion: { include: { sections: { where: { OR: [{ sectionId }, { id: sectionId }] } } } } },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(AI_CHAT_FORBIDDEN)
    const section = doc.currentVersion?.sections[0]
    if (!section) return reply.code(404).send({ error: 'section_not_found' })

    const rows = await app.prisma.aiConversationMessage.findMany({
      where:   { actorId: request.user!.id, documentId, sectionId: section.sectionId },
      orderBy: { createdAt: 'asc' },
    })
    // How each answer came out (cut off, changed blocks, warnings, sources): kept on its AI call record.
    const callIds = rows.flatMap(r => r.role === 'assistant' && r.aiCallRecordId ? [r.aiCallRecordId] : [])
    const answerOf = new Map<string, ReturnType<typeof rewriteOf>>()
    if (callIds.length > 0) {
      try {
        for (const r of await app.prisma.aiCallRecord.findMany({ where: { id: { in: callIds } }, select: { id: true, promptMeta: true } })) answerOf.set(r.id, rewriteOf(r.promptMeta))
      } catch (err) { app.log.warn({ err, documentId }, 'AI answer details could not be read') }
    }
    const details = (recordId: string | null) => {
      const a = recordId ? answerOf.get(recordId) : null
      return a ? { mode: a.mode, cutOffAt: a.cutOffAt, changes: a.changes, warnings: a.warnings, sources: a.sources, selectionText: a.selectionText } : null
    }
    return {
      documentId,
      sectionId:  section.sectionId,
      actorId:    request.user!.id,
      messages: rows.map(r => ({
        answer:           r.role === 'assistant' ? details(r.aiCallRecordId) : null,
        id:               r.id,
        role:             r.role,
        content:          r.content,
        scope:            r.scope,
        kind:             r.kind,
        intent:           r.intent,
        aiModel:          r.aiModel,
        aiCallRecordId:   r.aiCallRecordId,
        appliedToSection: r.appliedToSection,
        appliedAt:        r.appliedAt ? r.appliedAt.toISOString() : null,
        createdAt:        r.createdAt.toISOString(),
      })),
    }
  })

  const acceptMessageSchema = z.object({
    /** The section as it is in the editor now, unsaved changes included. */
    currentContent: z.string().optional(),
  })

  app.post('/ai-chat-messages/:messageId/accept', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { messageId } = request.params as { messageId: string }
    if (!actorCanUseAiChat(request.user!)) return reply.code(403).send(AI_CHAT_FORBIDDEN)
    const msg = await app.prisma.aiConversationMessage.findUnique({ where: { id: messageId } })
    if (!msg) return reply.code(404).send({ error: 'not_found' })
    if (msg.actorId !== request.user!.id) return reply.code(403).send({ error: 'not_your_message' })
    if (msg.role !== 'assistant') return reply.code(422).send({ error: 'not_an_assistant_message' })
    if (containsAiPlaceholder(msg.content)) return reply.code(422).send(AI_PLACEHOLDER_REFUSAL)
    {
      const refusal = await sectionEditRefusal(request.user!, msg.documentId, msg.sectionId)
      if (refusal) return reply.code(refusal.code).send(refusal.body)
    }
    const body = acceptMessageSchema.safeParse(request.body ?? {})
    if (!body.success) return reply.code(400).send({ error: 'validation', issues: body.error.issues })

    let call: { promptMeta: unknown; preCallSectionHtml: string | null } | null = null
    try {
      if (msg.aiCallRecordId) call = await app.prisma.aiCallRecord.findUnique({ where: { id: msg.aiCallRecordId }, select: { promptMeta: true, preCallSectionHtml: true } })
    } catch (err) { app.log.warn({ err, messageId }, 'AI answer details could not be read') }
    const rewrite = rewriteOf(call?.promptMeta)
    // An answer from before cut-offs were recorded is judged by its text.
    if (msg.kind === 'incomplete' || rewrite?.cutOff || (!rewrite && textCutOff(msg.content, true))) {
      return reply.code(422).send(AI_ANSWER_INCOMPLETE)
    }
    // The suggestion put into the section as the author has it now. Refused when it would overwrite newer text.
    let html = msg.content
    const current = body.data.currentContent
    if (rewrite && rewrite.mode !== 'selection' && current !== undefined && call?.preCallSectionHtml != null) {
      const merged = acceptOnto({ base: call.preCallSectionHtml, current, edits: rewrite.edits, full: msg.content })
      if (merged === null) {
        return reply.code(409).send({ error: 'section_changed', message: 'The section changed after this suggestion was written, so it was not applied. Ask the AI again.' })
      }
      html = merged
    } else if (!rewrite) html = cleanHtml(msg.content)

    const updated = await app.prisma.aiConversationMessage.update({
      where: { id: messageId },
      data:  { appliedToSection: true, appliedAt: new Date() },
    })
    return {
      id:               updated.id,
      appliedToSection: updated.appliedToSection,
      appliedAt:        updated.appliedAt?.toISOString() ?? null,
      // The AI call that produced this message — the editor sends it with the save so
      // the audit entry and AI History link back to the prompt / model / cost.
      aiCallRecordId:   updated.aiCallRecordId ?? null,
      html,
      mode:             rewrite?.mode ?? null,
    }
  })

  // ------------------------------------------------------------------------
  // Unified per-section edit history (sPM-section-history).
  //
  // Lists every save on this section — manual, AI accept, undo, restore —
  // in reverse chronological order. UI's SectionHistoryPanel filters at
  // query time via ?mine=true and ?origin=ai|manual|undo|restore. "Mine"
  // means the current authed user; "all" is any team member.
  //
  // interveningCount on each row = how many history rows are newer; the UI
  // uses this to show "Reverting will discard N later edits" in the
  // confirmation modal before firing /revert.
  // ------------------------------------------------------------------------
  app.get('/:documentId/sections/:sectionId/history', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    const q = request.query as { mine?: string; origin?: string }

    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      include: { currentVersion: { include: { sections: { where: { OR: [{ sectionId }, { id: sectionId }] } } } } },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    // Read-only history for anyone who can see the document (reviewers included); 404 otherwise.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const section = doc.currentVersion?.sections[0]
    if (!section) return reply.code(404).send({ error: 'section_not_found' })
    // Revert is offered only to the document's lead author, while it is open for authoring.
    const contentLocked = !!(await authoringLock(documentId))
    const viewerIsAuthor = await actorCanEditDocumentContent(app.prisma, request.user!, documentId)
    const viewerCanEdit = viewerIsAuthor && (await actorIsLeadAuthor(app.prisma, request.user!, documentId))
    // An author who is not the lead is told why Revert is missing.
    const revertLeadOnly = viewerIsAuthor && !viewerCanEdit && !contentLocked

    const rows = await app.prisma.editHistory.findMany({
      where: {
        entityType: 'clinical_section',
        documentId,
        sectionId: section.sectionId,
        ...(q.mine === 'true' && { actorId: request.user!.id }),
        ...(q.origin && ['manual', 'ai', 'undo', 'restore'].includes(q.origin) && { origin: q.origin }),
      },
      orderBy: { createdAt: 'desc' },
    })

    // Side query for AI metadata (prompt + model) — only for origin='ai' rows.
    const aiCallIds = rows
      .map(r => r.aiCallRecordId)
      .filter((x): x is string => !!x)
    const aiMap = aiCallIds.length === 0
      ? new Map<string, { promptText: string | null; model: string; intent: string }>()
      : new Map(
          (await app.prisma.aiCallRecord.findMany({
            where: { id: { in: aiCallIds } },
            select: { id: true, promptText: true, model: true, intent: true },
          })).map(r => [r.id, { promptText: r.promptText, model: r.model, intent: r.intent }]),
        )

    const actorIds = Array.from(new Set(rows.map(r => r.actorId)))
    const actors = actorIds.length === 0
      ? []
      : await app.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
    const actorMap = new Map(actors.map(a => [a.id, a.name]))

    // Resolve each row's "before" HTML without storing it on the row.
    // Walks ascending by createdAt, taking the previous row's afterHtml as
    // this row's effective beforeHtml; legacy rows that still carry a
    // non-null beforeHtml win. Keeps the panel's WAS/NOW preview + the
    // Revert button accurate for both pre- and post-drop rows.
    const rowsAsc = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    const enriched = enrichWithDerivedBefore(rowsAsc.map(r => ({
      beforeHtml: r.beforeHtml,
      afterHtml:  r.afterHtml,
      id:         r.id,
    })))
    const effectiveBeforeById = new Map(enriched.map(e => [e.id, e.effectiveBeforeHtml]))

    // Precompute intervening-edit counts: for row i (0 = newest), how many
    // ROWS ACROSS ALL USERS are newer than it on the same section. We walk
    // the full set (not just the filtered view) so the modal's warning is
    // accurate even when a user filtered to just their own edits.
    const allRows = (q.mine === 'true' || q.origin)
      ? await app.prisma.editHistory.findMany({
          where:   { entityType: 'clinical_section', documentId, sectionId: section.sectionId },
          orderBy: { createdAt: 'desc' },
          select:  { id: true, actorId: true, origin: true, createdAt: true },
        })
      : rows.map(r => ({ id: r.id, actorId: r.actorId, origin: r.origin, createdAt: r.createdAt }))
    const positionOf = new Map(allRows.map((r, i) => [r.id, i]))

    // What each row really changed, found on the full text (not the 140-char
    // preview), so an edit anywhere in a long section still shows.
    const afterHtmlById = new Map(rows.map(r => [r.id, r.afterHtml]))
    const changeBetween = (beforeRowId: string, afterRowId: string) =>
      compactChange(
        htmlExcerpt(effectiveBeforeById.get(beforeRowId) ?? '', Infinity),
        htmlExcerpt(afterHtmlById.get(afterRowId) ?? '', Infinity),
      )

    const entries = rows.map(r => {
      const idx = positionOf.get(r.id) ?? 0
      const intervening = allRows.slice(0, idx)
      const interveningByActor = Array.from(
        intervening.reduce((m, row) => m.set(row.actorId, (m.get(row.actorId) ?? 0) + 1), new Map<string, number>()),
      ).map((entry) => {
        const [actorId, count] = entry as [string, number]
        return { actorId, actorName: actorMap.get(actorId) ?? actorId, count }
      })

      const ai = r.aiCallRecordId ? aiMap.get(r.aiCallRecordId) ?? null : null
      return {
        id:                 r.id,
        actorId:            r.actorId,
        actorName:          actorMap.get(r.actorId) ?? r.actorId,
        origin:             r.origin,
        createdAt:          r.createdAt.toISOString(),
        documentVersionId:  r.documentVersionId,
        aiCallRecordId:     r.aiCallRecordId,
        revertedFromId:     r.revertedFromId,
        promptText:         ai?.promptText ?? null,
        aiIntent:           ai?.intent ?? null,
        aiModel:            ai?.model ?? null,
        interveningCount:   intervening.length,
        interveningByActor,
        // Row-level previews so the UI can show "Was: … → Now: …" without a
        // round-trip for every row. Full HTML is lazy-fetched via
        // GET /section-edits/:id/diff on expand. "before" is derived from
        // the previous row's afterHtml when the row itself doesn't store it.
        beforeExcerpt:      htmlExcerpt(effectiveBeforeById.get(r.id) ?? ''),
        afterExcerpt:       htmlExcerpt(r.afterHtml),
        change:             changeBetween(r.id, r.id),
        // Can revert if the document is open for authoring and the section
        // is still on the version this edit was made on. Every row has an
        // effective before (empty string for the first-ever edit — still a
        // valid restore target); the sealed-version check happens in the
        // service.
        canRevert:          viewerCanEdit
                              && !contentLocked
                              && r.documentVersionId === doc.currentVersionId,
      }
    })

    // sPM-autosave rollup — additive, non-breaking field. UI can prefer
    // `sessions` for a less-noisy default view (one row per writing burst)
    // while keeping `entries` for raw-row drill-down and compatibility.
    //
    // Drop sessions whose rolled-up BEFORE / AFTER excerpts are identical —
    // these are autosave-jitter noise that got past the no-op guard before
    // we added the visibly-equal check. Keeps historical rows available via
    // `entries` for the Undo stack + audit; the UI's default sessions view
    // just stops showing WAS=NOW rows that confuse the writer. Single-row
    // "sessions" (sessionEntryCount === 1) with equal excerpts are also
    // dropped — those are single saves that visibly changed nothing.
    // A session's id is its OLDEST row (the state before the burst) and its
    // first raw id is the NEWEST (the state after it). The check uses the full
    // text, so an edit past the first 140 characters is no longer dropped.
    const sessions = sessionizeHistory(entries)
      .map(s => ({ ...s, change: changeBetween(s.id, s.sessionRawRowIds[0] ?? s.id) }))
      .filter(s => {
        if (s.origin === 'undo' || s.origin === 'restore') return true        // explicit actions stay regardless
        return s.change.hunks.length > 0
      })

    return {
      documentId,
      sectionId:        section.sectionId,
      currentVersionId: doc.currentVersionId,
      revertLeadOnly,
      entries,
      sessions,
    }
  })

  // Diff — returns the full beforeHtml / afterHtml for one EditHistory row.
  // Used by the Section History panel's "Show change" expansion so the full
  // snapshots never ship on the list GET (would bloat the chat-length autosave
  // sessions). Shape mirrors the two columns on EditHistory.
  app.get('/section-edits/:editHistoryId/diff', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { editHistoryId } = request.params as { editHistoryId: string }
    const row = await app.prisma.editHistory.findUnique({
      where:  { id: editHistoryId },
      select: {
        id: true,
        entityType: true,
        entityId: true,
        subUnitId: true,
        documentId: true,
        sectionId: true,
        origin: true,
        createdAt: true,
        beforeHtml: true,
        afterHtml: true,
      },
    })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    if (row.entityType !== 'clinical_section') {
      return reply.code(404).send({ error: 'wrong_entity_type' })
    }
    if (row.documentId && !(await canSeeDocument(app.prisma, request.user!, row.documentId))) {
      return reply.code(404).send({ error: 'not_found' })
    }
    // Derive the "before" HTML from the previous row's afterHtml when it
    // isn't stored directly on this row (standard for post-drop rows; legacy
    // rows that still carry beforeHtml short-circuit the lookup).
    const beforeHtml = await deriveBeforeHtml(app.prisma, row)
    return {
      editHistoryId: row.id,
      documentId:    row.documentId,
      sectionId:     row.sectionId,
      origin:        row.origin,
      createdAt:     row.createdAt.toISOString(),
      beforeHtml,
      afterHtml:     row.afterHtml,
    }
  })

  // Revert — restores the section to the beforeHtml of the chosen history
  // row. In-place mutation + hash recompute (same mechanism as save). The
  // revert itself writes a SectionEditHistory row with origin='undo' so
  // the chain stays complete.
  app.post('/section-edits/:editHistoryId/revert', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { editHistoryId } = request.params as { editHistoryId: string }
    const target = await app.prisma.editHistory.findUnique({ where: { id: editHistoryId }, select: { documentId: true, sectionId: true } })
    if (target?.documentId) {
      const refusal = await sectionEditRefusal(request.user!, target.documentId, target.sectionId ?? null)
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      // Other authors can edit but not roll the section back: that is the lead author's call.
      if (!(await actorIsLeadAuthor(app.prisma, request.user!, target.documentId))) return reply.code(403).send(REVERT_FORBIDDEN)
    }
    try {
      const result = await svc.revertSection({
        editHistoryId,
        editorUserId: request.user!.id,
      })

      const { createHash } = await import('node:crypto')
      const hashOf = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)
      const beforeHashes = { afterHash: hashOf(result.contentHtml) }
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: request.user!.id,
        action: 'section_reverted',
        entityType: 'document',
        entityId: result.documentId,
        details: {
          sectionId:     result.sectionId,
          editHistoryId,
          afterHash:     beforeHashes.afterHash,
          inPlace:       true,
        },
        ipAddress: request.ip ?? null,
      })
      await refreshListAfterSave(app, { documentId: result.documentId, savedSectionIds: [result.sectionId], actorId: request.user!.id, addTitles: false, ipAddress: request.ip ?? null })
      return { ok: true, ...result, revertedAt: new Date().toISOString() }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'revert_failed'
      if (msg === 'cannot_revert_cross_version')
        return reply.code(409).send({ error: 'stale', message: 'Section has moved to a newer version; revert no longer applies.' })
      if (msg === 'cannot_revert_sealed_version')
        return reply.code(409).send({ error: 'sealed', message: 'This version is signed; create a new version to continue editing.' })
      if (msg === 'cannot_revert_no_snapshot')
        return reply.code(422).send({ error: 'no_snapshot' })
      if (msg.includes('not_found') || msg.includes('not found'))
        return reply.code(404).send({ error: 'not_found' })
      throw err
    }
  })

  // ------------------------------------------------------------------------
  // Legacy /ai-history + /ai-calls/:id/undo — thin shims kept for mid-
  // session clients already fetching from them. New callers should use
  // /sections/:id/history?origin=ai and /section-edits/:id/revert.
  // ------------------------------------------------------------------------
  app.get('/:documentId/sections/:sectionId/ai-history', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId, sectionId } = request.params as { documentId: string; sectionId: string }
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      // Normalise sectionId — same alias handling as /ai-suggest.
      include: { currentVersion: { include: { sections: { where: { OR: [{ sectionId }, { id: sectionId }] } } } } },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    // Read-only AI history for anyone who can see the document (reviewers included); 404 otherwise.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const section = doc.currentVersion?.sections[0]
    if (!section) return reply.code(404).send({ error: 'section_not_found' })
    // Undo is offered only to the document's lead author, while it is open for authoring.
    const viewerCanEdit = (await actorCanEditDocumentContent(app.prisma, request.user!, documentId))
      && (await actorIsLeadAuthor(app.prisma, request.user!, documentId))
    const contentLocked = !!(await authoringLock(documentId))

    const rows = await app.prisma.aiCallRecord.findMany({
      where: { documentId, sectionId: section.sectionId },
      orderBy: { createdAt: 'desc' },
    })
    const actorIds = Array.from(new Set(rows.map(r => r.actorId)))
    const actors = actorIds.length === 0
      ? []
      : await app.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
    const actorMap = new Map(actors.map(a => [a.id, a.name]))

    return {
      documentId,
      sectionId:        section.sectionId,
      currentVersionId: doc.currentVersionId,
      entries: rows.map(r => ({
        id:                        r.id,
        actorId:                   r.actorId,
        actorName:                 actorMap.get(r.actorId) ?? r.actorId,
        intent:                    r.intent,
        model:                     r.model,
        promptText:                r.promptText,
        documentVersionId:         r.documentVersionId,
        postCallDocumentVersionId: r.postCallDocumentVersionId,
        createdAt:                 r.createdAt.toISOString(),
        undoneAt:                  r.undoneAt ? r.undoneAt.toISOString() : null,
        undoneBy:                  r.undoneBy,
        // Can only undo if: (a) not already undone, (b) a pre-call snapshot
        // exists, (c) this prompt's post-call version is the document's
        // current version (otherwise someone else has since edited past it).
        canUndo:                   viewerCanEdit
                                     && !contentLocked
                                     && !r.undoneAt
                                     && !!r.preCallSectionHtml
                                     && r.postCallDocumentVersionId === doc.currentVersionId,
      })),
    }
  })

  // ------------------------------------------------------------------------
  // Undo the last AI change on this section — IN PLACE on the current
  // DocumentVersion (no new version row). Rationale: AI Suggest + Undo
  // behave like Ctrl+Z; they don't clutter the version timeline. Part 11
  // traceability is kept via an audit_events row with before/after hashes
  // (hash chain already seals the trail).
  //
  // Preconditions enforced:
  //   - AiCallRecord exists, has a preCallSectionHtml snapshot, is not
  //     already undone, has postCallDocumentVersionId == doc.currentVersionId
  //   - The section still exists on the current version
  //
  // Mutation: SectionContent.update() under @@unique(documentVersionId,
  // sectionId). No DocumentVersion row created; Document.currentVersionId
  // untouched.
  // ------------------------------------------------------------------------
  app.post('/ai-calls/:aiCallRecordId/undo', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { aiCallRecordId } = request.params as { aiCallRecordId: string }
    const rec = await app.prisma.aiCallRecord.findUnique({ where: { id: aiCallRecordId } })
    if (!rec) return reply.code(404).send({ error: 'not_found' })
    if (rec.undoneAt) return reply.code(409).send({ error: 'already_undone' })
    if (!rec.preCallSectionHtml) return reply.code(422).send({ error: 'no_snapshot' })
    if (!rec.documentId || !rec.sectionId) return reply.code(422).send({ error: 'not_section_scoped' })
    {
      const refusal = await sectionEditRefusal(request.user!, rec.documentId, rec.sectionId)
      if (refusal) return reply.code(refusal.code).send(refusal.body)
      // Undoing an AI change is a roll-back like Revert: the lead author's call.
      if (!(await actorIsLeadAuthor(app.prisma, request.user!, rec.documentId))) return reply.code(403).send(REVERT_FORBIDDEN)
    }

    const doc = await app.prisma.document.findUnique({
      where: { id: rec.documentId },
      include: { currentVersion: { include: { sections: { where: { sectionId: rec.sectionId } } } } },
    })
    if (!doc || !doc.currentVersion) return reply.code(404).send({ error: 'not_found' })
    if (rec.postCallDocumentVersionId !== doc.currentVersionId) {
      return reply.code(409).send({ error: 'stale', message: 'Section has been edited since this AI call; Undo no longer applies.' })
    }
    const sectionRow = doc.currentVersion.sections[0]
    if (!sectionRow) return reply.code(404).send({ error: 'section_not_found' })

    const previousHtml = sectionRow.contentHtml ?? ''
    // In-place swap. The unique key (documentVersionId, sectionId) means
    // the row is addressable without touching Document.currentVersionId or
    // creating a new DocumentVersion.
    await app.prisma.sectionContent.update({
      where: { documentVersionId_sectionId: { documentVersionId: doc.currentVersionId!, sectionId: rec.sectionId } },
      data:  { contentHtml: rec.preCallSectionHtml },
    })
    const undoneAt = new Date()
    await app.prisma.aiCallRecord.update({
      where: { id: rec.id },
      data:  { undoneAt, undoneBy: request.user!.id },
    })

    // Audit trail — carries before/after hashes so Part 11 reviewers can
    // reconstruct the change without a DocumentVersion row.
    const { createHash } = await import('node:crypto')
    const hashOf = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32)
    await app.audit.append({
      timestamp: undoneAt.toISOString(),
      actorId: request.user!.id,
      action: 'ai_prompt_undone',
      entityType: 'document',
      entityId: rec.documentId,
      details: {
        sectionId:         rec.sectionId,
        documentVersionId: doc.currentVersionId,
        aiCallRecordId:    rec.id,
        intent:            rec.intent,
        model:             rec.model,
        beforeHash:        hashOf(previousHtml),
        afterHash:         hashOf(rec.preCallSectionHtml),
        inPlace:           true,
      },
      ipAddress: request.ip ?? null,
    })

    return {
      ok: true,
      undoneAt: undoneAt.toISOString(),
      documentId: rec.documentId,
      sectionId:  rec.sectionId,
      contentHtml: rec.preCallSectionHtml,
    }
  })

  // --------------------------------------------------------------------
  // Protocol metadata (migration 60, 2026-11-04).
  //
  // PATCH /documents/:documentId/protocol-metadata
  //
  // Partial update of the 8 protocol-specific columns on Document. Every
  // key is optional; present+null clears it, absent leaves it unchanged.
  // Only an assignee / document-R-or-A-or-Q / admin can edit — same gate
  // shape as section edits, but we don't require a SectionLock (the panel
  // has no section context). Signed / in-review / pending-signature /
  // closed-project → 409 document_locked (authoringLockReason). The
  // response is the full documentShapeFull, matching GET /documents/:id.
  // --------------------------------------------------------------------
  const protocolMetadataSchema = z.object({
    studyTitle:             z.string().max(500).nullable().optional(),
    protocolNumber:         z.string().max(100).nullable().optional(),
    protocolVersion:        z.string().max(100).nullable().optional(),
    sponsor:                z.string().max(500).nullable().optional(),
    investigationalProduct: z.string().max(500).nullable().optional(),
    studyDesign:            z.string().max(5000).nullable().optional(),
    targetPopulation:       z.string().max(5000).nullable().optional(),
    regulatoryRegion:       z.enum(['us', 'eu', 'india', 'global', 'other']).nullable().optional(),
  }).strict()

  // Trim strings; convert empty-after-trim to null so blurring an empty
  // field clears the column instead of storing ''.
  function normaliseProtocolPatch(input: z.infer<typeof protocolMetadataSchema>): Record<string, string | null> {
    const out: Record<string, string | null> = {}
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined) continue
      if (v === null) { out[k] = null; continue }
      const trimmed = typeof v === 'string' ? v.trim() : v
      out[k] = trimmed === '' ? null : trimmed
    }
    return out
  }

  // Instructions for the AI drafter (document.smePrompt). The Create wizard sets them; this lets them be
  // added or changed later, so a document created without them is no longer stuck on the "Document
  // purpose is missing" drafting blocker. Who may edit: an admin, the assignee, the creator, an R/A/Q on
  // the document, or a PM who can see it (PMs start drafts for their writers). Locked like content once
  // authoring ends or the project closes, and refused while a draft is running.
  app.patch('/:documentId/ai-instructions', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = aiInstructionsSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({
      where:  { id: documentId },
      select: { id: true, projectId: true, status: true, assigneeId: true, createdBy: true, smePrompt: true, aiDraftState: true, deletedAt: true },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    if (await actorIsOnlyInformed(app.prisma, request.user!, documentId)) return reply.code(403).send(INFORMED_READ_ONLY)

    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { status: true } })
    const locked = authoringLockReason(doc.status, project?.status)
    if (locked) return reply.code(409).send(locked)

    const user = request.user!
    let canEdit = hasAnyRole(user, 'tenant-admin', 'admin', 'pm') || doc.assigneeId === user.id || doc.createdBy === user.id
    if (!canEdit) {
      const raci = await app.prisma.documentRaci.findFirst({
        where:  { documentId, userId: user.id, letter: { in: ['R', 'A', 'Q'] }, removedAt: null },
        select: { id: true },
      })
      canEdit = !!raci
    }
    if (!canEdit) {
      return reply.code(403).send({ error: 'forbidden', message: 'Only an admin, a PM, the document assignee or an R/A/Q on the document can change its instructions for the AI.' })
    }

    if (doc.aiDraftState === 'pending' || doc.aiDraftState === 'drafting' || doc.aiDraftState === 'validating') {
      return reply.code(409).send({ error: 'draft_in_flight', state: doc.aiDraftState, message: 'Wait for the AI draft to finish, or stop it, before changing its instructions.' })
    }

    const from = doc.smePrompt?.trim() ? doc.smePrompt : null
    const to   = parsed.data.instructions.trim() || null
    if (from === to) return { smePrompt: from }

    await app.prisma.document.update({ where: { id: documentId }, data: { smePrompt: to } })
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    user.id,
      action:     'document_ai_instructions_changed',
      entityType: 'document',
      entityId:   documentId,
      details:    { from, to },
      ipAddress:  request.ip ?? null,
    })
    return { smePrompt: to }
  })

  app.patch('/:documentId/protocol-metadata', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = protocolMetadataSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })

    // Visibility gate first so non-visible doc ids don't leak via the 403.
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) {
      return reply.code(404).send({ error: 'not_found' })
    }

    // Authoring lock — reuse the same rule section edits honour. A signed
    // document returns the 'signed' variant; the UI shows the same
    // read-only banner it already uses for section content.
    const project = await app.prisma.project.findUnique({
      where: { id: doc.projectId }, select: { status: true },
    })
    const locked = authoringLockReason(doc.status, project?.status)
    if (locked) return reply.code(409).send(locked)

    // Edit scope: tenant-admin / admin bypass; otherwise the caller must
    // be the assignee or hold an R/A/Q letter on this document (same set
    // the editor allows to mutate section content).
    const isAdmin = hasAnyRole(request.user!, 'tenant-admin', 'admin')
    const isAssignee = doc.assigneeId === request.user!.id
    let canEdit = isAdmin || isAssignee
    if (!canEdit) {
      const raci = await app.prisma.documentRaci.findFirst({
        where: {
          documentId,
          userId: request.user!.id,
          letter: { in: ['R', 'A', 'Q'] },
          removedAt: null,
        },
        select: { id: true },
      })
      canEdit = !!raci
    }
    if (!canEdit) return reply.code(403).send({ error: 'forbidden', message: 'Only the document assignee or an R/A/Q on the document can edit protocol metadata.' })

    const patch = normaliseProtocolPatch(parsed.data)
    // No-op patch (every key absent) — still return the current shape so
    // the client's react-query cache stays correct without a 400.
    if (Object.keys(patch).length === 0) {
      const full = await svc.getWithSections(documentId)
      return full ? documentShapeFull(full) : reply.code(404).send({ error: 'not_found' })
    }

    // Before / after / diff for the audit payload. Only keys the client
    // actually tried to change land in the diff (an unchanged field that
    // the client didn't send isn't noise in the trail).
    const before: Record<string, string | null> = {}
    const after:  Record<string, string | null> = {}
    const diff:   Record<string, { before: string | null; after: string | null }> = {}
    for (const k of Object.keys(patch)) {
      const prev = (doc as unknown as Record<string, string | null>)[k] ?? null
      const next = patch[k] ?? null
      before[k] = prev
      after[k]  = next
      if (prev !== next) diff[k] = { before: prev, after: next }
    }

    await app.prisma.document.update({
      where: { id: documentId },
      data:  patch,
    })

    // Audit the change. Hash-chained; the action string is namespaced so
    // module-A audit filters can find it without string-matching the
    // generic 'document_updated'.
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'clinical-writing.document.protocol-metadata-updated',
      entityType: 'document',
      entityId: documentId,
      details: { before, after, diff },
      ipAddress: request.ip ?? null,
    })

    // Fire-and-forget: refresh the Document Brief so protocol fields
    // (studyTitle, investigationalProduct, regulatoryRegion →
    // jurisdictions) reach the next AI section rewrite without a
    // lazy-regen hop. Non-fatal on failure.
    regenBriefInBackground(app.prisma, documentId, app.log)

    const full = await svc.getWithSections(documentId)
    if (!full) return reply.code(404).send({ error: 'not_found' })
    const editorIds = Array.from(new Set((full.currentVersion?.sections ?? []).map(sec => sec.lastEditedBy).filter((v): v is string => !!v)))
    const editorUsers = editorIds.length ? await app.prisma.user.findMany({ where: { id: { in: editorIds } }, select: { id: true, name: true } }) : []
    return documentShapeFull(full, new Map(editorUsers.map(u => [u.id, u.name])))
  })
}
