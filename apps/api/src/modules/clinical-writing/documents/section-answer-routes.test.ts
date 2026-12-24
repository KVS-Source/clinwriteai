// An AI edit of a section from request to Accept: the limit, the second call, numbered blocks, the files sent, and that
// a cut-off answer or a suggestion for an older text never gets into the document.
// Fastify inject() with a stubbed Prisma + AI gateway.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'

vi.mock('../../platform/document-raci/access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/document-raci/access.js')>()),
  actorCanEditDocumentContent: vi.fn(async () => true),
}))
vi.mock('../../platform/config/ai-engine-settings.js', () => { const choose = vi.fn(async () => 'claude-test'); return { chooseModel: choose, chooseModelFor: choose } })

const { documentsRoutes } = await import('./routes.js')

const HTML = '<p>Visit 1 is at Day 0 [1].</p><p>Visit 2 is at Day 14.</p><table><tbody><tr><td>1</td><td>0</td></tr></tbody></table>'
const REFERENCES = '<ol><li><p>Operations plan</p></li><li><p>Lab manual</p></li></ol>'
const FILES = [
  { id: 'plan', title: 'Operations plan', fileName: 'plan.docx', blobKey: 'plan', contentType: 'application/msword', parsedContent: { schemaVersion: 2, pages: [{ text: 'The Visit 1 window is Day -14 to Day -1.' }] }, extractedText: null },
  { id: 'lab', title: 'Lab manual', fileName: 'lab.docx', blobKey: 'lab', contentType: 'application/msword', parsedContent: { schemaVersion: 2, pages: [{ text: 'Blood is drawn at Visit 2.' }] }, extractedText: null },
]
type Reply = { responseText: string; stoppedAtLimit?: boolean }

async function build(replies: Reply[], html = HTML) {
  const records = new Map<string, { id: string; preCallSectionHtml: string; promptMeta: Record<string, unknown> | null }>()
  const messages: Array<Record<string, unknown>> = []
  const chat = vi.fn(async (args: { prompt: string; maxOutputTokens: number; preCallSectionHtml: string }) => {
    const r = replies[chat.mock.calls.length - 1]
    if (!r) throw new Error('too many AI calls')
    const id = `rec-${records.size + 1}`
    records.set(id, { id, preCallSectionHtml: args.preCallSectionHtml, promptMeta: r.stoppedAtLimit ? { stoppedAtLimit: true } : null })
    return { stoppedAtLimit: false, ...r, model: 'claude-test', inputTokens: 1, outputTokens: 1, costUsd: 0, limitDecision: 'allowed', piiScrubbed: false, piiCategories: [], recordId: id }
  })
  type Where = { where: { id?: string | { in: string[] }; uploadId?: { in: string[] } } }
  const inList = (w: { in: string[] } | string | undefined, id: string) => !w || (typeof w === 'string' ? w === id : w.in.includes(id))
  const updateFlags = vi.fn(async () => ({}))
  const app = Fastify()
  app.decorate('prisma', {
    document: { findUnique: vi.fn(async () => ({
      id: 'DOC-1', projectId: 'proj-1', type: 'protocol', status: 'draft', currentVersionId: 'v1',
      currentVersion: { sections: [{ id: 'row-1', sectionId: 's3', sectionNumber: '3', sectionTitle: 'Visits', contentHtml: html }] },
    })) },
    project:     { findUnique: vi.fn(async () => ({ status: 'initiated' })) },
    sectionLock: { findUnique: vi.fn(async () => null) },
    sourceReference: { findMany: vi.fn(async () => []) },
    documentSource:  { findMany: vi.fn(async ({ where }: Where) => FILES.filter(f => inList(where.uploadId, f.id)).map(f => ({ uploadId: f.id, role: 'evidence' }))) },
    documentUpload:  { findMany: vi.fn(async ({ where }: Where) => FILES.filter(f => inList(where.id, f.id))) },
    sectionContent:  {
      findMany: vi.fn(async ({ where }: { where: { sectionTitle?: unknown; OR?: unknown } }) => (where.sectionTitle || where.OR ? [{ sectionTitle: 'References', contentHtml: REFERENCES }] : [])),
      update: updateFlags,
    },
    aiCallRecord: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => records.get(where.id) ?? null),
      findMany:   vi.fn(async () => [...records.values()]),
      update:     vi.fn(async ({ where, data }: { where: { id: string }; data: object }) => Object.assign(records.get(where.id)!, data)),
    },
    aiConversationMessage: {
      create:     vi.fn(async ({ data }: { data: object }) => { const m = { id: `m${messages.length + 1}`, createdAt: new Date(), appliedToSection: false, appliedAt: null, ...data }; messages.push(m); return m }),
      findMany:   vi.fn(async () => messages),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => messages.find(m => m.id === where.id) ?? null),
      update:     vi.fn(async ({ where, data }: { where: { id: string }; data: object }) => Object.assign(messages.find(m => m.id === where.id)!, data)),
    },
  } as never)
  const audit = vi.fn(async (_e: { action: string; details: Record<string, unknown> }) => ({ id: '1', rowHash: 'h' }))
  app.decorate('aiGateway', { chat } as never)
  app.decorate('audit', { append: audit } as never)
  app.decorate('blob', { get: vi.fn() } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: 'u1', email: 'u@x.io', role: 'clinical-writer', modules: ['A'], tenantId: 't1' }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  const edit = (body: object = {}) => app.inject({ method: 'POST', url: '/documents/DOC-1/sections/s3/ai-suggest', payload: { intent: 'edit', customPrompt: 'Add the Visit 1 window', ...body } as never })
  const accept = (id: string, body: object = {}) => app.inject({ method: 'POST', url: `/documents/ai-chat-messages/${id}/accept`, payload: body as never })
  return { app, chat, messages, records, audit, edit, accept, updateFlags, sent: (i = 0) => chat.mock.calls[i]![0] }
}

const CHANGED = '<p>Visit 1 is at Day 0, window Day -14 to Day -1 [1].</p>'
const GOOD = { responseText: `<<<REPLACE 1>>>\n${CHANGED}\n<<<END>>>` }

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A' })

describe('changed blocks', () => {
  it('shows before and after, and Accept puts the block into the section as it is now', async () => {
    const b = await build([GOOD])
    const res = (await b.edit()).json()
    expect(b.chat).toHaveBeenCalledTimes(1)
    expect(b.sent().prompt).toContain('[[1]]<p>Visit 1 is at Day 0 [1].</p>')
    expect(res).toMatchObject({ mode: 'blocks', cutOff: false, messageId: 'm2', warnings: [], changes: [{ op: 'replace', id: '1', before: '<p>Visit 1 is at Day 0 [1].</p>', after: CHANGED }] })
    expect(res.responseText).toBe(HTML.replace('<p>Visit 1 is at Day 0 [1].</p>', CHANGED))

    const now = HTML.replace('Day 14', 'Day 21')
    const done = await b.accept('m2', { currentContent: now })
    expect(done.statusCode).toBe(200)
    expect(done.json()).toMatchObject({ mode: 'blocks', appliedToSection: true, aiCallRecordId: 'rec-1', html: now.replace('<p>Visit 1 is at Day 0 [1].</p>', CHANGED) })
  })

  it('the same block was edited meanwhile: refused, and not marked as applied', async () => {
    const b = await build([GOOD])
    await b.edit()
    const res = await b.accept('m2', { currentContent: HTML.replace('Day 0', 'Day 2') })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('section_changed')
    expect(b.messages[1]!.appliedToSection).toBe(false)
  })

  it('the chat thread carries how the answer came out', async () => {
    const b = await build([GOOD])
    await b.edit()
    const thread = (await b.app.inject({ method: 'GET', url: '/documents/DOC-1/sections/s3/ai-chat' })).json()
    expect(thread.messages[0].answer).toBeNull()
    expect(thread.messages[1]).toMatchObject({ kind: 'suggest', answer: { mode: 'blocks', changes: [{ id: '1' }], sources: [{ uploadId: 'plan' }] } })
  })
})

describe('a cut-off answer', () => {
  const CUT = { responseText: '<<<FULL>>><p>Visit 1 is at', stoppedAtLimit: true }

  it('is asked for again with a higher limit; the good answer is the one kept', async () => {
    const b = await build([CUT, GOOD])
    const res = (await b.edit()).json()
    expect([b.sent(0).maxOutputTokens, b.sent(1).maxOutputTokens]).toEqual([4096, 8192])
    expect(res).toMatchObject({ cutOff: false, recordId: 'rec-2' })
    expect((await b.accept('m2', { currentContent: HTML })).statusCode).toBe(200)
  })

  it('still cut off: shown as incomplete, never accepted or saved, and no third call', async () => {
    const b = await build([CUT, CUT])
    const res = (await b.edit()).json()
    expect(b.chat).toHaveBeenCalledTimes(2)
    expect(res).toMatchObject({ cutOff: true, cutOffAt: { lastWords: 'Visit 1 is at' }, responseText: '<p>Visit 1 is at</p>', warnings: [] })
    expect(b.messages[1]!.kind).toBe('incomplete')
    expect(b.updateFlags).not.toHaveBeenCalled()
    const accept = await b.accept('m2', { currentContent: HTML })
    expect(accept.statusCode).toBe(422)
    expect(accept.json().error).toBe('ai_answer_incomplete')
    const save = await b.app.inject({ method: 'PATCH', url: '/documents/DOC-1/sections/s3', payload: { contentHtml: '<p>Visit 1 is at</p>', aiDrafted: true, aiModel: 'claude-test', aiCallRecordId: 'rec-2' } })
    expect(save.statusCode).toBe(422)
    expect(save.json().error).toBe('ai_answer_incomplete')
    expect(b.audit.mock.calls.map(c => c[0]).find(e => e.action === 'ai_suggestion_requested')!.details).toMatchObject({ cutOff: true, aiCalls: 2, outputLimit: 8192 })
  })

  it('an old message that stops part-way is refused too', async () => {
    const b = await build([])
    b.messages.push({ id: 'old', actorId: 'u1', documentId: 'DOC-1', sectionId: 's3', role: 'assistant', kind: 'suggest', content: '<p>Text.</p><table><tr><td>1</td></tr>', aiCallRecordId: null })
    expect((await b.accept('old')).statusCode).toBe(422)
  })
})

describe('checks on the answer', () => {
  it('a dropped citation is asked for again, once', async () => {
    const b = await build([{ responseText: '<<<REPLACE 1>>><p>Visit 1 is at Day 0.</p><<<END>>>' }, GOOD])
    const res = (await b.edit()).json()
    expect(b.chat).toHaveBeenCalledTimes(2)
    expect(res.recordId).toBe('rec-2')
  })

  it('…but the first answer stays when the second one is cut off', async () => {
    const b = await build([{ responseText: '<<<REPLACE 1>>><p>Visit 1 is at Day 0.</p><<<END>>>' }, { responseText: '<<<REPLACE 1>>><p>Vis', stoppedAtLimit: true }])
    expect((await b.edit()).json()).toMatchObject({ cutOff: false, recordId: 'rec-1' })
  })

  it('a citation of a file the AI was given is not an invented one', async () => {
    const b = await build([{ responseText: '<<<REPLACE 2>>><p>Visit 2 is at Day 14; blood is drawn [2].</p><<<END>>>' }])
    expect((await b.edit({ attachedSourceIds: ['lab'] })).statusCode).toBe(200)
    expect(b.chat).toHaveBeenCalledTimes(1)
  })

  it('a highlighted passage is checked on its own, with its own limit', async () => {
    const b = await build([{ responseText: 'Visit 2 is at Day 21.' }])
    const res = (await b.edit({ customPrompt: 'Change Day 14 to Day 21', selectionText: 'Visit 2 is at Day 14.' })).json()
    expect(b.chat).toHaveBeenCalledTimes(1)
    expect(b.sent().maxOutputTokens).toBe(2000)
    expect(res).toMatchObject({ scope: 'selection', mode: 'selection', cutOff: false })
    expect((await b.accept('m2')).json()).toMatchObject({ mode: 'selection', html: 'Visit 2 is at Day 21.' })
  })

  it('two answers that cannot be used: a plain message, nothing in the chat', async () => {
    const b = await build([{ responseText: '<<<REPLACE 42>>><p>x</p><<<END>>>' }, { responseText: '' }])
    const res = await b.edit()
    expect(b.sent(1).prompt).toContain('return the COMPLETE revised section')
    expect(res.statusCode).toBe(502)
    expect(res.json().error).toBe('ai_answer_unusable')
    expect(b.messages).toEqual([])
  })
})

describe('source files', () => {
  it('nothing attached: the cited file', async () => {
    const b = await build([GOOD])
    const res = (await b.edit()).json()
    expect(b.sent().prompt).toContain('--- [1] Operations plan ---\nThe Visit 1 window is Day -14 to Day -1.')
    expect(b.sent().prompt).not.toContain('Lab manual')
    expect(res.sources).toMatchObject([{ uploadId: 'plan', how: 'text' }])
  })

  it('a file attached: only that one', async () => {
    const b = await build([GOOD])
    await b.edit({ attachedSourceIds: ['lab'], scope: 'source' })
    expect(b.sent().prompt).toContain('--- [2] Lab manual ---')
    expect(b.sent().prompt).not.toContain('Operations plan')
  })

  it('…and the cited one as well when the author asks for it', async () => {
    const b = await build([GOOD])
    const res = (await b.edit({ attachedSourceIds: ['lab'], includeCitedSources: true })).json()
    expect(res.sources.map((s: { uploadId: string }) => s.uploadId).sort()).toEqual(['lab', 'plan'])
  })

  it('no file and no citation: the AI is told to leave a TBD', async () => {
    const b = await build([{ responseText: '<p>Text [TBD: window].</p>' }], '<p>Text.</p>')
    await b.edit()
    expect(b.sent().prompt).toMatch(/no source document is attached/)
  })
})

describe('very long text', () => {
  it('a long section comes back in changed blocks; a long passage is refused before any AI call', async () => {
    const long = `${HTML}<p>${'word '.repeat(11_000)}</p>`
    const b = await build([GOOD], long)
    expect((await b.edit()).json()).toMatchObject({ mode: 'blocks', cutOff: false })
    expect(b.sent().prompt).toContain('too long to return in full')
    const refused = await b.edit({ selectionText: 'word '.repeat(11_000) })
    expect(refused.statusCode).toBe(422)
    expect(refused.json().error).toBe('section_too_long')
    expect(b.chat).toHaveBeenCalledTimes(1)
  })
})
