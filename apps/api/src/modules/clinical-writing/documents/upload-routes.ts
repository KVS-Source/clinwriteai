// Document upload + classification routes — Module A (API contract §3).
//
//   POST /projects/:projectId/documents/upload
//     Accepts a multipart file, writes it to BlobStorage, asks the AI gateway
//     for a suggested category + version (source-classifier.ts), creates a
//     DocumentUpload row with status='pending_classification', returns the
//     suggestion for the user to confirm.
//
//   POST /projects/:projectId/documents/confirm-classification
//     Takes the uploadId + user overrides, creates the real Document via
//     DocumentService, marks the upload row 'confirmed' and links documentId.
//     Audits both the creation and any overrides.
//
// classifyByFilename below is the fallback for the suggestion, and the only
// source of documentType and the other fields the upload form doesn't show.

import type { FastifyPluginAsync } from 'fastify'
import type { MultipartFile } from '@fastify/multipart'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'

// Source-distillation feature flag — read directly from process.env so the
// gate is live (config/env is cached at first load, tests can flip this).
// Defaults OFF. See apps/api/src/modules/clinical-writing/source-distillation/routes.ts.
function sourceDistillationEnabled(): boolean {
  const v = (process.env.FEATURE_SOURCE_DISTILLATION ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}
import { actorCanChangeSource, actorCanUploadSources, ASSIGNEE_NOT_ELIGIBLE, SOURCE_EDIT_FORBIDDEN, userCanBeAssignee } from '../../platform/document-raci/access.js'
import { findActiveTaLabel, invalidTaBody, sameTa } from '../../platform/taxonomy/validate.js'
import { templateSections } from './templates.js'
import { generateBlobKey } from '../../../modules/platform/blob/local-storage.js'
import { DocumentService } from './service.js'
import { isSupportedSourceFile, SUPPORTED_SOURCE_LABEL } from '../../platform/uploads/source-files.js'
import { listSourceCategories, suggestSourceCategory } from './source-categories.js'
import { classifySourceUpload } from './source-classifier.js'
import { inspectSource } from './source-inspect.js'
import { SOURCE_ROLES } from './source-check.js'
import { PROJECT_CLOSED, projectIsClosed } from '../../projects/closed.js'

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024   // 50 MB per API contract

const confirmSchema = z.object({
  uploadId: z.string().min(1),
  documentType: z.string().min(1),
  title: z.string().min(1),
  version: z.string().min(1),
  therapeuticArea: z.string().min(1),
  assigneeId: z.string().min(1),
  overrides: z.array(z.string()).default([]),
})

const saveSchema = z.object({
  title: z.string().trim().min(1).max(300),
  category: z.string().trim().min(1).max(80),   // checked against the organisation's list below
  origin: z.string().trim().max(200).optional(),
  version: z.string().trim().max(50).optional(),
  overrides: z.array(z.string()).default([]),
  /** Evidence (facts are drafted from it and cited) or Example (layout and wording only). Kept in `classification`
   *  as `sourceRole`; a new document starts each source with this role (the writer can still change it there). */
  role: z.enum(SOURCE_ROLES).optional(),
  /** Source-distillation tag (migration 114, X-9). 'evidence' = sent full-fidelity to the drafter; 'example' =
   *  distilled once per unique file (hash-shared) into a structural / style record. Controls which queue job
   *  the save route enqueues on success (behind FEATURE_SOURCE_DISTILLATION). Optional for legacy clients. */
  sourceKind: z.enum(['evidence', 'example']).optional(),
})

// From-Master-Library route: picks a Master Library LibrarySection (whole-document
// upload) and creates a shadow DocumentUpload pointing at the same blob. Bounded
// to 20 picks per call to match the typical wizard flow; a larger import should
// come through a separate batch tool.
const fromMasterLibrarySchema = z.object({
  masterLibraryItemIds: z.array(z.string().trim().min(1).max(80)).min(1).max(20),
})

/** Map a Master Library docType tag (free-string like "Protocol", "SAP", "IB", "SmPC")
 *  to a known source category key (source-categories.ts SOURCE_CATEGORIES). Returns
 *  null for an unmapped docType — the shadow upload still lands, but with a null
 *  category the Author will have to pick one in the editor. */
export function masterDocTypeToSourceCategory(docType: string): string | null {
  const dt = docType.trim().toLowerCase()
  if (dt === 'protocol' || dt === 'protocol amendment' || dt === 'protocol_amendment') return 'protocol'
  if (dt === 'sap' || dt === 'rap' || dt === 'statistical analysis plan') return 'sap'
  if (dt === 'ib' || dt === "investigator's brochure" || dt === 'investigator brochure') return 'ib'
  if (dt === 'smpc' || dt === 'spc' || dt === 'prescribing information' || dt === 'label') return 'smpc'
  if (dt === 'csr' || dt === 'csr full' || dt === 'csr_full' || dt === 'clinical study report') return 'csr'
  if (dt === 'tlf' || dt === 'tables listings figures') return 'tlf'
  return null
}

// Heuristic-based classification. Returns a reasonable guess based on the filename.
// Exported for unit-test coverage; routes still call it via the local name.
export function classifyByFilename(filename: string) {
  const lc = filename.toLowerCase()
  let documentType = 'protocol'
  let typeConfidence = 60
  if (/csr|clinical.?study.?report/.test(lc)) { documentType = 'csr_full'; typeConfidence = 85 }
  else if (/protocol/.test(lc)) { documentType = 'protocol'; typeConfidence = 90 }
  else if (/\bib\b|investigator.?brochure/.test(lc)) { documentType = 'ib'; typeConfidence = 88 }
  else if (/\bicf\b|informed.?consent/.test(lc)) { documentType = 'icf'; typeConfidence = 85 }
  else if (/dsur/.test(lc)) { documentType = 'dsur'; typeConfidence = 92 }

  const versionMatch = lc.match(/v(\d+(?:\.\d+)?)/)
  const source = suggestSourceCategory(filename)
  return {
    // Source category is what the upload flow uses; documentType is kept for the
    // legacy confirm-classification shortcut (create a document straight from a file).
    sourceCategory: source.category ?? '',        // '' = no suggestion, the user picks
    sourceCategoryConfidence: source.confidence,
    documentType,
    typeConfidence,
    studyTitle: '(unidentified — human review)',
    studyConfidence: 20,
    version: versionMatch ? `v${versionMatch[1]}` : 'v0.1',
    versionConfidence: versionMatch ? 85 : 20,
    therapeuticArea: '(inherit from project)',
    taConfidence: 0,
    frameworks: ['ICH E6(R3)'],
    stub: true,                  // no AI involved; the upload form says so
  }
}

export const documentsUploadRoutes: FastifyPluginAsync = async (app) => {
  const svc = new DocumentService(app.prisma)

  app.post('/:projectId/documents/upload', { preHandler: requireAuth({ modules: ['A', 'B', 'C', 'D', 'E'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })
    if (!(await actorCanUploadSources(app.prisma, request.user!, projectId))) return reply.code(403).send(SOURCE_EDIT_FORBIDDEN)

    const file: MultipartFile | undefined = await request.file().catch(() => undefined)
    if (!file) return reply.code(400).send({ error: 'no_file', message: 'multipart file part is required' })

    const buf = await file.toBuffer()
    if (buf.length > MAX_UPLOAD_BYTES) {
      return reply.code(413).send({ error: 'too_large', message: `File > ${MAX_UPLOAD_BYTES / 1024 / 1024}MB` })
    }
    if (!isSupportedSourceFile(file.filename, file.mimetype)) {
      return reply.code(400).send({
        error: 'unsupported_mime',
        mimetype: file.mimetype,
        message: `Unsupported file type. Upload a ${SUPPORTED_SOURCE_LABEL}.`,
      })
    }

    // Store the bytes in BlobStorage first — if that fails, we don't
    // leave a DocumentUpload row referencing a non-existent blob.
    const ext = file.filename.split('.').pop()
    const blobKey = generateBlobKey(`${projectId}/pending-uploads`, ext)
    await app.blob.put({
      bucket: 'documents',
      key: blobKey,
      body: buf,
      contentType: file.mimetype,
      metadata: { originalFilename: file.filename, projectId, uploadedBy: request.user!.id },
    })

    const [classified, inspection] = await Promise.all([
      classifySourceUpload(app, classifyByFilename(file.filename), {
        buffer: buf,
        fileName: file.filename,
        contentType: file.mimetype,
        tenantId: request.user!.tenantId,
        projectId,
        actorId: request.user!.id,
      }),
      // Whether the AI drafter can read it; the upload form shows any problem before the file is saved.
      inspectSource(buf, file.filename, file.mimetype),
    ])
    // The same file already in this project's library.
    const same = await app.prisma.documentUpload.findFirst({
      where: { projectId, status: 'confirmed', classification: { path: ['inspection', 'sha256'], equals: inspection.sha256 } },
      select: { id: true, title: true, fileName: true },
    })
    const classification = {
      ...classified,
      inspection,
      duplicateOf: same ? { id: same.id, title: same.title ?? same.fileName } : null,
    }

    const row = await app.prisma.documentUpload.create({
      data: {
        projectId,
        uploadedBy: request.user!.id,
        blobKey,
        fileName: file.filename,
        fileSizeBytes: buf.length,
        contentType: file.mimetype,
        virusScanStatus: 'passed',          // real scan integration ships w/ ClamAV or AWS GuardDuty later
        classification: classification as unknown as object,
        status: 'pending_classification',
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_upload_received',
      entityType: 'document_upload',
      entityId: row.id,
      details: {
        projectId,
        fileName: file.filename,
        fileSizeBytes: buf.length,
        contentType: file.mimetype,
        detectedType: classification.documentType,
        classifiedBy: classification.classifiedBy,
        suggestedCategory: classification.sourceCategory,
        suggestedCategoryConfidence: classification.sourceCategoryConfidence,
        readableByAi: inspection.usable,
        ...(classification.duplicateOf ? { duplicateOf: classification.duplicateOf.id } : {}),
        ...(classification.classifiedBy === 'ai'
          ? { aiModel: classification.aiModel, aiCallRecordId: classification.aiCallRecordId }
          : { fallbackReason: classification.fallbackReason }),
      },
      ipAddress: request.ip ?? null,
    })

    // Text extraction (cost-optimisation Commit C, migration 118). Runs once
    // per upload, populates document_uploads.extractedText so the drafter's
    // source-blocks builder can prefer the column over re-parsing the blob
    // on every section call. Hash-deduped inside the handler. Non-fatal —
    // the upload succeeded; a failed enqueue just means source-blocks falls
    // back to the on-the-fly parse path.
    try {
      await app.queue.enqueue('clinical.extract_upload_text', { uploadId: row.id }, { jobId: `extract-upload-text-${row.id}` })
    } catch (err) {
      app.log.warn({ err, uploadId: row.id }, 'document_upload_received: extract_upload_text enqueue failed (non-fatal)')
    }

    return {
      uploadId: row.id,
      fileName: row.fileName,
      fileSizeMB: Math.round((buf.length / (1024 * 1024)) * 100) / 100,
      virusScanStatus: row.virusScanStatus,
      classification,
    }
  })

  // Save an uploaded file to the project's source-document library. No Document is
  // created: a source is evidence, linked to documents later (document_sources).
  app.post('/:projectId/source-documents/:uploadId/save', { preHandler: requireAuth({ modules: ['A', 'B', 'C', 'D', 'E'] }) }, async (request, reply) => {
    const { projectId, uploadId } = request.params as { projectId: string; uploadId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = saveSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const upload = await app.prisma.documentUpload.findFirst({ where: { id: uploadId, projectId } })
    if (!upload) return reply.code(404).send({ error: 'upload_not_found' })
    // `projectId` matched the route param in the findFirst filter, so it
    // is non-null here even though Prisma widens the column to string|null
    // (platform BP uploads use null projectId — those never reach this
    // project-scoped route).
    if (!(await actorCanChangeSource(app.prisma, request.user!, { ...upload, projectId }))) return reply.code(403).send(SOURCE_EDIT_FORBIDDEN)
    if (upload.status === 'rejected') return reply.code(409).send({ error: 'already_rejected' })

    const categories = await listSourceCategories(app.prisma, request.user!.tenantId)
    if (!categories.some(c => c.key === parsed.data.category)) {
      return reply.code(400).send({ error: 'unknown_category', message: 'Choose a category from the list.' })
    }

    const saved = await app.prisma.documentUpload.update({
      where: { id: upload.id },
      data: {
        status: 'confirmed',
        title: parsed.data.title,
        sourceCategory: parsed.data.category,
        origin: parsed.data.origin || null,
        version: parsed.data.version || null,
        ...(parsed.data.sourceKind ? { sourceKind: parsed.data.sourceKind } : {}),
        ...(parsed.data.role ? {
          classification: { ...((upload.classification && typeof upload.classification === 'object' && !Array.isArray(upload.classification)) ? upload.classification as Record<string, unknown> : {}), sourceRole: parsed.data.role },
        } : {}),
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'source_document_saved',
      entityType: 'document_upload',
      entityId: saved.id,
      details: {
        projectId,
        fileName: saved.fileName,
        category: parsed.data.category,
        origin: parsed.data.origin ?? null,
        role: parsed.data.role ?? null,
        sourceKind: parsed.data.sourceKind ?? null,
        originalClassification: upload.classification,
        overrides: parsed.data.overrides,
      },
      ipAddress: request.ip ?? null,
    })

    // Source-distillation enqueue (migration 114, X-9; extended Commit 2c
    // 2026-12-10 to cover evidence sources too). Behind FEATURE_SOURCE_DISTILLATION.
    //   - classify_source always runs so the Author UI has the AI cross-check of the PM's tag.
    //   - distill_source runs for BOTH 'evidence' and 'example'-tagged uploads; the
    //     handler branches on kind to pick the right prompt + Layer A behaviour +
    //     Layer B thresholds.
    // PDF-only — the classifier/distiller handlers skip non-PDFs, but gating on contentType
    // here keeps the queue traffic honest.
    if (sourceDistillationEnabled() && (saved.contentType ?? '').toLowerCase() === 'application/pdf') {
      try {
        await app.queue.enqueue('clinical.classify_source', { uploadId: saved.id }, { jobId: `classify-source-${saved.id}` })
        if (parsed.data.sourceKind === 'example' || parsed.data.sourceKind === 'evidence') {
          await app.queue.enqueue(
            'clinical.distill_source',
            { uploadId: saved.id, kind: parsed.data.sourceKind },
            { jobId: `distill-source-${saved.id}` },
          )
        }
      } catch (err) {
        // Non-fatal — the save succeeded; only the follow-up enqueue failed. The backfill
        // job (Phase 1.6) can catch any upload that slipped through without a distillation.
        app.log.warn({ err, uploadId: saved.id }, 'source_document_saved: distillation enqueue failed (non-fatal)')
      }
    }

    return reply.code(200).send({ id: saved.id, title: saved.title, category: saved.sourceCategory, origin: saved.origin, version: saved.version, role: parsed.data.role ?? null, sourceKind: parsed.data.sourceKind ?? null })
  })

  // POST /:projectId/sources/from-master-library — the New Document wizard
  // gives a PM a "Master Library" tab in step 2 so an approved Protocol / SAP /
  // IB / SmPC sitting in the tenant's Master Documents can be picked without
  // re-uploading. One shadow DocumentUpload row per pick: same blobKey as the
  // Master doc (no bytes copied), `master_library_source_id` set, status
  // 'confirmed' (no classification step — the PM made the choice already).
  //
  // Resolve-to-current: if the picked LibrarySection has been superseded, we
  // follow `supersededBy` to the current row and shadow that instead. The
  // preflight on the next draft run also follows the chain so the shadow
  // upload tracks the Master doc's current version over time.
  app.post('/:projectId/sources/from-master-library', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true, tenantId: true, therapeuticArea: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })
    if (!(await actorCanUploadSources(app.prisma, request.user!, projectId))) return reply.code(403).send(SOURCE_EDIT_FORBIDDEN)

    const parsed = fromMasterLibrarySchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const { masterLibraryItemIds } = parsed.data

    const created: Array<{ id: string; title: string; category: string | null; masterLibrarySourceId: string }> = []
    const skipped: Array<{ itemId: string; reason: string; existingUploadId?: string }> = []

    for (const requestedId of masterLibraryItemIds) {
      // Visibility: platform-wide (tenantId null) OR same tenant. Must be a whole-document
      // entry (tag `type:document`) — individual pushed sections aren't offered as sources.
      let sec = await app.prisma.librarySection.findFirst({
        where: {
          id: requestedId,
          retiredAt: null,
          OR: [{ tenantId: null }, ...(request.user!.tenantId ? [{ tenantId: request.user!.tenantId }] : [])],
          tags: { has: 'type:document' },
        },
      })
      if (!sec) { skipped.push({ itemId: requestedId, reason: 'not_found' }); continue }

      // Resolve-to-current: follow supersededBy chain up to 20 hops (defensive against cycles).
      let current: NonNullable<typeof sec> = sec
      let hops = 0
      while (!current.isCurrent && current.supersededBy && hops++ < 20) {
        const next = await app.prisma.librarySection.findUnique({ where: { id: current.supersededBy } })
        if (!next || next.retiredAt) break
        current = next
      }
      sec = current

      // TA safety check — the wizard filters by TA already, but a crafted request shouldn't slip through.
      if (sec.taTag !== project.therapeuticArea) {
        skipped.push({ itemId: requestedId, reason: 'ta_mismatch' })
        continue
      }

      // Dedup — one shadow upload per (project, origin). If a prior pick exists, return it.
      const existing = await app.prisma.documentUpload.findFirst({
        where: { projectId, masterLibrarySourceId: sec.id, status: { not: 'rejected' } },
        select: { id: true },
      })
      if (existing) { skipped.push({ itemId: requestedId, reason: 'already_linked', existingUploadId: existing.id }); continue }

      // Extract blob key, filename, docType from tags (library/routes.ts upload path writes these verbatim).
      const fileTag     = sec.tags.find(t => t.startsWith('file:'))
      const filenameTag = sec.tags.find(t => t.startsWith('filename:'))
      const docTypeTag  = sec.tags.find(t => t.startsWith('doctype:'))
      if (!fileTag) { skipped.push({ itemId: requestedId, reason: 'no_blob' }); continue }
      const blobKey  = fileTag.slice('file:'.length)
      const fileName = filenameTag?.slice('filename:'.length) ?? `${sec.title}.pdf`
      const docType  = docTypeTag?.slice('doctype:'.length) ?? sec.framework

      // Map Master Library docType → source category (see SOURCE_CATEGORIES in source-categories.ts).
      const sourceCategory = masterDocTypeToSourceCategory(docType)

      // Blob size — fetched once per pick so the shadow upload row shows the right size in the picker list.
      let fileSizeBytes = 0
      try {
        const blob = await app.blob.get('documents', blobKey)
        fileSizeBytes = blob.size
      } catch (err) {
        // Blob read is advisory — proceed with 0. The drafter will error cleanly when it reaches a missing blob.
        app.log.warn({ err, blobKey, librarySectionId: sec.id }, 'from-master-library: blob stat failed (non-fatal)')
      }

      const row = await app.prisma.documentUpload.create({
        data: {
          projectId,
          uploadedBy:      request.user!.id,
          blobKey,
          fileName,
          fileSizeBytes,
          contentType:     'application/pdf',
          virusScanStatus: 'passed',                     // already-trusted; the Master Library upload scanned
          classification:  { documentType: sourceCategory ?? 'protocol', typeConfidence: 100, sourceRole: 'evidence', classifiedBy: 'master_library' } as object,
          status:          'confirmed',
          title:           sec.title,
          sourceCategory:  sourceCategory,
          origin:          'Master Library',
          version:         `v${sec.version}`,
          sourceKind:      'evidence',
          masterLibrarySourceId: sec.id,
        },
      })

      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'source_document_added_from_master_library',
        entityType: 'document_upload',
        entityId:   row.id,
        details:    { projectId, masterLibrarySourceId: sec.id, docType, title: sec.title, masterVersion: sec.version },
        ipAddress:  request.ip ?? null,
      })

      created.push({ id: row.id, title: row.title!, category: row.sourceCategory, masterLibrarySourceId: sec.id })
    }

    return reply.code(201).send({ created, skipped })
  })

  app.post('/:projectId/documents/confirm-classification', { preHandler: requireAuth({ modules: ['A', 'B', 'C', 'D', 'E'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = confirmSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const upload = await app.prisma.documentUpload.findFirst({
      where: { id: parsed.data.uploadId, projectId },
    })
    if (!upload) return reply.code(404).send({ error: 'upload_not_found' })
    // projectId non-null via the findFirst filter (see note above).
    if (!(await actorCanChangeSource(app.prisma, request.user!, { ...upload, projectId }))) return reply.code(403).send(SOURCE_EDIT_FORBIDDEN)
    if (upload.status === 'confirmed') {
      return reply.code(409).send({ error: 'already_confirmed', documentId: upload.documentId })
    }
    if (upload.status === 'rejected') {
      return reply.code(409).send({ error: 'already_rejected' })
    }

    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })
    if (!(await userCanBeAssignee(app.prisma, parsed.data.assigneeId))) return reply.code(422).send(ASSIGNEE_NOT_ELIGIBLE)

    // Inheriting the project's TA is always allowed; anything else must be
    // an active TA from the master list.
    let therapeuticArea = project.therapeuticArea
    if (!sameTa(parsed.data.therapeuticArea, project.therapeuticArea)) {
      const canonical = await findActiveTaLabel(app.prisma, parsed.data.therapeuticArea)
      if (!canonical) return reply.code(400).send(invalidTaBody(parsed.data.therapeuticArea))
      therapeuticArea = canonical
    }

    // Create the Document (service enforces version/provenance invariants).
    const { document } = await svc.create({
      projectId,
      type: parsed.data.documentType,
      title: parsed.data.title,
      therapeuticArea,
      assigneeId: parsed.data.assigneeId,
      createdBy: request.user!.id,
      // No content extraction yet — start from the ICH E3 section skeleton
      // so the uploaded document is navigable and editable.
      sections: templateSections(parsed.data.documentType, project.submissionCountries),
    })

    await app.prisma.documentUpload.update({
      where: { id: upload.id },
      data: {
        status: 'confirmed',
        documentId: document.id,
      },
    })
    await app.prisma.documentSource.create({
      data: { documentId: document.id, uploadId: upload.id, linkedBy: request.user!.id },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'document_classification_confirmed',
      entityType: 'document',
      entityId: document.id,
      details: {
        uploadId: upload.id,
        confirmedType: parsed.data.documentType,
        originalClassification: upload.classification,
        overrides: parsed.data.overrides,
      },
      ipAddress: request.ip ?? null,
    })

    // Separate audit if the user manually corrected any detected fields —
    // helps QA review which auto-detections the model got wrong.
    if (parsed.data.overrides.length > 0) {
      await app.audit.append({
        timestamp: new Date().toISOString(),
        actorId: request.user!.id,
        action: 'document_classification_overridden',
        entityType: 'document',
        entityId: document.id,
        details: {
          uploadId: upload.id,
          overriddenFields: parsed.data.overrides,
        },
        ipAddress: request.ip ?? null,
      })
    }

    return reply.code(201).send(document)
  })
}
