// Unit tests for the worker's shared Claude-call tracker.
// Source lives at apps/worker/src/jobs/claude-tracked.ts; tests here so the
// api's vitest picks them up (cross-package test pattern, matching
// ai-cost.test.ts and the Phase 1 source-distillation tests).

import { beforeEach, describe, expect, it } from 'vitest'
import {
  computeCost,
  createClaudeTracker,
  detectContextTier,
  extractUsage,
  __resetRateCardCache,
  type AnthropicMessageShape,
  type RateCardView,
} from '../../../../../worker/src/jobs/claude-tracked.js'

const sonnet: RateCardView = {
  model: 'claude-sonnet-4-6',
  inputPer1M: 3.0,
  outputPer1M: 15.0,
  cacheWritePer1M: 3.75,
  cacheReadPer1M:  0.3,
  cachedInputPer1M: 0.3,
  extendedContextMultiplier: 2.0,
}

describe('detectContextTier', () => {
  it('stays in le200k at or below 200k total input (incl. cache)', () => {
    expect(detectContextTier({ inputTokens: 0,       cacheWriteTokens: 0, cacheReadTokens: 0 })).toBe('le200k')
    expect(detectContextTier({ inputTokens: 199_999, cacheWriteTokens: 0, cacheReadTokens: 0 })).toBe('le200k')
    expect(detectContextTier({ inputTokens: 200_000, cacheWriteTokens: 0, cacheReadTokens: 0 })).toBe('le200k')
    expect(detectContextTier({ inputTokens: 100_000, cacheWriteTokens: 50_000, cacheReadTokens: 50_000 })).toBe('le200k')
  })
  it('escalates to gt200k above 200k total', () => {
    expect(detectContextTier({ inputTokens: 200_001, cacheWriteTokens: 0,       cacheReadTokens: 0 })).toBe('gt200k')
    expect(detectContextTier({ inputTokens: 100_000, cacheWriteTokens: 100_001, cacheReadTokens: 0 })).toBe('gt200k')
    expect(detectContextTier({ inputTokens: 50_000,  cacheWriteTokens: 0, cacheReadTokens: 200_000 })).toBe('gt200k')
  })
})

describe('extractUsage', () => {
  it('maps SDK usage fields → our Usage shape and computes tier', () => {
    const msg: AnthropicMessageShape = {
      usage: {
        input_tokens: 1000,
        output_tokens: 500,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 100_000,
      },
    }
    const u = extractUsage(msg)
    expect(u).toEqual({
      inputTokens: 1000,
      outputTokens: 500,
      cacheWriteTokens: 2000,
      cacheReadTokens: 100_000,
      contextTier: 'le200k',
    })
  })

  it('tolerates missing/null usage fields (zero defaults)', () => {
    expect(extractUsage({})).toEqual({
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, contextTier: 'le200k',
    })
    expect(extractUsage({ usage: { input_tokens: null, output_tokens: null, cache_creation_input_tokens: null, cache_read_input_tokens: null } })).toEqual({
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, contextTier: 'le200k',
    })
  })
})

describe('computeCost — cache split + context tier', () => {
  it('prices the standard tier: input, output, cache_write, cache_read separately', () => {
    const cost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheWriteTokens: 0, cacheReadTokens: 0, contextTier: 'le200k' },
      sonnet,
    )
    // 1M input × $3 + 1M output × $15 = $18
    expect(cost).toBeCloseTo(18.0, 2)
  })

  it('applies the extended-context multiplier only to input + output (not cache rates)', () => {
    const cost = computeCost(
      { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheWriteTokens: 0, cacheReadTokens: 0, contextTier: 'gt200k' },
      sonnet,
    )
    // Extended tier doubles input + output: 2 × (3 + 15) = $36
    expect(cost).toBeCloseTo(36.0, 2)
  })

  it('prices cache_write and cache_read at the correct separate rates (the 12x gap)', () => {
    const cost = computeCost(
      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, contextTier: 'le200k' },
      sonnet,
    )
    // Sonnet: $3.75 write + $0.30 read = $4.05
    expect(cost).toBeCloseTo(4.05, 2)
  })

  it('cache rates are NOT scaled by the extended-context multiplier', () => {
    const cost = computeCost(
      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, contextTier: 'gt200k' },
      sonnet,
    )
    // Still $4.05 — tier multiplier only affects input/output per Anthropic pricing.
    expect(cost).toBeCloseTo(4.05, 2)
  })

  it('falls back to cachedInputPer1M when cacheWritePer1M / cacheReadPer1M are null (pre-117 rate card)', () => {
    const legacyRate: RateCardView = { ...sonnet, cacheWritePer1M: null, cacheReadPer1M: null }
    const cost = computeCost(
      { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, contextTier: 'le200k' },
      legacyRate,
    )
    // Both buckets priced at cachedInputPer1M ($0.30): 1M × 0.30 × 2 = $0.60
    expect(cost).toBeCloseTo(0.60, 2)
  })

  it('representative Dec 1 bill estimate: ~11.5M input + 8.4M cache_read + 117K cache_write + 668K output, le200k tier', () => {
    const cost = computeCost(
      {
        inputTokens:      11_482_600,
        outputTokens:        668_080,
        cacheWriteTokens:    117_075,
        cacheReadTokens:   8_452_815,
        contextTier: 'le200k',
      },
      sonnet,
    )
    // 11.48 × 3 + 0.668 × 15 + 0.117 × 3.75 + 8.45 × 0.30 = 34.45 + 10.02 + 0.44 + 2.54 = ~$47.45
    expect(cost).toBeGreaterThan(47.0)
    expect(cost).toBeLessThan(48.0)
  })
})

// ---- tracker.record() integration against an in-memory Prisma double --------

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- in-memory double
type Row = Record<string, any>

function fakePrisma(rateCardSetup?: 'none' | 'with-117-cols' | 'legacy-only') {
  const aiCallRecords: Row[] = []
  const matches = (row: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => (row[k] ?? null) === v)
  const rateCardVersion: Row | null = rateCardSetup === 'none' ? null : {
    id: 'rc-v2',
    isActive: true,
    entries: [
      rateCardSetup === 'with-117-cols'
        ? { model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, cacheReadPer1M: 0.3, extendedContextMultiplier: 2 }
        : { model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3, cacheWritePer1M: null,   cacheReadPer1M: null, extendedContextMultiplier: null },
    ],
  }
  const prisma = {
    rateCardVersion: {
      findFirst: async ({ where }: Row) => (rateCardVersion && matches(rateCardVersion, where) ? rateCardVersion : null),
    },
    aiCallRecord: {
      create: async ({ data }: Row) => {
        const rec = { id: `rec-${aiCallRecords.length + 1}`, createdAt: new Date(), ...data }
        aiCallRecords.push(rec)
        return rec
      },
    },
  }
  return { prisma: prisma as unknown, aiCallRecords }
}

describe('createClaudeTracker.record()', () => {
  beforeEach(() => __resetRateCardCache())

  it('writes an AiCallRecord with the full token split + context tier + entity + computed cost', async () => {
    const { prisma, aiCallRecords } = fakePrisma('with-117-cols')
    const tracker = createClaudeTracker({
      prisma: prisma as never,
      actorId: 'u-sys', module: 'A', intent: 'draft_section',
      tenantId: null, projectId: 'PROJ-1', documentId: 'DOC-1', sectionId: 's1',
    })
    const result = await tracker.record({
      model: 'claude-sonnet-4-6',
      message: { usage: { input_tokens: 10_000, output_tokens: 5_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 100_000 } },
      latencyMs: 12_345,
      entity: { type: 'document_section', id: 's1' },
    })
    expect(aiCallRecords).toHaveLength(1)
    const row = aiCallRecords[0]!
    expect(row).toMatchObject({
      module:           'A',
      intent:           'draft_section',
      model:            'claude-sonnet-4-6',
      inputTokens:      10_000,
      outputTokens:     5_000,
      cacheWriteTokens: 0,
      cacheReadTokens:  100_000,
      cachedTokens:     100_000,          // legacy column = sum of write + read
      contextTier:      'le200k',
      entityType:       'document_section',
      entityId:         's1',
      documentId:       'DOC-1',
      sectionId:        's1',
      projectId:        'PROJ-1',
      actorId:          'u-sys',
      latencyMs:        12_345,
      rateCardVersionId: 'rc-v2',
    })
    // Cost: 10k × 3/1M + 5k × 15/1M + 100k × 0.30/1M = 0.03 + 0.075 + 0.03 = 0.135
    expect(Number(row.costUsd)).toBeCloseTo(0.135, 3)
    expect(result.costUsd).toBeCloseTo(0.135, 3)
    expect(result.contextTier).toBe('le200k')
  })

  it('per-call intent + entity override the tracker defaults', async () => {
    const { prisma, aiCallRecords } = fakePrisma('with-117-cols')
    const tracker = createClaudeTracker({
      prisma: prisma as never, actorId: 'u-sys', module: 'A', intent: 'draft_section', tenantId: null,
    })
    await tracker.record({
      model: 'claude-sonnet-4-6',
      message: { usage: { input_tokens: 1000, output_tokens: 100 } },
      latencyMs: 10,
      entity: { type: 'example_distillation', id: 'ed-1' },
      intent: 'distill_example',
    })
    expect(aiCallRecords[0]).toMatchObject({ intent: 'distill_example', entityType: 'example_distillation', entityId: 'ed-1' })
  })

  it('falls back to legacy cachedInputPer1M when new rate columns are null', async () => {
    const { prisma, aiCallRecords } = fakePrisma('legacy-only')
    const tracker = createClaudeTracker({
      prisma: prisma as never, actorId: 'u-sys', module: 'A', intent: 't', tenantId: null,
    })
    await tracker.record({
      model: 'claude-sonnet-4-6',
      message: { usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 } },
      latencyMs: 1,
      entity: { type: 'other', id: null },
    })
    // Both cache sides priced at the legacy single rate ($0.30): 1M × 0.30 × 2 = $0.60
    expect(Number(aiCallRecords[0]!.costUsd)).toBeCloseTo(0.60, 2)
  })

  it('does not throw when the DB write fails (logs + returns usage info)', async () => {
    const { prisma: baseP } = fakePrisma('with-117-cols')
    const prisma = { ...(baseP as Row), aiCallRecord: { create: async () => { throw new Error('db down') } } }
    const tracker = createClaudeTracker({
      prisma: prisma as never, actorId: 'u-sys', module: 'A', intent: 't', tenantId: null,
    })
    const result = await tracker.record({
      model: 'claude-sonnet-4-6',
      message: { usage: { input_tokens: 100, output_tokens: 50 } },
      latencyMs: 1,
      entity: { type: 'other', id: null },
    })
    expect(result.id).toBe('')                                      // write failed → empty id
    expect(result.inputTokens).toBe(100)                            // usage still reported to the caller
    expect(result.costUsd).toBeGreaterThan(0)
  })
})
