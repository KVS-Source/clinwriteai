// "Insert citation" with the References section's numbers: the server's plan (cite-reference.ts), the web app's number and
// placement rules (web: citationNumber.ts), and both reading the same section the same way.

import { describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import { planCitation } from './cite-reference.js'
import { documentsReferencesRoutes } from './references-routes.js'
import { DocumentService, SectionTextChangedError } from './service.js'
import { citationNumber, citationSpot, isCitationText, namedCitations } from '../../../../../web/src/screens/clinical-writing/citationNumber.js'

vi.mock('../../platform/document-raci/access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/document-raci/access.js')>()),
  actorCanEditDocumentContent: vi.fn(async () => true),
  actorCanViewSources: vi.fn(async () => true),
}))
vi.mock('../checklist/autocheck/runner.js', () => ({ runAutocheckForDocument: vi.fn(async () => undefined) }))
vi.mock('../document-brief/service.js', () => ({ regenBriefInBackground: vi.fn() }))

const LIST = '<ol><li><p>Study Brief (v2)</p></li><li><p>Assay &amp; Methods Digest</p></li></ol>'
const refs = (contentHtml: string | null, sectionTitle = 'References') => [
  { sectionId: 's1', sectionTitle: 'Introduction', contentHtml: '<ol><li>not a reference</li></ol>' },
  { sectionId: 's12', sectionTitle, contentHtml },
]
const BRIEF = { title: 'Study Brief (v2)', fileName: '01_brief_v2.docx' }
const METHODS = { title: null, fileName: 'Assay_&_Methods-Digest.docx' }
const NEW = { title: 'Dose <Rationale> & Notes', fileName: 'dose.docx' }

describe('planCitation', () => {
  it('accepts the number of the source’s own entry, by title or file name', () => {
    expect(planCitation(refs(LIST), BRIEF, 1)).toEqual({ kind: 'listed' })
    expect(planCitation(refs(LIST), METHODS, 2)).toEqual({ kind: 'listed' })
  })

  it('refuses any other number', () => {
    expect(planCitation(refs(LIST), BRIEF, 2).kind).toBe('changed')
    expect(planCitation(refs(LIST), NEW, 2).kind).toBe('changed')
    expect(planCitation(refs(LIST), NEW, 4).kind).toBe('changed')
  })

  it('adds a source that is not listed at the end, leaving the rest of the section as it was', () => {
    const html = `<h3>Sources</h3>${LIST}<p>End note.</p>`
    expect(planCitation(refs(html), NEW, 3)).toMatchObject({
      kind: 'append', entry: 'Dose <Rationale> & Notes',
      contentHtml: '<h3>Sources</h3><ol><li><p>Study Brief (v2)</p></li><li><p>Assay &amp; Methods Digest</p></li><li><p>Dose &lt;Rationale&gt; &amp; Notes</p></li></ol><p>End note.</p>',
    })
  })

  it('uses the file name without its extension when the file has no title', () => {
    expect(planCitation(refs(LIST), { title: ' ', fileName: 'Lab_Manual.docx' }, 3)).toMatchObject({ entry: 'Lab_Manual' })
  })

  it('takes the place of empty items left at the end, and does not trip over a list inside an entry', () => {
    expect(planCitation(refs('<ol><li>A</li><li><p></p></li></ol>'), NEW, 2)).toMatchObject({ contentHtml: '<ol><li>A</li><li><p>Dose &lt;Rationale&gt; &amp; Notes</p></li></ol>' })
    expect(planCitation(refs('<ol><li>A<ol><li>a1</li><li>a2</li></ol></li><li>B</li></ol>'), NEW, 3)).toMatchObject({
      contentHtml: '<ol><li>A<ol><li>a1</li><li>a2</li></ol></li><li>B</li><li><p>Dose &lt;Rationale&gt; &amp; Notes</p></li></ol>',
    })
  })

  it.each([null, '', '<p></p>', '<p>No references are cited in this document.</p>', '<p>[TBD: list the references]</p>'])('starts a list in a section nobody has written (%s)', (html) => {
    expect(planCitation(refs(html), BRIEF, 1)).toMatchObject({ kind: 'append', contentHtml: '<ol><li><p>Study Brief (v2)</p></li></ol>' })
  })

  it('leaves an author-year list, typed text or a document without the section alone', () => {
    expect(planCitation(refs('<ul><li>Smith 2021</li></ul>'), BRIEF, 1).kind).toBe('changed')
    expect(planCitation(refs('<p>See the CSR.</p>'), BRIEF, 1).kind).toBe('changed')
    expect(planCitation(refs(LIST, 'Publications'), BRIEF, 1).kind).toBe('changed')
  })
})

describe('the web app’s number', () => {
  const entries = (...texts: string[]) => texts.map((text, i) => ({ n: i + 1, text, key: text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() }))
  it('is the entry’s own number, or the next one', () => {
    const list = entries('Study Brief (v2)', 'Assay & Methods Digest')
    expect(citationNumber(BRIEF, [], list)).toEqual({ n: 1, listed: true })
    expect(citationNumber(METHODS, [], list)).toEqual({ n: 2, listed: true })
    expect(citationNumber(NEW, [], list)).toEqual({ n: 3, listed: false })
  })
  it('is null without a References section', () => {
    expect(citationNumber(BRIEF, [{ title: 'Introduction' }], [])).toBeNull()
  })
})

describe('where a citation goes', () => {
  const put = (textWithCursor: string) => {
    const at = textWithCursor.indexOf('|')
    const text = textWithCursor.replace('|', '')
    const s = citationSpot(text, at)
    return text.slice(0, s.at) + s.before + '[7]' + s.after + text.slice(s.at)
  }
  it.each([
    ['months|.', 'months [7].'],
    ['months |in the arm', 'months [7] in the arm'],
    ['the CLIN|ICAL plan', 'the CLINICAL [7] plan'],
    ['dose-|finding part', 'dose-finding [7] part'],
    ['was 11|.2 months', 'was 11.2 [7] months'],
    ['end of it|', 'end of it [7]'],
    ['|Start here', '[7] Start here'],
    ['|', '[7]'],
    ['as shown [1|2] before', 'as shown [12] [7] before'],
    ['name [TBD: spon|sor] here', 'name [TBD: sponsor] [7] here'],
    ['cited [4]|.', 'cited [4] [7].'],
    ['(|see text)', '([7] see text)'],
    ['[1]| text', '[1] [7] text'],
    ['|[1] text', '[7][1] text'],
  ])('%s', (from, to) => { expect(put(from)).toBe(to) })
})

describe('isCitationText', () => {
  it('knows numbered and named citations from linked prose', () => {
    const s = { title: 'Study Brief (v2)', fileName: 'brief.docx' }
    for (const yes of ['[4]', '[brief.docx, p. 3]', '(Study Brief (v2))']) expect(isCitationText(yes, s)).toBe(true)
    for (const no of ['PFS was 11.2 months', '(see the plan)', '[TBD: name]', '4']) expect(isCitationText(no, s)).toBe(false)
  })
})

// ------------------------------------------------------------------ route

async function build(opts: { html?: string; lockedBy?: string } = {}) {
  const sections = [
    { sectionId: 's1', sectionNumber: '1', sectionTitle: 'Introduction', contentHtml: '<p>One [1] two [1].</p>' },
    { sectionId: 's12', sectionNumber: '12', sectionTitle: 'References', contentHtml: opts.html ?? LIST },
  ]
  const uploads = [
    { id: 'brief', projectId: 'p', status: 'confirmed', virusScanStatus: 'passed', contentType: 'x', createdAt: new Date(), ...BRIEF },
    { id: 'new', projectId: 'p', status: 'confirmed', virusScanStatus: 'passed', contentType: 'x', createdAt: new Date(), ...NEW },
    { id: 'old', projectId: 'p', status: 'confirmed', virusScanStatus: 'passed', contentType: 'x', createdAt: new Date(), title: 'Study Brief', fileName: 'brief_v1.docx' },
    { id: 'ex', projectId: 'p', status: 'confirmed', virusScanStatus: 'passed', contentType: 'x', createdAt: new Date(), title: 'Example protocol', fileName: 'example.docx' },
  ]
  const links = [{ uploadId: 'brief', role: 'evidence', createdAt: new Date() }, { uploadId: 'new', role: 'evidence', createdAt: new Date() }, { uploadId: 'ex', role: 'example', createdAt: new Date() }]
  const created: Array<Record<string, unknown>> = []
  const audit = vi.fn(async (_e: { action: string; details: Record<string, unknown> }) => undefined)
  const app = Fastify()
  app.decorate('prisma', {
    crmAttendee: { findMany: async () => [] },
    project: { findUnique: async () => ({ status: 'ongoing' }) },
    document: { count: async () => 1, findUnique: async () => ({ id: 'D', projectId: 'p', status: 'in_authoring', deletedAt: null, currentVersion: { sections } }) },
    documentUpload: {
      findFirst: async ({ where }: { where: { id: string } }) => uploads.find(u => u.id === where.id) ?? null,
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => uploads.filter(u => where.id.in.includes(u.id)),
    },
    documentSource: {
      findMany: async () => links,
      findFirst: async ({ where }: { where: { uploadId: string } }) => links.find(l => l.uploadId === where.uploadId) ?? null,
    },
    sectionLock: { findUnique: async () => opts.lockedBy ? { documentId: 'D', sectionId: 's12', userId: opts.lockedBy, acquiredAt: new Date(), lastHeartbeatAt: new Date() } : null },
    sourceReference: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `r${created.length + 1}`, createdAt: new Date(), ...data }; created.push(row); return row },
      findMany: async () => created,
    },
    sourceReferenceRemoval: { findMany: async () => [] },
  } as never)
  app.decorate('audit', { append: audit } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => { (req as unknown as { user: unknown }).user = { id: 'me', email: 'x', role: 'clinical-writer', modules: ['A'], tenantId: null } })
  await app.register(documentsReferencesRoutes, { prefix: '/documents' })
  const cite = (payload: object) => app.inject({ method: 'POST', url: '/documents/D/references', payload })
  return { app, cite, created, audit }
}
const realUpdate = DocumentService.prototype.updateSection
const update = vi.spyOn(DocumentService.prototype, 'updateSection')
process.env.FEATURE_MODULES_ENABLED = 'A'

describe('POST /documents/:id/references with citeNumber', () => {
  it('records the reference, without touching the References section, when the source is listed', async () => {
    update.mockReset()
    const { cite, created, audit } = await build()
    expect((await cite({ sectionId: 's1', spanText: '[1]', uploadId: 'brief', citeNumber: 1, locator: '§9.4' })).statusCode).toBe(201)
    expect(created[0]).toMatchObject({ spanText: '[1]', locator: '§9.4' })
    expect(created[0]).not.toHaveProperty('citeNumber')
    expect(update).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledTimes(1)
  })

  it('adds a source that is not listed, and audits both', async () => {
    update.mockReset().mockResolvedValue({ created: false, mutated: true, version: { versionNumber: 'v0.1' } } as never)
    const { cite, audit } = await build()
    expect((await cite({ sectionId: 's1', spanText: '[3]', uploadId: 'new', citeNumber: 3 })).statusCode).toBe(201)
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ sectionId: 's12', baseHtml: LIST, editorUserId: 'me', contentHtml: expect.stringContaining('<li><p>Dose &lt;Rationale&gt; &amp; Notes</p></li></ol>') }))
    expect(audit.mock.calls.map(([e]) => e.action)).toEqual(['section_edited', 'source_reference_created'])
    expect(audit.mock.calls[0]![0].details).toMatchObject({ sectionId: 's12', number: 3, uploadId: 'new' })
  })

  it('saves nothing when the list has changed, before or during the save', async () => {
    update.mockReset().mockRejectedValue(new SectionTextChangedError())
    const { cite, created } = await build()
    for (const body of [{ spanText: '[2]', uploadId: 'brief', citeNumber: 2 }, { spanText: '[3]', uploadId: 'new', citeNumber: 3 }]) {
      const res = await cite({ sectionId: 's1', ...body })
      expect(res.statusCode).toBe(409)
      expect(res.json().error).toBe('references_changed')
    }
    expect(created).toHaveLength(0)
  })

  it('does not write to the References section while another author has it open; a listed source still works', async () => {
    update.mockReset()
    const { cite, created } = await build({ lockedBy: 'someone' })
    const res = await cite({ sectionId: 's1', spanText: '[3]', uploadId: 'new', citeNumber: 3 })
    expect(res.statusCode).toBe(423)
    expect(res.json().message).toContain('another author is editing')
    expect(update).not.toHaveBeenCalled()
    expect(created).toHaveLength(0)
    expect((await cite({ sectionId: 's1', spanText: '[1]', uploadId: 'brief', citeNumber: 1 })).statusCode).toBe(201)
  })

  it('cites only the document’s own sources: not another project file, nor an example', async () => {
    update.mockReset()
    const { app, cite, created } = await build()
    for (const uploadId of ['old', 'ex']) {
      const res = await cite({ sectionId: 's1', spanText: '[3]', uploadId, citeNumber: 3 })
      expect(res.statusCode).toBe(422)
      expect(res.json().error).toBe('not_a_document_source')
    }
    expect(update).not.toHaveBeenCalled()
    expect(created).toHaveLength(0)
    // linking selected text to another project file (no number, nothing added to References) still works
    expect((await cite({ sectionId: 's1', spanText: 'some prose', uploadId: 'old' })).statusCode).toBe(201)
    const items = (await app.inject({ method: 'GET', url: '/documents/D/sources' })).json().items as Array<{ uploadId: string; citable: boolean }>
    expect(Object.fromEntries(items.map(i => [i.uploadId, i.citable]))).toEqual({ brief: true, new: true, ex: false, old: false })
  })

  it('refuses text that is not that number', async () => {
    const { cite } = await build()
    expect((await cite({ sectionId: 's1', spanText: '[2]', uploadId: 'brief', citeNumber: 1 })).statusCode).toBe(400)
  })

  it('is counted once in the Sources list', async () => {
    const { app, cite } = await build()
    await cite({ sectionId: 's1', spanText: '[1]', uploadId: 'brief', citeNumber: 1 })
    const count = async () => (await app.inject({ method: 'GET', url: '/documents/D/sources' })).json().items[0].sections[0].references
    expect(await count()).toBe(2)          // the two "[1]" in the text
    await cite({ sectionId: 's1', spanText: 'linked prose', uploadId: 'brief' })
    expect(await count()).toBe(3)
  })
})

describe('updateSection with baseHtml', () => {
  it('saves nothing when the section is no longer the text the change was made from', async () => {
    const write = vi.fn()
    const tx = {
      $executeRaw: async () => 0,
      document: { findUnique: async () => ({ id: 'D', currentVersion: { id: 'v', versionNumber: 'v0.1', sections: [{ id: 'row', sectionId: 's12', contentHtml: '<ol><li>Someone else’s entry</li></ol>' }] } }), update: write },
      sectionContent: { update: write, create: write }, documentVersion: { update: write },
    }
    const svc = new DocumentService({ $transaction: async (run: (t: unknown) => unknown) => run(tx) } as never)
    await expect(realUpdate.call(svc, { documentId: 'D', sectionId: 's12', contentHtml: '<ol></ol>', baseHtml: LIST, editorUserId: 'me' })).rejects.toBeInstanceOf(SectionTextChangedError)
    expect(write).not.toHaveBeenCalled()
  })
})

describe('namedCitations (web): citations that name their source are links too', () => {
  const sources = [
    { uploadId: 'u1', title: 'Study Brief', fileName: '01_Brief.docx' },
    { uploadId: 'u2', title: 'Study Brief (v2)', fileName: '01_Brief_v2.docx' },
  ]
  const named = (text: string) => namedCitations(text, sources).map(c => [text.slice(c.start, c.end), c.uploadId, c.page])

  it('finds a file name or title in brackets, with its page', () => {
    expect(named('Interven[01_Brief.docx]tional [01_Brief_v2.docx, p. 12, §9.4 Table 3].')).toEqual([['[01_Brief.docx]', 'u1', null], ['[01_Brief_v2.docx, p. 12, §9.4 Table 3]', 'u2', 12]])
    expect(named('as designed (Study Brief) and again (Study Brief)')).toEqual([['(Study Brief)', 'u1', null], ['(Study Brief)', 'u1', null]])
  })

  it('tells a source from its newer version', () => {
    expect(named('(Study Brief (v2))')).toEqual([['(Study Brief (v2))', 'u2', null]])
  })

  it('leaves the name in ordinary text, other bracketed text and unclosed brackets alone', () => {
    expect(named('Study Brief, 01_Brief.docx, (Smith 2021), [TBD: brief], (Study Briefing), (Study Brief is attached), [Study Brief')).toEqual([])
  })
})
