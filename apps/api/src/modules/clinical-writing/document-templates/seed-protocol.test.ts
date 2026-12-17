import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PrismaClient } from '@prisma/client'
import { loadProtocolTemplateSeed, isUntouchedLegacyProtocol, seedDocumentTemplates } from '../../../../prisma/seeds/document-templates.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(here, '../../../../../..')

const legacy = () => Array.from({ length: 18 }, (_, i) => ({ id: `p${i + 1}`, number: `§${i + 1}`, title: `Section ${i + 1}` }))

function fakePrisma(current: { id: string; version: number; sections: unknown; spec: unknown } | null) {
  // Pretend every non-protocol document type already has a current row. That
  // way these tests stay focused on the Protocol seed behaviour even as more
  // seeds (CSR, …) land in DOCUMENT_TEMPLATE_SEEDS — a non-protocol lookup
  // returns a stub that fails the Protocol-specific untouched-legacy check,
  // and seedDocumentTemplates classifies it as "skipped" and leaves it alone.
  const PRESEEDED_NON_PROTOCOL = { id: 'other-stub', version: 1, sections: [{ id: 's1', number: '1', title: 't', formatRules: 'x' }], spec: {} }
  const created: Array<Record<string, unknown>> = []
  const updated: Array<Record<string, unknown>> = []
  const protocolOnlyCreated: Array<Record<string, unknown>> = []
  const protocolOnlyUpdated: Array<Record<string, unknown>> = []
  const prisma = {
    documentTemplate: {
      findFirst: vi.fn(async (a: { where: { type: string } }) =>
        a.where.type === 'protocol' ? current : PRESEEDED_NON_PROTOCOL),
      create:    vi.fn((a: { data: Record<string, unknown> }) => {
        created.push(a.data)
        if (a.data.type === 'protocol') protocolOnlyCreated.push(a.data)
        return Promise.resolve(a.data)
      }),
      update:    vi.fn((a: { data: Record<string, unknown>; where: { id: string } }) => {
        updated.push(a.data)
        if (a.where.id !== PRESEEDED_NON_PROTOCOL.id) protocolOnlyUpdated.push(a.data)
        return Promise.resolve(a.data)
      }),
    },
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
  }
  // Expose both the full counts (across all seeds) and protocol-only slices so
  // tests can assert on the protocol-specific behaviour without worrying about
  // the stubs returned for other types.
  return {
    prisma: prisma as unknown as PrismaClient,
    created: protocolOnlyCreated,
    updated: protocolOnlyUpdated,
  }
}

describe('the Protocol template the seed ships', () => {
  const seed = loadProtocolTemplateSeed()

  it('is the full ICH M11 template: 67 sections with rules and starter content', () => {
    expect(seed.type).toBe('protocol')
    expect(seed.framework).toBe('ICH M11')
    expect(seed.sections).toHaveLength(67)
    expect(seed.sections.filter(s => s.frontMatter)).toHaveLength(5)
    expect(seed.sections.every(s => typeof s.formatRules === 'string' && (s.formatRules as string).length > 40)).toBe(true)
    expect(seed.spec).toBeTruthy()
  })

  it('has the approval and signature table and the table of contents', () => {
    const approval = seed.sections.find(s => s.title === 'Document approval and version history')!
    expect(approval.defaultContentHtml).toContain('Function / signatory')
    expect(seed.sections.some(s => s.title === 'Table of Contents')).toBe(true)
  })

  it('is the same file as docs/templates/protocol-ich-m11.template.json', () => {
    const a = fs.readFileSync(path.join(REPO, 'apps/api/prisma/seeds/protocol-ich-m11.template.json'), 'utf8')
    const b = fs.readFileSync(path.join(REPO, 'docs/templates/protocol-ich-m11.template.json'), 'utf8')
    expect(a).toBe(b)
  })
})

describe('isUntouchedLegacyProtocol', () => {
  it('recognises the old 18-section outline only', () => {
    expect(isUntouchedLegacyProtocol({ sections: legacy(), spec: null })).toBe(true)
    expect(isUntouchedLegacyProtocol({ sections: legacy().slice(0, 17), spec: null })).toBe(false)
    expect(isUntouchedLegacyProtocol({ sections: legacy().map((s, i) => (i === 3 ? { ...s, id: 'x' } : s)), spec: null })).toBe(false)
    expect(isUntouchedLegacyProtocol({ sections: legacy().map(s => ({ ...s, formatRules: 'edited' })), spec: null })).toBe(false)
    expect(isUntouchedLegacyProtocol({ sections: legacy(), spec: {} })).toBe(false)
  })
})

describe('seedDocumentTemplates — Protocol', () => {
  // These tests verify the PROTOCOL seed's branch (inserted/upgraded/skipped
  // for different pre-existing rows). The `created` and `updated` arrays
  // returned by fakePrisma now only contain protocol rows; the counts in the
  // SeedReport, however, aggregate every seed in DOCUMENT_TEMPLATE_SEEDS.
  // fakePrisma pre-seeds every non-protocol type with a "current other-stub"
  // row that the loop classifies as "skipped" — one skip per non-protocol
  // seed. SKIPPED_NON_PROTOCOL below tracks that count; bump it when another
  // document type is added to the seed list.
  const SKIPPED_NON_PROTOCOL = 1   // currently: CSR
  it('creates the full template in an empty database', async () => {
    const { prisma, created } = fakePrisma(null)
    const r = await seedDocumentTemplates(prisma, 'system')
    expect(r).toMatchObject({ inserted: 1, upgraded: 0, skipped: SKIPPED_NON_PROTOCOL, errors: [] })
    expect((created[0]!.sections as unknown[]).length).toBe(67)
    expect(created[0]!.spec).toBeTruthy()
  })

  it('replaces the untouched old 18-section outline, keeping it as a retired row', async () => {
    const { prisma, created, updated } = fakePrisma({ id: 'old', version: 1, sections: legacy(), spec: null })
    const r = await seedDocumentTemplates(prisma, 'system')
    expect(r).toMatchObject({ inserted: 0, upgraded: 1, skipped: SKIPPED_NON_PROTOCOL })
    expect(updated[0]).toMatchObject({ isCurrent: false })
    expect(updated[0]!.supersededBy).toBe(created[0]!.id)
    expect(created[0]).toMatchObject({ version: 2 })
    expect((created[0]!.sections as unknown[]).length).toBe(67)
  })

  it('leaves an edited, parsed or already-full template alone', async () => {
    for (const sections of [legacy().slice(0, 10), Array.from({ length: 62 }, (_, i) => ({ id: `s${i}`, number: String(i), title: 't' })), loadProtocolTemplateSeed().sections]) {
      const { prisma, created, updated } = fakePrisma({ id: 'cur', version: 2, sections, spec: null })
      const r = await seedDocumentTemplates(prisma, 'system')
      expect(r).toMatchObject({ inserted: 0, upgraded: 0, skipped: 1 + SKIPPED_NON_PROTOCOL })
      expect(created).toHaveLength(0)
      expect(updated).toHaveLength(0)
    }
  })
})
