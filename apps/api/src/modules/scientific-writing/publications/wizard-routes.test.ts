// New Publication wizard — backend route tests (Commit 1, 2026-12-04).
// Covers the four preflight / data routes the wizard calls before Submit:
//   GET  /projects/:projectId/publications/source-pool
//   GET  /publications/type-cards
//   POST /projects/:projectId/publications/source-check
//   POST /projects/:projectId/publications/template-check

import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser, Role } from '../../../auth/rbac.js'
import { publicationsWizardProjectRoutes, publicationsWizardRoutes } from './wizard-routes.js'

type PrismaStub = Record<string, Record<string, (...args: never[]) => unknown>>

async function build(prismaStub: PrismaStub, role: Role = 'pm'): Promise<FastifyInstance> {
  const app = Fastify()
  app.decorate('prisma', prismaStub as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    ;(req as unknown as { user: AuthenticatedUser }).user = { id: 'u1', email: 'pm@x.io', role, modules: ['B'], tenantId: 't1' }
  })
  await app.register(publicationsWizardProjectRoutes, { prefix: '/projects' })
  await app.register(publicationsWizardRoutes, { prefix: '/publications' })
  await app.ready()
  return app
}

let current: FastifyInstance | null = null
afterEach(async () => { await current?.close(); current = null })

// ---------------------------------------------------------------------------
// GET /projects/:projectId/publications/source-pool
// ---------------------------------------------------------------------------

describe('GET source-pool', () => {
  it('returns 404 when the project does not exist', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => null) },
      documentUpload:   { findMany: vi.fn() },
      librarySection:   { findMany: vi.fn() },
      exampleDistillation: { findMany: vi.fn() },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({ method: 'GET', url: '/projects/p-404/publications/source-pool' })
    expect(res.statusCode).toBe(404)
  })

  it('joins project uploads + library sections to their ExampleDistillation by hash', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ tenantId: 't1' })) },
      documentUpload: {
        findMany: vi.fn(async () => [
          { id: 'u1', title: 'CSR Alpha',   fileName: 'csr-alpha.pdf',   contentHash: 'hA', classification: {} },
          { id: 'u2', title: null,          fileName: 'protocol-v2.pdf', contentHash: 'hB', classification: {} },
        ]),
      },
      librarySection: {
        findMany: vi.fn(async () => [
          { id: 'l1', title: 'Master Alpha', contentHash: 'hA', approvedAt: new Date('2026-11-01T00:00:00Z') }, // same hash as upload u1 → deduped
          { id: 'l2', title: 'Master Gamma', contentHash: 'hC', approvedAt: new Date('2026-11-02T00:00:00Z') },
        ]),
      },
      exampleDistillation: {
        findMany: vi.fn(async () => [
          { id: 'd-A', sourceContentHash: 'hA', originalFileName: 'csr-alpha.pdf', originalPageCount: 120, status: 'approved',         reviewedAt: new Date('2026-11-10T00:00:00Z') },
          { id: 'd-B', sourceContentHash: 'hB', originalFileName: 'protocol.pdf',   originalPageCount: 40,  status: 'awaiting_review', reviewedAt: null },
          { id: 'd-C', sourceContentHash: 'hC', originalFileName: 'gamma.pdf',      originalPageCount: 25,  status: 'approved',         reviewedAt: new Date('2026-11-11T00:00:00Z') },
        ]),
      },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({ method: 'GET', url: '/projects/p1/publications/source-pool' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Array<{ distillationId: string; origin: string; title: string | null; status: string }>
    // Expect 3 entries: upload u1 (hA), library l2 (hC) — l1 deduped by hash match with u1, upload u2 (hB, pending).
    expect(body).toHaveLength(3)
    // approved should sort first
    expect(body[0]!.status).toBe('approved')
    expect(body[0]!.origin).toBe('upload')
    expect(body.find(r => r.distillationId === 'd-B')!.status).toBe('awaiting_review')
    expect(body.find(r => r.distillationId === 'd-C')!.origin).toBe('library')
  })
})

// ---------------------------------------------------------------------------
// POST /projects/:projectId/publications/source-check
// ---------------------------------------------------------------------------

describe('POST source-check', () => {
  it('returns ok=true when every distillation id is approved', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      exampleDistillation: {
        findMany: vi.fn(async () => [
          { id: 'd1', status: 'approved', originalFileName: 'a.pdf' },
          { id: 'd2', status: 'approved', originalFileName: 'b.pdf' },
        ]),
      },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/source-check',
      payload: { distillationIds: ['d1', 'd2'] },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, approved: [{ distillationId: 'd1' }, { distillationId: 'd2' }], pending: [], rejected: [], missing: [] })
  })

  it('surfaces pending, rejected, and missing as blocking', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      exampleDistillation: {
        findMany: vi.fn(async () => [
          { id: 'd-pending',  status: 'awaiting_review', originalFileName: 'p.pdf' },
          { id: 'd-rejected', status: 'rejected',        originalFileName: 'r.pdf' },
          { id: 'd-approved', status: 'approved',        originalFileName: 'a.pdf' },
        ]),
      },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/source-check',
      payload: { distillationIds: ['d-pending', 'd-rejected', 'd-approved', 'd-missing'] },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { ok: boolean; pending: unknown[]; rejected: unknown[]; missing: unknown[] }
    expect(body.ok).toBe(false)
    expect(body.pending).toHaveLength(1)
    expect(body.rejected).toHaveLength(1)
    expect(body.missing).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// POST /projects/:projectId/publications/template-check
// ---------------------------------------------------------------------------

describe('POST template-check', () => {
  it('ok=true + templateRequired=false when the policy has no template pinned', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      publicationTypePolicy: { findFirst: vi.fn(async () => ({ templateId: null })) },
      publicationTemplate:   { findUnique: vi.fn() },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/template-check',
      payload: { type: 'abstract', subtype: 'conference' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, templateRequired: false, reason: 'no_template_pinned' })
  })

  it('ok=false + reason=template_not_parsed when sections is empty', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      publicationTypePolicy: { findFirst: vi.fn(async () => ({ templateId: 't1' })) },
      publicationTemplate:   { findUnique: vi.fn(async () => ({ id: 't1', docType: 'manuscript_original_research', sections: [] })) },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/template-check',
      payload: { type: 'manuscript', subtype: 'original_research' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: false, templateRequired: true, reason: 'template_not_parsed' })
  })

  it('ok=false + sectionsMissingRules count when any section lacks formatRules', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      publicationTypePolicy: { findFirst: vi.fn(async () => ({ templateId: 't1' })) },
      publicationTemplate:   { findUnique: vi.fn(async () => ({ id: 't1', docType: 'manuscript_original_research', sections: [
        { id: 's1', formatRules: 'use active voice' },
        { id: 's2', formatRules: '' },
        { id: 's3' },
      ] })) },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/template-check',
      payload: { type: 'manuscript', subtype: 'original_research' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: false, templateRequired: true, reason: 'template_missing_format_rules', sectionsMissingRules: 2 })
  })

  it('ok=true when every section has formatRules', async () => {
    const prisma = {
      project: { findUnique: vi.fn(async () => ({ id: 'p1' })) },
      publicationTypePolicy: { findFirst: vi.fn(async () => ({ templateId: 't1' })) },
      publicationTemplate:   { findUnique: vi.fn(async () => ({ id: 't1', docType: 'manuscript_original_research', sections: [
        { id: 's1', formatRules: 'use active voice' },
        { id: 's2', formatRules: 'Vancouver citations' },
      ] })) },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({
      method: 'POST', url: '/projects/p1/publications/template-check',
      payload: { type: 'manuscript', subtype: 'original_research' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ ok: true, templateRequired: true, sectionCount: 2 })
  })
})

// ---------------------------------------------------------------------------
// GET /publications/journal-profiles
// ---------------------------------------------------------------------------

describe('GET journal-profiles', () => {
  it('returns the seeded journal profiles for the wizard datalist', async () => {
    const prisma = {
      journalProfile: {
        findMany: vi.fn(async () => [
          { id: 'jp-nejm',  name: 'New England Journal of Medicine', formatRules: 'NEJM style…', wordCountCaps: { abstract: 350, manuscript: 3500 }, submissionNotes: '≤ 3500 words.' },
          { id: 'jp-lancet', name: 'The Lancet',                      formatRules: 'Lancet style…', wordCountCaps: { abstract: 300 }, submissionNotes: null },
        ]),
      },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({ method: 'GET', url: '/publications/journal-profiles' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Array<{ id: string; name: string }>
    expect(body).toHaveLength(2)
    expect(body[0]!.name).toBe('New England Journal of Medicine')
  })
})

// ---------------------------------------------------------------------------
// GET /publications/type-cards
// ---------------------------------------------------------------------------

describe('GET type-cards', () => {
  it('returns the current PublicationTypePolicy rows shaped for the wizard', async () => {
    const prisma = {
      publicationTypePolicy: {
        findMany: vi.fn(async () => [
          { id: 'p1', docType: 'manuscript',                    version: 1, guidelineKey: 'CONSORT', guidelineKeys: ['CONSORT', 'ICMJE_RECOMMENDATIONS'], templateId: 't1', checklistTemplateId: 'c1', requirements: {}, costLimitEnabled: true,  costEstimateEnabled: true,  referenceStyle: 'numbered' },
          { id: 'p2', docType: 'abstract_conference',           version: 2, guidelineKey: null,       guidelineKeys: [],                                     templateId: null, checklistTemplateId: null, requirements: {}, costLimitEnabled: false, costEstimateEnabled: false, referenceStyle: 'author_year' },
        ]),
      },
    }
    const app = await build(prisma); current = app
    const res = await app.inject({ method: 'GET', url: '/publications/type-cards' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Array<{ docType: string; label: string; requiresSubtype: boolean; costLimitEnabled: boolean }>
    expect(body).toHaveLength(2)
    const manu = body.find(c => c.docType === 'manuscript')!
    expect(manu.requiresSubtype).toBe(true)
    expect(manu.costLimitEnabled).toBe(true)
    const abs = body.find(c => c.docType === 'abstract_conference')!
    expect(abs.requiresSubtype).toBe(false)
    expect(abs.costLimitEnabled).toBe(false)
    expect(abs.label).toMatch(/Conference/i)
  })
})
