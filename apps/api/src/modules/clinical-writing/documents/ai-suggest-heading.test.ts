// The editor's AI prompt on a main heading writes from the same material as the heading flag's Redraft: its
// sub-sections, the fact sheet and the introduction rules (heading-intro.ts headingContextBlock).

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { headingContextBlock, headingIntroPrompt, SECTION_INTRO_RULE } from './heading-intro.js'

vi.mock('../../platform/document-raci/access.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../platform/document-raci/access.js')>()),
  actorCanEditDocumentContent: vi.fn(async () => true),
}))
vi.mock('../../platform/config/ai-engine-settings.js', () => { const choose = vi.fn(async () => 'claude-test'); return { chooseModel: choose, chooseModelFor: choose } })

const { documentsRoutes } = await import('./routes.js')

const SUBS = [
  { sectionNumber: '2.2', sectionTitle: 'Investigational Product', contentHtml: '<p>Novorimab is a monoclonal antibody.</p>' },
  { sectionNumber: '2.1', sectionTitle: 'Background', contentHtml: '<p>The disease affects adults.</p>' },
]
const FACTS = [{ label: 'Sample size', value: '600', status: 'verified' }]

async function build(section: { sectionId: string; sectionNumber: string; sectionTitle: string }, responseText = '<p>See Section 2.1 and Section 7.4.</p>') {
  const chat = vi.fn(async () => ({
    responseText, model: 'claude-test', inputTokens: 1, outputTokens: 1, costUsd: 0,
    limitDecision: 'allowed', piiScrubbed: false, piiCategories: [], recordId: 'rec-1',
  }))
  const app = Fastify()
  app.decorate('prisma', {
    document: {
      findUnique: vi.fn(async () => ({
        id: 'DOC-1', projectId: 'proj-1', type: 'protocol', currentVersionId: 'v1', factSheet: { facts: FACTS, sourceIds: [] },
        currentVersion: { sections: [{ id: 'row-1', ...section, contentHtml: '' }] },
      })),
    },
    sectionContent: {
      findMany: vi.fn(async ({ where }: { where: { sectionNumber: { startsWith: string } } }) =>
        SUBS.filter(s => s.sectionNumber.startsWith(where.sectionNumber.startsWith))),
      update: vi.fn(async () => ({})),
    },
    project:     { findUnique: vi.fn(async () => ({ status: 'initiated' })) },
    sectionLock: { findUnique: vi.fn(async () => null) },
  } as never)
  app.decorate('aiGateway', { chat } as never)
  app.decorate('audit', { append: vi.fn(async () => ({ id: '1', rowHash: 'h' })) } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: 'u1', email: 'u@x.io', role: 'clinical-writer', modules: ['A'], tenantId: 't1' }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  const ask = (payload: unknown) => app.inject({ method: 'POST', url: `/documents/DOC-1/sections/${section.sectionId}/ai-suggest`, payload: payload as never })
  return { chat, ask }
}

const HEADING = { sectionId: 's-2', sectionNumber: '2', sectionTitle: 'Introduction' }
const sorted = [
  { number: '2.1', title: 'Background', html: '<p>The disease affects adults.</p>' },
  { number: '2.2', title: 'Investigational Product', html: '<p>Novorimab is a monoclonal antibody.</p>' },
]

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A' })

describe('AI prompt on a main heading', () => {
  it('sends the same sub-sections, fact sheet and introduction rules as the flag’s Redraft', async () => {
    const { chat, ask } = await build(HEADING)
    const res = await ask({ intent: 'edit', customPrompt: 'rewrite using the sub sections' })
    expect(res.statusCode).toBe(200)
    const sent = (chat.mock.calls[0]![0] as { prompt: string }).prompt
    const block = headingContextBlock({ heading: { number: '2' }, subSections: sorted, facts: FACTS })
    expect(sent).toContain(block)
    expect(sent).toContain(SECTION_INTRO_RULE)
    expect(sent).toContain('### 2.1 Background\nThe disease affects adults.')
    expect(sent).toContain('- Sample size: 600')
    // Redraft carries the very same block.
    expect(headingIntroPrompt({ docType: 'protocol', heading: { number: '2', title: 'Introduction', html: '' }, subSections: sorted, facts: FACTS })).toContain(block)
    // …and the same check on references to sections that aren't sub-sections.
    expect(res.json().responseText).toBe('<p>See Section 2.1 and [TBD: cross-reference to Section 7.4].</p>')
  })

  it('a section without sub-sections, a selection edit, or Explain: no heading material', async () => {
    const leaf = await build({ sectionId: 's-2.1', sectionNumber: '2.1', sectionTitle: 'Background' })
    await leaf.ask({ intent: 'edit', customPrompt: 'tighten' })
    expect((leaf.chat.mock.calls[0]![0] as { prompt: string }).prompt).not.toContain('SUB-SECTIONS of')

    const sel = await build(HEADING)
    await sel.ask({ intent: 'edit', customPrompt: 'shorter', selectionText: 'some words' })
    expect((sel.chat.mock.calls[0]![0] as { prompt: string }).prompt).not.toContain('SUB-SECTIONS of')

    const explain = await build(HEADING)
    await explain.ask({ intent: 'explain' })
    expect((explain.chat.mock.calls[0]![0] as { prompt: string }).prompt).not.toContain('SUB-SECTIONS of')
  })
})
