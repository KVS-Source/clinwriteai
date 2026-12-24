// Where Resume picks a paused AI draft up. The worker records it on the pause step (details.resume):
//   - paused in a validation pass         → { iteration }: run that pass again
//   - paused in a validation re-draft     → { targetSectionIds, nextIteration }: re-draft the sections not yet
//                                            written, then the loop's next pass
//   - paused in the full draft, or no record → run the full draft again (it keeps every section that has text)
//   - paused in a "Draft the empty sections" run → { fillEmptyOnly: true }: run that again (it ends with a check that
//                                            flags but never re-drafts)
//   - paused in that check                   → { iteration, checkOnly: true, sectionIds }: the same check again
// Resuming a validation-stage pause with a full draft restarted validation from pass 1, and its job was dropped by
// the queue as a duplicate of the first run's, so the document sat in "Validating" with nothing running.

import type { PrismaClient } from '@prisma/client'

export type ResumePoint =
  | { kind: 'draft'; fillEmptyOnly?: true }
  | { kind: 'validation'; iteration: number; checkOnly?: true; sectionIds?: string[] }
  | { kind: 'redraft'; targetSectionIds: string[]; nextIteration: number }

/** The resume point recorded in a job_paused step's details. */
export function resumePointFrom(details: unknown): ResumePoint {
  const resume = (details && typeof details === 'object' ? (details as { resume?: unknown }).resume : null) as
    { iteration?: unknown; targetSectionIds?: unknown; nextIteration?: unknown; fillEmptyOnly?: unknown; checkOnly?: unknown; sectionIds?: unknown } | null | undefined
  if (!resume || typeof resume !== 'object') return { kind: 'draft' }
  const ids = Array.isArray(resume.targetSectionIds) ? resume.targetSectionIds.filter((x): x is string => typeof x === 'string') : null
  if (ids && typeof resume.nextIteration === 'number' && resume.nextIteration >= 1) {
    // Every flagged section already re-written: go straight to the next pass.
    return ids.length > 0
      ? { kind: 'redraft', targetSectionIds: ids, nextIteration: resume.nextIteration }
      : { kind: 'validation', iteration: resume.nextIteration }
  }
  if (typeof resume.iteration === 'number' && resume.iteration >= 1) {
    if (resume.checkOnly === true) {
      const sectionIds = Array.isArray(resume.sectionIds) ? resume.sectionIds.filter((x): x is string => typeof x === 'string') : []
      return { kind: 'validation', iteration: resume.iteration, checkOnly: true, sectionIds }
    }
    return { kind: 'validation', iteration: resume.iteration }
  }
  if (resume.fillEmptyOnly === true) return { kind: 'draft', fillEmptyOnly: true }
  return { kind: 'draft' }
}

/** The latest pause's resume point, unless a run started after it (then the pause is stale: draft again). */
export async function findResumePoint(prisma: PrismaClient, documentId: string): Promise<ResumePoint> {
  const paused = await prisma.aiDraftStep.findFirst({
    where: { documentId, kind: 'job_paused' }, orderBy: { id: 'desc' }, select: { id: true, details: true },
  }).catch(() => null)
  if (!paused || paused.id === undefined) return { kind: 'draft' }
  const later = await prisma.aiDraftStep.findFirst({
    where: { documentId, kind: { in: ['job_started', 'validation_pass_start'] }, id: { gt: paused.id } }, select: { id: true },
  }).catch(() => null)
  if (later) return { kind: 'draft' }
  return resumePointFrom(paused.details)
}
