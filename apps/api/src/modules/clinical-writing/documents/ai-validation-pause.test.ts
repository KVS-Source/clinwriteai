// A validation pass that ends while the draft is paused keeps it paused (it used to write "validating" over the
// pause and queue the re-draft anyway), and records where Resume picks up. A pass that carries on queues its
// re-draft under the run's id, so a resumed run is never dropped by the queue as a duplicate of an earlier run.
// No AI key: the completeness check alone flags the short section. (The worker has no test runner of its own.)

import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => null }))
const { handleAiValidationPass } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

// `states`: what each read of the document's state returns, in turn (the last one repeats).
type Row = { id: string; sectionId: string; sectionNumber: string; contentHtml: string; aiSpanCount: number; aiFlags?: string[]; aiConfidence?: number | null }
const ROWS: Row[] = [
  { id: 'r1', sectionId: 's1', sectionNumber: '1.1', contentHtml: '<p>short</p>', aiSpanCount: 1 },
  { id: 'r2', sectionId: 's2', sectionNumber: '1.2', contentHtml: `<p>${'Long enough text. '.repeat(40)}</p>`, aiSpanCount: 1 },
]
function harness(...states: string[]) { return harnessWith({}, ...states) }
function harnessWith(extra: Record<string, unknown>, ...states: string[]) { return harnessRows(ROWS, extra, ...states) }
function harnessRows(rowsIn: Row[], extra: Record<string, unknown>, ...states: string[]) {
  let reads = 0
  const enqueued: Array<{ name: string; data: Record<string, unknown>; opts: unknown }> = []
  const docUpdates: Array<Record<string, unknown>> = []
  const stepRows: Array<{ kind: string; details: Record<string, unknown> }> = []
  const tx = { sectionContent: { update: vi.fn(async () => ({})) } }
  const prisma = {
    sectionContent: { findMany: vi.fn(async () => rowsIn) },
    document: {
      findUnique: vi.fn(async () => ({ aiDraftState: states[Math.min(reads++, states.length - 1)], policyVersionAtCreate: null })),
      update:     vi.fn(async (a: { data: Record<string, unknown> }) => { docUpdates.push(a.data); return {} }),
    },
    aiDraftingPass: { upsert: vi.fn(async () => ({})) },
    aiDraftStep: { create: vi.fn(async (a: { data: { kind: string; details: Record<string, unknown> } }) => { stepRows.push(a.data); return {} }) },
    aiSectionDraftTrace: { groupBy: vi.fn(async () => []) },
    $transaction: vi.fn(async (arg: unknown) => (typeof arg === 'function' ? (arg as (t: typeof tx) => unknown)(tx) : Promise.all(arg as unknown[]))),
  }
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const enqueue = vi.fn(async (name: string, d: Record<string, unknown>, opts: unknown) => { enqueued.push({ name, data: d, opts }) })
  const job = { data: { documentId: 'D1', versionId: 'V1', projectId: 'P1', type: 'protocol', sourceUploadIds: [], assigneeId: 'u1', actorId: 'u1', iteration: 1, run: 'R1', ...extra } }
  const run = () => handleAiValidationPass(job as never, { prisma, log, enqueue } as never)
  return { run, enqueued, docUpdates, stepRows, tx }
}

describe('validation pass and Pause', () => {
  it('carries on: queues the re-draft of the flagged section under the run id', async () => {
    const h = harness('validating')
    await h.run()
    expect(h.enqueued).toEqual([{
      name: 'clinical.ai_initial_draft',
      data: expect.objectContaining({ targetSectionIds: ['s1'], nextIteration: 2, run: 'R1' }),
      opts: { delayMs: 1_000, jobId: 'ai-redraft-D1-R1-1' },
    }])
    expect(h.docUpdates).toContainEqual(expect.objectContaining({ aiDraftState: 'validating' }))
  })

  it('paused during the pass: stays paused, queues nothing, and records the re-draft to resume with', async () => {
    const h = harness('validating', 'paused')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates.some(d => 'aiDraftState' in d)).toBe(false)
    expect(h.stepRows.find(s => s.kind === 'job_paused')?.details).toMatchObject({ resume: { targetSectionIds: ['s1'], nextIteration: 2 } })
  })

  it('stopped before the pass started: does not run it, keeps "cancelled", queues nothing, but still runs code finishing', async () => {
    const h = harness('cancelled')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates.some(d => 'aiDraftState' in d)).toBe(false)
    const kinds = h.stepRows.map(s => s.kind)
    expect(kinds[0]).toBe('validation_pass_start')
    expect(kinds.at(-1)).toBe('job_cancelled')
    expect(kinds).not.toContain('validation_pass_end')
    expect(h.stepRows.at(-1)!.details).toMatchObject({ iteration: 1 })
  })

  it('paused before the pass started: does not run it, and records this pass as where Resume picks up', async () => {
    // The start step makes any earlier pause point out of date (ai-draft-resume-point.ts), so without this record
    // Resume ran a whole new draft instead of this pass.
    const h = harness('paused')
    await h.run()
    expect(h.enqueued).toEqual([])
    expect(h.docUpdates).toEqual([])
    expect(h.stepRows.map(s => s.kind)).toEqual(['validation_pass_start', 'job_paused'])
    expect(h.stepRows[1]!.details).toMatchObject({ resume: { iteration: 1 } })
  })
})

describe('the check after "Draft the empty sections" (checkOnly)', () => {
  it('scores and flags the sections, re-drafts nothing, and ends complete', async () => {
    const h = harnessWith({ checkOnly: true, iteration: 4, priorRedraftSectionIds: ['s1'] }, 'validating')
    await h.run()
    expect(h.enqueued.filter(e => e.name === 'clinical.ai_initial_draft')).toEqual([])
    expect(h.docUpdates).toContainEqual(expect.objectContaining({ aiDraftState: 'complete', aiLastPassNumber: 4 }))
    // The short new section is still flagged: the writer sees it, nothing rewrites it.
    expect(h.tx.sectionContent.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r1' }, data: expect.objectContaining({ aiFlags: expect.arrayContaining([expect.stringMatching(/completeness/)]) }) }))
    expect(h.stepRows.find(s => s.kind === 'validation_pass_end')?.details).toMatchObject({ checkOnly: true, willStop: true })
  })

  it('is not stopped by the loop\'s pass cap (it is one pass after an earlier run)', async () => {
    const h = harnessWith({ checkOnly: true, iteration: 7, priorRedraftSectionIds: ['s1'] }, 'validating')
    await h.run()
    expect(h.stepRows.map(s => s.kind)).toContain('validation_pass_end')
    expect(h.docUpdates).toContainEqual(expect.objectContaining({ aiDraftState: 'complete', aiLastPassNumber: 7 }))
  })

  it('paused before it started: Resume runs the same check, on the same sections', async () => {
    const h = harnessWith({ checkOnly: true, iteration: 4, priorRedraftSectionIds: ['s1'] }, 'paused')
    await h.run()
    expect(h.stepRows.find(s => s.kind === 'job_paused')?.details).toMatchObject({ resume: { iteration: 4, checkOnly: true, sectionIds: ['s1'] } })
  })

  it('also checks AI sections never scored, not only the listed ones (a paused and resumed run)', async () => {
    // s2 was drafted before a pause (no score yet); s3 was scored by an earlier pass. The list names only s1.
    const rows: Row[] = [
      { ...ROWS[0]!, aiConfidence: null },
      { ...ROWS[1]!, aiConfidence: null, aiFlags: ['number_drift'] },
      { id: 'r3', sectionId: 's3', sectionNumber: '1.3', contentHtml: ROWS[1]!.contentHtml, aiSpanCount: 1, aiConfidence: 80, aiFlags: ['number_drift'] },
    ]
    const h = harnessRows(rows, { checkOnly: true, iteration: 4, priorRedraftSectionIds: ['s1'] }, 'validating')
    await h.run()
    const flagsOf = (id: string) => (h.tx.sectionContent.update.mock.calls as unknown as Array<[{ where: { id: string }; data: { aiFlags: string[] } }]>)
      .find(c => c[0].where.id === id)![0].data.aiFlags
    expect(flagsOf('r2')).not.toContain('number_drift')   // checked again, not given its old verdict
    expect(flagsOf('r3')).toContain('number_drift')       // scored before and not listed: keeps its verdict
  })

  it('the same flagged section in a normal pass is queued for a re-draft (unchanged behaviour)', async () => {
    const h = harness('validating')
    await h.run()
    expect(h.enqueued.map(e => e.name)).toEqual(['clinical.ai_initial_draft'])
  })
})
