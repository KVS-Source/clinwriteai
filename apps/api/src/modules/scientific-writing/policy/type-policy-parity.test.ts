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
