// Service-layer unit tests. Uses an in-memory Prisma double of the
// ExampleDistillation model — same pattern as the signature-chain tests.

import { beforeEach, describe, expect, it } from 'vitest'
import {
  completeDistillation,
  createDistillingRecord,
  findActiveByHash,
  findApprovedByHash,
  LIVE_STATUSES,
  markApproved,
  markRejected,
  supersedeActive,
  type DbClient,
} from '../../../../../worker/src/jobs/source-distillation/service.js'
import type { LayerAResults, DistilledRecord } from '../../../../../worker/src/jobs/source-distillation/validators.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- in-memory Prisma double
type Row = Record<string, any>

function fakePrisma() {
  const rows: Row[] = []
  const matchesWhere = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k])
    if (v && typeof v === 'object' && 'not' in v) return (row[k] ?? null) !== v.not
    return (row[k] ?? null) === v
  })
  const prisma: Row = {
    exampleDistillation: {
      findFirst: async ({ where }: Row) => rows.find(r => matchesWhere(r, where)) ?? null,
      create: async ({ data }: Row) => {
        const row: Row = { id: `ed-${rows.length + 1}`, createdAt: new Date(), updatedAt: new Date(), ...data }
        rows.push(row)
        return row
      },
      update: async ({ where, data }: Row) => {
        const row = rows.find(r => r.id === where.id)!
        Object.assign(row, data, { updatedAt: new Date() })
        return row
      },
      updateMany: async ({ where, data }: Row) => {
        const hits = rows.filter(r => matchesWhere(r, where))
        hits.forEach(r => Object.assign(r, data, { updatedAt: new Date() }))
        return { count: hits.length }
      },
    },
  }
  return { prisma: prisma as DbClient, rows }
}

const sampleDistilled: DistilledRecord = {
  sections: [{ id: 's1', number: '1', title: 'Intro', style: 'Formal voice.' }],
}
const sampleLayerA: LayerAResults = {
  schema:    { ok: true, errors: [] },
  strip:     { totalMatches: 0, byField: {} },
  tocAnchor: { ok: true, matched: 1, unmatched: [], tocMissed: 0 },
  pass:      true,
}

describe('LIVE_STATUSES', () => {
  it('names the three states where a row is "in play"', () => {
    expect(LIVE_STATUSES).toEqual(['distilling', 'awaiting_review', 'approved'])
  })
})

describe('createDistillingRecord', () => {
  it('opens a row in status "distilling" with the given fields', async () => {
    const { prisma, rows } = fakePrisma()
    const row = await createDistillingRecord(prisma, {
      sourceContentHash: 'abc',
      originalFileName:  'ich-m11-example.pdf',
      originalPageCount: 42,
      createdBy:         'user-sa',
    })
    expect(row).toMatchObject({
      sourceContentHash: 'abc',
      originalFileName:  'ich-m11-example.pdf',
      originalPageCount: 42,
      status:            'distilling',
      createdBy:         'user-sa',
    })
    expect(rows).toHaveLength(1)
  })

  it('leaves classifierDecision null unless the caller passes one', async () => {
    const { prisma } = fakePrisma()
    const row = await createDistillingRecord(prisma, {
      sourceContentHash: 'abc', originalFileName: 'x.pdf', createdBy: 'u',
    })
    expect(row.classifierDecision).toBeUndefined()
  })
})

describe('findActiveByHash / findApprovedByHash', () => {
  it('finds any live row for a hash', async () => {
    const { prisma, rows } = fakePrisma()
    await createDistillingRecord(prisma, { sourceContentHash: 'h1', originalFileName: 'a.pdf', createdBy: 'u' })
    expect(await findActiveByHash(prisma, 'h1')).not.toBeNull()
    expect(await findActiveByHash(prisma, 'missing')).toBeNull()
    // Rejected rows are NOT live; they shouldn't come back from findActiveByHash
    rows[0]!.status = 'rejected'
    expect(await findActiveByHash(prisma, 'h1')).toBeNull()
  })

  it('findApprovedByHash is stricter — only status=approved', async () => {
    const { prisma, rows } = fakePrisma()
    await createDistillingRecord(prisma, { sourceContentHash: 'h1', originalFileName: 'a.pdf', createdBy: 'u' })
    expect(await findApprovedByHash(prisma, 'h1')).toBeNull()            // 'distilling' → no
    rows[0]!.status = 'awaiting_review'
    expect(await findApprovedByHash(prisma, 'h1')).toBeNull()            // 'awaiting_review' → no
    rows[0]!.status = 'approved'
    expect(await findApprovedByHash(prisma, 'h1')).not.toBeNull()        // 'approved' → yes
  })
})

describe('completeDistillation', () => {
  it('moves distilling → approved when nextStatus=approved, writing all four fields', async () => {
    const { prisma, rows } = fakePrisma()
    const row = await createDistillingRecord(prisma, { sourceContentHash: 'h1', originalFileName: 'a.pdf', createdBy: 'u' })
    await completeDistillation(prisma, {
      id:            row.id,
      distilledJson: sampleDistilled,
      layerA:        sampleLayerA,
      layerB:        { ok: true, supported: 10, unsupported: [] },
      distilledWith: 'claude-opus-4-7:promptHash-123',
      nextStatus:    'approved',
    })
    const after = rows[0]!
    expect(after.status).toBe('approved')
    expect(after.distilledJson).toEqual(sampleDistilled)
    expect(after.layerAResults).toEqual(sampleLayerA)
    expect(after.layerBResults).toEqual({ ok: true, supported: 10, unsupported: [] })
    expect(after.distilledWith).toBe('claude-opus-4-7:promptHash-123')
  })

  it('moves distilling → awaiting_review when nextStatus=awaiting_review', async () => {
    const { prisma, rows } = fakePrisma()
    const row = await createDistillingRecord(prisma, { sourceContentHash: 'h1', originalFileName: 'a.pdf', createdBy: 'u' })
    await completeDistillation(prisma, {
      id: row.id, distilledJson: sampleDistilled, layerA: sampleLayerA,
      distilledWith: 'claude-opus-4-7:promptHash-123', nextStatus: 'awaiting_review',
    })
    expect(rows[0]!.status).toBe('awaiting_review')
  })
})

describe('markApproved / markRejected', () => {
  it('markApproved stamps reviewedById + reviewedAt and flips status to approved', async () => {
    const { prisma, rows } = fakePrisma()
    const row = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a', createdBy: 'u' })
    rows[0]!.status = 'awaiting_review'
    await markApproved(prisma, { id: row.id, reviewedById: 'reviewer-1', reviewerNote: 'LGTM' })
    expect(rows[0]!.status).toBe('approved')
    expect(rows[0]!.reviewedById).toBe('reviewer-1')
    expect(rows[0]!.reviewerNote).toBe('LGTM')
    expect(rows[0]!.reviewedAt).toBeInstanceOf(Date)
  })

  it('markRejected is terminal — caller must re-upload the source to recover', async () => {
    const { prisma, rows } = fakePrisma()
    const row = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a', createdBy: 'u' })
    rows[0]!.status = 'awaiting_review'
    await markRejected(prisma, { id: row.id, reason: 'hallucinated 2 sections', reviewedById: 'reviewer-1' })
    expect(rows[0]!.status).toBe('rejected')
    expect(rows[0]!.rejectionReason).toBe('hallucinated 2 sections')
    expect(rows[0]!.reviewedById).toBe('reviewer-1')
  })
})

describe('supersedeActive', () => {
  it('flips every live row for the hash (other than the new one) to superseded + supersededById pointer', async () => {
    const { prisma, rows } = fakePrisma()
    const oldRow = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a', createdBy: 'u' })
    rows[0]!.status = 'approved'
    const newRow = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a-v2', createdBy: 'u' })
    const count = await supersedeActive(prisma, { sourceContentHash: 'h', supersededById: newRow.id })
    expect(count).toBe(1)
    expect(rows.find(r => r.id === oldRow.id)!.status).toBe('superseded')
    expect(rows.find(r => r.id === oldRow.id)!.supersededById).toBe(newRow.id)
    expect(rows.find(r => r.id === newRow.id)!.status).toBe('distilling')   // the new one is untouched
  })

  it('does not touch rejected or already-superseded rows', async () => {
    const { prisma, rows } = fakePrisma()
    const rejected  = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a', createdBy: 'u' })
    rows[0]!.status = 'rejected'
    const newRow = await createDistillingRecord(prisma, { sourceContentHash: 'h', originalFileName: 'a-v2', createdBy: 'u' })
    const count = await supersedeActive(prisma, { sourceContentHash: 'h', supersededById: newRow.id })
    expect(count).toBe(0)
    expect(rows.find(r => r.id === rejected.id)!.status).toBe('rejected')
  })
})
