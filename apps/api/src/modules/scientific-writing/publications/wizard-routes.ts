// New Publication wizard — backend routes (2026-12-04).
//
// Five-step wizard: Type → Sources → Authors → Details → AI Instructions.
// Each step fetches its data here; Submit lands via POST /projects/:id/publications
// (routes.ts, extended in the same commit). These routes are the preflight
// surface — DB-driven type cards, unified distilled source pool, and the
// three gating checks (source-check, template-check, cost-estimate). All
// shapes mirror the equivalent Clinical Writing wizard endpoints the
// New Document screen already consumes, so the UI can lift the same
// query + state machine with minimal change.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { PublicationTypePolicyService } from '../policy/type-policy-service.js'

// ---------------------------------------------------------------------------
// Response shapes — colocated so the SPA + tests can import the type.
// ---------------------------------------------------------------------------

export interface PublicationTypeCard {
  docType:          string                     // 'manuscript_original_research' | 'abstract_conference' | ...
  label:            string                     // display label
  guidelineKey:     string | null              // legacy single-value — kept for callers that only care about the primary pin
  // Migration 122 — multi-value list. Falls back to [guidelineKey] when
  // the policy only set the legacy single column.
  guidelineKeys:    string[]
  templateId:       string | null              // PublicationTemplate id — if set, template-check applies
  checklistTemplateId: string | null
  policyVersion:    number
  policyId:         string
  costLimitEnabled: boolean                    // migration 122 — dedicated column
  costEstimateEnabled: boolean                 // migration 122 — show the estimate in the AI step
  referenceStyle:   string                     // 'numbered' | 'author_year'
  requiresSubtype:  boolean                    // true for 'manuscript' parent types; UI shows subtype field
}

export interface DistilledSource {
  distillationId:   string                     // ExampleDistillation.id
  contentHash:      string                     // sha256 of original file
  originalFileName: string
  status:           'approved' | 'awaiting_review' | 'distilling'
  origin:           'upload' | 'library'       // provenance — Project source or Master Library
  uploadId:         string | null              // DocumentUpload.id when origin='upload'
  librarySectionId: string | null              // LibrarySection.id when origin='library'
  title:            string | null              // library section title OR upload title
  pageCount:        number | null
  approvedAt:       string | null              // ISO date
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const sourceCheckSchema = z.object({
  distillationIds: z.array(z.string()).min(1, 'at least one source is required'),
})

const templateCheckSchema = z.object({
  type:    z.string().min(1),                 // parent type ('manuscript', 'abstract', …) — matches cost-estimate body
  subtype: z.string().optional(),
})

const costEstimateSchema = z.object({
  type:            z.string().min(1),
  subtype:         z.string().optional(),
  distillationIds: z.array(z.string()).default([]),
})

// ---------------------------------------------------------------------------
// Project-scoped routes (/projects/:projectId/publications/...)
// ---------------------------------------------------------------------------

export const publicationsWizardProjectRoutes: FastifyPluginAsync = async (app) => {

  // GET /projects/:projectId/publications/source-pool
  // Unified list of approved distilled sources available to this project.
  // Pulls from two provenances:
  //   - Project Source Uploads (DocumentUpload on this project) with contentHash set
  //   - Master Library sections (platform-wide + tenant-wide) with contentHash set
  // Joins each to its ExampleDistillation by sourceContentHash. Only rows with
  // status in ('approved','awaiting_review','distilling') are returned so the
  // wizard can show state; the source-check route is what enforces 'approved'-only
  // at submit time.
  app.get('/:projectId/publications/source-pool', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }

    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { tenantId: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    // Visible project uploads (contentHash set) + Master Library sections
    // (tenant-scoped or platform-wide) with contentHash set.
    const [uploads, libraryRows] = await Promise.all([
      app.prisma.documentUpload.findMany({
        where:  { projectId, contentHash: { not: null } },
        select: { id: true, title: true, fileName: true, contentHash: true, classification: true },
      }),
      app.prisma.librarySection.findMany({
        where: {
          contentHash: { not: null },
          isCurrent:   true,
          retiredAt:   null,
          category:    { not: 'best_practice' },
          OR: [
            { tenantId: project.tenantId },
            { tenantId: null },
          ],
        },
        select: { id: true, title: true, contentHash: true, approvedAt: true },
      }),
    ])

    // Build the content-hash → distillation lookup in one query.
    const hashes = new Set<string>()
    for (const u of uploads) if (u.contentHash) hashes.add(u.contentHash)
    for (const r of libraryRows) if (r.contentHash) hashes.add(r.contentHash)
    const distillations = hashes.size === 0
      ? []
      : await app.prisma.exampleDistillation.findMany({
          where:  { sourceContentHash: { in: Array.from(hashes) }, status: { in: ['approved', 'awaiting_review', 'distilling'] } },
          select: { id: true, sourceContentHash: true, originalFileName: true, originalPageCount: true, status: true, reviewedAt: true },
        })
    const byHash = new Map(distillations.map(d => [d.sourceContentHash, d]))

    const out: DistilledSource[] = []
    for (const u of uploads) {
      const d = byHash.get(u.contentHash!)
      if (!d) continue
      out.push({
        distillationId:   d.id,
        contentHash:      u.contentHash!,
        originalFileName: d.originalFileName,
        status:           d.status as DistilledSource['status'],
        origin:           'upload',
        uploadId:         u.id,
        librarySectionId: null,
        title:            u.title ?? u.fileName,
        pageCount:        d.originalPageCount,
        approvedAt:       d.reviewedAt?.toISOString() ?? null,
      })
    }
    for (const r of libraryRows) {
      const d = byHash.get(r.contentHash!)
      if (!d) continue
      // Skip library rows whose hash was already represented by an upload —
      // ExampleDistillation is hash-shared, so the same physical file would
      // appear twice otherwise.
      if (out.some(s => s.contentHash === r.contentHash)) continue
      out.push({
        distillationId:   d.id,
        contentHash:      r.contentHash!,
        originalFileName: d.originalFileName,
        status:           d.status as DistilledSource['status'],
        origin:           'library',
        uploadId:         null,
        librarySectionId: r.id,
        title:            r.title,
        pageCount:        d.originalPageCount,
        approvedAt:       d.reviewedAt?.toISOString() ?? r.approvedAt.toISOString(),
      })
    }

    // Sort approved first, then by title.
    out.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'approved' ? -1 : 1
      return (a.title ?? '').localeCompare(b.title ?? '')
    })
    return out
  })

  // POST /projects/:projectId/publications/source-check
  // Validates that every supplied distillationId exists AND is approved.
  // The wizard's source step shows a block/warn based on the response so
  // the author can't submit non-approved sources.
  app.post('/:projectId/publications/source-check', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = sourceCheckSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const found = await app.prisma.exampleDistillation.findMany({
      where:  { id: { in: parsed.data.distillationIds } },
      select: { id: true, status: true, originalFileName: true },
    })
    const foundIds  = new Set(found.map(f => f.id))
    const missing   = parsed.data.distillationIds.filter(id => !foundIds.has(id))
    const pending   = found.filter(f => f.status === 'awaiting_review' || f.status === 'distilling')
    const rejected  = found.filter(f => f.status === 'rejected' || f.status === 'superseded')
    const approved  = found.filter(f => f.status === 'approved')
    const blocking  = missing.length > 0 || rejected.length > 0 || pending.length > 0

    return {
      ok: !blocking,
      approved:  approved.map(f  => ({ distillationId: f.id, originalFileName: f.originalFileName })),
      pending:   pending.map(f   => ({ distillationId: f.id, originalFileName: f.originalFileName, reason: 'distillation_pending' })),
      rejected:  rejected.map(f  => ({ distillationId: f.id, originalFileName: f.originalFileName, reason: 'distillation_rejected_or_superseded' })),
      missing:   missing.map(id  => ({ distillationId: id })),
    }
  })

  // POST /projects/:projectId/publications/template-check
  // Confirms the PublicationTemplate for this docType is parsed and ready.
  // Blocks the wizard for Manuscript (and any other type whose policy pins
  // a templateId) when the template.sections isn't populated OR any section
  // is missing formatRules. The distill-pub-template worker fills these.
  app.post('/:projectId/publications/template-check', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = templateCheckSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const docType = (parsed.data.subtype ? `${parsed.data.type}_${parsed.data.subtype}` : parsed.data.type)
      .toLowerCase().replace(/-/g, '_')
    const policy = await app.prisma.publicationTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
      select: { templateId: true },
    })

    if (!policy?.templateId) {
      // No template pinned on the policy — the fallback IMRAD skeleton
      // applies, which is always ready. Non-blocking.
      return { ok: true, templateRequired: false, reason: 'no_template_pinned' }
    }

    const template = await app.prisma.publicationTemplate.findUnique({
      where: { id: policy.templateId },
      select: { id: true, docType: true, sections: true },
    })
    if (!template) {
      return { ok: false, templateRequired: true, reason: 'template_not_found', templateId: policy.templateId }
    }

    const sections = Array.isArray(template.sections) ? template.sections as Array<{ id?: string; formatRules?: string }> : []
    if (sections.length === 0) {
      return {
        ok: false, templateRequired: true, reason: 'template_not_parsed',
        templateId: template.id,
        message: 'The formatting template for this publication type has not been parsed yet. Ask an admin to upload + parse the template.',
      }
    }
    const missingRules = sections.filter(s => !s.formatRules || s.formatRules.trim().length === 0)
    if (missingRules.length > 0) {
      return {
        ok: false, templateRequired: true, reason: 'template_missing_format_rules',
        templateId: template.id,
        sectionsMissingRules: missingRules.length,
        message: `The formatting template has ${missingRules.length} section(s) without format rules. Ask an admin to re-parse the template before drafting.`,
      }
    }
    return { ok: true, templateRequired: true, templateId: template.id, sectionCount: sections.length }
  })

  // POST /projects/:projectId/publications/cost-estimate
  // Rough cost band for the AI initial draft + validator pass. Mirrors
  // the CW cost-estimate route; surfaces only when the admin flipped the
  // dedicated costEstimateEnabled column on the policy (migration 122).
  app.post('/:projectId/publications/cost-estimate', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = costEstimateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const docType = (parsed.data.subtype ? `${parsed.data.type}_${parsed.data.subtype}` : parsed.data.type)
      .toLowerCase().replace(/-/g, '_')
    const policy = await app.prisma.publicationTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
      select: { templateId: true, costEstimateEnabled: true },
    })
    // Migration 122: dedicated column replaces the requirements.enforceCostLimit stand-in.
    if (!policy?.costEstimateEnabled) return { enabled: false }

    // Section count from the pinned template (or 0 if nothing wired).
    const template = policy?.templateId
      ? await app.prisma.publicationTemplate.findUnique({ where: { id: policy.templateId }, select: { sections: true } })
      : null
    const sectionCount = Array.isArray(template?.sections) ? (template!.sections as unknown[]).length : 0

    // Source-pages estimate from the chosen distillations.
    let sourcePages = 0
    if (parsed.data.distillationIds.length > 0) {
      const rows = await app.prisma.exampleDistillation.findMany({
        where:  { id: { in: parsed.data.distillationIds } },
        select: { originalPageCount: true },
      })
      for (const r of rows) sourcePages += r.originalPageCount ?? 0
    }

    // Rough bands. A section is ~2k output tokens @ Sonnet $15/MTok output
    // + the attached sources as cached input @ $0.30/MTok cache_read.
    // Low: cache-hit on sources for every section after the first.
    // High: cache-write every call (worst case — bug in cache alignment).
    const OUTPUT_TOKENS_PER_SECTION   = 2000
    const INPUT_TOKENS_PER_SOURCE_PAGE = 2500
    const OUTPUT_PRICE_PER_MTOK       = 15.00
    const CACHE_READ_PRICE_PER_MTOK   = 0.30
    const INPUT_PRICE_PER_MTOK        = 3.00
    const outputCost = (sectionCount * OUTPUT_TOKENS_PER_SECTION / 1_000_000) * OUTPUT_PRICE_PER_MTOK
    const inputTokens = sourcePages * INPUT_TOKENS_PER_SOURCE_PAGE
    const lowInput  = (inputTokens / 1_000_000) * CACHE_READ_PRICE_PER_MTOK * sectionCount
    const highInput = (inputTokens / 1_000_000) * INPUT_PRICE_PER_MTOK      * sectionCount
    return {
      enabled: true,
      available: sectionCount > 0,
      lowUsd:  Number((outputCost + lowInput).toFixed(2)),
      highUsd: Number((outputCost + highInput).toFixed(2)),
      sectionCount,
      sourcePages,
      basis: { outputTokensPerSection: OUTPUT_TOKENS_PER_SECTION, inputTokensPerSourcePage: INPUT_TOKENS_PER_SOURCE_PAGE },
    }
  })
}

// ---------------------------------------------------------------------------
// Non-scoped routes (/publications/...)
// ---------------------------------------------------------------------------

export const publicationsWizardRoutes: FastifyPluginAsync = async (app) => {

  // GET /publications/journal-profiles
  // Returns every JournalProfile row for the wizard's Step 4. The author
  // types / picks a journal; the wizard previews the matched profile's
  // formatRules + wordCountCaps + submissionNotes before Submit. The
  // drafter does an independent lookup at draft time (case-insensitive
  // name match) so stale profiles get picked up.
  app.get('/journal-profiles', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (_request, _reply) => {
    const rows = await app.prisma.journalProfile.findMany({
      orderBy: { name: 'asc' },
      select: {
        id: true, name: true, formatRules: true, wordCountCaps: true, submissionNotes: true,
      },
    })
    return rows
  })

  // GET /publications/type-cards
  // DB-driven type cards for the wizard's Step 1. Reads PublicationTypePolicy
  // isCurrent rows; derives the display label from the docType slug; flags
  // which types require a subtype (manuscript parent types).
  app.get('/type-cards', { preHandler: requireAuth({ modules: ['B', 'C'] }) }, async (_request, _reply) => {
    const service = new PublicationTypePolicyService(app.prisma)
    const policies = await service.listAll()
    const out: PublicationTypeCard[] = []
    for (const p of policies) {
      out.push({
        docType:          p.docType,
        label:            displayLabelFromDocType(p.docType),
        guidelineKey:     p.guidelineKey ?? null,
        // Migration 122 — multi-value list. Falls back to [guidelineKey]
        // when the legacy single-value is set but the list is still empty.
        guidelineKeys:    p.guidelineKeys.length > 0 ? p.guidelineKeys : (p.guidelineKey ? [p.guidelineKey] : []),
        templateId:       p.templateId ?? null,
        checklistTemplateId: p.checklistTemplateId ?? null,
        policyVersion:    p.version,
        policyId:         p.id,
        costLimitEnabled: p.costLimitEnabled,
        costEstimateEnabled: p.costEstimateEnabled,
        referenceStyle:   p.referenceStyle,
        requiresSubtype:  p.docType.startsWith('manuscript') && p.docType === 'manuscript',
      })
    }
    return out
  })
}

// Convert a docType slug ('abstract_conference') to a display label
// ('Conference Abstract'). Last-segment-first rule matches the Publications
// doc-type taxonomy where the parent type is the first token.
function displayLabelFromDocType(docType: string): string {
  const parts = docType.split('_')
  if (parts.length === 1) return capitalise(parts[0]!)
  return `${capitalise(parts.slice(1).join(' '))} ${capitalise(parts[0]!)}`
}
function capitalise(s: string): string {
  return s.length === 0 ? s : s[0]!.toUpperCase() + s.slice(1).toLowerCase()
}
