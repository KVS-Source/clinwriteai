// PublisherProfileService lifecycle tests (migration 127, 2026-12-04).
// Covers the invariants the service enforces around every write:
//   - createDraft ALWAYS inserts a new row at version N+1 (no
//     update-in-place)
//   - createDraft defensively re-validates the parsed payload
//   - createDraft refuses rows with no source provenance
//   - approve atomically retires the previous approved row with
//     supersededBy = new.id
//   - retire refuses an already-retired row

import { describe, expect, it, vi } from 'vitest'
import {
  PublisherProfileService,
  PublisherServiceError,
  type PublisherKind,
  type PublisherModuleKey,
} from './service.js'

interface ProfileRow {
  id:              string
  moduleKey:       PublisherModuleKey
  publisherKind:   PublisherKind
  publisherKey:    string
  name:            string
  version:         number
  status:          'draft' | 'approved' | 'retired'
  formatRules:     object
  wordCountCaps:   object
  citationStyle:   string | null
  sectionOverrides: object
  buildPlanDelta:  object | null
  sourceUploadId:  string | null
  sourceUrl:       string | null
  sourceContentHash: string | null
  importedFromPackage: string | null
  effectiveDate:   Date | null
  supersededBy:    string | null
  retiredAt:       Date | null
  retireReason:    string | null
  approvedBy:      string | null
  approvedAt:      Date | null
  verifierReport:  unknown
  scrubberReport:  unknown
  createdBy:       string
  updatedBy:       string
  createdAt:       Date
  updatedAt:       Date
}

function mkRow(over: Partial<ProfileRow> = {}): ProfileRow {
  return {
    id:               `row-${Math.random().toString(36).slice(2, 8)}`,
    moduleKey:        'B',
    publisherKind:    'journal',
    publisherKey:     'nejm',
    name:             'New England Journal of Medicine',
    version:          1,
    status:           'draft',
    formatRules:      {},
    wordCountCaps:    {},
    citationStyle:    null,
    sectionOverrides: {},
    buildPlanDelta:   null,
    sourceUploadId:   'up-1',
    sourceUrl:        null,
    sourceContentHash: 'hash-1',
    importedFromPackage: null,
    effectiveDate:    null,
    supersededBy:     null,
    retiredAt:        null,
    retireReason:     null,
    approvedBy:       null,
    approvedAt:       null,
    verifierReport:   null,
    scrubberReport:   null,
    createdBy:        'u-1',
    updatedBy:        'u-1',
    createdAt:        new Date('2026-12-04T00:00:00Z'),
    updatedAt:        new Date('2026-12-04T00:00:00Z'),
    ...over,
  }
}

function fakePrisma(rows: ProfileRow[] = []) {
  const state = { rows: [...rows] }
  const creates: ProfileRow[] = []
  const updates: Array<{ where: { id: string }; data: Partial<ProfileRow> }> = []
  const model = {
    findFirst: vi.fn(async ({ where, orderBy, select }: { where: Record<string, unknown>; orderBy?: unknown; select?: Record<string, boolean> }) => {
      const w = where as { moduleKey?: string; publisherKey?: string; status?: string; sourceContentHash?: string }
      let matches = state.rows.filter(r =>
        (!w.moduleKey    || r.moduleKey === w.moduleKey) &&
        (!w.publisherKey || r.publisherKey === w.publisherKey) &&
        (!w.status       || r.status === w.status) &&
        (!w.sourceContentHash || r.sourceContentHash === w.sourceContentHash),
      )
      // Honor simple orderBy { version: 'desc' } for the version-bump + latest-approved paths.
      if (orderBy && (orderBy as { version?: 'desc' | 'asc' }).version === 'desc') {
        matches = [...matches].sort((a, b) => b.version - a.version)
      }
      const row = matches[0] ?? null
      if (!row || !select) return row
      const out: Record<string, unknown> = {}
      for (const [k, want] of Object.entries(select)) if (want) out[k] = (row as unknown as Record<string, unknown>)[k]
      return out
    }),
    findMany: vi.fn(async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: unknown }) => {
      const w = where as { moduleKey?: string; publisherKey?: string; status?: string }
      let matches = state.rows.filter(r =>
        (!w.moduleKey    || r.moduleKey === w.moduleKey) &&
        (!w.publisherKey || r.publisherKey === w.publisherKey) &&
        (!w.status       || r.status === w.status),
      )
      if (orderBy && (orderBy as { version?: 'desc' | 'asc' }).version === 'desc') {
        matches = [...matches].sort((a, b) => b.version - a.version)
      }
      return matches
    }),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
      state.rows.find(r => r.id === where.id) ?? null,
    ),
    create: vi.fn(async ({ data }: { data: Partial<ProfileRow> }) => {
      const row = mkRow({ ...data, id: `row-${state.rows.length + 10}` })
      state.rows.push(row)
      creates.push(row)
      return row
    }),
    update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<ProfileRow> }) => {
      const r = state.rows.find(x => x.id === where.id)
      if (!r) throw new Error(`not found: ${where.id}`)
      Object.assign(r, data)
      updates.push({ where, data })
      return r
    }),
  }
  return {
    state, creates, updates,
    prisma: {
      publisherProfile: model,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ publisherProfile: model }),
      ),
    } as never,
  }
}

describe('PublisherProfileService — createDraft', () => {
  it('inserts v1 for a brand-new (moduleKey, publisherKey)', async () => {
    const { prisma, creates } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    const row = await svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'journal',
      publisherKey:  'nejm',
      name:          'NEJM',
      sourceUploadId: 'up-1',
    }, 'u-1')
    expect(creates).toHaveLength(1)
    expect(row.version).toBe(1)
    expect(row.status).toBe('draft')
    expect(row.publisherKey).toBe('nejm')
  })

  it('always auto-bumps version — a second upload for the same publisher goes to v2', async () => {
    const { prisma } = fakePrisma([mkRow({ version: 1, status: 'approved' })])
    const svc = new PublisherProfileService(prisma)
    const next = await svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'journal',
      publisherKey:  'nejm',
      name:          'NEJM — 2026 house style',
      sourceUploadId: 'up-2',
    }, 'u-2')
    expect(next.version).toBe(2)
    expect(next.status).toBe('draft')
  })

  it('normalises publisherKey (lowercases + hyphens → underscores)', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    const row = await svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'journal',
      publisherKey:  'The-NEJM',       // caller sent mixed case + hyphen
      name:          'NEJM',
      sourceUploadId: 'up-1',
    }, 'u-1')
    expect(row.publisherKey).toBe('the_nejm')
  })

  it('refuses a row with no source provenance', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'journal',
      publisherKey:  'nejm',
      name:          'NEJM',
      // no sourceUploadId / sourceUrl / importedFromPackage
    }, 'u-1')).rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'no_source')
  })

  it('refuses an invalid moduleKey', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.createDraft({
      moduleKey:     'Z' as PublisherModuleKey,
      publisherKind: 'journal',
      publisherKey:  'nejm',
      name:          'NEJM',
      sourceUploadId: 'up-1',
    }, 'u-1')).rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'invalid_moduleKey')
  })

  it('refuses an unknown publisherKind', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'blog' as PublisherKind,
      publisherKey:  'nejm',
      name:          'NEJM',
      sourceUploadId: 'up-1',
    }, 'u-1')).rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'invalid_kind')
  })

  it('defensively re-validates the parsed payload', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.createDraft({
      moduleKey:     'B',
      publisherKind: 'journal',
      publisherKey:  'nejm',
      name:          'NEJM',
      sourceUploadId: 'up-1',
      formatRules:   { 'bad slug': 'rules' },   // invalid section key
    }, 'u-1')).rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'invalid_parsed_payload')
  })
})

describe('PublisherProfileService — approve (atomic)', () => {
  it('flips the previous approved row to retired + supersededBy=new.id', async () => {
    const { prisma, updates } = fakePrisma([
      mkRow({ id: 'v1', version: 1, status: 'approved' }),
      mkRow({ id: 'v2', version: 2, status: 'draft'    }),
    ])
    const svc = new PublisherProfileService(prisma)
    const { approved, previouslyApproved } = await svc.approve('v2', 'u-2')
    expect(approved.id).toBe('v2')
    expect(approved.status).toBe('approved')
    expect(previouslyApproved?.id).toBe('v1')
    expect(previouslyApproved?.status).toBe('retired')
    expect(previouslyApproved?.supersededBy).toBe('v2')
    // Both updates landed in the transaction call set.
    expect(updates.map(u => u.where.id).sort()).toEqual(['v1', 'v2'])
  })

  it('approves the first draft when no prior approved exists', async () => {
    const { prisma } = fakePrisma([mkRow({ id: 'v1', version: 1, status: 'draft' })])
    const svc = new PublisherProfileService(prisma)
    const { approved, previouslyApproved } = await svc.approve('v1', 'u-1')
    expect(approved.status).toBe('approved')
    expect(previouslyApproved).toBeNull()
  })

  it('refuses to approve a row that is not a draft', async () => {
    const { prisma } = fakePrisma([mkRow({ id: 'v1', version: 1, status: 'retired' })])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.approve('v1', 'u-1'))
      .rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'not_a_draft')
  })

  it('returns not_found for a missing id', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.approve('missing', 'u-1'))
      .rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'not_found')
  })
})

describe('PublisherProfileService — retire', () => {
  it('marks a draft retired', async () => {
    const { prisma } = fakePrisma([mkRow({ id: 'v1', version: 1, status: 'draft' })])
    const svc = new PublisherProfileService(prisma)
    const row = await svc.retire('v1', 'style guide withdrawn', 'u-1')
    expect(row.status).toBe('retired')
    expect(row.retireReason).toBe('style guide withdrawn')
  })

  it('refuses to retire an already-retired row', async () => {
    const { prisma } = fakePrisma([mkRow({ id: 'v1', version: 1, status: 'retired' })])
    const svc = new PublisherProfileService(prisma)
    await expect(() => svc.retire('v1', 'again', 'u-1'))
      .rejects.toSatisfy((e) => e instanceof PublisherServiceError && e.code === 'already_retired')
  })
})

describe('PublisherProfileService — reads', () => {
  it('listAllApproved filters by moduleKey when supplied', async () => {
    const { prisma } = fakePrisma([
      mkRow({ id: 'a', moduleKey: 'A', status: 'approved' }),
      mkRow({ id: 'b', moduleKey: 'B', status: 'approved' }),
      mkRow({ id: 'd', moduleKey: 'B', status: 'draft'    }),
    ])
    const svc = new PublisherProfileService(prisma)
    const b = await svc.listAllApproved('B')
    expect(b.map(r => r.id)).toEqual(['b'])
  })

  it('findApprovedByContentHash returns the latest approved match', async () => {
    const { prisma } = fakePrisma([
      mkRow({ id: 'v1', version: 1, status: 'retired', sourceContentHash: 'h1' }),
      mkRow({ id: 'v2', version: 2, status: 'approved', sourceContentHash: 'h1' }),
    ])
    const svc = new PublisherProfileService(prisma)
    const row = await svc.findApprovedByContentHash('B', 'h1')
    expect(row?.id).toBe('v2')
  })
})
