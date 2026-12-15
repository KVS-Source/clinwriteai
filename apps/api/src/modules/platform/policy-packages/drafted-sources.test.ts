// Which files a draft was written from (worker drafted-sources.ts), and what the citation check says when some of
// them are gone (citation-check.ts).

import { describe, expect, it, vi } from 'vitest'
import { draftedSources } from '../../../../../worker/src/jobs/drafted-sources.js'
import { checkCitations, citationCheckNote } from '../../../../../worker/src/jobs/citation-check.js'
import { indexSources } from '../../../../../worker/src/jobs/fact-sheet.js'

type Step = { kind: string; message?: string; details?: Record<string, unknown> }
const loaded = (sourceId: string, title: string, role = 'evidence'): Step => ({ kind: 'source_loaded', message: `Loaded "${title}" (12KB) as ${role}`, details: { sourceId, role } })

function db(opts: { uploads: string[]; links?: Array<[string, string]>; steps?: Step[] }) {
  return {
    documentSource: { findMany: vi.fn(async () => (opts.links ?? []).map(([uploadId, role]) => ({ uploadId, role }))) },
    documentUpload: {
      findMany: vi.fn(async (a: { where: { id: { in: string[] } } }) => opts.uploads.filter(id => a.where.id.in.includes(id))
        .map(id => ({ id, title: `Title ${id}`, fileName: `${id}.pdf`, blobKey: id, contentType: 'application/pdf' }))),
    },
    aiDraftStep: { findMany: vi.fn(async () => [...(opts.steps ?? [])].reverse().map(s => ({ message: '', details: {}, ...s }))) },
  } as never
}
const started: Step = { kind: 'job_started' }

describe('the sources a draft was written from', () => {
  it('are the files the run read, in its order, whatever is linked now', async () => {
    const r = await draftedSources(db({
      uploads: ['a', 'b', 'old'], links: [['old', 'evidence']],
      steps: [started, loaded('old', 'Old'), started, loaded('b', 'B'), loaded('a', 'A "quoted"', 'example')],
    }), { documentId: 'd', jobSourceIds: ['a', 'b'] })
    expect(r.from).toBe('run')
    expect(r.sources.map(s => [s.id, s.title, s.example])).toEqual([['b', 'B', false], ['a', 'A "quoted"', true]])
  })

  it('keep the place, title and role of a file that was deleted', async () => {
    const r = await draftedSources(db({ uploads: ['b'], steps: [started, loaded('a', 'Gone file'), loaded('b', 'B')] }), { documentId: 'd', jobSourceIds: ['a', 'b'] })
    expect(r).toMatchObject({ numbered: true, sources: [{ id: 'a', title: 'Gone file', upload: null }, { id: 'b' }] })
    expect(r.sources[1]!.upload).not.toBeNull()
  })

  it('come from the job when the step log misses a file that is still in the app', async () => {
    const r = await draftedSources(db({ uploads: ['a', 'b'], steps: [started, loaded('b', 'B')] }), { documentId: 'd', jobSourceIds: ['a', 'b'] })
    expect(r).toMatchObject({ from: 'job', numbered: true })
    expect(r.sources.map(s => s.id)).toEqual(['a', 'b'])
  })

  it('a file the drafter skipped has no number, and its step counts as logged', async () => {
    const r = await draftedSources(db({
      uploads: ['a', 'b'], steps: [started, { kind: 'source_skipped', details: { sourceId: 'a' } }, loaded('b', 'B')],
    }), { documentId: 'd', jobSourceIds: ['a', 'b'] })
    expect(r).toMatchObject({ from: 'run', sources: [{ id: 'b' }] })
  })

  it('without steps or a job: the fact sheet, then the links; unknown places are never guessed', async () => {
    const sheet = { sourceIds: ['b', 'gone', 'a'] }
    const fact = await draftedSources(db({ uploads: ['a', 'b'], links: [['x', 'evidence']] }), { documentId: 'd', factSheet: sheet })
    expect(fact).toMatchObject({ from: 'fact_sheet', numbered: true })
    expect(fact.sources.map(s => [s.id, !!s.upload])).toEqual([['b', true], ['gone', false], ['a', true]])
    expect(await draftedSources(db({ uploads: ['x'], links: [['x', 'example']] }), { documentId: 'd' })).toMatchObject({ from: 'links', sources: [{ id: 'x', example: true }] })
    expect(await draftedSources(db({ uploads: ['a'] }), { documentId: 'd', jobSourceIds: ['a', 'gone'] })).toMatchObject({ from: 'job', numbered: false })
    expect(await draftedSources(db({ uploads: [] }), { documentId: 'd' })).toMatchObject({ from: 'none', sources: [] })
  })
})

describe('the citation check when a source is gone', () => {
  const sections = [{ number: '1', html: '<p>Forty subjects take 40 mg.[REF: source | 1] The visit is on Day 9.[REF: source | 2]</p>' }]
  const sources = () => indexSources([
    { id: 'a', title: 'Gone file', bytes: Buffer.alloc(0), text: '', example: false },
    { id: 'b', title: 'B', bytes: Buffer.alloc(0), text: 'The visit is on Day 8.', example: false },
  ])

  it('checks the others under their own numbers and names the missing one', async () => {
    const r = checkCitations(sections, await sources())
    expect(r).toMatchObject({ checked: 1, notChecked: 1, numbers: 1, unavailable: [{ no: 1, title: 'Gone file', statements: 1 }] })
    expect(r.concerns[0]).toMatchObject({ cited: [{ no: 2, title: 'B' }], missing: ['9'] })
    expect(citationCheckNote(r)).toMatch(/1 cited statement\(s\) could not be checked: no readable text for "Gone file"/)
  })

  it('checks nothing when the numbers can’t be matched to files', async () => {
    const r = checkCitations(sections, await sources(), { numbersKnown: false })
    expect(r).toMatchObject({ checked: 0, notChecked: 2, numbers: 0, concerns: [], unmatched: true })
    expect(citationCheckNote(r)).toMatch(/could not be checked/)
  })

  it('says nothing when all is checked and nothing stands out', () => {
    expect(citationCheckNote({ checked: 4, notChecked: 0, numbers: 0, wording: 0, concerns: [] })).toBe('')
  })
})
