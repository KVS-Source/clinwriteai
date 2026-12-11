// Keeps the list of tables, figures and appendices in step with the document (2026-12-11). The worker builds the list
// when a draft is finished; after that, each save rebuilds it here, so a table added, removed or renamed in the editor
// shows in the list. Table titles are put right as the list shows them: a missing one is added, "Table 1" gets its section number.

import type { PrismaClient } from '@prisma/client'
import type { FastifyInstance } from 'fastify'
import { SECTION_LOCK_STALE_SECONDS } from '../section-locks/service.js'
import {
  isListOfTablesTitle, listOfTablesHtml, LIST_OF_TABLES_FIRST_HEADING, normaliseHtml, withTableTitles,
} from './list-of-tables.js'
import { compareSections, countWords, hashSections, isVersionSealed } from './service.js'

export interface RefreshListArgs {
  documentId: string
  actorId: string
  /** The sections just saved. Their text is never touched here, and saving the list itself keeps what was typed. */
  savedSectionIds?: string[]
  /** Put table titles right (missing ones, plain numbers) in sections nobody has open. False: only the list is rebuilt. */
  addTitles: boolean
}

/**
 * Rebuilds the list if code built it earlier (a list someone wrote, or one not built yet, is left alone) and the
 * current version is not signed. Returns the section keys it wrote.
 */
export async function refreshListOfTables(prisma: PrismaClient, args: RefreshListArgs): Promise<string[]> {
  return prisma.$transaction(async (tx) => {
    // Same per-document lock as a section save, so the two never overwrite each other.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.documentId}))`
    const doc = await tx.document.findUnique({
      where: { id: args.documentId },
      select: { currentVersion: { select: {
        id: true, versionNumber: true,
        sections: { select: { id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true } },
      } } },
    })
    const version = doc?.currentVersion
    if (!version) return []

    const rows = [...version.sections].sort(compareSections)
    const list = rows.find(r => isListOfTablesTitle(r.sectionTitle) && normaliseHtml(r.contentHtml).startsWith(LIST_OF_TABLES_FIRST_HEADING))
    const saved = args.savedSectionIds ?? []
    if (!list || saved.includes(list.sectionId) || saved.includes(list.id)) return []
    if (await isVersionSealed(tx, args.documentId, version.versionNumber)) return []

    const sections = rows.map(r => ({ id: r.sectionId, number: r.sectionNumber, title: r.sectionTitle, html: r.contentHtml }))
    const next = new Map<string, string>()

    if (args.addTitles) {
      const titled = withTableTitles(sections, list.sectionId)
      if (titled.size > 0) {
        // Someone typing in a section must not have text appear, or come back, under their cursor.
        const open = await tx.sectionLock.findMany({
          where:  { documentId: args.documentId, lastHeartbeatAt: { gt: new Date(Date.now() - SECTION_LOCK_STALE_SECONDS * 1000) } },
          select: { sectionId: true },
        })
        const busy = new Set([...open.map(l => l.sectionId), ...saved])
        for (const r of rows) {
          const html = titled.get(r.sectionId)
          if (html !== undefined && !busy.has(r.sectionId) && !busy.has(r.id)) next.set(r.sectionId, html)
        }
      }
    }
    const built = listOfTablesHtml(sections, list.sectionId).html
    if (normaliseHtml(list.contentHtml) !== normaliseHtml(built)) next.set(list.sectionId, built)
    if (next.size === 0) return []

    for (const r of rows) {
      const html = next.get(r.sectionId)
      if (html === undefined) continue
      await tx.sectionContent.update({
        where: { id: r.id },
        data:  { contentHtml: html, wordCount: countWords(html), lastEditedBy: args.actorId, lastEditedAt: new Date() },
      })
      await tx.editHistory.create({
        data: {
          // Written by code: the same origin the worker records for the list it builds.
          entityType: 'clinical_section', entityId: args.documentId, subUnitId: r.sectionId, actorId: args.actorId, origin: 'ai',
          beforeHtml: r.contentHtml, afterHtml: html, documentId: args.documentId, sectionId: r.sectionId, documentVersionId: version.id,
        },
      })
    }
    await tx.documentVersion.update({
      where: { id: version.id },
      data:  { contentHash: hashSections(rows.map(r => ({ sectionId: r.sectionId, contentHtml: next.get(r.sectionId) ?? r.contentHtml }))) },
    })
    return [...next.keys()]
  }, { timeout: 15_000 })
}

/** refreshListOfTables after a save, with its audit entry. Never throws: the save itself has already succeeded. */
export async function refreshListAfterSave(app: FastifyInstance, args: RefreshListArgs & { ipAddress: string | null }): Promise<void> {
  try {
    const { ipAddress, ...rest } = args
    const sectionIds = await refreshListOfTables(app.prisma, rest)
    if (sectionIds.length === 0) return
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    args.actorId,
      action:     'list_of_tables_refreshed',
      entityType: 'document',
      entityId:   args.documentId,
      details:    { sectionIds, afterSaving: args.savedSectionIds ?? [] },
      ipAddress,
    })
  } catch (err) {
    app.log.warn({ err, documentId: args.documentId }, 'list of tables refresh after save failed')
  }
}
