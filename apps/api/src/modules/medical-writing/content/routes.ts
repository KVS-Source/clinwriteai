// Module C content item routes.
//
// Endpoints landed this batch (API contract §30):
//   GET  /projects/:projectId/med-content
//   GET  /med-content/:contentId
//   POST /projects/:projectId/med-content
//   PATCH /med-content/:contentId
//   POST /med-content/:contentId/advance-stage
//   POST /med-content/:contentId/archive
//
// Business rules enforced here:
//   - compliance_track is locked from stage 2 onward (DD-C-001). PATCH 422s
//     if the client tries to change it after stage 2.
//   - ta_tag is mandatory and inherited at creation.
//   - Final output (stage 6, approved) items cannot be archived — 422.
//   - Advancing from stage 3→4 for patient-facing types requires fkPassed=true
//     (fk-score records populated by Batch 4).
//   - Advancing to stage 6 (approved) sets approved_at + expiry_date (+24m).

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { chooseModel } from '../../platform/config/ai-engine-settings.js'
import { hasCurrentPolicy, policyRequiredError } from '../../platform/policies/require-policy.js'
import { invalidTaBody, resolveTa } from '../../platform/taxonomy/validate.js'
import {
  complianceTrackIsLocked,
  nextContentStage,
  STAGE_LABELS,
  type ContentStage,
} from '../content-stage.js'
// Migration 104, Package 8 — share CW's manifest + validators + retry
// wrapper so Medical's ai-suggest rewrites get the same hallucination
// firewall. See apps/api/src/modules/clinical-writing/documents/... for
// the module-level rationale and unit tests.
import { extractManifest, renderForPrompt as renderMustPreserve } from '../../clinical-writing/documents/must-preserve.js'
import { callWithValidation, type StepEmitter } from '../../clinical-writing/documents/ai-suggest-retry.js'
import { scoreSection } from '../../clinical-writing/documents/ai-confidence.js'
import { loadMedContentDocuments } from './content-sources.js'
import { computeFkGrade, isFkGatedType, FK_TARGET } from './fk-score.js'
import { buildMedContentAttachedContext } from './must-preserve-med.js'
import { validateMcqStructure, isMcqGatedType } from './mcq-validator.js'

const PATIENT_FACING_TYPES: ReadonlySet<string> = new Set([
  'pil', 'pls_eu_ctr', 'patient_education',
])

// UI sends type in hyphen-case (hcp-slide-deck); DB stores snake_case.
// UI sends complianceTrack in short form (mlr | accme); DB stores
// promotional | non_promotional | cme | advisory. Translate both so the
// web New-content panel can submit the UI vocab directly.
const UI_TYPE_TO_DB: Record<string, string> = {
  'hcp-slide-deck': 'hcp_slide_deck', 'mi-letter': 'mi_letter', 'pil': 'pil',
  'cme-module': 'cme_module', 'disease-dossier': 'disease_dossier',
  'eu-ctr-pls': 'eu_ctr_pls', 'advisory-report': 'advisory_report',
}
const UI_TRACK_TO_DB: Record<string, string> = {
  mlr: 'promotional', accme: 'cme',
  promotional: 'promotional', non_promotional: 'non_promotional',
  cme: 'cme', advisory: 'advisory',
}
const createSchema = z.object({
  type: z.string().min(1),
  title: z.string().min(1),
  sourceModuleAProjectId: z.string().optional(),   // defaults to :projectId from URL
  sourceModuleBPubId: z.string().optional(),
  complianceTrack: z.string().optional(),          // accepts UI's 'mlr' | 'accme' too; defaults to 'promotional'
  taTag: z.string().min(1),
  channels: z.array(z.string()).default([]),
  targetAudience: z.array(z.string()).default([]),
  ownerId: z.string().optional(),                   // defaults to creator
  // Source distillation ids picked in the New Content Item wizard
  // (migration 128). Stored on the row; drafter resolves them to
  // distilled records at runtime. Empty array = fall back to
  // project-scoped sources (pre-wizard behaviour).
  sourceDistillationIds: z.array(z.string()).default([]),
})

const patchSchema = z.object({
  title: z.string().min(1).optional(),
  complianceTrack: z.enum(['promotional', 'non_promotional', 'cme', 'advisory']).optional(),
  taTag: z.string().min(1).optional(),
  channels: z.array(z.string()).optional(),
  targetAudience: z.array(z.string()).optional(),
  ownerId: z.string().optional(),
})

const archiveSchema = z.object({
  reason: z.string().min(3, 'An archive reason is required (audit trail)'),
})

const listQuerySchema = z.object({
  status: z.string().optional(),
  type: z.string().optional(),
  taTag: z.string().optional(),
})

// Shape med-content rows for the UI's packages/types `MedContentItem`
// interface. Name + type mismatches between Prisma + UI we fix here:
//   - Prisma `tierOverriddenBy`        → UI `reviewTierOverriddenBy`
//   - Prisma `sourceModuleBPubId`      → UI `sourceModuleBPublicationId`
//   - Prisma `reviewTier` string A|B|C → UI numeric 1|2|3 (ReviewTier type)
//   - Prisma `fkScore` Decimal         → UI number (Decimal serialises to a
//                                        JSON string, which breaks `.toFixed`)
// UI also expects aiFootprintPct as number-not-null; Prisma stores Int?,
// so we default to 0 when null (matches "no AI assist" semantics).
const TIER_DB_TO_UI: Record<string, 1 | 2 | 3> = { A: 1, B: 2, C: 3 }
export function medContentShape(m: {
  tierOverriddenBy: string | null
  sourceModuleBPubId: string | null
  aiFootprintPct: number | null
  reviewTier: string | null
  fkScore?: { toString(): string } | number | null
} & Record<string, unknown>) {
  const { tierOverriddenBy, sourceModuleBPubId, aiFootprintPct, reviewTier, fkScore, ...rest } = m
  return {
    ...rest,
    // DB stores snake_case enums ('hcp_slide_deck', 'in_mlr_review'); the UI's
    // MedContentType / MedContentStatus are hyphen-case. Without this the
    // briefing screen looked up DEFAULT_AUDIENCE['hcp_slide_deck'] → undefined
    // and crashed. complianceTrack stays in DB vocab — the New-content panel
    // and PATCH both use it.
    ...(typeof rest.type === 'string' && { type: rest.type.replace(/_/g, '-') }),
    ...(typeof rest.status === 'string' && { status: rest.status.replace(/_/g, '-') }),
    fkScore: fkScore === null || fkScore === undefined ? null : Number(fkScore.toString()),
    reviewTier: reviewTier ? (TIER_DB_TO_UI[reviewTier] ?? null) : null,
    reviewTierOverriddenBy: tierOverriddenBy,
    sourceModuleBPublicationId: sourceModuleBPubId,
    aiFootprintPct: aiFootprintPct ?? 0,
  }
}

export const TIER_UI_TO_DB: Record<number, 'A' | 'B' | 'C'> = { 1: 'A', 2: 'B', 3: 'C' }

export const medContentProjectScopedRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:projectId/med-content', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = listQuerySchema.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })

    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const rows = await app.prisma.medContentItem.findMany({
      where: {
        projectId,
        archivedAt: null,
        ...(parsed.data.status && { status: parsed.data.status }),
        ...(parsed.data.type && { type: parsed.data.type }),
        ...(parsed.data.taTag && { taTag: parsed.data.taTag }),
      },
      orderBy: { updatedAt: 'desc' },
    })
    return rows.map(medContentShape)
  })

  app.post('/:projectId/med-content', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })

    // Policy required gate (2026-12-07) — see require-policy.ts. MW stores
    // docType as the DB enum value (slide-deck -> slide_deck), matching what
    // the policy admin stores.
    const gateDocType = (UI_TYPE_TO_DB[parsed.data.type] ?? parsed.data.type).replace(/-/g, '_').toLowerCase()
    if (!(await hasCurrentPolicy(app.prisma, 'C', gateDocType))) {
      const err = policyRequiredError('C', gateDocType)
      return reply.code(err.statusCode).send(err.body)
    }

    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const srcProjectId = parsed.data.sourceModuleAProjectId ?? projectId
    const srcA = await app.prisma.project.findUnique({ where: { id: srcProjectId } })
    if (!srcA) return reply.code(400).send({ error: 'validation', message: 'sourceModuleAProjectId not found' })

    if (parsed.data.sourceModuleBPubId) {
      const srcB = await app.prisma.publication.findUnique({ where: { id: parsed.data.sourceModuleBPubId } })
      if (!srcB) return reply.code(400).send({ error: 'validation', message: 'sourceModuleBPubId not found' })
    }

    const dbType  = UI_TYPE_TO_DB[parsed.data.type]  ?? parsed.data.type
    const dbTrack = UI_TRACK_TO_DB[parsed.data.complianceTrack ?? 'promotional'] ?? 'promotional'

    // TA must be an active master-list tag unless it's the project's own.
    const taTag = await resolveTa(app.prisma, parsed.data.taTag, project.therapeuticArea)
    if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag))

    // Phase M-C.1/2 — resolve the current MedContentTypePolicy for
    // this docType + latest-approved AiPromptRecord + BestPracticeRecord
    // so the new item pins them at create time. Later admin approvals
    // of newer versions don't retroactively change what AI saw for an
    // already-authored item. Falls back to the policy's legacy columns
    // when no approved AiPrompt / BP record exists yet.
    const policyDocType = dbType.replace(/-/g, '_').toLowerCase()
    const policy = await app.prisma.medContentTypePolicy.findFirst({
      where: { docType: policyDocType, isCurrent: true, retiredAt: null },
    })
    const promptPin = await app.prisma.medContentAiPromptRecord.findFirst({
      where:   { docType: policyDocType, status: 'approved' },
      orderBy: { version: 'desc' },
      select:  { id: true, version: true },
    })
    const bpPin = await app.prisma.medContentBestPracticeRecord.findFirst({
      where:   { docType: policyDocType, status: 'approved' },
      orderBy: { version: 'desc' },
      select:  { id: true, version: true },
    })

    // Phase M-C.2 — resolve section template. For the 2 single-body
    // types (mi_letter, eu_ctr_pls) we seed a synthetic 'body' section
    // so the editor + AI worker have a uniform target. For the others,
    // the policy's template (if pinned) drives the section skeleton;
    // falls back to a generic one-per-type skeleton otherwise.
    const SINGLE_BODY_TYPES = new Set(['mi_letter', 'eu_ctr_pls'])
    const FALLBACK_SECTIONS: Record<string, Array<{ id: string; number: string; title: string }>> = {
      hcp_slide_deck:   [{ id: 'overview', number: '0', title: 'Overview' }],   // hcp_slide_deck uses MedSlide for authoring; this stays as a scaffold
      pil:              [
        { id: 'what_is_the_medicine', number: '1', title: 'What is the medicine?' },
        { id: 'before_taking',        number: '2', title: 'Before you take it' },
        { id: 'how_to_take',          number: '3', title: 'How to take it' },
        { id: 'possible_side_effects', number: '4', title: 'Possible side effects' },
        { id: 'storage',              number: '5', title: 'Storing the medicine' },
      ],
      cme_module:       [
        { id: 'learning_objectives',  number: '1', title: 'Learning objectives' },
        { id: 'background',           number: '2', title: 'Background' },
        { id: 'content',              number: '3', title: 'Core content' },
        { id: 'assessment',           number: '4', title: 'Assessment questions' },
        { id: 'references',           number: '5', title: 'References' },
      ],
      disease_dossier:  [
        { id: 'epidemiology',         number: '1', title: 'Epidemiology' },
        { id: 'pathophysiology',      number: '2', title: 'Pathophysiology' },
        { id: 'diagnosis',            number: '3', title: 'Diagnosis' },
        { id: 'treatment_landscape',  number: '4', title: 'Treatment landscape' },
        { id: 'unmet_needs',          number: '5', title: 'Unmet needs' },
      ],
      advisory_report:  [
        { id: 'executive_summary',    number: '1', title: 'Executive summary' },
        { id: 'session_overview',     number: '2', title: 'Session overview' },
        { id: 'discussion_themes',    number: '3', title: 'Discussion themes' },
        { id: 'recommendations',      number: '4', title: 'Recommendations' },
      ],
    }
    let sectionPayload: Array<{ sectionId: string; sectionNumber: string; sectionTitle: string }>
    if (SINGLE_BODY_TYPES.has(dbType)) {
      sectionPayload = [{ sectionId: 'body', sectionNumber: '1', sectionTitle: 'Body' }]
    } else if (policy?.templateId) {
      const tmpl = await app.prisma.medContentTemplate.findUnique({ where: { id: policy.templateId } })
      const tmplSections = (tmpl?.sections as unknown as Array<{ id: string; number?: string; title: string }>) ?? []
      sectionPayload = tmplSections.length > 0
        ? tmplSections.map((s, i) => ({
            sectionId:     String(s.id ?? `s${i + 1}`),
            sectionNumber: String(s.number ?? i + 1),
            sectionTitle:  String(s.title ?? `Section ${i + 1}`),
          }))
        : (FALLBACK_SECTIONS[dbType] ?? [{ id: 'body', number: '1', title: 'Body' }])
          .map(s => ({ sectionId: s.id, sectionNumber: s.number, sectionTitle: s.title }))
    } else {
      sectionPayload = (FALLBACK_SECTIONS[dbType] ?? [{ id: 'body', number: '1', title: 'Body' }])
        .map(s => ({ sectionId: s.id, sectionNumber: s.number, sectionTitle: s.title }))
    }

    const { initialiseMedContentVersion } = await import('./section-service.js')

    const created = await app.prisma.$transaction(async (tx) => {
      const item = await tx.medContentItem.create({
        data: {
          projectId,
          sourceModuleAProjectId: srcProjectId,
          sourceModuleBPubId: parsed.data.sourceModuleBPubId ?? null,
          type: dbType,
          title: parsed.data.title,
          complianceTrack: dbTrack,
          taTag,
          channels: parsed.data.channels,
          targetAudience: parsed.data.targetAudience,
          ownerId: parsed.data.ownerId ?? request.user!.id,
          createdBy: request.user!.id,
          sourceDistillationIds: parsed.data.sourceDistillationIds,
          // Phase M-C.1 pins
          medContentTypePolicyVersionAtCreate:    policy?.version ?? null,
          medContentAiPromptRecordId:             promptPin?.id      ?? null,
          medContentAiPromptVersionAtCreate:      promptPin?.version ?? null,
          medContentBestPracticeRecordId:         bpPin?.id      ?? null,
          medContentBestPracticeVersionAtCreate:  bpPin?.version ?? null,
        },
      })
      // Phase M-C.2 — seed v0.1 + sections.
      // docType threads through so SectionTemplate rows can be
      // snapshotted at create time (migration 90). Package C-3
      // (migration 105): also pass templateId + pinned AiPromptRecord
      // id so per-section instructions / guidance / aiPromptSectionRules
      // land snapshotted on each new MedContentSection row.
      await initialiseMedContentVersion(tx, {
        contentItemId:    item.id,
        actorId:          request.user!.id,
        sections:         sectionPayload,
        docType:          dbType,
        templateId:       policy?.templateId ?? undefined,
        aiPromptRecordId: promptPin?.id      ?? undefined,
      })
      return item
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'med_content_created',
      entityType: 'med_content',
      entityId: created.id,
      details: {
        projectId,
        type: created.type,
        title: created.title,
        complianceTrack: created.complianceTrack,
        taTag: created.taTag,
        policyVersion: policy?.version ?? null,
        aiPromptVersion: promptPin?.version ?? null,
        bpVersion:       bpPin?.version    ?? null,
        sectionCount: sectionPayload.length,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(medContentShape(created))
  })

  // Portfolio = same list but with the optional ?scope filter the UI's
  // ContentPortfolio screen passes. Kept as a bare array for backwards
  // compatibility with the existing client; the analytics roll-up lands
  // under the separate /portfolio/summary endpoint below.
  app.get('/:projectId/med-content/portfolio', { preHandler: requireAuth({ modules: ['C'] }) }, async (request) => {
    const { projectId } = request.params as { projectId: string }
    const { scope } = (request.query ?? {}) as { scope?: string }
    const rows = await app.prisma.medContentItem.findMany({
      where: {
        projectId,
        archivedAt: null,
        ...(scope === 'approved' && { status: 'approved' }),
        ...(scope === 'in_mlr_review' && { status: 'in_mlr_review' }),
        ...(scope === 'in_authoring' && { status: 'in_authoring' }),
      },
      orderBy: { updatedAt: 'desc' },
    })
    return rows.map(medContentShape)
  })

  // Portfolio analytics roll-up. The ContentPortfolio dashboard
  // renders status + type + tier distributions + an "expiring soon"
  // card; serving pre-computed counts avoids the UI recounting on
  // every render and the eventual move to a paginated list.
  //
  // Returns:
  //   totals.active / archived
  //   byStatus       { briefing, in_authoring, in_mlr_review, approved, … }
  //   byStage        { 1, 2, 3, 4, 5, 6 }
  //   byType         { hcp_deck, pil, cme_module, mi_letter, … }
  //   byComplianceTrack { promotional, non_promotional, cme, advisory }
  //   byReviewTier   { A, B, C, untiered }
  //   expiringSoon.count (expiry <= 60 days from now; patient-facing only)
  //   patientFacingFk.pass / fail / unscored
  app.get('/:projectId/med-content/portfolio/summary', { preHandler: requireAuth({ modules: ['C'] }) }, async (request) => {
    const { projectId } = request.params as { projectId: string }

    // Patient-facing types (DD-C-002 — FK gate scope). Mirrored from
    // pre-mlr/routes.ts PATIENT_FACING_TYPES to keep the two views in
    // lockstep; duplicating the constant is cheap and avoids a cross-
    // directory import.
    const PATIENT_FACING_TYPES: ReadonlySet<string> = new Set([
      'pil', 'pls_eu_ctr', 'patient_education',
    ])

    const now  = new Date()
    const soon = new Date(now)
    soon.setDate(soon.getDate() + 60)

    const rows = await app.prisma.medContentItem.findMany({
      where:  { projectId },
      select: {
        status:          true,
        stage:           true,
        type:            true,
        complianceTrack: true,
        reviewTier:      true,
        archivedAt:      true,
        expiryDate:      true,
        fkPassed:        true,
      },
    })

    const active = rows.filter(r => r.archivedAt === null)

    const byStatus: Record<string, number> = {}
    const byStage:  Record<string, number> = {}
    const byType:   Record<string, number> = {}
    const byComplianceTrack: Record<string, number> = {}
    const byReviewTier:     Record<string, number> = { A: 0, B: 0, C: 0, untiered: 0 }
    let expiringSoonCount = 0
    const patientFk = { pass: 0, fail: 0, unscored: 0 }

    for (const r of active) {
      byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
      const stageKey = String(r.stage)
      byStage[stageKey] = (byStage[stageKey] ?? 0) + 1
      byType[r.type] = (byType[r.type] ?? 0) + 1
      byComplianceTrack[r.complianceTrack] = (byComplianceTrack[r.complianceTrack] ?? 0) + 1
      const tierKey = r.reviewTier ?? 'untiered'
      byReviewTier[tierKey] = (byReviewTier[tierKey] ?? 0) + 1
      if (r.expiryDate && r.expiryDate >= now && r.expiryDate <= soon) expiringSoonCount += 1
      if (PATIENT_FACING_TYPES.has(r.type)) {
        if (r.fkPassed === true)       patientFk.pass     += 1
        else if (r.fkPassed === false) patientFk.fail     += 1
        else                           patientFk.unscored += 1
      }
    }

    return {
      totals: {
        active:   active.length,
        archived: rows.length - active.length,
      },
      byStatus,
      byStage,
      byType,
      byComplianceTrack,
      byReviewTier,
      expiringSoon: {
        count:       expiringSoonCount,
        windowDays:  60,
      },
      patientFacingFk: patientFk,
    }
  })
}

export const medContentRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:contentId', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item || item.archivedAt) return reply.code(404).send({ error: 'not_found' })
    return medContentShape(item)
  })

  app.patch('/:contentId', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })

    const existing = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!existing || existing.archivedAt) return reply.code(404).send({ error: 'not_found' })

    // DD-C-001: compliance_track is locked once stage 2+ is reached.
    if (
      parsed.data.complianceTrack !== undefined &&
      parsed.data.complianceTrack !== existing.complianceTrack &&
      complianceTrackIsLocked(existing.stage as ContentStage)
    ) {
      return reply.code(422).send({
        error: 'compliance_track_locked',
        message: `compliance_track cannot be changed after stage 2 (currently stage ${existing.stage}). DD-C-001.`,
      })
    }

    // Only a changed TA is validated; keeping the current one is always fine.
    let taTag = parsed.data.taTag
    if (taTag !== undefined) {
      taTag = await resolveTa(app.prisma, taTag, existing.taTag) ?? undefined
      if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag!))
    }

    const updated = await app.prisma.medContentItem.update({
      where: { id: contentId },
      data: { ...parsed.data, taTag },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'med_content_updated',
      entityType: 'med_content',
      entityId: contentId,
      details: { changedFields: Object.keys(parsed.data) },
      ipAddress: request.ip ?? null,
    })

    return medContentShape(updated)
  })

  // Phase M-C.3 — kick off the AI initial-draft worker. Mirror of
  // publications /ai-initial-draft. Idempotent on jobId; 409 when a
  // chain is already in flight. aiInstructions (if sent) persists on
  // the content item.
  const draftRequestSchema = z.object({
    aiInstructions: z.string().max(2000).optional(),
  })
  app.post('/:contentId/ai-initial-draft', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const parsed = draftRequestSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const item = await app.prisma.medContentItem.findUnique({
      where: { id: contentId },
      select: {
        id: true, projectId: true, archivedAt: true,
        aiDraftState: true, currentVersionId: true,
      },
    })
    if (!item || item.archivedAt) return reply.code(404).send({ error: 'not_found' })
    if (!item.currentVersionId) {
      return reply.code(409).send({
        error:   'no_current_version',
        message: 'Content item has no current version. Create flow should have seeded v0.1.',
      })
    }
    {
      const { actorCanEditMedContent: canEdit, MED_CONTENT_EDIT_FORBIDDEN: forbidden } =
        await import('../access/med-content-raci.js')
      if (!(await canEdit(app.prisma, request.user!, contentId))) {
        return reply.code(403).send(forbidden)
      }
    }
    if (item.aiDraftState === 'drafting' || item.aiDraftState === 'validating') {
      return reply.code(409).send({
        error:   'already_running',
        state:   item.aiDraftState,
        message: `AI draft chain is already ${item.aiDraftState} for this content item.`,
      })
    }

    if (parsed.data.aiInstructions !== undefined) {
      await app.prisma.medContentItem.update({
        where: { id: contentId },
        data:  {
          aiInstructions: parsed.data.aiInstructions.trim() || null,
          aiDraftState:   'idle',
        },
      })
    }

    const jobId = `med-ai-initial-draft-${contentId}`
    try {
      await app.queue.enqueue('med_content.ai_initial_draft', {
        contentItemId: contentId,
        projectId:     item.projectId,
        actorId:       request.user!.id,
      }, { jobId })
    } catch (err) {
      request.log.warn({ err, contentId }, 'med ai-initial-draft: enqueue failed')
      return reply.code(503).send({ error: 'enqueue_failed', message: 'Could not enqueue the draft job.' })
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'med_content_ai_initial_draft_enqueued',
      entityType: 'med_content_item',
      entityId:   contentId,
      details:    { jobId, hasAiInstructions: parsed.data.aiInstructions !== undefined },
      ipAddress:  request.ip ?? null,
    })

    return reply.code(202).send({ jobId, contentItemId: contentId, state: 'enqueued' })
  })

  app.post('/:contentId/advance-stage', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item || item.archivedAt) return reply.code(404).send({ error: 'not_found' })

    const from = item.stage as ContentStage
    const to = nextContentStage(from)
    if (!to) {
      return reply.code(422).send({
        error: 'terminal',
        message: `Content is at terminal stage ${from} (${STAGE_LABELS[from]})`,
      })
    }

    // Stage 3→4 gate for patient-facing types: must have the latest FK score
    // passing. fkScore records populate in Batch 4; items with no fk score
    // yet get a 422 pointing at the missing data.
    if (from === 3 && PATIENT_FACING_TYPES.has(item.type)) {
      if (item.fkPassed !== true) {
        return reply.code(422).send({
          error: 'fk_fail',
          message: `Patient-facing content (${item.type}) must have a passing FK score before advancing to MLR submission. Run POST /fk-score first.`,
        })
      }
    }

    const data: Record<string, unknown> = { stage: to }
    if (to === 6) {
      const now = new Date()
      const expiry = new Date(now)
      expiry.setMonth(expiry.getMonth() + 24)
      data.approvedAt = now
      data.expiryDate = expiry
      data.status = 'approved'
    }

    const updated = await app.prisma.medContentItem.update({
      where: { id: contentId },
      data,
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'med_content_stage_advanced',
      entityType: 'med_content',
      entityId: contentId,
      details: { from, to, fromLabel: STAGE_LABELS[from], toLabel: STAGE_LABELS[to] },
      ipAddress: request.ip ?? null,
    })

    return medContentShape(updated)
  })

  app.post('/:contentId/archive', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const parsed = archiveSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })

    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })

    // Final output items (stage 6) cannot be archived — they're the live
    // approved asset that MLR + legal are relying on.
    if (item.stage === 6 && !item.archivedAt) {
      return reply.code(422).send({
        error: 'final_output_locked',
        message: 'Approved (stage 6) items cannot be archived while still active',
      })
    }

    const updated = await app.prisma.medContentItem.update({
      where: { id: contentId },
      data: {
        archivedAt: new Date(),
        archiveReason: parsed.data.reason,
        status: 'archived',
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'med_content_archived',
      entityType: 'med_content',
      entityId: contentId,
      details: { reason: parsed.data.reason, finalStage: item.stage },
      ipAddress: request.ip ?? null,
    })

    return medContentShape(updated)
  })

  // --- Final output bundle (stage 6 summary screen) --------------------
  // Returns the content item + a derived list of "library cards" + an
  // expiry record + an approvals list sourced from signatures/decisions.
  // Library cards are a stub (one card per channel the content ships to)
  // until the Master Library data model lands. Approvals derive from the
  // latest MLR decision record.
  app.get('/:contentId/final', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })

    const decision = await app.prisma.mlrDecisionRecord.findFirst({
      where: { contentItemId: contentId },
      orderBy: { timestampUtc: 'desc' },
    })

    const libraryCards = (item.channels ?? []).map((channel, idx) => ({
      id: `lib-${contentId}-${idx}`,
      channel,
      title: `${item.title} — ${channel}`,
      taTag: item.taTag,
      status: item.status === 'approved' ? 'live' : 'draft',
      pushedAt: item.approvedAt?.toISOString() ?? null,
    }))

    const expiryRecord = item.expiryDate ? {
      contentItemId: contentId,
      expiryDate: item.expiryDate.toISOString().slice(0, 10),
      daysToExpiry: Math.ceil((item.expiryDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24)),
      alertRecipients: [],
    } : null

    const approvals = decision ? [{
      name:      decision.decidedByName,
      role:      decision.decidedByRole,
      decidedAt: decision.timestampUtc.toISOString(),
    }] : []

    return {
      contentItem: medContentShape(item),
      libraryCards,
      expiryRecord,
      approvals,
    }
  })

  // --- KOL session (stub) ---------------------------------------------
  // Returns a deterministic placeholder session shape so sPM02 (KOL
  // Advisory Board Session screen) renders without a hard dependency on
  // the real session schema. Replace when the KOL session data model
  // lands (project_phase_3c_deferrals).
  app.get('/:contentId/kol-session', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })

    return {
      id: `kol-${contentId}`,
      contentItemId: contentId,
      scheduledFor: null,
      meetingType: 'virtual',
      attendees: [],
      transcriptUploadedAt: null,
      insightsReportGeneratedAt: null,
      status: 'planned',
    }
  })

  // --- WCAG + locales stubs (sPM05 Formatting & Accessibility) --------
  // axe-core integration deferred (project_phase_3c_deferrals). These
  // stubs return deterministic shapes so the UI renders instead of
  // falling through to a 404.
  app.post('/:contentId/wcag/run', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'wcag_run',
      entityType: 'med_content',
      entityId: contentId,
      details: { stub: true },
      ipAddress: request.ip ?? null,
    })

    return {
      runAt: new Date().toISOString(),
      passed: false,
      score: 92,
      failures: [
        {
          id: `wcag-${contentId}-1`,
          slide: 'Slide 22',
          rule: 'color-contrast',
          wcagRef: '1.4.3',
          detail: 'Caption text contrast 3.1:1 — below the 4.5:1 AA minimum.',
          fixed: false,
          fixedBy: null,
          fixedAt: null,
        },
      ],
      stub: true,
    }
  })

  app.patch('/:contentId/wcag/failures/:failureId/fix', { preHandler: requireAuth({ modules: ['C'] }) }, async (request) => {
    const { contentId, failureId } = request.params as { contentId: string; failureId: string }
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'wcag_failure_fixed',
      entityType: 'med_content',
      entityId: contentId,
      details: { failureId, stub: true },
      ipAddress: request.ip ?? null,
    })
    return { fixedAt: new Date().toISOString() }
  })

  app.get('/:contentId/locales', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })
    // Shared Master Library model (SME direction, 2026-10-05) — primary
    // locale is enabled, others are available but not yet translated.
    return [
      { code: 'en-GB', label: 'English (UK) — primary', enabled: true,  status: 'approved' },
      { code: 'en-US', label: 'English (US)',           enabled: false, status: 'available' },
      { code: 'de-DE', label: 'German (DE)',            enabled: false, status: 'available' },
      { code: 'fr-FR', label: 'French (FR)',            enabled: false, status: 'available' },
      { code: 'es-ES', label: 'Spanish (ES)',           enabled: false, status: 'available' },
    ]
  })

  // --- AI suggest --------------------------------------------------
  // Calls the real AI gateway with a compact content-aware prompt.
  // Mirrors the Clinical Writing /ai-suggest + Scientific Writing
  // peer-review-draft wiring.
  //
  // Body:
  //   { sectionId?: string, prompt?: string, currentContent?: string }
  //
  // Response:
  //   { responseText, aiModel, generatedAt, recordId? }
  //
  // 429 on quota exhaustion; non-quota gateway failure returns a
  // short "AI unavailable" stub so the user can still proceed by
  // writing manually.
  app.post('/:contentId/ai-suggest', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const body = (request.body ?? {}) as {
      sectionId?:      string
      prompt?:         string
      currentContent?: string
    }
    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })

    const sectionLabel = body.sectionId ?? 'this section'
    const instruction  = (body.prompt ?? '').trim() || 'Suggest improved wording for this section, preserving every data point.'

    const systemPrompt = [
      'You are a medical-communications assistant drafting content for a regulated medical / pharmaceutical deliverable (HCP deck, PIL, MI letter, CME module, advisory board agenda, etc.).',
      '',
      'RULES',
      '1. Produce only the suggested wording — no preamble, no headings, no "Here is...".',
      '2. Do not invent clinical facts, numbers, statistics, or references. If the ask requires specifics you do not have, insert `[Information Required: <what>]` inline.',
      '3. Match the register of the content type (HCP: scientific, measured; patient: plain language; CME: instructional).',
      '4. Preserve every data point and reference in the current content — do not drop a number or drug name without an explicit instruction to do so.',
      '5. Avoid marketing phrasing in non-promotional / CME content.',
    ].join('\n')

    const userPrompt = [
      `Content item: ${item.title ?? item.id}`,
      `Type: ${item.type ?? 'unknown'}`,
      `Compliance track: ${item.complianceTrack ?? 'unknown'}`,
      `Section: ${sectionLabel}`,
      '',
      body.currentContent ? `Current content:\n${body.currentContent}` : '(section is currently empty)',
      '',
      `Instruction: ${instruction}`,
    ].join('\n')

    try {
      const model = await chooseModel(app.prisma)

      // Pre-call manifest from the current body — same mechanism as CW
      // (Package 7). Rendered into the system prompt as a MUST PRESERVE
      // block, then diffed against the model's output by the retry
      // wrapper to catch dropped refs / invented citations.
      const manifestBefore = extractManifest(body.currentContent ?? '')
      const mustPreserveBlock = renderMustPreserve(manifestBefore)

      // Template content guidance (migration 105, Package C-4). Read the
      // snapshotted instructions + guidance from the matching
      // MedContentSection row. Only fires for structured content types —
      // single-body types (mi_letter, eu_ctr_pls) where sectionId='body'
      // still get the snapshot when the template authors it. Empty when
      // both fields are null.
      let templateGuidanceBlock = ''
      if (body.sectionId && item.currentVersionId) {
        try {
          const sectionRow = await app.prisma.medContentSection.findUnique({
            where:  { medContentVersionId_sectionId: { medContentVersionId: item.currentVersionId, sectionId: body.sectionId } },
            select: { templateInstructions: true, templateGuidance: true },
          })
          const tIns  = (sectionRow?.templateInstructions ?? '').trim()
          const tGuid = (sectionRow?.templateGuidance     ?? '').trim()
          if (tIns || tGuid) {
            templateGuidanceBlock = [
              ``,
              `TEMPLATE GUIDANCE for this section (from the template authored for ${item.type}):`,
              tIns  ? `  Content requirements:\n    ${tIns.replace(/\n/g, '\n    ')}` : '',
              tGuid ? `  Writing guidance:\n    ${tGuid.replace(/\n/g, '\n    ')}` : '',
              `Follow these precisely — they are the template's authored intent for this section.`,
              ``,
            ].filter(Boolean).join('\n')
          }
        } catch { /* missing row / test mock — skip guidance block */ }
      }

      // Auto-attach ContentUploads (Package C-4). Mirrors the clinical
      // SourceReference auto-attach + publication sourceDocumentId
      // auto-attach — a "Rewrite" call gets the same PDF context the
      // initial-draft worker reads.
      const { documents: attachedDocs, attachedUploadIds } = await loadMedContentDocuments(
        app.prisma,
        app.blob as unknown as import('./content-sources.js').BlobReader,
        contentId,
        app.log,
      )

      const systemPromptWithExtras = [systemPrompt, templateGuidanceBlock, mustPreserveBlock]
        .map(s => s?.trim())
        .filter((s): s is string => !!s && s.length > 0)
        .join('\n\n')
      const basePrompt = `${systemPromptWithExtras}\n\n---\n\n${userPrompt}`

      // Step-log emitter — writes to ai_draft_steps (migration 103)
      // keyed by contentId. Package 9 surfaces the validator trace in
      // AiDebugPanel's "Worker activity" timeline the same way the CW
      // path does. AiDraftStep.documentId is a plain String (no FK),
      // so Medical content ids are safe here.
      const stepsEmitter: StepEmitter = {
        async emit(kind, message, opts) {
          await app.prisma.aiDraftStep.create({
            data: {
              documentId: contentId,
              versionId:  item.currentVersionId ?? null,
              kind,
              message:    message.slice(0, 1_000),
              sectionId:  opts?.sectionId ?? null,
              details:    (opts?.details ?? {}) as unknown as object,
              elapsedMs:  0,
            },
          })
        },
      }
      // Retry wrapper (Package 8) — one AI call + optional single retry
      // on hard validator failures. Shared with CW.
      let lastGatewayResult: Awaited<ReturnType<typeof app.aiGateway.chat>> | null = null
      // Attached-source context for Vancouver-style grounding (Package
      // D-2). Enumerates ClaimsMatrixItem.sourceRef strings for
      // approved + library-adopted claims so the validator's
      // citation-grounding check can flag AI-invented SmPC/CSR/Label
      // references as 'invented_citation' → hard retry.
      const attachedSources = await buildMedContentAttachedContext(app.prisma, contentId)

      const validation = await callWithValidation({
        manifestBefore,
        attachedSources,
        steps:     stepsEmitter,
        sectionId: body.sectionId ?? undefined,
        call: async ({ prependPrompt }) => {
          const effectivePrompt = prependPrompt
            ? `${prependPrompt}\n\n----\n\n${basePrompt}`
            : basePrompt
          const r = await app.aiGateway.chat({
            tenantId:  request.user!.tenantId,
            projectId: item.projectId ?? 'unknown',
            actorId:   request.user!.id,
            module:    'C',
            intent:    'content_suggest',
            model,
            prompt:    effectivePrompt,
            maxOutputTokens: 1024,
            // Package C-4: PDFs from the content item's attached
            // ContentUploads. aiGateway.chat accepts these as native
            // document inputs so Claude reads them natively.
            documents: attachedDocs.length > 0 ? attachedDocs : undefined,
          })
          lastGatewayResult = r
          return { html: r.responseText }
        },
      })
      const result = lastGatewayResult!

      // FK soft validator (migration 105 Package C-5). For patient-facing
      // types (pil, eu_ctr_pls), compute FK grade on the AI output and
      // compare to the pre-call baseline. If the rewrite pushed the
      // grade above target (8.0) AND it went up, append the
      // fk_score_raised flag. Soft — no retry, author decides.
      const flagsWithFk = [...validation.flags]
      let fkTrace: { preGrade: number; postGrade: number; fired: boolean } | null = null
      if (isFkGatedType(item.type)) {
        const preGrade  = computeFkGrade(body.currentContent ?? '').grade
        const postGrade = computeFkGrade(validation.html).grade
        const fired = postGrade > FK_TARGET && postGrade > preGrade
        if (fired && !flagsWithFk.includes('fk_score_raised')) flagsWithFk.push('fk_score_raised')
        fkTrace = { preGrade, postGrade, fired }
      }

      // CME MCQ structural soft validator (Package D-3). Fires on
      // cme_module content when the rewritten HTML looks like an
      // assessment block but doesn't satisfy the MCQ contract.
      let mcqTrace: { looksLikeMcq: boolean; questionCount: number; optionCount: number; correctMarkerCount: number; structurallyValid: boolean } | null = null
      if (isMcqGatedType(item.type)) {
        const r = validateMcqStructure(validation.html)
        mcqTrace = r
        if (r.looksLikeMcq && !r.structurallyValid && !flagsWithFk.includes('mcq_structure_invalid')) {
          flagsWithFk.push('mcq_structure_invalid')
        }
      }

      // Expiry-aware rewrite gate (Package D-4). Soft flag when the
      // author regenerates content on an item past its expiryDate —
      // a rewrite isn't forbidden (reaffirming content is a valid
      // workflow), but the author should re-approve before the next
      // MLR submission.
      let expiryTrace: { expiryDate: string | null; pastExpiry: boolean } | null = null
      if (item.expiryDate) {
        const past = item.expiryDate.getTime() < Date.now()
        expiryTrace = { expiryDate: item.expiryDate.toISOString(), pastExpiry: past }
        if (past && !flagsWithFk.includes('content_past_expiry')) {
          flagsWithFk.push('content_past_expiry')
        }
      }

      // Persist aiConfidence + aiFlags onto the matching MedContentSection
      // row so the Medical confidence badge reflects the retry outcome +
      // any FK regression. Best-effort — this route accepts an opaque
      // sectionId string and some callers may not have a matching row yet.
      if (body.sectionId && item.currentVersionId) {
        try {
          const score = scoreSection(flagsWithFk)
          await app.prisma.medContentSection.updateMany({
            where: { medContentVersionId: item.currentVersionId, sectionId: body.sectionId },
            data:  { aiConfidence: score, aiFlags: flagsWithFk },
          })
        } catch (err) {
          app.log.warn({ err, contentId, sectionId: body.sectionId }, 'medical section confidence update failed (non-fatal)')
        }
      }

      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_suggest_generated',
        entityType: 'med_content',
        entityId:   contentId,
        details: {
          sectionId:        body.sectionId ?? null,
          model:            result.model,
          aiCallRecordId:   result.recordId,
          // Package C-4: auto-attached sources audit shape.
          autoAttachedUploadIds: attachedUploadIds,
          documentCount:         attachedDocs.length,
          validatorFlags:   flagsWithFk,
          validatorRetried: validation.retried,
          // Package C-5: FK regression audit (null when type isn't gated).
          fkTrace:          fkTrace,
          // Packages D-3 + D-4: MCQ structure + expiry gate audit.
          mcqTrace:         mcqTrace,
          expiryTrace:      expiryTrace,
          validatorTrace:   validation.trace.map(t => ({
            attempt: t.attempt,
            flags:   t.flags.map(f => ({ code: f.code, severity: f.severity })),
            retriedBecause: t.retriedBecause,
          })),
        },
        ipAddress: request.ip ?? null,
      })

      return {
        responseText: validation.html,
        aiModel:      result.model,
        recordId:     result.recordId,
        generatedAt:  new Date().toISOString(),
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'RateLimitedError') {
        return reply.code(429).send({ error: 'quota_reached', message: err.message })
      }
      app.log.warn({ err, contentId }, 'content ai-suggest fell back to stub')
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'ai_suggest_generated',
        entityType: 'med_content',
        entityId:   contentId,
        details: {
          sectionId: body.sectionId ?? null,
          model:     'stub-fallback',
          reason:    err instanceof Error ? err.message : String(err),
        },
        ipAddress: request.ip ?? null,
      })
      return {
        responseText:
          `[AI temporarily unavailable — please draft manually] Starting point for ${sectionLabel}: ` +
          `[Information Required: insert the specific wording addressing "${instruction}"].`,
        aiModel:     'stub-fallback',
        generatedAt: new Date().toISOString(),
        stub:        true,
      }
    }
  })

  // --- Library push ----------------------------------------------------
  //
  // Push approved claims from this content item into the platform
  // Master Library (LibrarySection with category='claim'). The approved
  // claim becomes a reusable row that Medical / Regulatory / Ideation
  // can later match + adopt.
  //
  // Body: { cardIds?: string[] }
  //   - When cardIds is supplied: push ONLY those claims (each must be
  //     approvalStatus='approved' + belong to this content item).
  //   - When cardIds omitted: push every claim with approvalStatus=
  //     'approved' on this content item.
  //
  // Precondition: the content item must itself be approved (its
  // MedContentItem.status === 'approved'). Pushing from an un-approved
  // piece would introduce un-reviewed language into the Master Library.
  //
  // Each pushed claim creates a single LibrarySection row:
  //   tenantId:  null               (single-tenant install; platform-wide)
  //   category:  'claim'
  //   framework: 'MLR Approved'
  //   tags:      module:C, doctype:<type>, project:<id>, source:<contentId>,
  //              claim:<claimId>, track:<complianceTrack>
  //   body:      the claim text
  //
  // Dedup: if a LibrarySection with tag claim:<claimId> already exists +
  // isCurrent=true + retiredAt=null, that claim is skipped (reported
  // separately). The versioning path (Clinical Writing's /library/push)
  // isn't used here — the first push wins; a re-push after retirement
  // creates a fresh row.
  app.post('/:contentId/library/push', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const body = (request.body ?? {}) as { cardIds?: string[] }
    const requestedIds = Array.isArray(body.cardIds) ? body.cardIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined

    const item = await app.prisma.medContentItem.findUnique({ where: { id: contentId } })
    if (!item) return reply.code(404).send({ error: 'not_found' })
    if (item.status !== 'approved') {
      return reply.code(409).send({ error: 'content_not_approved', message: `Only approved content can push to the Master Library (current status: ${item.status})` })
    }

    const whereBase = { contentItemId: contentId, approvalStatus: 'approved' as const }
    const candidates = await app.prisma.claimsMatrixItem.findMany({
      where: requestedIds ? { ...whereBase, id: { in: requestedIds } } : whereBase,
    })
    if (candidates.length === 0) {
      return reply.code(422).send({ error: 'nothing_to_push', message: 'No approved claims to push.' })
    }

    const pushedAt = new Date()
    const results: Array<{ claimId: string; librarySectionId?: string; skippedReason?: 'already_pushed' }> = []

    for (const claim of candidates) {
      const alreadyPushed = await app.prisma.librarySection.findFirst({
        where: {
          category: 'claim',
          isCurrent: true,
          retiredAt: null,
          tags: { has: `claim:${claim.id}` },
        },
        select: { id: true },
      })
      if (alreadyPushed) {
        results.push({ claimId: claim.id, skippedReason: 'already_pushed' })
        continue
      }

      const created = await app.prisma.librarySection.create({
        data: {
          tenantId:  null,
          title:     `${item.title ?? item.id} — ${claim.claimText.slice(0, 60)}`,
          body:      claim.claimText,
          taTag:     item.taTag,
          framework: 'MLR Approved',
          category:  'claim',
          tags: [
            'module:C',
            `doctype:${item.type}`,
            `project:${item.projectId}`,
            `source:${contentId}`,
            `claim:${claim.id}`,
            `track:${item.complianceTrack}`,
          ],
          approvedBy: request.user!.id,
        },
      })
      results.push({ claimId: claim.id, librarySectionId: created.id })
    }

    const pushedCount = results.filter(r => r.librarySectionId).length
    const skippedCount = results.length - pushedCount

    await app.audit.append({
      timestamp: pushedAt.toISOString(),
      actorId: request.user!.id,
      action: 'library_push',
      entityType: 'med_content',
      entityId: contentId,
      details: { requested: candidates.length, pushed: pushedCount, skipped: skippedCount, results },
      ipAddress: request.ip ?? null,
    })
    return { pushedAt: pushedAt.toISOString(), pushedCount, skippedCount, results }
  })
}

// --- KOL session non-contentId-scoped routes (upload transcript,
// generate insights). Mounted at /kol-sessions in server.ts. Separate
// plugin because the base path differs from the other Module C routes.
export const kolSessionRoutes: FastifyPluginAsync = async (app) => {
  app.post('/:sessionId/transcript', { preHandler: requireAuth({ modules: ['C'] }) }, async (request) => {
    const { sessionId } = request.params as { sessionId: string }
    const body = (request.body ?? {}) as { transcriptText?: string; uploadedBy?: string }
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'kol_transcript_uploaded',
      entityType: 'kol_session',
      entityId: sessionId,
      details: { bytes: (body.transcriptText ?? '').length, stub: true },
      ipAddress: request.ip ?? null,
    })
    return { uploadedAt: new Date().toISOString() }
  })

  app.post('/:sessionId/insights/generate', { preHandler: requireAuth({ modules: ['C'] }) }, async (request) => {
    const { sessionId } = request.params as { sessionId: string }
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'kol_insights_generated',
      entityType: 'kol_session',
      entityId: sessionId,
      details: { model: 'stub-advisor-v1' },
      ipAddress: request.ip ?? null,
    })
    return {
      insightsReportText:
        '[Insights stub — Anthropic connector pending]\n\n' +
        'KEY INSIGHTS\n' +
        '1. Clinical consensus on first-line use in PD-L1 ≥50% subgroup, with preference for combination therapy.\n' +
        '2. Need for clearer monitoring guidance in patients with baseline hepatic impairment.\n' +
        '3. Perceived value of real-world evidence from the UK and EU markets to supplement pivotal trial data.\n' +
        '4. Interest in CME content covering biomarker-driven treatment selection.\n',
      generatedAt: new Date().toISOString(),
    }
  })

  // GET /med-content/:id/ai-debug-steps (migration 105 Package C-8)
  //
  // Returns the per-content step log the ai-suggest + slide-ai-suggest
  // retry wrappers write via Package C-4 + C-7's step emitters.
  // Scoped subset of Clinical's GET /documents/:id/ai-debug — only
  // the draftSteps field, because Module C doesn't have Clinical's
  // full ai-debug rollup infrastructure (sources, pass summary) yet.
  // Any future MedContentAiDebugPanel consumes this endpoint.
  app.get('/:contentId/ai-debug-steps', { preHandler: requireAuth({ modules: ['C'] }) }, async (request, reply) => {
    const { contentId } = request.params as { contentId: string }
    const item = await app.prisma.medContentItem.findUnique({
      where:  { id: contentId },
      select: { id: true, projectId: true, status: true },
    })
    if (!item || item.status === 'archived') return reply.code(404).send({ error: 'not_found' })

    const steps = await app.prisma.aiDraftStep.findMany({
      where:   { documentId: contentId },
      orderBy: { timestamp: 'asc' },
      select:  { id: true, kind: true, message: true, sectionId: true, details: true, elapsedMs: true, timestamp: true },
      take:    500,
    })
    // BigInt id doesn't serialise through JSON.stringify — stringify
    // here so the client's useQuery can hold the shape without
    // BigInt errors.
    return {
      contentItemId: contentId,
      draftSteps:    steps.map(s => ({ ...s, id: String(s.id) })),
    }
  })
}
