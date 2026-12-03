// PublicationTypePolicy structural parity with DocumentTypePolicy
// (migration 122, 2026-12-04). Confirms the service accepts + persists
// the 6 fields added for parity: guidelineKeys, buildPlan,
// buildPlanSource, referenceStyle, costEstimateEnabled, costLimitEnabled.

import { describe, expect, it, vi } from 'vitest'
import { PublicationTypePolicyService } from './type-policy-service.js'

interface CreateCall { data: Record<string, unknown> }
interface UpdateCall { where: { id: string }; data: Record<string, unknown> }

function fakePrisma(current: Record<string, unknown> | null = null) {
  const creates: CreateCall[] = []
  const updates: UpdateCall[] = []
  return {
    creates, updates,
    client: {
      publicationTypePolicy: {
        findFirst:  vi.fn(async () => current),
        findUnique: vi.fn(async () => current),
        findMany:   vi.fn(async () => current ? [current] : []),
        create:     vi.fn(async (args: CreateCall) => { creates.push(args); return { id: 'p-new', ...args.data } }),
        update:     vi.fn(async (args: UpdateCall) => { updates.push(args); return { id: args.where.id, ...args.data } }),
      },
    },
  }
}

describe('PublicationTypePolicyService — migration 122 parity fields', () => {
  it('create persists guidelineKeys + buildPlan + buildPlanSource + referenceStyle + cost flags', async () => {
    const { client, creates } = fakePrisma(null)
    const svc = new PublicationTypePolicyService(client as never)
    await svc.create({
      docType:   'manuscript_original_research',
      smePrompt: 'Author in NEJM house style.',
      guidelineKeys:       ['CONSORT', 'ICMJE_RECOMMENDATIONS'],
      buildPlan:           { sectionOrder: ['abstract', 'intro', 'methods'] },
      buildPlanSource:     { packageId: 'pkg-1', packageVersion: 1, sha256: 'abc', importedAt: '2026-12-04T00:00:00Z', importedBy: 'u-1' },
      referenceStyle:      'author_year',
      costEstimateEnabled: true,
      costLimitEnabled:    true,
    }, 'u-1')

    expect(creates).toHaveLength(1)
    expect(creates[0]!.data).toMatchObject({
      guidelineKeys:       ['CONSORT', 'ICMJE_RECOMMENDATIONS'],
      buildPlan:           { sectionOrder: ['abstract', 'intro', 'methods'] },
      buildPlanSource:     { packageId: 'pkg-1', packageVersion: 1, sha256: 'abc', importedAt: '2026-12-04T00:00:00Z', importedBy: 'u-1' },
      referenceStyle:      'author_year',
      costEstimateEnabled: true,
      costLimitEnabled:    true,
    })
  })

  it('create applies safe defaults when the parity fields are omitted', async () => {
    const { client, creates } = fakePrisma(null)
    const svc = new PublicationTypePolicyService(client as never)
    await svc.create({ docType: 'abstract', smePrompt: '…' }, 'u-1')

    expect(creates[0]!.data).toMatchObject({
      guidelineKeys:       [],
      referenceStyle:      'numbered',
      costEstimateEnabled: false,
      costLimitEnabled:    false,
    })
    // buildPlan + buildPlanSource are only passed when the caller sent them.
    expect(creates[0]!.data).not.toHaveProperty('buildPlan')
    expect(creates[0]!.data).not.toHaveProperty('buildPlanSource')
  })

  it('update applies the parity fields selectively (only sends what changed)', async () => {
    const { client, updates } = fakePrisma({
      id: 'p-1', docType: 'manuscript', version: 1, isCurrent: true, retiredAt: null,
    })
    const svc = new PublicationTypePolicyService(client as never)
    await svc.update('manuscript', {
      guidelineKeys:       ['STROBE'],
      referenceStyle:      'author_year',
      costLimitEnabled:    true,
    }, 'u-2')

    expect(updates).toHaveLength(1)
    const data = updates[0]!.data
    expect(data).toMatchObject({
      guidelineKeys:    ['STROBE'],
      referenceStyle:   'author_year',
      costLimitEnabled: true,
      updatedBy:        'u-2',
    })
    // Not touched by this update:
    expect(data).not.toHaveProperty('smePrompt')
    expect(data).not.toHaveProperty('costEstimateEnabled')
    expect(data).not.toHaveProperty('buildPlan')
  })
})

describe('PublicationTypePolicyService — version history + bump (migration 122)', () => {
  it('bumpVersion inserts a new row, carries parity fields forward, retires the old one atomically', async () => {
    // Fake a $transaction-aware client: both `create` + `update` land in the
    // same creates/updates arrays the test reads back.
    const current = {
      id: 'p-1', docType: 'manuscript_original_research', version: 1, isCurrent: true,
      retiredAt: null,
      smePrompt: 'old prompt',
      bestPracticeDigest: { principles: [] },
      sectionRules: {},
      templateId: null, checklistTemplateId: null, guidelineKey: null,
      guidelineKeys:       ['CONSORT'],
      requirements:        { requireSources: true, requireTemplate: true, requirePurpose: true },
      buildPlan:           null,
      buildPlanSource:     null,
      referenceStyle:      'numbered',
      costEstimateEnabled: true,
      costLimitEnabled:    false,
    }
    const creates: CreateCall[] = []
    const updates: UpdateCall[] = []
    const model = {
      findFirst: vi.fn(async () => current),
      create:    vi.fn(async (args: CreateCall) => { creates.push(args); return { id: 'p-2', ...args.data } }),
      update:    vi.fn(async (args: UpdateCall) => { updates.push(args); return { id: args.where.id, ...args.data } }),
    }
    const client = {
      publicationTypePolicy: model,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ publicationTypePolicy: model })),
    }
    const svc = new PublicationTypePolicyService(client as never)
    await svc.bumpVersion('manuscript_original_research', {
      smePrompt:    'new prompt',
      changeReason: 'Add ICMJE clause',
      // Caller overrides one parity field; the rest carry from `current`.
      guidelineKeys: ['CONSORT', 'ICMJE_RECOMMENDATIONS'],
    }, 'u-9')

    expect(creates).toHaveLength(1)
    expect(creates[0]!.data).toMatchObject({
      docType:   'manuscript_original_research',
      version:   2,
      isCurrent: true,
      smePrompt: 'new prompt',
      // Overridden by the caller.
      guidelineKeys:       ['CONSORT', 'ICMJE_RECOMMENDATIONS'],
      // Carried forward from the current row.
      referenceStyle:      'numbered',
      costEstimateEnabled: true,
      costLimitEnabled:    false,
      createdBy:           'u-9',
      updatedBy:           'u-9',
    })
    expect(updates).toHaveLength(1)
    expect(updates[0]!.where).toEqual({ id: 'p-1' })
    expect(updates[0]!.data).toMatchObject({ isCurrent: false, supersededBy: 'p-2' })
  })

  it('bumpVersion carries buildPlan + buildPlanSource forward unchanged', async () => {
    const current = {
      id: 'p-1', docType: 'manuscript', version: 3, isCurrent: true, retiredAt: null,
      smePrompt: 'x', bestPracticeDigest: { principles: [] }, sectionRules: {},
      templateId: null, checklistTemplateId: null, guidelineKey: null,
      guidelineKeys: [],
      requirements:  { requireSources: true, requireTemplate: true, requirePurpose: true },
      buildPlan:       { sectionOrder: ['a', 'b'] },
      buildPlanSource: { packageId: 'pkg-1', packageVersion: 2 },
      referenceStyle:  'author_year',
      costEstimateEnabled: false, costLimitEnabled: false,
    }
    const creates: CreateCall[] = []
    const model = {
      findFirst: vi.fn(async () => current),
      create:    vi.fn(async (args: CreateCall) => { creates.push(args); return { id: 'p-new', ...args.data } }),
      update:    vi.fn(async () => current),
    }
    const client = {
      publicationTypePolicy: model,
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ publicationTypePolicy: model })),
    }
    const svc = new PublicationTypePolicyService(client as never)
    await svc.bumpVersion('manuscript', { smePrompt: 'y', changeReason: 'tweak' }, 'u-1')
    expect(creates[0]!.data).toMatchObject({
      version:         4,
      buildPlan:       { sectionOrder: ['a', 'b'] },
      buildPlanSource: { packageId: 'pkg-1', packageVersion: 2 },
      referenceStyle:  'author_year',
    })
  })

  it('bumpVersion throws when no current policy exists for the docType', async () => {
    const { client } = fakePrisma(null)
    const svc = new PublicationTypePolicyService(client as never)
    await expect(
      svc.bumpVersion('manuscript', { smePrompt: 'x', changeReason: 'first' }, 'u-1'),
    ).rejects.toThrow(/No current policy/)
  })

  it('listVersions returns all versions newest-first', async () => {
    const rows = [
      { id: 'p-2', docType: 'abstract', version: 2 },
      { id: 'p-1', docType: 'abstract', version: 1 },
    ]
    const client = {
      publicationTypePolicy: {
        findMany: vi.fn(async () => rows),
      },
    }
    const svc = new PublicationTypePolicyService(client as never)
    const out = await svc.listVersions('abstract')
    expect(out).toEqual(rows)
    expect(client.publicationTypePolicy.findMany).toHaveBeenCalledWith({
      where:   { docType: 'abstract' },
      orderBy: { version: 'desc' },
    })
  })

  it('getByVersion queries by the (docType, version) composite key', async () => {
    const row = { id: 'p-1', docType: 'abstract', version: 1 }
    const client = {
      publicationTypePolicy: {
        findUnique: vi.fn(async () => row),
      },
    }
    const svc = new PublicationTypePolicyService(client as never)
    const out = await svc.getByVersion('abstract', 1)
    expect(out).toEqual(row)
    expect(client.publicationTypePolicy.findUnique).toHaveBeenCalledWith({
      where: { docType_version: { docType: 'abstract', version: 1 } },
    })
  })
})
