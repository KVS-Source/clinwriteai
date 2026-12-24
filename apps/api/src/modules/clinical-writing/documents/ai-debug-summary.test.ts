// GET /documents/:documentId/ai-debug — the build summary counts every worker step of the document,
// not only the last 500 the panel lists. A long document's older runs used to drop out of its section
// counts, tokens and cost (seen 2026-12-23: 672 steps, 4 of 6 runs and 69 of 108 drafted sections counted).
// Stubbed Prisma (a Proxy: any table not set up answers empty), Fastify.inject(), no DB.

import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { documentsRoutes } from './routes.js'

const DOC = 'DOC-1'

interface Step { id: number; kind: string; message: string; sectionId: string | null; details: Record<string, unknown>; elapsedMs: number | null; timestamp: Date }

/** Two runs: the first drafts s0..s299 (900 steps), the second s300..s399. Each drafted section costs 10+5 tokens. */
function steps(): Step[] {
  const out: Step[] = []
  let id = 0
  const t0 = Date.parse('2026-12-23T09:00:00Z')
  const add = (kind: string, sectionId: string | null = null, details: Record<string, unknown> = {}) =>
    out.push({ id: ++id, kind, message: kind, sectionId, details, elapsedMs: null, timestamp: new Date(t0 + id * 1000) })
  for (const [from, to] of [[0, 300], [300, 400]] as const) {
    add('job_started')
    for (let i = from; i < to; i++) {
      add('section_start', `s${i}`)
      add('section_response', `s${i}`, { model: 'claude-x', inputTokens: 10, outputTokens: 5, ...(i === 5 ? { cutOff: true, cutOffIn: '5.2 Dosing', sectionNumber: '5', sectionTitle: 'Dosing' } : {}) })
      add('section_committed', `s${i}`)
    }
    add('job_complete')
  }
  return out
}

async function build(opts: { blank?: string[]; extra?: Array<Pick<Step, 'kind' | 'sectionId' | 'details'>> } = {}) {
  const all = steps()
  for (const e of opts.extra ?? []) all.push({ id: all.length + 1, message: e.kind, elapsedMs: null, timestamp: new Date(), ...e })
  const findMany = vi.fn(async (q: { where?: Record<string, unknown>; orderBy?: { id?: 'asc' | 'desc' }; take?: number }) => {
    const rows = q.orderBy?.id === 'desc' ? [...all].reverse() : [...all]
    return q.take ? rows.slice(0, q.take) : rows
  })
  const doc = {
    id: DOC, type: 'csr-full', title: 'CSR', status: 'in_authoring', projectId: 'p1', assigneeId: 'u1', createdBy: 'u1',
    templateId: null, currentVersionId: opts.blank ? 'v1' : null, aiDraftState: 'complete', smePrompt: 'x', aiConfidenceOverall: null,
    aiLastPassAt: null, aiLastPassNumber: null, policyVersionAtCreate: null, aiPromptRecordId: null, factSheet: null,
    aiCostLimit: null, createdAt: new Date(), updatedAt: new Date(), deletedAt: null,
  }
  const table = (over: Record<string, unknown> = {}) => new Proxy(over, {
    get: (target, prop: string) => prop in target ? target[prop]
      : prop === 'findMany' || prop === 'groupBy' ? async () => []
      : prop === 'count' ? async () => 0
      : prop === 'aggregate' ? async () => ({ _sum: {} })
      : async () => null,
  })
  const prisma = new Proxy({
    document: table({ findUnique: async () => doc, findFirst: async () => doc, count: async () => 1 }),
    aiDraftStep: table({ findMany }),
    // Sections with no words: answered for the empty-section query. 'cleared' was emptied in the editor, 'figure'
    // holds only an image (content, not empty).
    sectionContent: table({ findMany: async (q: { where?: { wordCount?: unknown } }) =>
      q.where?.wordCount === 0 ? [
        ...(opts.blank ?? []).map(sectionId => ({ sectionId, contentHtml: sectionId === 'cleared' ? '<p></p>' : '' })),
        ...(opts.blank ? [{ sectionId: 'figure', contentHtml: '<p><img src="f.png"></p>' }] : []),
      ] : [] }),
    // Two 25 MB PDFs: one with a usable stored parse (the drafter reads that, the size limit doesn't apply), one without.
    documentSource: table({ findMany: async () => [
      { uploadId: 'up-parsed', linkedBy: 'u1', createdAt: new Date() },
      { uploadId: 'up-raw', linkedBy: 'u1', createdAt: new Date() },
    ] }),
    documentUpload: table({ findMany: async () => ['up-parsed', 'up-raw'].map(id => ({
      id, fileName: `${id}.pdf`, contentType: 'application/pdf', fileSizeBytes: 25 * 1024 * 1024, sourceCategory: null,
      status: 'confirmed', virusScanStatus: 'clean', title: id, blobKey: `k/${id}`, createdAt: new Date(),
      parsedContent: id === 'up-parsed' ? { schemaVersion: 2, pages: [{ pageNumber: 1, text: 'x'.repeat(2000), isScanned: false }] } : null,
    })) }),
  } as Record<string, unknown>, {
    get: (target, prop: string) => prop in target ? target[prop]
      : prop.startsWith('$') ? async () => [] : table(),
  })
  const app = Fastify()
  app.decorate('prisma', prisma as never)
  app.decorate('audit', { append: vi.fn() } as never)
  app.decorate('aiGateway', { chat: vi.fn() } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { user: AuthenticatedUser }).user = { id: 'u1', email: 'u@x.io', role: 'admin', modules: ['A'], tenantId: null }
  })
  await app.register(documentsRoutes, { prefix: '/documents' })
  await app.ready()
  return { app, total: all.length, findMany }
}

beforeEach(() => { process.env.FEATURE_MODULES_ENABLED = 'A' })

describe('GET /documents/:documentId/ai-debug build summary', () => {
  it('counts every run, section and token, while listing only the last 500 steps', async () => {
    const { app, total } = await build()
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { draftSteps: Array<{ id: string }>; buildSummary: Record<string, number> }
    expect(total).toBe(1204)
    expect(body.draftSteps).toHaveLength(500)
    expect(body.draftSteps.at(-1)!.id).toBe(String(total))          // the newest steps, oldest first
    expect(Number(body.draftSteps[0]!.id)).toBe(total - 499)
    expect(body.buildSummary.runs).toBe(2)
    expect(body.buildSummary.sectionsDrafted).toBe(400)
    expect(body.buildSummary.draftingCalls).toBe(400)
    expect(body.buildSummary.totalInputTokens).toBe(4000)
    expect(body.buildSummary.totalOutputTokens).toBe(2000)
  })

  it('reads the steps once for the summary and the AI cost box, so both total the same calls', async () => {
    const { app, findMany } = await build()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).json() as {
      buildSummary: { totalCostUsd: number }; cost: { spentUsd: number }
    }
    expect(findMany).toHaveBeenCalledTimes(1)
    expect(body.cost.spentUsd).toBeCloseTo(body.buildSummary.totalCostUsd, 6)
  })

  it('sends drafted and cut-off sections worked out over every step, not just the 500 listed', async () => {
    const { app } = await build()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).json() as {
      draftSteps: Array<{ sectionId: string | null }>
      stepFacts: { aiDraftedSectionIds: string[]; latestResponses: Array<{ sectionId: string; details: Record<string, unknown> }>; latestValidationCall: unknown }
    }
    // s0..s5 are long gone from the listed steps …
    expect(body.draftSteps.some(st => st.sectionId === 's0' || st.sectionId === 's5')).toBe(false)
    // … but are still known as AI-drafted, and s5's cut-off answer is still reported.
    expect(body.stepFacts.aiDraftedSectionIds).toHaveLength(400)
    expect(body.stepFacts.aiDraftedSectionIds).toContain('s0')
    expect(body.stepFacts.latestResponses).toHaveLength(400)
    expect(body.stepFacts.latestResponses.find(r => r.sectionId === 's5')!.details).toEqual({
      outputTokens: 5, cutOff: true, cutOffIn: '5.2 Dosing', sectionNumber: '5', sectionTitle: 'Dosing',
    })
    // Only the details the panel needs: no model or input tokens.
    expect(body.stepFacts.latestResponses.find(r => r.sectionId === 's1')!.details).toEqual({ outputTokens: 5 })
    expect(body.stepFacts.latestValidationCall).toBeNull()
  })

  it('sends no storage keys or user ids', async () => {
    const { app } = await build()
    const text = (await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).body
    expect(text).not.toContain('blobKey')
    expect(text).not.toContain('k/up-')
    expect(text).not.toContain('linkedBy')
    expect(text).not.toContain('"assigneeId"')
    expect(text).not.toContain('"createdBy"')
    expect(text).not.toContain('actorId')
  })

  it('does not report a large source read from its stored text as dropped', async () => {
    const { app } = await build()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).json() as {
      sources: { droppedByDrafter: number; items: Array<{ uploadId: string; willDrop: boolean; dropReason: string | null }> }
    }
    const byId = new Map(body.sources.items.map(i => [i.uploadId, i]))
    expect(byId.get('up-parsed')).toMatchObject({ willDrop: false, dropReason: null })
    expect(byId.get('up-raw')).toMatchObject({ willDrop: true, dropReason: 'exceeds_cap' })
    expect(body.sources.droppedByDrafter).toBe(1)
    expect(JSON.stringify(body)).not.toContain('schemaVersion')   // the parse itself is not sent
  })
})

describe('GET /documents/:documentId/ai-debug empty sections', () => {
  it('lists blank sections for "Draft the empty sections", leaving out ones empty on purpose', async () => {
    const { app } = await build({
      blank: ['h1', 'toc', 'e1', 'e2', 'was-heading', 'cleared'],
      extra: [
        { kind: 'section_skipped', sectionId: 'h1', details: { reason: 'main_heading' } },
        { kind: 'section_skipped', sectionId: 'toc', details: { reason: 'built_by_code' } },
        // A section the plan used to treat as a heading but now drafts: the later skip reason wins.
        { kind: 'section_skipped', sectionId: 'was-heading', details: { reason: 'main_heading' } },
        { kind: 'section_skipped', sectionId: 'was-heading', details: { reason: 'cost_limit' } },
      ],
    })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).json() as {
      emptySectionIds: string[]; stepFacts: { byDesignSkippedSectionIds: string[] }
    }
    expect(body.stepFacts.byDesignSkippedSectionIds.sort()).toEqual(['h1', 'toc'])
    expect(body.emptySectionIds.sort()).toEqual(['cleared', 'e1', 'e2', 'was-heading'])
  })

  it('a document with no version has no empty sections', async () => {
    const { app } = await build()
    expect(((await app.inject({ method: 'GET', url: `/documents/${DOC}/ai-debug` })).json() as { emptySectionIds: string[] }).emptySectionIds).toEqual([])
  })
})
