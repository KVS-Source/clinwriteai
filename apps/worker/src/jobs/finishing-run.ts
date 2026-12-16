// Runs the code finishing (finishing.ts) on a drafted document once its checking passes are done: loads the
// document's plan, policy, template, sections and (for references) its sources, applies the result, and records it.
// Never fails the draft: anything that goes wrong is logged and the document stays as drafted.

import type { JobHandler } from './types.js'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { asBuildPlan } from './build-plan.js'
import { asFactSheet, indexSources, type IndexedSource } from './fact-sheet.js'
import {
  finishDocument, tableOfContentsHtml,
  type FinishReport, type ReferenceStyle,
} from './finishing.js'
import { citationCheckNote } from './citation-check.js'
import { draftedSources, type DraftedSources } from './drafted-sources.js'
import { readSourceText, sourceKind } from './source-files.js'
import { hashSections } from './section-hash.js'
import { countGapMarkers } from './gap-markers.js'
import {
  isListOfTablesTitle, isTableOfContentsTitle, listOfTablesHtml, LIST_OF_TABLES_FIRST_HEADING, withTableTitles,
} from './list-of-tables.js'

type Ctx = Parameters<JobHandler>[1]
type Steps = { emit: (kind: 'prompt_assembled' | 'warning', message: string, opts?: { details?: Record<string, unknown> }) => Promise<void> }

/** What finishing flagged: the codes and the reasons in words, per section id. */
export type FinishFlags = Map<string, { flags: string[]; reasons: string[] }>

export async function runFinishing(
  ctx: Pick<Ctx, 'prisma' | 'log'>,
  args: {
    documentId: string; versionId: string; docType: string; actorId: string; steps: Steps
    /** The sources the job drafted or checked with. */
    sourceUploadIds?: string[]
  },
): Promise<(FinishReport & { flagged: FinishFlags }) | null> {
  const { prisma, log } = ctx
  const docType = args.docType.replace(/-/g, '_')
  const doc = await prisma.document.findUnique({ where: { id: args.documentId }, select: { policyVersionAtCreate: true, factSheet: true, title: true, projectId: true } })
  if (!doc) return null
  // The plan of the policy version the document was created with.
  const policy = doc.policyVersionAtCreate == null ? null : await prisma.documentTypePolicy.findUnique({
    where: { docType_version: { docType, version: doc.policyVersionAtCreate } },
    select: { buildPlan: true, referenceStyle: true },
  })
  const plan = asBuildPlan(policy?.buildPlan ?? null)
  if (!plan?.finishing) return null

  const template = await prisma.documentTemplate.findFirst({
    where: { type: { in: [args.docType, docType, docType.replace(/_/g, '-')] }, isCurrent: true, retiredAt: null },
    select: { sections: true },
  })
  const templateSections = (Array.isArray(template?.sections) ? template!.sections : []) as Array<{ id: string; number: string; title: string }>
  const rows = await prisma.sectionContent.findMany({
    where: { documentVersionId: args.versionId },
    select: { id: true, sectionId: true, contentHtml: true, aiFlags: true, aiSpanCount: true },
  })
  const rowBySection = new Map(rows.map(r => [r.sectionId, r]))
  const sections = templateSections
    .filter(s => rowBySection.has(s.id))
    .map(s => ({ id: s.id, number: s.number, title: s.title, html: rowBySection.get(s.id)!.contentHtml ?? '' }))

  // The files the draft was really written from, not whatever is linked to the document now.
  const drafted = plan.finishing.references
    ? await draftedSources(prisma, { documentId: args.documentId, jobSourceIds: args.sourceUploadIds, factSheet: doc.factSheet })
    : null
  const sources = drafted ? await loadIndexedSources(ctx, drafted) : []

  const result = finishDocument({
    sections,
    sources,
    sourceNumbersKnown: drafted?.numbered ?? true,
    referenceStyle: (policy?.referenceStyle === 'author_year' ? 'author_year' : 'numbered') as ReferenceStyle,
    factSheet: asFactSheet(doc.factSheet),
    builtByCode: plan.builtByCode,
    options: plan.finishing,
    names: [doc.title, ...(await projectNames(prisma, doc.projectId))],
  })

  const changed = new Set([...result.html.keys(), ...result.flags.keys()])
  if (changed.size > 0) {
    // Business-critical writes (sectionContent.update) in the transaction; the
    // audit-only editHistory inserts happen outside so one failing row (bug
    // G2/G3/G4 root cause: this used to fail on GSK and roll back EVERY
    // section's References + XRef updates) can't take the whole finishing
    // run with it.
    await prisma.$transaction(async (tx) => {
      for (const sectionId of changed) {
        const row = rowBySection.get(sectionId)!
        const html = result.html.get(sectionId)
        const flags = [...new Set([...(row.aiFlags ?? []), ...(result.flags.get(sectionId) ?? [])])]
        await tx.sectionContent.update({
          where: { id: row.id },
          data: {
            aiFlags: flags,
            ...(html !== undefined ? {
              contentHtml: html,
              wordCount: html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length,
              ichStatus: countGapMarkers(html) > 0 ? 'in_progress' : 'complete',
              // Written by code: counts as done in the draft's progress ("67 of 67").
              aiSpanCount: Math.max(1, row.aiSpanCount ?? 0),
              lastEditedBy: args.actorId,
              lastEditedAt: new Date(),
            } : {}),
          },
        })
      }
    })
    // Audit log — outside the business transaction so a Prisma validation
    // issue on one row doesn't roll back every section's References+XRef work.
    for (const sectionId of changed) {
      const html = result.html.get(sectionId)
      if (html === undefined) continue
      try {
        await prisma.editHistory.create({
          data: {
            entityType:        'clinical_section',
            entityId:          args.documentId,
            subUnitId:         sectionId,
            actorId:           args.actorId,
            origin:            'ai',
            beforeHtml:        null,
            afterHtml:         html,
            documentId:        args.documentId,
            sectionId,
            documentVersionId: args.versionId,
          },
        })
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err), documentId: args.documentId, sectionId }, 'finishing: editHistory.create failed (non-fatal, finishing already persisted)')
      }
    }
    // Part 11 §11.70 — bind the version hash to the post-finishing content so a
    // signature right after validation-complete sees a consistent hash. Mirrors
    // the drafter's own recompute; same `hashSections` keeps parity with the
    // service / restore paths.
    try {
      const allRows = await prisma.sectionContent.findMany({
        where:  { documentVersionId: args.versionId },
        select: { sectionId: true, contentHtml: true },
      })
      const nextHash = hashSections(allRows.map(r => ({ sectionId: r.sectionId, contentHtml: r.contentHtml ?? '' })))
      await prisma.documentVersion.update({ where: { id: args.versionId }, data: { contentHash: nextHash } })
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err), documentId: args.documentId, versionId: args.versionId }, 'finishing: contentHash recompute failed (non-fatal)')
    }
  }

  const r = result.report
  const problems = r.crossReferences.broken.length + r.references.notFound.length + r.abbreviations.undefined.length + r.mismatches.length
  log.info({ documentId: args.documentId, changed: result.html.size, problems }, 'finishing: done')
  await args.steps.emit(problems ? 'warning' : 'prompt_assembled',
    `Finished by code: ${r.crossReferences.resolved} cross-reference${r.crossReferences.resolved === 1 ? '' : 's'} resolved`
    + `, ${r.references.listed} reference${r.references.listed === 1 ? '' : 's'} listed from ${r.references.cited} citation${r.references.cited === 1 ? '' : 's'}`
    + `, ${r.abbreviations.defined} abbreviation${r.abbreviations.defined === 1 ? '' : 's'} defined`
    + (r.abbreviations.fromSources.length ? ` (${r.abbreviations.fromSources.length} spelled out as the sources do)` : '')
    + (r.abbreviations.fromGlossary.length ? ` (${r.abbreviations.fromGlossary.length} spelled out from the standard glossary)` : '')
    + (problems
      ? `. To check: ${[
        r.crossReferences.broken.length && `${r.crossReferences.broken.length} broken cross-reference(s)`,
        r.references.notFound.length && `${r.references.notFound.length} reference(s) not found in the evidence`,
        r.abbreviations.undefined.length && `${r.abbreviations.undefined.length} undefined abbreviation(s) (${r.abbreviations.undefined.slice(0, 8).map(u => u.acronym).join(', ')})`,
        r.mismatches.length && `${r.mismatches.length} value(s) that differ from the fact sheet`,
      ].filter(Boolean).join(', ')}. The sections are flagged.`
      : '. Nothing to check.')
    + (r.citationCheck ? citationCheckNote(r.citationCheck) : ''),
    { details: { finishing: r } })
  return { ...r, flagged: new Map([...result.flags].map(([id, flags]) => [id, { flags, reasons: result.reasons.get(id) ?? [] }])) }
}

/**
 * Builds the table of contents right after the sections are drafted, before the checking passes, so nothing is
 * left for export. Which section: the one the document's build plan builds as 'toc'; without that, the template
 * section titled "Table of Contents" while it is empty, still holds the template's starting note, or holds a list
 * code built earlier (a writer's own text there is left alone). Returns the number of entries, or null when
 * nothing was built. Never throws.
 */
export async function buildTableOfContents(
  ctx: Pick<Ctx, 'prisma' | 'log'>,
  args: { documentId: string; versionId: string; docType: string; actorId: string; steps: Steps },
): Promise<number | null> {
  const { prisma, log } = ctx
  try {
    const docType = args.docType.replace(/-/g, '_')
    const doc = await prisma.document.findUnique({ where: { id: args.documentId }, select: { policyVersionAtCreate: true } })
    if (!doc) return null
    const policy = doc.policyVersionAtCreate == null ? null : await prisma.documentTypePolicy.findUnique({
      where: { docType_version: { docType, version: doc.policyVersionAtCreate } },
      select: { buildPlan: true },
    })
    const planToc = asBuildPlan(policy?.buildPlan ?? null)?.builtByCode.find(b => b.kind === 'toc')?.number.trim() ?? null

    const template = await prisma.documentTemplate.findFirst({
      where: { type: { in: [args.docType, docType, docType.replace(/_/g, '-')] }, isCurrent: true, retiredAt: null },
      select: { sections: true },
    })
    const templateSections = (Array.isArray(template?.sections) ? template!.sections : []) as Array<{
      id: string; number: string; title: string; seedContent?: boolean; defaultContentHtml?: string
    }>
    const rows = await prisma.sectionContent.findMany({
      where: { documentVersionId: args.versionId },
      select: { id: true, sectionId: true, contentHtml: true, aiSpanCount: true },
    })
    const rowBySection = new Map(rows.map(r => [r.sectionId, r]))
    const present = templateSections.filter(s => rowBySection.has(s.id))

    const norm = (s: string) => s.replace(/\s*(<[^>]+>)\s*/g, '$1').replace(/\s+/g, ' ').trim()
    const replaceable = (s: (typeof present)[number], html: string) => {
      const h = norm(html)
      return h.replace(/<[^>]+>/g, '').trim() === ''
        || (typeof s.defaultContentHtml === 'string' && h === norm(s.defaultContentHtml))
        || /^<ul>(<li>[^<]*<\/li>)*<\/ul>$/.test(h)
    }
    const target = planToc
      ? present.find(s => s.number.trim() === planToc)
      : present.find(s => isTableOfContentsTitle(s.title) && replaceable(s, rowBySection.get(s.id)!.contentHtml ?? ''))
    if (!target) return null

    const row = rowBySection.get(target.id)!
    const html = tableOfContentsHtml(present, target.id)
    const entries = present.length - 1
    if (norm(row.contentHtml ?? '') !== html || !row.aiSpanCount) {
      // Business write only. editHistory is written outside the transaction so a
      // Prisma validation hiccup on the audit insert can't lose the TOC build
      // (same pattern as runFinishing after bug G2/G3/G4).
      await prisma.sectionContent.update({
        where: { id: row.id },
        data: {
          contentHtml: html,
          wordCount: html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length,
          ichStatus: 'complete',
          aiSpanCount: Math.max(1, row.aiSpanCount ?? 0),   // written by code: done in the draft's progress
          lastEditedBy: args.actorId,
          lastEditedAt: new Date(),
        },
      })
      try {
        await prisma.editHistory.create({
          data: {
            entityType: 'clinical_section', entityId: args.documentId, subUnitId: target.id, actorId: args.actorId, origin: 'ai',
            beforeHtml: row.contentHtml ?? null, afterHtml: html, documentId: args.documentId, sectionId: target.id, documentVersionId: args.versionId,
          },
        })
      } catch (histErr) {
        log.warn({ err: histErr instanceof Error ? histErr.message : String(histErr), documentId: args.documentId, sectionId: target.id }, 'TOC build: editHistory.create failed (non-fatal, TOC already persisted)')
      }
    }
    await args.steps.emit('prompt_assembled',
      `Table of contents built by code: §${target.number} lists ${entries} section${entries === 1 ? '' : 's'} from the headings.`,
      { details: { tableOfContents: { section: target.number, entries } } })
    return entries
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn({ documentId: args.documentId, err: message }, 'table of contents build failed')
    await args.steps.emit('warning', `The table of contents could not be built (${message.slice(0, 200)}).`).catch(() => undefined)
    return null
  }
}

/** runFinishing that never throws: a failure is logged and the document stays as drafted, markers and all. Then the
 *  list of tables, figures and appendices is built, last, once every caption is final. */
export async function finishSafely(ctx: Pick<Ctx, 'prisma' | 'log'>, args: Parameters<typeof runFinishing>[1]): Promise<FinishFlags> {
  let flagged: FinishFlags = new Map()
  try {
    flagged = (await runFinishing(ctx, args))?.flagged ?? flagged
  } catch (err) {
    // Log the full error (bug G2/G3/G4 debugging): a 200-char UI message cuts
    // off Prisma validation details before the field name the user needs.
    const message = err instanceof Error ? err.message : String(err)
    const stack = err instanceof Error ? err.stack : undefined
    ctx.log.error({ documentId: args.documentId, versionId: args.versionId, err: message, stack }, 'finishing failed — cross-references + references + abbreviations left as markers')
    await args.steps.emit('warning',
      `Finishing by code failed (${message.slice(0, 500)}). Cross-references and references are left as markers.`, {
        details: { fullError: message, docType: args.docType },
      }).catch(() => undefined)
  }
  await buildListOfTables(ctx, args)
  return flagged
}

/**
 * Builds the list of tables, figures and appendices from the table titles and appendix headings (list-of-tables.ts),
 * after putting the table titles right (withTableTitles), so the list and the document match. Which section: the template section titled "List of Tables…" (or "List of Figures…") while it
 * is empty, still holds the template's starting note, or holds a list code built earlier; a writer's own text there
 * is left alone. Runs whatever the build plan says. Returns the counts, or null when nothing was built. Never throws.
 */
export async function buildListOfTables(
  ctx: Pick<Ctx, 'prisma' | 'log'>,
  args: { documentId: string; versionId: string; docType: string; actorId: string; steps: Steps },
): Promise<{ tables: number; figures: number; appendices: number } | null> {
  const { prisma, log } = ctx
  try {
    const docType = args.docType.replace(/-/g, '_')
    const template = await prisma.documentTemplate.findFirst({
      where: { type: { in: [args.docType, docType, docType.replace(/_/g, '-')] }, isCurrent: true, retiredAt: null },
      select: { sections: true },
    })
    const templateSections = (Array.isArray(template?.sections) ? template!.sections : []) as Array<{
      id: string; number: string; title: string; defaultContentHtml?: string
    }>
    const rows = await prisma.sectionContent.findMany({
      where: { documentVersionId: args.versionId },
      select: { id: true, sectionId: true, contentHtml: true },
    })
    const rowBySection = new Map(rows.map(r => [r.sectionId, r]))
    const present = templateSections.filter(s => rowBySection.has(s.id))

    const norm = (s: string) => s.replace(/\s*(<[^>]+>)\s*/g, '$1').replace(/\s+/g, ' ').trim()
    const plain = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
    const replaceable = (s: (typeof present)[number], html: string) => {
      const h = norm(html)
      return h.replace(/<[^>]+>/g, '').trim() === ''
        || (typeof s.defaultContentHtml === 'string' && h === norm(s.defaultContentHtml))
        || (/\bgenerated automatically\b/i.test(plain(h)) && plain(h).length < 400)
        || h.startsWith(LIST_OF_TABLES_FIRST_HEADING)
    }
    const target = present.find(s => isListOfTablesTitle(s.title) && replaceable(s, rowBySection.get(s.id)!.contentHtml ?? ''))
    if (!target) return null

    const sections = present.map(s => ({ id: s.id, number: s.number, title: s.title, html: rowBySection.get(s.id)!.contentHtml ?? '' }))
    const write = async (sectionId: string, beforeHtml: string | null, html: string, data: { ichStatus?: string } = {}) => {
      // Business write only; editHistory outside the transaction so a Prisma
      // validation hiccup can't lose the LoT build (bug G2/G3/G4 pattern).
      await prisma.sectionContent.update({
        where: { id: rowBySection.get(sectionId)!.id },
        data: {
          contentHtml: html,
          wordCount: html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length,
          ...data,
          lastEditedBy: args.actorId,
          lastEditedAt: new Date(),
        },
      })
      try {
        await prisma.editHistory.create({
          data: {
            entityType: 'clinical_section', entityId: args.documentId, subUnitId: sectionId, actorId: args.actorId, origin: 'ai',
            beforeHtml, afterHtml: html, documentId: args.documentId, sectionId, documentVersionId: args.versionId,
          },
        })
      } catch (histErr) {
        log.warn({ err: histErr instanceof Error ? histErr.message : String(histErr), documentId: args.documentId, sectionId }, 'LoT build: editHistory.create failed (non-fatal, LoT already persisted)')
      }
    }
    const titled = withTableTitles(sections, target.id)
    for (const [sectionId, html] of titled) await write(sectionId, rowBySection.get(sectionId)!.contentHtml ?? null, html)

    const built = listOfTablesHtml(sections, target.id)
    const row = rowBySection.get(target.id)!
    const listChanged = norm(row.contentHtml ?? '') !== built.html
    if (listChanged) await write(target.id, row.contentHtml ?? null, built.html, { ichStatus: 'complete' })
    if (titled.size > 0 || listChanged) {
      // Keep the version hash in step with the text, as runFinishing does.
      try {
        const now = await prisma.sectionContent.findMany({ where: { documentVersionId: args.versionId }, select: { sectionId: true, contentHtml: true } })
        await prisma.documentVersion.update({ where: { id: args.versionId }, data: { contentHash: hashSections(now.map(r => ({ sectionId: r.sectionId, contentHtml: r.contentHtml ?? '' }))) } })
      } catch (err) {
        log.warn({ err: err instanceof Error ? err.message : String(err), documentId: args.documentId, versionId: args.versionId }, 'LoT build: contentHash recompute failed (non-fatal)')
      }
    }
    const counts = { tables: built.tables, figures: built.figures, appendices: built.appendices }
    const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`
    await args.steps.emit('prompt_assembled',
      `List of tables, figures and appendices built by code: §${target.number} lists ${n(counts.tables, 'table', 'tables')}, `
      + `${n(counts.figures, 'figure', 'figures')} and ${n(counts.appendices, 'appendix', 'appendices')} from the captions and headings.`,
      { details: { listOfTables: { section: target.number, ...counts } } })
    return counts
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn({ documentId: args.documentId, err: message }, 'list of tables build failed')
    await args.steps.emit('warning', `The list of tables, figures and appendices could not be built (${message.slice(0, 200)}).`).catch(() => undefined)
    return null
  }
}

async function loadIndexedSources(ctx: Pick<Ctx, 'prisma' | 'log'>, drafted: DraftedSources): Promise<IndexedSource[]> {
  if (drafted.sources.length === 0) return []
  const reader = createBlobReaderFromEnv()
  const files: Array<{ id: string; title: string; bytes: Buffer; text?: string; example: boolean }> = []
  for (const s of drafted.sources) {
    const base = { id: s.id, title: s.title, example: s.example }
    // Keep the place of a file that is gone or can't be read (with no pages), so the sources after it keep the
    // numbers the drafter cited them by.
    const empty = { ...base, bytes: Buffer.alloc(0), text: '' }
    const kind = s.upload ? sourceKind(s.upload.fileName, s.upload.contentType) : 'other'
    if (!s.upload || kind === 'other') { files.push(empty); continue }
    try {
      const { bytes } = await reader.read('documents', s.upload.blobKey)
      files.push({ ...base, bytes, text: kind === 'pdf' ? undefined : await readSourceText(bytes, kind) })
    } catch (err) {
      ctx.log.warn({ uploadId: s.id, err: err instanceof Error ? err.message : String(err) }, 'finishing: could not read a source')
      files.push(empty)
    }
  }
  return indexSources(files)
}

/** The project's titles, whose words in capitals are names (the study name), not abbreviations. Never throws. */
async function projectNames(prisma: Ctx['prisma'], projectId: string): Promise<string[]> {
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { name: true, shortTitle: true } })
    return [project?.name, project?.shortTitle].filter((n): n is string => !!n)
  } catch {
    return []
  }
}
