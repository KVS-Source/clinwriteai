import { describe, expect, it } from 'vitest'
import {
  applyVerifierDrops,
  buildClassifierPrompt,
  buildDistillationPrompt,
  buildVerifierPrompt,
  flattenDistilledToClaims,
  parseClassifierResponse,
  parseDistillationResponse,
  parseVerifierResponse,
  stripJsonFence,
} from '../../../../../worker/src/jobs/source-distillation/ai-prompts.js'
import type { DistilledRecord } from '../../../../../worker/src/jobs/source-distillation/validators.js'

describe('stripJsonFence', () => {
  it('unwraps a ```json ... ``` fence and leaves non-fenced JSON alone', () => {
    expect(stripJsonFence('```json\n{"a":1}\n```')).toBe('{"a":1}')
    expect(stripJsonFence('```\n[1,2]\n```')).toBe('[1,2]')
    expect(stripJsonFence('{"a":1}')).toBe('{"a":1}')
    expect(stripJsonFence('  no fence here  ')).toBe('no fence here')
  })
})

describe('buildClassifierPrompt', () => {
  it('includes the file name, page count, user tag, and first-pages extract', () => {
    const p = buildClassifierPrompt({
      fileName:         'ich-m11-example.pdf',
      firstPagesText:   'Study protocol template for Phase 3 oncology trials...',
      pageCount:        42,
      userDeclaredKind: 'example',
    })
    expect(p).toContain('ich-m11-example.pdf')
    expect(p).toContain('42')
    expect(p).toContain('example')                              // user's label echoed
    expect(p).toContain('Study protocol template')              // the extract
    expect(p).toContain('"kind"')                                // output contract
  })

  it('truncates very long first-pages extracts to 12k chars', () => {
    const p = buildClassifierPrompt({
      fileName: 'x.pdf', firstPagesText: 'a'.repeat(20_000), pageCount: 1, userDeclaredKind: 'evidence',
    })
    expect(p.length).toBeLessThan(14_000)
  })

  it('shows "(not declared)" when userDeclaredKind is null', () => {
    const p = buildClassifierPrompt({
      fileName: 'x.pdf', firstPagesText: '...', pageCount: null, userDeclaredKind: null,
    })
    expect(p).toContain('(not declared)')
    expect(p).toContain('(unknown)')
  })
})

describe('parseClassifierResponse', () => {
  it('parses a clean response', () => {
    const res = parseClassifierResponse(
      '{"kind":"example","confidence":"high","reasoning":"generic template"}',
      'example',
    )
    expect(res).toEqual({
      ok: { kind: 'example', confidence: 'high', reasoning: 'generic template', disagreesWithUser: false },
    })
  })

  it('flags disagreement when AI kind != user kind (and kind != unknown)', () => {
    const res = parseClassifierResponse(
      '{"kind":"evidence","confidence":"medium","reasoning":"study-specific IDs"}',
      'example',
    )
    expect(res).toMatchObject({ ok: { kind: 'evidence', disagreesWithUser: true } })
  })

  it('does not flag disagreement when AI kind is "unknown"', () => {
    const res = parseClassifierResponse(
      '{"kind":"unknown","confidence":"low","reasoning":"cant tell"}',
      'example',
    )
    expect(res).toMatchObject({ ok: { kind: 'unknown', disagreesWithUser: false } })
  })

  it('strips a ```json fence Claude sometimes adds', () => {
    const res = parseClassifierResponse(
      '```json\n{"kind":"evidence","confidence":"high","reasoning":"study data"}\n```',
      null,
    )
    expect(res).toMatchObject({ ok: { kind: 'evidence' } })
  })

  it('fails when kind is outside the allowed set', () => {
    const res = parseClassifierResponse('{"kind":"maybe","confidence":"high","reasoning":"x"}', null)
    expect('fail' in res).toBe(true)
  })

  it('fails on malformed JSON', () => {
    const res = parseClassifierResponse('not json', null)
    expect('fail' in res).toBe(true)
  })
})

describe('buildDistillationPrompt', () => {
  it('includes the file name, lists the TOC, and names every CRITICAL rule', () => {
    const p = buildDistillationPrompt({
      fileName: 'example-protocol.pdf',
      tocEntries: [
        { number: '1',   title: 'Introduction' },
        { number: '2.1', title: 'Objectives' },
      ],
      sampleText: 'This is the protocol text sample.',
    })
    expect(p).toContain('example-protocol.pdf')
    expect(p).toContain('Introduction')
    expect(p).toContain('Objectives')
    expect(p).toContain('STRIP all facts')
    expect(p).toContain('wholeDocStyle')                        // output contract
  })

  it('tolerates an empty TOC', () => {
    const p = buildDistillationPrompt({ fileName: 'x.pdf', tocEntries: [], sampleText: '...' })
    expect(p).toContain('(no TOC extracted')
  })
})

describe('parseDistillationResponse', () => {
  it('passes a well-shaped JSON object through unchanged', () => {
    const raw = '{"sections":[{"id":"s1","number":"1","title":"Intro"}]}'
    const res = parseDistillationResponse(raw)
    expect(res).toEqual({ ok: { sections: [{ id: 's1', number: '1', title: 'Intro' }] } })
  })

  it('strips a fenced response', () => {
    const res = parseDistillationResponse('```json\n{"sections":[]}\n```')
    expect(res).toEqual({ ok: { sections: [] } })
  })

  it('fails when the response is an array (not an object)', () => {
    expect('fail' in parseDistillationResponse('[1,2]')).toBe(true)
  })
})

describe('flattenDistilledToClaims', () => {
  it('produces one claim per text field in the record, with stable paths', () => {
    const d: DistilledRecord = {
      wholeDocStyle: ['Formal.', 'Past tense.'],
      sections: [{
        id: 's1', number: '1', title: 'Intro',
        style: 'Concise paragraphs.',
        mustMention: ['objective', 'rationale'],
        avoid: ['marketing language'],
      }],
    }
    const claims = flattenDistilledToClaims(d)
    expect(claims).toEqual([
      { path: 'wholeDocStyle[0]',             text: 'Formal.' },
      { path: 'wholeDocStyle[1]',             text: 'Past tense.' },
      { path: 'sections.s1.style',            text: 'Concise paragraphs.' },
      { path: 'sections.s1.mustMention[0]',   text: 'objective' },
      { path: 'sections.s1.mustMention[1]',   text: 'rationale' },
      { path: 'sections.s1.avoid[0]',         text: 'marketing language' },
    ])
  })

  it('omits paths for absent optional fields', () => {
    const claims = flattenDistilledToClaims({ sections: [{ id: 's1', number: '1', title: 'T' }] })
    expect(claims).toEqual([])
  })
})

describe('buildVerifierPrompt + parseVerifierResponse', () => {
  const distilled: DistilledRecord = {
    sections: [{
      id: 's1', number: '1', title: 'Intro',
      style: 'Formal.',
      mustMention: ['objective', 'patient safety'],
    }],
  }

  it('enumerates claims 1..N so the verifier response can be ordered', () => {
    const p = buildVerifierPrompt({ distilled, sourceText: 'The protocol...' })
    expect(p).toMatch(/1\.\s+\[sections\.s1\.style\]\s+Formal\./)
    expect(p).toMatch(/2\.\s+\[sections\.s1\.mustMention\[0\]\]\s+objective/)
    expect(p).toMatch(/3\.\s+\[sections\.s1\.mustMention\[1\]\]\s+patient safety/)
  })

  it('splits supported vs unsupported and computes supportRatio', () => {
    const claims = flattenDistilledToClaims(distilled)
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 2, supported: false, reason: 'not in source' },
      { n: 3, supported: true },
    ])
    const res = parseVerifierResponse(raw, claims)
    expect(res).toMatchObject({ ok: { totalClaims: 3, supportedCount: 2 } })
    if ('ok' in res) {
      expect(res.ok.unsupportedClaims).toHaveLength(1)
      expect(res.ok.unsupportedClaims[0]!.path).toBe('sections.s1.mustMention[0]')
      expect(res.ok.supportRatio).toBeCloseTo(2 / 3, 3)
    }
  })

  it('ignores response entries outside the claim range', () => {
    const claims = flattenDistilledToClaims(distilled)
    const raw = JSON.stringify([{ n: 99, supported: false }])
    const res = parseVerifierResponse(raw, claims)
    expect(res).toMatchObject({ ok: { totalClaims: 3, supportedCount: 0, unsupportedClaims: [] } })
  })

  it('applyVerifierDrops removes exactly the unsupported paths', () => {
    const claims = flattenDistilledToClaims(distilled)
    const raw = JSON.stringify([
      { n: 1, supported: true },
      { n: 2, supported: false, reason: 'not in source' },
      { n: 3, supported: true },
    ])
    const report = (parseVerifierResponse(raw, claims) as { ok: { unsupportedClaims: unknown[]; supportedCount: number; totalClaims: number; supportRatio: number } }).ok
    const cleaned = applyVerifierDrops(distilled, report as never)
    expect(cleaned.sections[0]!.mustMention).toEqual(['patient safety'])
    expect(cleaned.sections[0]!.style).toBe('Formal.')
  })
})
