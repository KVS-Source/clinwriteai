// GET /documents/:id/compliance-summary — the output document's Compliance
// Summary appendix (FR-A-030, FR-A-001d; AC-A-029, AC-A-013): frameworks with
// their registry details, the rules applied under each, and every waived
// Framework Mandatory item with actor, time and reason.

import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { checklistRoutes } from './routes.js'

const DOC = 'DOC-1'

const item = (over: Record<string, unknown>) => ({
  id: 'i', instanceId: 'inst', templateItemId: null, text: 'Item', framework: 'ICH E3', frameworkMandatory: true,
  status: 'complete', isUserAdded: false, completedBy: null, completedAt: null, waivedBy: null, waivedAt: null,
  waiverReason: null, sortOrder: 0, itemNumber: null, groupLabel: null, ...over,
})

async function build(items: Array<Record<string, unknown>> | null, opts: { type?: string; ichWaivers?: Array<Record<string, unknown>>; policyIch?: string[]; registry?: Array<Record<string, unknown>> } = {}) {
  const findInstance = vi.fn(async () => (items ? { templateVersion: 3, items } : null))
  const app = Fastify()
  app.decorate('prisma', {
    // u1 is the document's assignee, so may read its Final Document (who may read is
    // covered by documents/final-document-read.test.ts; this file tests the content).
    document: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (where.id === DOC ? { id: DOC, type: opts.type ?? 'dsur', projectId: 'p-1', assigneeId: 'u1' } : null)) },
    ichSectionWaiver: { findMany: vi.fn(async () => opts.ichWaivers ?? []) },
    checklistInstance: { findUnique: findInstance, create: vi.fn() },
    user: { findMany: vi.fn(async () => [{ id: 'u-waiver', name: 'Dr Priya Nair' }]) },
    regulatoryFramework: { findMany: vi.fn(async () => opts.registry ?? [
      { name: 'ICH E3', version: '1995', jurisdiction: 'ICH', description: null, sourceUrl: 'https://ich.org/e3' },
    ]) },
    documentTypePolicy: {
      findUnique: vi.fn(async () => null),
      findFirst:  vi.fn(async () => (opts.policyIch ? { ichFrameworkNames: opts.policyIch, ichFramework: null } : null)),
    },
  } as never)
  app.decorate('audit', { append: vi.fn() } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    const user: AuthenticatedUser = { id: 'u1', email: 'u@x.io', role: 'clinical-writer', modules: ['A'], tenantId: null }
    ;(req as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(checklistRoutes, { prefix: '/documents' })
  await app.ready()
  return { app, findInstance }
}

describe('GET /documents/:id/compliance-summary', () => {
  it('lists frameworks with registry details and the rules applied under each', async () => {
    const { app } = await build([
      item({ text: 'Synopsis present', framework: 'ICH E3', status: 'complete' }),
      item({ text: 'Signatures captured', framework: '21 CFR Part 11', status: 'pending' }),
    ])
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.checklistTemplateVersion).toBe(3)
    expect(body.frameworks.map((f: { name: string }) => f.name)).toEqual(['ICH E3', '21 CFR Part 11'])
    expect(body.frameworks[0]).toMatchObject({ version: '1995', jurisdiction: 'ICH', sourceUrl: 'https://ich.org/e3', inRegistry: true })
    expect(body.frameworks[1]).toMatchObject({ inRegistry: false, rules: [{ text: 'Signatures captured', mandatory: true, status: 'pending' }] })
  })

  it('discloses every waived Framework Mandatory item with actor, time and reason (AC-A-013)', async () => {
    const { app } = await build([
      item({ text: '§16.4 patient listings', status: 'waived', waivedBy: 'u-waiver', waivedAt: new Date('2026-10-20T10:00:00Z'), waiverReason: 'Not a US submission' }),
      item({ text: 'Optional plain-language summary', frameworkMandatory: false, status: 'waived', waivedBy: 'u-waiver', waiverReason: 'n/a' }),
    ])
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.waivedMandatory).toEqual([{
      text: '§16.4 patient listings', framework: 'ICH E3', waivedBy: 'Dr Priya Nair',
      waivedAt: '2026-10-20T10:00:00.000Z', reason: 'Not a US submission',
    }])
  })

  it('also discloses ICH E3 section waivers on a full CSR, after the checklist ones', async () => {
    const { app } = await build(
      [item({ text: 'Synopsis present', status: 'complete' })],
      { type: 'csr_full', ichWaivers: [{ sectionCode: '§16.4', waivedBy: 'u-waiver', waivedAt: new Date('2026-10-21T09:30:00Z'), reason: 'No US submission planned' }] },
    )
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.waivedMandatory).toEqual([{
      text: '§16.4 Appendix — Individual Patient Data Listings (US)', framework: 'ICH E3', waivedBy: 'Dr Priya Nair',
      waivedAt: '2026-10-21T09:30:00.000Z', reason: 'No US submission planned',
    }])
  })

  it('does not read ICH E3 waivers for a non-CSR document', async () => {
    const { app } = await build([], { type: 'dsur', ichWaivers: [{ sectionCode: '§16.4', waivedBy: 'u-waiver', waivedAt: new Date(), reason: 'x' }] })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.waivedMandatory).toEqual([])
  })

  it('returns an empty summary, without creating a checklist, when the document has none', async () => {
    const { app } = await build(null)
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ frameworks: [], waivedMandatory: [], checklistTemplateVersion: null })
  })

  it('404s for an unknown document', async () => {
    const { app } = await build([])
    expect((await app.inject({ method: 'GET', url: '/documents/NOPE/compliance-summary' })).statusCode).toBe(404)
  })

  it('matches a checklist label to the registry entry with a revision suffix, never an annex, and shows that name', async () => {
    const { app } = await build([item({ text: 'Protocol synopsis complete', framework: 'ICH E6', status: 'pending' })], {
      registry: [
        { name: 'ICH E6(R3) Good Clinical Practice (GCP) Annex 2', version: 'Step 5', jurisdiction: 'ICH', description: null, sourceUrl: 'https://ich.org/e6-annex2' },
        { name: 'ICH E6(R3)', version: 'Step 5', jurisdiction: 'ICH', description: null, sourceUrl: 'https://ich.org/e6r3' },
      ],
    })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.frameworks).toHaveLength(1)
    expect(body.frameworks[0]).toMatchObject({ name: 'ICH E6(R3)', version: 'Step 5', sourceUrl: 'https://ich.org/e6r3', inRegistry: true })
  })

  it('puts an SME check’s number before its text and gives each rule its group (2026-12-09)', async () => {
    const { app } = await build([
      item({ text: 'Create the protocol authoring project in ClinWrite.', framework: 'ICH E3', status: 'complete', itemNumber: '1.1', groupLabel: '1. Project initiation and configuration' }),
      item({ text: 'Synopsis present', framework: 'ICH E3', status: 'pending', itemNumber: null, groupLabel: null }),
    ])
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.frameworks[0].rules).toEqual([
      { text: '1.1 Create the protocol authoring project in ClinWrite.', mandatory: true, status: 'complete', group: '1. Project initiation and configuration' },
      { text: 'Synopsis present', mandatory: true, status: 'pending', group: null },
    ])
  })

  it("adds the ICH guidelines picked on the document type's policy, without repeating a checklist framework", async () => {
    const { app } = await build([item({ text: 'Synopsis present', framework: 'ICH E3', status: 'complete' })], {
      type: 'protocol',
      policyIch: ['ICH M11 EWG', 'ICH E3'],
      registry: [
        { name: 'ICH E3', version: '1995', jurisdiction: 'ICH', description: null, sourceUrl: 'https://ich.org/e3' },
        { name: 'ICH M11 EWG', version: 'Step 5', jurisdiction: 'ICH', description: null, sourceUrl: 'https://ich.org/m11' },
      ],
    })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/compliance-summary` })).json()
    expect(body.frameworks.map((f: { name: string }) => f.name)).toEqual(['ICH E3', 'ICH M11 EWG'])
    expect(body.frameworks[1]).toMatchObject({ version: 'Step 5', sourceUrl: 'https://ich.org/m11', inRegistry: true, rules: [] })
  })
})
