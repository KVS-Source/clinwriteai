// The sources a document was really drafted from, in the order the drafter numbered them, so a "[REF: source | 3]"
// marker means the same file here as it did in the prompt. The document's source links can't say this: a file can be
// linked, unlinked, replaced or deleted after the draft started.
//
// Where the list comes from, the first that has one:
//   1. the run's own steps ("source_loaded"): the files it read, in order, with their role and title;
//   2. the sources the job was given;
//   3. the study fact sheet's sources (in the drafter's order);
//   4. the document's links.

import type { JobHandler } from './types.js'
import { isExample, SOURCE_ORDER, sourceKind } from './source-files.js'

type Prisma = Parameters<JobHandler>[1]['prisma']

export interface DraftedSource {
  id:      string
  title:   string
  example: boolean
  /** Null when the file is no longer in the app. Its place in the list is kept, so the others keep their numbers. */
  upload:  { blobKey: string; contentType: string; fileName: string } | null
}

export interface DraftedSources {
  from:    'run' | 'job' | 'fact_sheet' | 'links' | 'none'
  sources: DraftedSource[]
  /** False when a file is gone and nothing recorded its place: the numbers of the others can't be relied on. */
  numbered: boolean
}

interface LoadedStep { id: string; title: string | null; example: boolean | null; skipped: boolean }

/** The sources the latest run loaded or skipped, in order. A run that loaded none (it stopped early) is passed over. */
async function loadedInRun(prisma: Prisma, documentId: string): Promise<LoadedStep[]> {
  const steps = await prisma.aiDraftStep.findMany({
    where:   { documentId, kind: { in: ['job_started', 'source_loaded', 'source_skipped'] } },
    orderBy: { id: 'desc' },
    select:  { kind: true, message: true, details: true },
    take:    500,
  })
  const out: LoadedStep[] = []
  for (const s of steps) {
    if (s.kind === 'job_started') {
      if (out.some(o => !o.skipped)) break
      out.length = 0
      continue
    }
    const d = (s.details ?? {}) as { sourceId?: unknown; role?: unknown; title?: unknown }
    if (typeof d.sourceId !== 'string') continue
    out.unshift({
      id:      d.sourceId,
      // Runs before the title was recorded have it in the message only: Loaded "<title>" from … / (…
      title:   typeof d.title === 'string' ? d.title : s.message.match(/^Loaded "(.+)" (?:from |\()/)?.[1] ?? null,
      example: typeof d.role === 'string' ? isExample(d.role) : null,
      skipped: s.kind === 'source_skipped',
    })
  }
  return out
}

/** The source ids a stored fact sheet was extracted from. */
const factSheetIds = (sheet: unknown): string[] => {
  const ids = (sheet as { sourceIds?: unknown } | null)?.sourceIds
  return Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string') : []
}

export async function draftedSources(
  prisma: Prisma,
  args: { documentId: string; jobSourceIds?: string[]; factSheet?: unknown },
): Promise<DraftedSources> {
  const links = await prisma.documentSource.findMany({ where: { documentId: args.documentId }, select: { uploadId: true, role: true } })
  const roleOf = new Map(links.map(l => [l.uploadId, l.role]))
  const job = args.jobSourceIds ?? []
  const logged = await loadedInRun(prisma, args.documentId).catch((): LoadedStep[] => [])
  const steps = logged.filter(s => !s.skipped)
  const fact = factSheetIds(args.factSheet)
  // Steps are written best-effort, so they count only when they match what the job was given: no other file, and
  // none missing that is still in the app.
  const inApp = job.length > 0
    ? new Set((await prisma.documentUpload.findMany({ where: { id: { in: job } }, select: { id: true } })).map(u => u.id))
    : new Set<string>()
  const complete = steps.length > 0 && (job.length === 0
    || (steps.every(s => job.includes(s.id)) && job.every(id => !inApp.has(id) || logged.some(s => s.id === id))))

  const known = new Map(steps.map(s => [s.id, s]))
  const pick = (): { from: DraftedSources['from']; ids: string[] } => {
    if (complete) return { from: 'run', ids: steps.map(s => s.id) }
    if (job.length > 0) return { from: 'job', ids: job }
    if (fact.length > 0) return { from: 'fact_sheet', ids: fact }
    return links.length > 0 ? { from: 'links', ids: links.map(l => l.uploadId) } : { from: 'none', ids: [] }
  }
  const { from, ids } = pick()
  if (ids.length === 0) return { from, sources: [], numbered: true }

  const uploads = await prisma.documentUpload.findMany({
    where:   { id: { in: ids } },
    orderBy: [...SOURCE_ORDER],
    select:  { id: true, title: true, fileName: true, blobKey: true, contentType: true },
  })
  const byId = new Map(uploads.map(u => [u.id, u]))
  const of = (id: string, title: string | null): DraftedSource => {
    const u = byId.get(id)
    return {
      id,
      title:   title ?? u?.title ?? u?.fileName ?? 'Source file no longer in the app',
      example: known.get(id)?.example ?? isExample(roleOf.get(id)),
      upload:  u ? { blobKey: u.blobKey, contentType: u.contentType, fileName: u.fileName } : null,
    }
  }
  // The run's steps and the fact sheet are already in the drafter's order.
  if (from === 'run' || from === 'fact_sheet') {
    return { from, sources: ids.map(id => of(id, known.get(id)?.title ?? null)), numbered: true }
  }
  const ordered = fact.length > 0 && fact.length === ids.length && fact.every(i => ids.includes(i))
  if (ordered) return { from, sources: fact.map(id => of(id, null)), numbered: true }
  // Numbered as the drafter numbers them: the same order, the same files left out (types the AI can't read).
  const readable = uploads.filter(u => sourceKind(u.fileName, u.contentType) !== 'other')
  return { from, sources: readable.map(u => of(u.id, null)), numbered: uploads.length === new Set(ids).size }
}
