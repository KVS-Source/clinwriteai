// Tests for the Phase 1.4 drafter-integration helpers.
// Sources live in apps/worker/src/jobs/source-distillation/render.ts; tests
// live here so they're picked up by the API's vitest config, matching the
// existing cross-package test pattern (see ai-cost.test.ts).

import { describe, expect, it } from 'vitest'
import {
  renderDistilledAsText,
  describeSwap, swapExamplesForDistillations,
  type SwapInputSource,
} from '../../../../../worker/src/jobs/source-distillation/render.js'
import type { DistilledRecord } from '../../../../../worker/src/jobs/source-distillation/validators.js'

describe('renderDistilledAsText', () => {
  const d: DistilledRecord = {
    wholeDocStyle: ['Formal academic voice.', 'Past tense for completed steps.'],
    sections: [
      { id: 's1', number: '1', title: 'Introduction', style: 'Concise paragraphs.', mustMention: ['objective', 'rationale'], avoid: ['marketing language'] },
      { id: 's2', number: '2', title: 'Study design', tables: [{ headers: ['Assessment', 'Visit'], rowPatternHint: 'one row per assessment' }] },
    ],
  }

  it('opens with the STYLE REFERENCE ONLY banner and names the file', () => {
    const out = renderDistilledAsText(d, { fileName: 'example-protocol.pdf' })
    expect(out.split('\n')[0]).toContain('STYLE REFERENCE ONLY')
    expect(out).toContain('example-protocol.pdf')
    expect(out).toContain('MUST NOT quote or paraphrase any numeric value')
  })

  it('includes whole-doc style + per-section style, mustMention, avoid, tables', () => {
    const out = renderDistilledAsText(d, { fileName: 'x.pdf' })
    expect(out).toContain('Formal academic voice.')
    expect(out).toContain('[1] Introduction')
    expect(out).toContain('style: Concise paragraphs.')
    expect(out).toContain('must mention: objective; rationale')
    expect(out).toContain('avoid: marketing language')
    expect(out).toContain('[2] Study design')
    expect(out).toContain('table: Assessment | Visit — one row per assessment')
  })

  it('omits empty optional fields cleanly', () => {
    const out = renderDistilledAsText({ sections: [{ id: 's1', number: '1', title: 'Intro' }] }, { fileName: 'x.pdf' })
    expect(out).toContain('[1] Intro')
    expect(out).not.toContain('style:')
    expect(out).not.toContain('must mention:')
    expect(out).not.toContain('avoid:')
    expect(out).not.toContain('table:')
    expect(out).not.toContain('WHOLE-DOCUMENT STYLE')
  })

  it('renders every shard when each is under the per-shard cap (no tail-amputation regression)', () => {
    // 200 shards × ~100 chars each would overflow the former global 8 KB cap
    // and silently drop the trailing shards. Per-shard rendering must surface
    // every section — this is the direct regression guard for the GSK bug.
    const bigSections = Array.from({ length: 200 }, (_, i) => ({
      id: `s${i}`, number: String(i + 1), title: `Section ${i + 1}`, style: 'a'.repeat(100),
    }))
    const out = renderDistilledAsText({ sections: bigSections }, { fileName: 'x.pdf' })
    expect(out).toContain('[1] Section 1')
    expect(out).toContain('[200] Section 200')
    expect(out).not.toContain('[DISTILLATION truncated')
  })

  it('truncates only the oversize shard; adjacent shards remain intact', () => {
    const sections = [
      { id: 'small1', number: '1', title: 'Small 1', style: 'ok' },
      { id: 'big',    number: '2', title: 'Giant',   style: 'x'.repeat(50_000) },
      { id: 'small2', number: '3', title: 'Small 2', style: 'ok' },
    ]
    const out = renderDistilledAsText({ sections }, { fileName: 'x.pdf' })
    expect(out).toContain('[1] Small 1')
    expect(out).toContain('[2] Giant')
    expect(out).toContain('[3] Small 2')
    expect((out.match(/\[DISTILLATION truncated/g) ?? []).length).toBe(1)
  })

  it('maxChars option applies per-shard, not globally', () => {
    const sections = [
      { id: 's1', number: '1', title: 'A', style: 'a'.repeat(600) },
      { id: 's2', number: '2', title: 'B', style: 'b'.repeat(600) },
    ]
    // Per-shard cap of 500 → each 600-char shard trips the cap independently.
    const out = renderDistilledAsText({ sections }, { fileName: 'x.pdf', maxChars: 500 })
    expect(out).toContain('[1] A')
    expect(out).toContain('[2] B')
    expect((out.match(/\[DISTILLATION truncated/g) ?? []).length).toBe(2)
  })
})

describe('swapExamplesForDistillations', () => {
  const distilled: DistilledRecord = {
    sections: [{ id: 's1', number: '1', title: 'Intro', style: 'Formal.' }],
  }
  const base = (id: string, role: 'evidence' | 'example', contentHash: string | null): SwapInputSource => ({
    id, title: `${id}.pdf`, role, contentHash,
  })

  it('evidence source WITHOUT an approved distillation lands in unchangedEvidenceSourceIds (still evidence, still full-fidelity)', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [base('ev-1', 'evidence', 'h1')],
      distilledByHash: new Map(),
    })
    expect(patches).toEqual([])
    expect(provenance.swappedSourceIds).toEqual([])
    expect(provenance.evidenceSourceIds).toEqual(['ev-1'])
    expect(provenance.unchangedEvidenceSourceIds).toEqual(['ev-1'])
  })

  it('evidence source WITH an approved distillation emits a patch (Commit 3b 2026-12-10)', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [base('ev-1', 'evidence', 'h1')],
      distilledByHash: new Map([['h1', distilled]]),
    })
    expect(patches).toHaveLength(1)
    expect(patches[0]!.sourceId).toBe('ev-1')
    expect(patches[0]!.text).toContain('EVIDENCE DIGEST')
    expect(provenance.swappedSourceIds).toEqual(['ev-1'])
    expect(provenance.evidenceSourceIds).toEqual(['ev-1'])
    expect(provenance.unchangedEvidenceSourceIds ?? []).toEqual([])
  })

  it('example source WITH an approved distillation emits a patch whose text is the style reference', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [base('ex-1', 'example', 'h1')],
      distilledByHash: new Map([['h1', distilled]]),
    })
    expect(patches).toHaveLength(1)
    expect(patches[0]!.sourceId).toBe('ex-1')
    expect(patches[0]!.text).toContain('STYLE REFERENCE ONLY')
    expect(patches[0]!.text).toContain('[1] Intro')
    expect(provenance.swappedSourceIds).toEqual(['ex-1'])
    expect(provenance.distillationFiles).toEqual(['ex-1.pdf'])
    expect(provenance.unchangedExampleSourceIds).toEqual([])
  })

  it('example source WITHOUT a matching distillation emits no patch + lands in unchangedExampleSourceIds', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [base('ex-1', 'example', 'h1'), base('ex-2', 'example', 'h-missing')],
      distilledByHash: new Map([['h1', distilled]]),
    })
    expect(patches.map(p => p.sourceId)).toEqual(['ex-1'])
    expect(provenance.swappedSourceIds).toEqual(['ex-1'])
    expect(provenance.unchangedExampleSourceIds).toEqual(['ex-2'])
  })

  it('example source with NULL contentHash is treated as "no distillation available"', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [base('ex-1', 'example', null)],
      distilledByHash: new Map([['anything', distilled]]),
    })
    expect(patches).toEqual([])
    expect(provenance.unchangedExampleSourceIds).toEqual(['ex-1'])
    expect(provenance.swappedSourceIds).toEqual([])
  })

  it('mixed list — the three buckets each land in the right provenance array', () => {
    const { patches, provenance } = swapExamplesForDistillations({
      sources: [
        base('ev-1', 'evidence', 'ev-hash'),
        base('ex-ok', 'example', 'h1'),
        base('ex-no', 'example', 'h-missing'),
      ],
      distilledByHash: new Map([['h1', distilled]]),
    })
    expect(provenance.evidenceSourceIds).toEqual(['ev-1'])
    expect(provenance.swappedSourceIds).toEqual(['ex-ok'])
    expect(provenance.unchangedExampleSourceIds).toEqual(['ex-no'])
    expect(patches.map(p => p.sourceId)).toEqual(['ex-ok'])
  })
})

describe('describeSwap', () => {
  const record = { sections: [{ id: 's1', number: '1', title: 'A', summary: 'x'.repeat(9000) }] }

  it('says evidence files were summarised, kept their facts and were cut', () => {
    const swap = swapExamplesForDistillations({
      sources:         [{ id: 'e', title: 'Ev', role: 'evidence', contentHash: 'h' }, { id: 'f', title: 'Full', role: 'evidence', contentHash: 'none' }],
      distilledByHash: new Map([['h', record]]),
    })
    expect(describeSwap(swap)).toBe('1 evidence source sent to the AI as an approved summary (facts kept), not the full file. 1 source sent in full (no approved summary). 1 summary was too long and partly cut.')
  })

  it('says example files are style-only', () => {
    const swap = swapExamplesForDistillations({
      sources:         [{ id: 'x', title: 'Ex', role: 'example', contentHash: 'h' }],
      distilledByHash: new Map([['h', { sections: [] }]]),
    })
    expect(describeSwap(swap)).toBe('1 example source sent as a style-only summary (facts removed).')
  })
})
