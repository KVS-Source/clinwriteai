// "Rebuild by code" (AI Debug): runs the code finishing again on a document that is already drafted, with the
// document type's CURRENT build plan — so an older document gets the sections a later plan builds by code (table of
// contents, abbreviations, references) and its cross-references and references re-resolved, without redrafting.
// The list of tables, figures and appendices is rebuilt from the captions too, whatever the plan says.
// Queued by POST /documents/:id/rebuild-by-code, which checks who may ask and that no draft is running.

import type { JobHandler } from './types.js'
import { createStepLogger } from './ai-draft-step.js'
import { buildListOfTables, runFinishing } from './finishing-run.js'

export interface FinishingRebuildPayload {
  documentId: string
  actorId:    string
}

const RUNNING = new Set(['pending', 'queued', 'drafting', 'validating', 'running'])

export const handleFinishingRebuild: JobHandler<FinishingRebuildPayload> = async (job, ctx) => {
  const { prisma, log } = ctx
  const { documentId, actorId } = job.data
  const doc = await prisma.document.findUnique({
    where:  { id: documentId },
    select: { type: true, currentVersionId: true, aiDraftState: true, deletedAt: true },
  })
  if (!doc || doc.deletedAt || !doc.currentVersionId) return { skipped: 'not_found' }
  const steps = createStepLogger(prisma, log, { documentId, versionId: doc.currentVersionId })
  // A draft started after the request was queued: its own finishing will run at the end.
  if (doc.aiDraftState && RUNNING.has(doc.aiDraftState)) {
    await steps.emit('warning', 'Rebuild by code skipped: an AI draft is running; it finishes by code itself when it ends.')
    return { skipped: 'draft_running' }
  }
  await steps.emit('prompt_assembled', 'Rebuild by code requested: finishing again with the current build plan.')
  try {
    const report = await runFinishing({ prisma, log }, {
      documentId, versionId: doc.currentVersionId, docType: doc.type, actorId, steps, planFrom: 'current',
    })
    // The list of tables, figures and appendices is built whatever the plan says (it never throws).
    const listOfTables = await buildListOfTables({ prisma, log }, {
      documentId, versionId: doc.currentVersionId, docType: doc.type, actorId, steps,
    })
    if (!report && listOfTables) return { documentId, listOfTables }
    if (!report) {
      await steps.emit('warning', 'Rebuild by code: this document type has no build plan with finishing, so there is nothing to build.')
      return { skipped: 'no_plan' }
    }
    return { documentId, report, listOfTables }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.warn({ documentId, err: message }, 'finishing rebuild failed')
    await steps.emit('warning', `Rebuild by code failed (${message.slice(0, 200)}). The document is unchanged.`)
    return { failed: message }
  }
}
