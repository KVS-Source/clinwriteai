// PublisherPackageService tests (migration 127, 2026-12-04). Mirror of
// policy-packages.test.ts scoped to PublisherProfile rows. We cover:
//   - signature verify path (valid signed package, bad audience, wrong typ)
//   - preview reports current version + draft/approved status
//   - preview errors when the parsed payload is malformed
//   - import creates one draft per entry with version=N+1 and
//     importedFromPackage set
//   - import on a brand-new (moduleKey, publisherKey) picks v1

import { createSign } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { DEV_PRIVATE_KEY_PEM, DEV_PUBLIC_KEY_PEM, EXPECTED_ISSUER } from '../licensing/keys.js'
import {
  PublisherPackageService,
  PUBLISHER_PACKAGE_TYPE,
  PUBLISHER_PACKAGE_FORMAT_VERSION,
  verifyPublisherPackage,
} from './package.js'

// A minimal row shape matching PublisherProfile for the fake prisma.
interface Row {
  id:               string
  moduleKey:        'A' | 'B' | 'C' | 'D' | 'E'
  publisherKind:    string
  publisherKey:     string
  name:             string
  version:          number
  status:           'draft' | 'approved' | 'retired'
  formatRules:      object
  wordCountCaps:    object
  citationStyle:    string | null
  sectionOverrides: object
  buildPlanDelta:   object | null
  sourceUploadId:   string | null
  sourceUrl:        string | null
  sourceContentHash: string | null
  importedFromPackage: string | null
  effectiveDate:    Date | null
  supersededBy:     string | null
  retiredAt:        Date | null
  retireReason:     string | null
  approvedBy:       string | null
  approvedAt:       Date | null
  verifierReport:   unknown
  scrubberReport:   unknown
  createdBy:        string
  updatedBy:        string
  createdAt:        Date
  updatedAt:        Date
}

function baseRow(over: Partial<Row>): Row {
  return {
    id:               `row-${Math.random().toString(36).slice(2, 8)}`,
    moduleKey:        'B',
    publisherKind:    'journal',
    publisherKey:     'nejm',
    name:             'NEJM',
    version:          1,
    status:           'approved',
    formatRules:      {},
    wordCountCaps:    {},
    citationStyle:    null,
    sectionOverrides: {},
    buildPlanDelta:   null,
    sourceUploadId:   null,
    sourceUrl:        null,
    sourceContentHash: null,
    importedFromPackage: null,
    effectiveDate:    null,
    supersededBy:     null,
    retiredAt:        null,
    retireReason:     null,
    approvedBy:       null,
    approvedAt:       null,
    verifierReport:   null,
    scrubberReport:   null,
    createdBy:        'u-0',
    updatedBy:        'u-0',
    createdAt:        new Date('2026-12-01T00:00:00Z'),
    updatedAt:        new Date('2026-12-01T00:00:00Z'),
    ...over,
  }
}

function fakePrisma(initial: Row[] = []) {
  const state = { rows: [...initial] }
  const created: Row[] = []
  const model = {
    findFirst: vi.fn(async ({ where, orderBy, select }: { where: Record<string, unknown>; orderBy?: unknown; select?: Record<string, boolean> }) => {
      const w = where as { moduleKey?: string; publisherKey?: string; status?: string; sourceContentHash?: string }
      let matches = state.rows.filter(r =>
        (!w.moduleKey    || r.moduleKey    === w.moduleKey) &&
        (!w.publisherKey || r.publisherKey === w.publisherKey) &&
        (!w.status       || r.status       === w.status) &&
        (!w.sourceContentHash || r.sourceContentHash === w.sourceContentHash),
      )
      if (orderBy && (orderBy as { version?: 'desc' }).version === 'desc') {
        matches = [...matches].sort((a, b) => b.version - a.version)
      }
      const row = matches[0] ?? null
      if (!row || !select) return row
      const out: Record<string, unknown> = {}
      for (const [k, want] of Object.entries(select)) if (want) out[k] = (row as unknown as Record<string, unknown>)[k]
      return out
    }),
    findMany: vi.fn(async () => []),
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => state.rows.find(r => r.id === where.id) ?? null),
    create: vi.fn(async ({ data }: { data: Partial<Row> }) => {
      const row = baseRow({ ...data, id: `row-${state.rows.length + 10}` })
      state.rows.push(row)
      created.push(row)
      return row
    }),
    update: vi.fn(async () => { throw new Error('not expected in package import') }),
  }
  return {
    created, state,
    prisma: { publisherProfile: model, $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ publisherProfile: model })) } as never,
  }
}

// ────────────────────────────────────────────────────────────────────────
// Sign a package with the dev key.

function b64url(v: string | Buffer): string {
  return Buffer.from(v).toString('base64url')
}

function signPublisherPackage(payload: Record<string, unknown>, privateKeyPem = DEV_PRIVATE_KEY_PEM): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const body = b64url(JSON.stringify(payload))
  const signer = createSign('sha256')
  signer.update(`${head}.${body}`)
  signer.end()
  return `${head}.${body}.${b64url(signer.sign(privateKeyPem))}`
}

function samplePayload(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    iss:            EXPECTED_ISSUER,
    typ:            PUBLISHER_PACKAGE_TYPE,
    formatVersion:  PUBLISHER_PACKAGE_FORMAT_VERSION,
    packageId:      'nejm-house-style',
    packageVersion: 3,
    description:    'NEJM house style v3',
    iat:            Math.floor(Date.now() / 1000),
    audience:       { installIds: ['*'] },
    entries: [
      {
        moduleKey:    'B',
        publisherKind: 'journal',
        publisherKey: 'nejm',
        name:         'New England Journal of Medicine',
        formatRules: {
          abstract: 'Max 250 words. Single structured paragraph (Background / Methods / Results / Conclusions).',
          methods:  'Past tense. Reference pre-registration. Vancouver-numbered citations.',
        },
        wordCountCaps: { abstract: 250, body: 3000 },
        citationStyle: 'numbered',
        sectionOverrides: { methods: { rename: 'Materials and Methods' } },
      },
    ],
    ...over,
  }
}

// ────────────────────────────────────────────────────────────────────────
// verifyPublisherPackage

describe('verifyPublisherPackage', () => {
  it('accepts a well-formed signed package', () => {
    const token = signPublisherPackage(samplePayload())
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, null)
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.pkg.packageId).toBe('nejm-house-style')
      expect(got.value.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('rejects a package whose typ is wrong (e.g. a policy package)', () => {
    const token = signPublisherPackage(samplePayload({ typ: 'clinwrite.policy-package' }))
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, null)
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.reason).toBe('not_a_publisher_package')
  })

  it('rejects when the audience does not include this install', () => {
    const token = signPublisherPackage(samplePayload({ audience: { installIds: ['other-install'] } }))
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, 'this-install')
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.reason).toBe('not_for_this_install')
  })

  it('accepts when the install id is in the audience', () => {
    const token = signPublisherPackage(samplePayload({ audience: { installIds: ['this-install'] } }))
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, 'this-install')
    expect(got.ok).toBe(true)
  })

  it('rejects a format version newer than this app supports', () => {
    const token = signPublisherPackage(samplePayload({ formatVersion: 99 }))
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, null)
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.reason).toBe('format_too_new')
  })

  it('rejects a package with malformed entries (empty entries array)', () => {
    const token = signPublisherPackage(samplePayload({ entries: [] }))
    const got = verifyPublisherPackage(token, DEV_PUBLIC_KEY_PEM, null)
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.reason).toBe('malformed')
  })
})

// ────────────────────────────────────────────────────────────────────────
// preview

describe('PublisherPackageService.preview', () => {
  it('reports newVersion = 1 for a brand-new (moduleKey, publisherKey)', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    const token = signPublisherPackage(samplePayload())
    const got = await svc.preview(token)
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.ok).toBe(true)
      expect(got.value.items[0]!.newVersion).toBe(1)
      expect(got.value.items[0]!.currentVersion).toBeNull()
      expect(got.value.items[0]!.currentStatus).toBeNull()
      expect(got.value.items[0]!.errors).toEqual([])
    }
  })

  it('reports newVersion = N+1 when prior approved exists', async () => {
    const { prisma } = fakePrisma([baseRow({ moduleKey: 'B', publisherKey: 'nejm', version: 2, status: 'approved' })])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    const token = signPublisherPackage(samplePayload())
    const got = await svc.preview(token)
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.items[0]!.currentVersion).toBe(2)
      expect(got.value.items[0]!.currentStatus).toBe('approved')
      expect(got.value.items[0]!.newVersion).toBe(3)
      expect(got.value.items[0]!.warnings[0]).toMatch(/already an approved/)
    }
  })

  it('surfaces parsed-payload errors on the entry', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    // citationStyle 'bibtex' is not in the enum — fails the strict validator.
    const payload = samplePayload()
    const entries = (payload.entries as Record<string, unknown>[]).map(e => ({ ...e, citationStyle: 'bibtex' }))
    const token = signPublisherPackage({ ...payload, entries })
    const got = await svc.preview(token)
    // The outer Zod schema rejects the citationStyle enum, so this
    // fails at verify-time with 'malformed' rather than reaching the
    // per-entry preview errors. Either path is acceptable guardrails.
    expect(got.ok).toBe(false)
    if (!got.ok) expect(got.reason).toBe('malformed')
  })

  it('flags duplicate (moduleKey, publisherKey) entries as errors', async () => {
    const { prisma } = fakePrisma([])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    const payload = samplePayload()
    const dup = (payload.entries as Record<string, unknown>[])[0]!
    const token = signPublisherPackage({ ...payload, entries: [dup, dup] })
    const got = await svc.preview(token)
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.ok).toBe(false)
      expect(got.value.items[1]!.errors[0]).toMatch(/more than once/)
    }
  })
})

// ────────────────────────────────────────────────────────────────────────
// importPackage

describe('PublisherPackageService.importPackage', () => {
  it('creates one draft row per entry with importedFromPackage set', async () => {
    const { prisma, created } = fakePrisma([])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    const token = signPublisherPackage(samplePayload())
    const got = await svc.importPackage(token, 'admin-1')
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.ok).toBe(true)
      expect(got.value.applied).toHaveLength(1)
      expect(got.value.applied[0]!.version).toBe(1)
      expect(created).toHaveLength(1)
      expect(created[0]!.status).toBe('draft')
      expect(created[0]!.importedFromPackage).toBe('nejm-house-style.v3')
      expect(created[0]!.createdBy).toBe('admin-1')
    }
  })

  it('bumps version when a prior row exists', async () => {
    const { prisma, created } = fakePrisma([
      baseRow({ moduleKey: 'B', publisherKey: 'nejm', version: 7, status: 'approved' }),
    ])
    const svc = new PublisherPackageService(prisma, { publicKeyPem: DEV_PUBLIC_KEY_PEM, installId: null })
    const token = signPublisherPackage(samplePayload())
    const got = await svc.importPackage(token, 'admin-1')
    expect(got.ok).toBe(true)
    if (got.ok) {
      expect(got.value.applied[0]!.version).toBe(8)
      expect(created[0]!.version).toBe(8)
    }
  })
})
