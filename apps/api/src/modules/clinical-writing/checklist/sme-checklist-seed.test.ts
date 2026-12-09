// The SME's Protocol authoring checklist (prisma/seeds/protocol-sme-checklist.ts) and the seed that loads it
// as the next platform version of the Protocol checklist (seedProtocolSmeChecklist, 2026-12-09).

import { describe, expect, it, vi } from 'vitest'
import { seedProtocolSmeChecklist } from '../../../../prisma/seeds/checklist-baseline.js'
import { PROTOCOL_SME_CHECKLIST, PROTOCOL_SME_CHECKLIST_REASON } from '../../../../prisma/seeds/protocol-sme-checklist.js'

describe('PROTOCOL_SME_CHECKLIST', () => {
  it('holds the SME document as written: 17 groups, 147 numbered checks', () => {
    expect(PROTOCOL_SME_CHECKLIST).toHaveLength(147)
    expect(new Set(PROTOCOL_SME_CHECKLIST.map(i => i.group)).size).toBe(17)
    expect(new Set(PROTOCOL_SME_CHECKLIST.map(i => i.number)).size).toBe(147)
    // Every check sits in the group its number says.
    for (const i of PROTOCOL_SME_CHECKLIST) expect(i.group.startsWith(`${i.number.split('.')[0]}. `)).toBe(true)
    expect(PROTOCOL_SME_CHECKLIST[0]).toMatchObject({ group: '1. Project initiation and configuration', number: '1.1', text: 'Create the protocol authoring project in ClinWrite.' })
  })

  it('groups 1-16 are mandatory; group 17 (review, approval and finalization) is recommended', () => {
    const g17 = PROTOCOL_SME_CHECKLIST.filter(i => i.group.startsWith('17. '))
    expect(g17).toHaveLength(10)
    expect(g17.every(i => !i.mandatory)).toBe(true)
    expect(PROTOCOL_SME_CHECKLIST.filter(i => i.mandatory)).toHaveLength(137)
  })

  it('checks that name an ICH guideline carry its registry name; the rest one SME label', () => {
    const fw = Object.fromEntries(PROTOCOL_SME_CHECKLIST.map(i => [i.number, i.framework]))
    expect(fw).toMatchObject({ '16.1': 'ICH M11 EWG', '16.2': 'ICH E6(R3)', '16.3': 'ICH E8(R1)', '16.4': 'ICH E9(R1)', '12.8': 'ICH E9(R1)' })
    const others = PROTOCOL_SME_CHECKLIST.filter(i => !['16.1', '16.2', '16.3', '16.4', '12.8'].includes(i.number))
    expect(new Set(others.map(i => i.framework))).toEqual(new Set(['SME Authoring Checklist']))
  })
})

function fakePrisma(opts: { loaded?: boolean; maxVersion?: number | null } = {}) {
  const createTemplate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'tpl-new', ...data }))
  const createItems = vi.fn(async () => ({ count: 147 }))
  const clearCurrent = vi.fn(async () => ({ count: 1 }))
  const tx = {
    checklistTemplate: {
      aggregate:  vi.fn(async () => ({ _max: { version: opts.maxVersion ?? null } })),
      updateMany: clearCurrent,
      create:     createTemplate,
    },
    checklistTemplateItem: { createMany: createItems },
  }
  const prisma = {
    checklistTemplate: { findFirst: vi.fn(async () => (opts.loaded ? { id: 'tpl-sme' } : null)) },
    $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  return { prisma, createTemplate, createItems, clearCurrent }
}

describe('seedProtocolSmeChecklist', () => {
  it('loads the checklist as the next platform version, current and locked, with every check in authoring for R', async () => {
    const { prisma, createTemplate, createItems, clearCurrent } = fakePrisma({ maxVersion: 2 })
    const report = await seedProtocolSmeChecklist(prisma as never, { actorId: 'u-admin' })

    expect(report).toEqual({ createdVersion: 3, itemsCreated: 147 })
    expect(clearCurrent).toHaveBeenCalledWith({ where: { deliverableType: 'protocol', projectId: null, isCurrent: true }, data: { isCurrent: false } })
    expect(createTemplate.mock.calls[0]![0].data).toMatchObject({
      deliverableType: 'protocol', projectId: null, version: 3, isCurrent: true, templateStatus: 'locked',
      changeReason: PROTOCOL_SME_CHECKLIST_REASON, approvedBy: 'u-admin', createdBy: 'u-admin',
    })
    const rows = (createItems.mock.calls[0] as unknown as [{ data: Array<Record<string, unknown>> }])[0].data
    expect(rows).toHaveLength(147)
    expect(rows.every(r => r.stage === 'authoring' && r.ownerRaci === 'R' && r.templateId === 'tpl-new')).toBe(true)
    expect(rows[0]).toMatchObject({ itemNumber: '1.1', groupLabel: '1. Project initiation and configuration', frameworkMandatory: true, sortOrder: 10 })
    expect(rows[146]).toMatchObject({ itemNumber: '17.10', frameworkMandatory: false, sortOrder: 1470 })
  })

  it('runs once: when the SME checklist is already loaded, a later deploy changes nothing', async () => {
    const { prisma, createTemplate, createItems, clearCurrent } = fakePrisma({ loaded: true, maxVersion: 4 })
    expect(await seedProtocolSmeChecklist(prisma as never, { actorId: 'u-admin' })).toEqual({ createdVersion: null, itemsCreated: 0 })
    expect(prisma.$transaction).not.toHaveBeenCalled()
    expect(clearCurrent).not.toHaveBeenCalled()
    expect(createTemplate).not.toHaveBeenCalled()
    expect(createItems).not.toHaveBeenCalled()
  })

  it('starts at version 1 when there is no Protocol checklist yet', async () => {
    const { prisma } = fakePrisma({ maxVersion: null })
    expect((await seedProtocolSmeChecklist(prisma as never, { actorId: 'system' })).createdVersion).toBe(1)
  })
})
