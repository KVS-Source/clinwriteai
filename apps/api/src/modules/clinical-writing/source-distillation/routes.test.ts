// Route tests for /source-distillations. Uses an in-memory Prisma double of
// the ExampleDistillation + DocumentUpload tables — same pattern as the
// signature-chain tests. Feature flag is flipped via process.env per test
// because the routes read it live.

import Fastify, { type FastifyInstance } from 'fastify'
import { beforeEach, describe, expect, it } from 'vitest'
import { sourceDistillationRoutes } from './routes.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- in-memory Prisma double
type Row = Record<string, any>

function fakePrisma() {
  const distillations: Row[] = []
  const uploads: Row[] = []
  const audits: Row[] = []
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && 'in' in v) return (v.in as unknown[]).includes(row[k])
    if (v && typeof v === 'object' && !Array.isArray(v) && 'not' in v) return (row[k] ?? null) !== v.not
    return (row[k] ?? null) === v
  })
  const prisma: Row = {
    sourceDistillation: {
      findFirst: async ({ where }: Row) => distillations.find(r => matches(r, where)) ?? null,
      findUnique: async ({ where }: Row) => distillations.find(r => r.id === where.id) ?? null,
      findMany: async ({ where, orderBy, take, skip }: Row = {}) => {
        let rows = distillations.filter(r => matches(r, where))
        if (orderBy) {
          const sorters = Array.isArray(orderBy) ? orderBy : [orderBy]
          for (const s of sorters.reverse()) {
            const [[field, dir]] = Object.entries(s)
            rows = [...rows].sort((a, b) => (a[field] > b[field] ? 1 : -1) * (dir === 'desc' ? -1 : 1))
          }
        }
        if (skip) rows = rows.slice(skip)
        if (take) rows = rows.slice(0, take)
        return rows
      },
      count: async ({ where }: Row = {}) => distillations.filter(r => matches(r, where)).length,
      update: async ({ where, data }: Row) => {
        const row = distillations.find(r => r.id === where.id)!
        Object.assign(row, data, { updatedAt: new Date() })
        return row
      },
    },
    documentUpload: {
      findFirst: async ({ where, orderBy }: Row) => {
        let rows = uploads.filter(r => matches(r, where))
        if (orderBy && 'createdAt' in orderBy) {
          rows = [...rows].sort((a, b) => (a.createdAt > b.createdAt ? 1 : -1) * (orderBy.createdAt === 'desc' ? -1 : 1))
        }
        return rows[0] ?? null
      },
      findMany: async ({ where }: Row = {}) => uploads.filter(r => matches(r, where)),
    },
  }
  // Seed a canonical awaiting_review row + the upload that produced it.
  const now = new Date()
  distillations.push({
    id: 'ed-1', sourceContentHash: 'hash-1', kind: 'example', originalFileName: 'example-protocol.pdf',
    originalPageCount: 42, status: 'awaiting_review',
    distilledJson: { sections: [{ id: 's1', number: '1', title: 'Intro' }] },
    classifierDecision: null,
    layerAResults: { schema: { ok: true, errors: [] }, strip: { totalMatches: 0, byField: {} }, tocAnchor: { ok: true, matched: 1, unmatched: [], tocMissed: 0 }, pass: true },
    layerBResults: null, layerCResults: null,
    distilledWith: 'claude-opus-4-7:v1-prompt',
    supersededById: null, supersededAt: null,
    reviewedById: null, reviewedAt: null, reviewerNote: null, rejectionReason: null,
    createdBy: 'u-pm', createdAt: now, updatedAt: now,
  })
  uploads.push({
    id: 'up-1', projectId: 'PROJ-1', title: 'Example protocol', fileName: 'example-protocol.pdf',
    contentHash: 'hash-1', sourceKind: 'example', status: 'confirmed', createdAt: now, contentType: 'application/pdf',
  })
  return { prisma, distillations, uploads, audits }
}

type Role = 'pm' | 'contributor' | 'auditor' | 'admin'

function build(role: Role = 'pm') {
  const { prisma, distillations, uploads, audits } = fakePrisma()
  const app = Fastify()
  const queueCalls: Array<{ name: string; payload: Row; jobId?: string }> = []
  app.decorate('prisma', prisma as never)
  app.decorate('audit', { append: async (entry: Row) => { audits.push(entry); return { id: '1', rowHash: 'h' } } } as never)
  app.decorate('queue', {
    enqueue: async (name: string, payload: Row, opts?: Row) => {
      const jobId = opts?.jobId ?? `${name}-${queueCalls.length + 1}`
      queueCalls.push({ name, payload, jobId })
      return { jobId }
    },
  } as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (req) => {
    (req as unknown as { user: Row }).user = { id: 'u-pm', email: 'pm@x', role, modules: ['A'], tenantId: null }
  })
  return { app, prisma, distillations, uploads, audits, queueCalls, ready: app.register(sourceDistillationRoutes) }
}

describe('/source-distillations — feature flag', () => {
  let flagBefore: string | undefined
  beforeEach(() => { flagBefore = process.env.FEATURE_SOURCE_DISTILLATION })
  afterEach(() => { if (flagBefore === undefined) delete process.env.FEATURE_SOURCE_DISTILLATION; else process.env.FEATURE_SOURCE_DISTILLATION = flagBefore })

  it('returns 503 feature_off when FEATURE_SOURCE_DISTILLATION is unset', async () => {
    delete process.env.FEATURE_SOURCE_DISTILLATION
    const t = build(); await t.ready
    const res = await t.app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(503)
    expect(res.json().error).toBe('feature_off')
  })

  it('returns 503 feature_off when FEATURE_SOURCE_DISTILLATION=false', async () => {
    process.env.FEATURE_SOURCE_DISTILLATION = 'false'
    const t = build(); await t.ready
    expect((await t.app.inject({ method: 'GET', url: '/' })).statusCode).toBe(503)
  })

  it('serves normally when FEATURE_SOURCE_DISTILLATION=1', async () => {
    process.env.FEATURE_SOURCE_DISTILLATION = '1'
    const t = build(); await t.ready
    expect((await t.app.inject({ method: 'GET', url: '/' })).statusCode).toBe(200)
  })
})

// ---- the rest run with the feature on ----
import { afterEach } from 'vitest'

describe('/source-distillations — list + single (FEATURE on)', () => {
  let flagBefore: string | undefined
  beforeEach(() => { flagBefore = process.env.FEATURE_SOURCE_DISTILLATION; process.env.FEATURE_SOURCE_DISTILLATION = '1' })
  afterEach(() => { if (flagBefore === undefined) delete process.env.FEATURE_SOURCE_DISTILLATION; else process.env.FEATURE_SOURCE_DISTILLATION = flagBefore })

  it('GET / lists rows with the feature on', async () => {
    const t = build(); await t.ready
    const res = await t.app.inject({ method: 'GET', url: '/' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ total: 1, limit: 50, offset: 0 })
    expect(res.json().rows).toHaveLength(1)
    expect(res.json().rows[0].id).toBe('ed-1')
  })

  it('GET / filters by status', async () => {
    const t = build(); await t.ready
    const ok = (await t.app.inject({ method: 'GET', url: '/?status=awaiting_review' })).json()
    expect(ok.rows).toHaveLength(1)
    const none = (await t.app.inject({ method: 'GET', url: '/?status=rejected' })).json()
    expect(none.rows).toHaveLength(0)
  })

  it('GET /:id returns 404 for unknown', async () => {
    const t = build(); await t.ready
    expect((await t.app.inject({ method: 'GET', url: '/missing' })).statusCode).toBe(404)
  })

  it('GET /:id returns the row for known', async () => {
    const t = build(); await t.ready
    const res = await t.app.inject({ method: 'GET', url: '/ed-1' })
    expect(res.statusCode).toBe(200)
    expect(res.json().id).toBe('ed-1')
    expect(res.json().status).toBe('awaiting_review')
  })
})

describe('/source-distillations — approve + reject (FEATURE on)', () => {
  let flagBefore: string | undefined
  beforeEach(() => { flagBefore = process.env.FEATURE_SOURCE_DISTILLATION; process.env.FEATURE_SOURCE_DISTILLATION = '1' })
  afterEach(() => { if (flagBefore === undefined) delete process.env.FEATURE_SOURCE_DISTILLATION; else process.env.FEATURE_SOURCE_DISTILLATION = flagBefore })

  it('approve moves awaiting_review → approved, stamps reviewer + audit', async () => {
    const t = build('pm'); await t.ready
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/approve', payload: { note: 'LGTM' } })
    expect(res.statusCode).toBe(200)
    expect(res.json().status).toBe('approved')
    expect(res.json().reviewedById).toBe('u-pm')
    expect(res.json().reviewerNote).toBe('LGTM')
    expect(t.audits[0]).toMatchObject({ action: 'source_distillation.approved', entityId: 'ed-1' })
  })

  it('approve refuses with 409 when the row is already approved', async () => {
    const t = build('pm'); await t.ready
    t.distillations[0]!.status = 'approved'
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/approve', payload: {} })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ error: 'wrong_status', currentStatus: 'approved' })
  })

  it('reject requires a reason, moves awaiting_review → rejected', async () => {
    const t = build('pm'); await t.ready
    const missing = await t.app.inject({ method: 'POST', url: '/ed-1/reject', payload: {} })
    expect(missing.statusCode).toBe(400)
    const ok = await t.app.inject({ method: 'POST', url: '/ed-1/reject', payload: { reason: 'hallucinated 2 sections' } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().status).toBe('rejected')
    expect(ok.json().rejectionReason).toBe('hallucinated 2 sections')
    expect(t.audits[0]).toMatchObject({ action: 'source_distillation.rejected' })
  })

  it('a contributor (non-pm Author surrogate) may also approve', async () => {
    const t = build('contributor'); await t.ready
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/approve', payload: {} })
    expect(res.statusCode).toBe(200)
  })

  it('an auditor cannot approve (auditor_read_only fires before feature check)', async () => {
    const t = build('auditor'); await t.ready
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/approve', payload: {} })
    expect(res.statusCode).toBe(403)
    expect(res.json().error).toBe('auditor_read_only')
  })
})

describe('/source-distillations — re-distill (FEATURE on)', () => {
  let flagBefore: string | undefined
  beforeEach(() => { flagBefore = process.env.FEATURE_SOURCE_DISTILLATION; process.env.FEATURE_SOURCE_DISTILLATION = '1' })
  afterEach(() => { if (flagBefore === undefined) delete process.env.FEATURE_SOURCE_DISTILLATION; else process.env.FEATURE_SOURCE_DISTILLATION = flagBefore })

  it('supersede the existing row + enqueue distill_source for the owning upload', async () => {
    const t = build('pm'); await t.ready
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/re-distill', payload: {} })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toMatchObject({ uploadId: 'up-1', supersededId: 'ed-1' })
    expect(t.distillations[0]!.status).toBe('superseded')
    expect(t.queueCalls[0]).toMatchObject({ name: 'clinical.distill_source', payload: { uploadId: 'up-1' } })
    expect(t.audits[0]).toMatchObject({ action: 'source_distillation.re_distill_enqueued' })
  })

  it('409 no_source_upload when no example upload carries this hash anymore', async () => {
    const t = build('pm'); await t.ready
    t.uploads.length = 0
    const res = await t.app.inject({ method: 'POST', url: '/ed-1/re-distill', payload: {} })
    expect(res.statusCode).toBe(409)
    expect(res.json().error).toBe('no_source_upload')
  })
})

describe('/source-distillations — preflight (FEATURE on)', () => {
  let flagBefore: string | undefined
  beforeEach(() => { flagBefore = process.env.FEATURE_SOURCE_DISTILLATION; process.env.FEATURE_SOURCE_DISTILLATION = '1' })
  afterEach(() => { if (flagBefore === undefined) delete process.env.FEATURE_SOURCE_DISTILLATION; else process.env.FEATURE_SOURCE_DISTILLATION = flagBefore })

  it('held includes the awaiting_review distillation; okToDraft=false', async () => {
    const t = build(); await t.ready
    const res = await t.app.inject({ method: 'GET', url: '/preflight?projectId=PROJ-1' })
    expect(res.statusCode).toBe(200)
    expect(res.json().okToDraft).toBe(false)
    expect(res.json().held).toHaveLength(1)
    expect(res.json().held[0]).toMatchObject({
      status: 'awaiting_review', uploads: [{ id: 'up-1', projectId: 'PROJ-1' }],
    })
  })

  it('held omits approved distillations; okToDraft=true', async () => {
    const t = build(); await t.ready
    t.distillations[0]!.status = 'approved'
    const res = await t.app.inject({ method: 'GET', url: '/preflight?projectId=PROJ-1' })
    expect(res.json().okToDraft).toBe(true)
    expect(res.json().held).toEqual([])
  })

  it('held includes example uploads with no distillation at all (status=not_distilled)', async () => {
    const t = build(); await t.ready
    t.distillations.length = 0                                                  // no distillation anywhere
    const res = await t.app.inject({ method: 'GET', url: '/preflight?projectId=PROJ-1' })
    expect(res.json().okToDraft).toBe(false)
    expect(res.json().held[0]).toMatchObject({ status: 'not_distilled', originalFileName: 'example-protocol.pdf' })
  })

  it('400 when projectId query is missing', async () => {
    const t = build(); await t.ready
    const res = await t.app.inject({ method: 'GET', url: '/preflight' })
    expect(res.statusCode).toBe(400)
  })
})
