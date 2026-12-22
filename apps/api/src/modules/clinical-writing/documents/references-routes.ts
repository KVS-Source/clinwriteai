// Reference links (FR-A-022): a span of text in a document section linked to an
// uploaded source document. Records are append-only — a DB trigger rejects UPDATE
// and DELETE. "Removing" a link appends a source_reference_removals row instead;
// lists skip removed links, while the link and its removal both stay on record.
//
//   GET  /documents/:documentId/references?sectionId=   list (optionally one section)
//   POST /documents/:documentId/references              create. With `citeNumber` (Insert citation): the text holds "[n]",
//                                                       and a source missing from the References section is added to it.
//                                                       Only the document's own (non-example) sources can be cited so.
//   POST /documents/:documentId/references/:referenceId/remove   withdraw a link
//   GET  /documents/:documentId/sources                 source documents the document is based on,
//                                                       with the sections that cite each one (links an author
//                                                       made, plus numbered citations in the text: ai-citations.ts)
//   POST /documents/:documentId/reference-links         which source lists each given References entry (a lookup:
//                                                       POST only to carry the entries; it changes nothing)

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { isPreviewable, stripExt } from './source-routes.js'
import { suggestSourceCategory } from './source-categories.js'
import { countNumberedCitations } from './ai-citations.js'
import { planCitation } from './cite-reference.js'
import { htmlExcerpt } from './html-excerpt.js'
import { compareSections, DocumentService, SectionTextChangedError } from './service.js'
import { requireLockHeldBy } from '../section-locks/service.js'
import { runAutocheckForDocument } from '../checklist/autocheck/runner.js'
import { regenBriefInBackground } from '../document-brief/service.js'
import { linkReferences } from './reference-links.js'
import { referencesLocked } from '../document-status.js'
import { actorCanEditDocumentContent, actorCanViewSources, DOCUMENT_EDIT_FORBIDDEN, SOURCE_VIEW_FORBIDDEN } from '../../platform/document-raci/access.js'
import { canSeeDocument } from '../../projects/visibility.js'

const createSchema = z.object({
  sectionId: z.string().trim().min(1).max(200),
  spanText: z.string().trim().min(1, 'Select the text to link').max(2000),
  uploadId: z.string().trim().min(1),
  page: z.number().int().min(1).max(100000).optional(),
  locator: z.string().trim().max(200).optional(),
  // where the span sits in the section's whitespace-collapsed text (see web referenceHighlights.ts)
  startOffset: z.number().int().min(0).max(10_000_000).optional(),
  endOffset: z.number().int().min(1).max(10_000_000).optional(),
  // the text is a numbered citation, "[4]": the source's number in the References section
  citeNumber: z.number().int().min(1).max(999).optional(),
}).refine(b => b.citeNumber === undefined || b.spanText === `[${b.citeNumber}]`, {
  message: 'spanText must be the citation number in brackets', path: ['spanText'],
}).refine(b => (b.startOffset === undefined) === (b.endOffset === undefined) && (b.startOffset === undefined || b.endOffset! > b.startOffset), {
  message: 'startOffset and endOffset go together, with endOffset after startOffset', path: ['endOffset'],
})

const listQuery = z.object({ sectionId: z.string().trim().min(1).optional() })

const linksSchema = z.object({ entries: z.array(z.string().trim().min(1).max(2000)).max(500) })

const removeSchema = z.object({ reason: z.string().trim().max(500).optional() })

const LOCKED_MESSAGE: Record<string, string> = {
  in_review: 'The document is in review and locked for authoring, so its references can’t be changed.',
  in_qc: 'The document is in QC and locked for authoring, so its references can’t be changed.',
  qc_released: 'QC has released the document, so its references can’t be changed.',
  pending_signature: 'The document is awaiting signature, so its references can’t be changed.',
  signed: 'The document is signed, so its references can’t be changed.',
  project_closed: 'The project is closed and read-only, so its references can’t be changed.',
}
const REFERENCES_CHANGED = { error: 'references_changed', message: 'The References section has changed since you opened this. Please try again.' }
// "[4]": already counted from the text (ai-citations.ts), so its link must not count it again.
const NUMBERED_CITATION = /^\[\s*\d{1,3}\s*\]$/

const lockedBody = (status: string) => ({ error: 'document_locked', status, message: LOCKED_MESSAGE[status] ?? 'The document is locked, so its references can’t be changed.' })

// Range columns not available yet. Either the database lacks them (migration 36 not applied —
// P2022, "column … does not exist") while the Prisma client knows them, or the client is older
// than the columns and rejects the fields as unknown arguments.
const isMissingRangeColumns = (err: unknown) => {
  const e = err as { code?: string; message?: string } | null
  const msg = e?.message ?? ''
  return e?.code === 'P2022'
    || /Unknown arg(ument)? `(startOffset|endOffset)`/.test(msg)
    || /column `?[\w.]*(startOffset|endOffset)`? does not exist/i.test(msg)
}

// The columns every database has. A plain query also reads startOffset/endOffset, so where they
// don't exist yet each query is re-run selecting only these.
const BASE_REF_SELECT = {
  id: true, documentId: true, sectionId: true, spanText: true, uploadId: true,
  page: true, locator: true, createdBy: true, createdAt: true,
} as const

// Removals not available yet: migration 36 not applied (Prisma P2021, table missing), or the
// Prisma client was generated before the model existed (no delegate).
const isMissingTable = (err: unknown) => (err as { code?: string } | null)?.code === 'P2021'

export const documentsReferencesRoutes: FastifyPluginAsync = async (app) => {
  const gate = requireAuth({ modules: ['A'] })
  const svc = new DocumentService(app.prisma)
  // A closed project is read-only whatever the document's status.
  const projectClosed = async (projectId: string) =>
    (await app.prisma.project.findUnique({ where: { id: projectId }, select: { status: true } }))?.status === 'closed'

  // Runs a source_references query with all columns; if the range columns are missing, re-runs it
  // with BASE_REF_SELECT. Remembers "missing" for a minute, so applying migration 36 is picked up
  // without a restart.
  let rangeColumnsMissingUntil = 0
  async function withRefColumns<T>(run: (select?: typeof BASE_REF_SELECT) => Promise<T>): Promise<T> {
    if (Date.now() < rangeColumnsMissingUntil) return run(BASE_REF_SELECT)
    try {
      return await run()
    } catch (err) {
      if (!isMissingRangeColumns(err)) throw err
      app.log.warn('source_references startOffset/endOffset columns missing — reading/writing references without positions until migration 36 is applied')
      rangeColumnsMissingUntil = Date.now() + 60_000
      return run(BASE_REF_SELECT)
    }
  }

  // Ids of the document's withdrawn links. Before the removals table exists nothing has been removed.
  const removedIds = async (documentId: string): Promise<Set<string>> => {
    if (!app.prisma.sourceReferenceRemoval) return new Set()
    try {
      const rows = await app.prisma.sourceReferenceRemoval.findMany({ where: { documentId }, select: { referenceId: true } })
      return new Set(rows.map(r => r.referenceId))
    } catch (err) {
      if (isMissingTable(err)) return new Set()
      throw err
    }
  }

  app.get('/:documentId/references', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const q = listQuery.safeParse(request.query)
    if (!q.success) return reply.code(400).send({ error: 'validation', issues: q.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { id: true, projectId: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanViewSources(app.prisma, request.user!, doc.projectId))) return reply.code(403).send(SOURCE_VIEW_FORBIDDEN)

    const [all, removed] = await Promise.all([
      withRefColumns(select => app.prisma.sourceReference.findMany({
        where: { documentId, ...(q.data.sectionId ? { sectionId: q.data.sectionId } : {}) },
        orderBy: { createdAt: 'asc' },
        ...(select ? { select } : {}),
      })),
      removedIds(documentId),
    ])
    const rows = all.filter(r => !removed.has(r.id))
    const uploadIds = [...new Set(rows.map(r => r.uploadId))]
    const userIds = [...new Set(rows.map(r => r.createdBy))]
    const [uploads, users] = await Promise.all([
      uploadIds.length ? app.prisma.documentUpload.findMany({ where: { id: { in: uploadIds } } }) : Promise.resolve([]),
      userIds.length ? app.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    ])
    const uploadById = new Map(uploads.map(u => [u.id, u]))
    const userById = new Map(users.map(u => [u.id, u]))

    return {
      projectId: doc.projectId,
      items: rows.map(r => {
        const u = uploadById.get(r.uploadId)
        return {
          id: r.id,
          documentId: r.documentId,
          sectionId: r.sectionId,
          spanText: r.spanText,
          uploadId: r.uploadId,
          fileName: u?.fileName ?? null,
          contentType: u?.contentType ?? null,
          previewable: u ? isPreviewable(u.contentType, u.fileName) : false,
          page: r.page,
          locator: r.locator,
          startOffset: (r as { startOffset?: number | null }).startOffset ?? null,
          endOffset: (r as { endOffset?: number | null }).endOffset ?? null,
          createdBy: { id: r.createdBy, name: userById.get(r.createdBy)?.name ?? null },
          createdAt: r.createdAt.toISOString(),
        }
      }),
    }
  })

  // Source documents a document is based on: those picked at creation (document_sources)
  // plus any cited from its text (source_references), each with the sections that cite it.
  app.get('/:documentId/sources', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const doc = await app.prisma.document.findUnique({
      where: { id: documentId },
      select: { id: true, projectId: true, deletedAt: true, currentVersion: { select: { sections: { select: { sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true } } } } },
    })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanViewSources(app.prisma, request.user!, doc.projectId))) return reply.code(403).send(SOURCE_VIEW_FORBIDDEN)

    const [links, allRefs, removed] = await Promise.all([
      app.prisma.documentSource.findMany({ where: { documentId }, orderBy: { createdAt: 'asc' } }),
      withRefColumns(select => app.prisma.sourceReference.findMany({ where: { documentId }, orderBy: { createdAt: 'asc' }, ...(select ? { select } : {}) })),
      removedIds(documentId),
    ])
    const refs = allRefs.filter(r => !removed.has(r.id))
    const uploadIds = [...new Set([...links.map(l => l.uploadId), ...refs.map(r => r.uploadId)])]
    const uploads = uploadIds.length
      ? await app.prisma.documentUpload.findMany({ where: { id: { in: uploadIds }, projectId: doc.projectId } })
      : []
    const uploadById = new Map(uploads.map(u => [u.id, u]))
    const sectionByKey = new Map((doc.currentVersion?.sections ?? []).map(s => [s.sectionId, s]))
    const linkedAt = new Map(links.map(l => [l.uploadId, l.createdAt]))

    // Citations drafting wrote into the text. Example sources are never citable.
    const examples = new Set(links.filter(l => l.role === 'example').map(l => l.uploadId))
    const inText = countNumberedCitations(
      doc.currentVersion?.sections ?? [],
      uploads.filter(u => !examples.has(u.id)).map(u => ({ uploadId: u.id, names: [u.title, u.fileName] })),
    )

    const items = uploadIds.flatMap(uploadId => {
      const u = uploadById.get(uploadId)
      if (!u) return []
      const counts = new Map<string, number>(inText.get(uploadId))
      for (const r of refs) {
        if (r.uploadId !== uploadId) continue
        if (NUMBERED_CITATION.test(r.spanText) && inText.get(uploadId)?.has(r.sectionId)) continue
        counts.set(r.sectionId, (counts.get(r.sectionId) ?? 0) + 1)
      }
      const sections = [...counts].map(([sectionId, references]) => {
        const s = sectionByKey.get(sectionId)
        return { sectionId, number: s?.sectionNumber ?? null, title: s?.sectionTitle ?? sectionId, references }
      }).sort((a, b) => String(a.number ?? '~').localeCompare(String(b.number ?? '~'), undefined, { numeric: true }))
      return [{
        uploadId,
        title: u.title ?? stripExt(u.fileName),
        fileName: u.fileName,
        category: u.sourceCategory ?? suggestSourceCategory(u.fileName).category ?? 'other',
        origin: u.origin,
        version: u.version,
        contentType: u.contentType,
        previewable: isPreviewable(u.contentType, u.fileName),
        linkedAt: (linkedAt.get(uploadId) ?? u.createdAt).toISOString(),
        // one of the document's own sources (not an example): Insert citation offers only these
        citable: linkedAt.has(uploadId) && !examples.has(uploadId),
        sections,
      }]
    })
    return { documentId, items }
  })

  app.post('/:documentId/reference-links', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    if (!(await canSeeDocument(app.prisma, request.user!, documentId))) return reply.code(404).send({ error: 'not_found' })
    const body = linksSchema.safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: 'validation', issues: body.error.issues })
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { projectId: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanViewSources(app.prisma, request.user!, doc.projectId))) return reply.code(403).send(SOURCE_VIEW_FORBIDDEN)

    // Example sources are never citable, so an entry is not looked up in them.
    const links = (await app.prisma.documentSource.findMany({ where: { documentId }, orderBy: { createdAt: 'asc' } })).filter(l => l.role !== 'example')
    if (links.length === 0 || body.data.entries.length === 0) return { items: [] }
    const uploads = await app.prisma.documentUpload.findMany({
      where: { id: { in: links.map(l => l.uploadId) }, projectId: doc.projectId },
      select: { id: true, contentType: true, parsedContent: true, extractedText: true },
    })
    const byId = new Map(uploads.map(u => [u.id, u]))
    return {
      items: linkReferences(body.data.entries, links.flatMap(l => {
        const u = byId.get(l.uploadId)
        return u ? [{ uploadId: u.id, contentType: u.contentType, parsedContent: u.parsedContent, extractedText: u.extractedText }] : []
      })),
    }
  })

  app.post('/:documentId/references', { preHandler: gate }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const body = parsed.data

    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { id: true, projectId: true, status: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)
    if (referencesLocked(doc.status)) return reply.code(423).send(lockedBody(doc.status))
    if (await projectClosed(doc.projectId)) return reply.code(423).send(lockedBody('project_closed'))

    // The source must belong to the same project as the document, and be usable.
    const upload = await app.prisma.documentUpload.findFirst({ where: { id: body.uploadId, projectId: doc.projectId } })
    if (!upload) return reply.code(422).send({ error: 'source_not_in_project', message: 'That source document is not part of this project.' })
    if (upload.status !== 'confirmed' || upload.virusScanStatus === 'failed') {
      return reply.code(422).send({ error: 'source_unusable', message: 'That source document is not saved to the library, was rejected, or failed the virus scan and cannot be referenced.' })
    }

    // A numbered citation: the number must be this source's entry in References. A source not listed yet is added at the end.
    if (body.citeNumber !== undefined) {
      // The References section lists the document's own sources only: not other project files (an older version, say), nor examples.
      const link = await app.prisma.documentSource.findFirst({ where: { documentId, uploadId: upload.id }, select: { role: true } })
      if (!link || link.role === 'example') {
        return reply.code(422).send({ error: 'not_a_document_source', message: 'Only this document’s own source documents can be cited. Add the file to the document’s sources first.' })
      }
      const current = await app.prisma.document.findUnique({
        where: { id: documentId },
        select: { currentVersion: { select: { sections: { select: { sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true } } } } },
      })
      const plan = planCitation([...(current?.currentVersion?.sections ?? [])].sort(compareSections), upload, body.citeNumber)
      if (plan.kind === 'changed') return reply.code(409).send(REFERENCES_CHANGED)
      if (plan.kind === 'append') {
        const { section } = plan
        const holder = await requireLockHeldBy(app.prisma, { documentId, sectionId: section.sectionId, userId: request.user!.id })
        if (holder) {
          return reply.code(423).send({ error: 'references_being_edited', holder, message: 'This file is not in the References section yet, and another author is editing that section. Try again when they have finished.' })
        }
        try {
          const saved = await svc.updateSection({ documentId, sectionId: section.sectionId, contentHtml: plan.contentHtml, baseHtml: section.contentHtml ?? '', editorUserId: request.user!.id })
          await app.audit.append({
            timestamp: new Date().toISOString(),
            actorId: request.user!.id,
            action: 'section_edited',
            entityType: 'document',
            entityId: documentId,
            details: {
              sectionId: section.sectionId, reason: 'reference_added_for_citation', uploadId: upload.id, entry: plan.entry, number: body.citeNumber,
              versionCreated: saved.created, versionNumber: saved.version.versionNumber,
              before: htmlExcerpt(section.contentHtml, 2000), after: htmlExcerpt(plan.contentHtml, 2000),
            },
            ipAddress: request.ip ?? null,
          })
        } catch (err) {
          if (err instanceof SectionTextChangedError) return reply.code(409).send(REFERENCES_CHANGED)
          throw err
        }
        void runAutocheckForDocument(app.prisma, { documentId, triggeredBy: `system:autocheck-section-save:${request.user!.id}`, audit: app.audit })
          .catch((err: unknown) => app.log.warn({ err, documentId }, 'autocheck after adding a reference failed'))
        regenBriefInBackground(app.prisma, documentId, app.log)
      }
    }

    const data = {
      documentId,
      sectionId: body.sectionId,
      spanText: body.spanText,
      uploadId: upload.id,
      page: body.page ?? null,
      locator: body.locator || null,
      createdBy: request.user!.id,
    }
    const range = body.startOffset !== undefined ? { startOffset: body.startOffset, endOffset: body.endOffset! } : null
    // Before the range columns exist, the link is kept without its position (located by text, as before).
    const created = await withRefColumns(select => select
      ? app.prisma.sourceReference.create({ data, select })
      : app.prisma.sourceReference.create({ data: range ? { ...data, ...range } : data }))
    const stored = created as typeof created & { startOffset?: number | null; endOffset?: number | null }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'source_reference_created',
      entityType: 'document',
      entityId: documentId,
      details: { referenceId: created.id, sectionId: body.sectionId, uploadId: upload.id, fileName: upload.fileName, page: body.page ?? null, startOffset: stored.startOffset ?? null, endOffset: stored.endOffset ?? null },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send({
      id: created.id,
      documentId,
      sectionId: created.sectionId,
      spanText: created.spanText,
      uploadId: created.uploadId,
      fileName: upload.fileName,
      contentType: upload.contentType,
      previewable: isPreviewable(upload.contentType, upload.fileName),
      page: created.page,
      locator: created.locator,
      startOffset: stored.startOffset ?? null,
      endOffset: stored.endOffset ?? null,
      createdBy: { id: created.createdBy, name: null },
      createdAt: created.createdAt.toISOString(),
    })
  })

  app.post('/:documentId/references/:referenceId/remove', { preHandler: gate }, async (request, reply) => {
    const { documentId, referenceId } = request.params as { documentId: string; referenceId: string }
    const parsed = removeSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { id: true, projectId: true, status: true, deletedAt: true } })
    if (!doc || doc.deletedAt) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorCanEditDocumentContent(app.prisma, request.user!, documentId))) return reply.code(403).send(DOCUMENT_EDIT_FORBIDDEN)
    if (referencesLocked(doc.status)) return reply.code(423).send(lockedBody(doc.status))
    if (await projectClosed(doc.projectId)) return reply.code(423).send(lockedBody('project_closed'))
    const ref = await withRefColumns(select => app.prisma.sourceReference.findFirst({ where: { id: referenceId, documentId }, ...(select ? { select } : {}) }))
    if (!ref) return reply.code(404).send({ error: 'not_found', message: 'That reference is not part of this document.' })
    if ((await removedIds(documentId)).has(ref.id)) {
      return reply.code(409).send({ error: 'already_removed', message: 'That reference has already been removed.' })
    }

    const pending = () => reply.code(503).send({ error: 'migration_pending', message: 'Removing references needs a database update that has not been applied yet. Ask an administrator.' })
    if (!app.prisma.sourceReferenceRemoval) return pending()
    let removal: { id: string; removedAt: Date }
    try {
      removal = await app.prisma.sourceReferenceRemoval.create({
        data: { referenceId: ref.id, documentId, reason: parsed.data.reason || null, removedBy: request.user!.id },
      })
    } catch (err) {
      if (isMissingTable(err)) return pending()
      if ((err as { code?: string }).code === 'P2002') {
        return reply.code(409).send({ error: 'already_removed', message: 'That reference has already been removed.' })
      }
      throw err
    }

    const upload = await app.prisma.documentUpload.findFirst({ where: { id: ref.uploadId, projectId: doc.projectId }, select: { fileName: true } })
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'source_reference_removed',
      entityType: 'document',
      entityId: documentId,
      details: {
        referenceId: ref.id, removalId: removal.id, sectionId: ref.sectionId, uploadId: ref.uploadId,
        fileName: upload?.fileName ?? null, page: ref.page, spanText: ref.spanText.slice(0, 200), reason: parsed.data.reason || null,
      },
      ipAddress: request.ip ?? null,
    })

    return { id: ref.id, removedAt: removal.removedAt.toISOString() }
  })
}
