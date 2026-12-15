// TBD auto-fill helpers — prompt builder + response parser.
//
// The route itself is end-to-end tested elsewhere; this file pins the
// parse rules so an accidental schema change in the prompt (e.g. we
// rename "unresolvable" to "reason") lands here as a red test instead
// of garbled output in production.

import { describe, expect, it, vi } from 'vitest'
import {
  alreadyAsked,
  buildAutofillPrompt,
  checkAnswers,
  factSheetSource,
  LIMITS,
  loadAutofillSources,
  parseAutofillResponse,
  planAutofill,
  sourceKeyOf,
  type TbdAutofillItem,
} from './ai-tbd-autofill.js'

const ITEMS: TbdAutofillItem[] = [
  { tbd: 'protocol number',  marker: '[TBD: protocol number]' },
  { tbd: 'primary endpoint', marker: '[TBD: primary endpoint]' },
  { tbd: 'target enrolment', marker: '[TBD: target enrolment]' },
]

describe('buildAutofillPrompt', () => {
  it('includes every TBD and every source title', () => {
    const prompt = buildAutofillPrompt(ITEMS, [
      { id: 'u1', title: 'Protocol v2',   text: 'The protocol number is XYZ-123.', reason: null },
      { id: 'u2', title: 'Investigator Brochure', text: '...', reason: null },
    ])
    expect(prompt).toContain('protocol number')
    expect(prompt).toContain('primary endpoint')
    expect(prompt).toContain('target enrolment')
    expect(prompt).toContain('Protocol v2')
    expect(prompt).toContain('Investigator Brochure')
    expect(prompt).toContain('STRICT JSON')
  })

  it('signals when no sources are attached', () => {
    const prompt = buildAutofillPrompt(ITEMS, [])
    expect(prompt).toContain('NO SOURCE DOCUMENTS ARE ATTACHED')
  })

  it('reports per-source text-unavailable reasons inline', () => {
    const prompt = buildAutofillPrompt(ITEMS, [
      { id: 'u1', title: 'Scanned PDF', text: '', reason: 'no extractable text' },
    ])
    expect(prompt).toContain('[text unavailable: no extractable text]')
  })
})

describe('parseAutofillResponse', () => {
  it('splits filled vs unresolvable', () => {
    const raw = JSON.stringify({
      items: [
        { tbd: 'protocol number',  value: 'XYZ-123' },
        { tbd: 'primary endpoint', unresolvable: 'not stated in any source — requires clinical team decision' },
      ],
    })
    const r = parseAutofillResponse(raw, ITEMS)
    expect(r.filled).toEqual([
      { tbd: 'protocol number', marker: '[TBD: protocol number]', value: 'XYZ-123' },
    ])
    expect(r.unresolvable.map(u => u.tbd)).toEqual(['primary endpoint'])
    expect(r.missed.map(m => m.tbd)).toEqual(['target enrolment'])
  })

  it('reports all items as missed when response is not JSON', () => {
    const r = parseAutofillResponse('here you go: XYZ-123 is the protocol', ITEMS)
    expect(r.filled).toEqual([])
    expect(r.unresolvable).toEqual([])
    expect(r.missed.map(m => m.tbd)).toEqual(['protocol number', 'primary endpoint', 'target enrolment'])
  })

  it("strips Claude's occasional ```json fences before parsing", () => {
    const raw = '```json\n{"items":[{"tbd":"protocol number","value":"ABC-9"}]}\n```'
    const r = parseAutofillResponse(raw, ITEMS)
    expect(r.filled[0]?.value).toBe('ABC-9')
  })

  it('matches TBD text case-insensitively', () => {
    const raw = JSON.stringify({
      items: [{ tbd: 'PROTOCOL NUMBER', value: 'XYZ-123' }],
    })
    const r = parseAutofillResponse(raw, ITEMS)
    expect(r.filled[0]?.marker).toBe('[TBD: protocol number]')
  })

  it('ignores unknown TBDs the model invented', () => {
    const raw = JSON.stringify({
      items: [
        { tbd: 'protocol number', value: 'XYZ-123' },
        { tbd: 'drug half-life',  value: '12 hours' },  // not in ITEMS
      ],
    })
    const r = parseAutofillResponse(raw, ITEMS)
    expect(r.filled.map(f => f.tbd)).toEqual(['protocol number'])
  })

  it('caps overly long values to 500 chars', () => {
    const longVal = 'x'.repeat(1_000)
    const raw = JSON.stringify({ items: [{ tbd: 'protocol number', value: longVal }] })
    const r = parseAutofillResponse(raw, ITEMS)
    expect(r.filled[0]?.value?.length).toBe(500)
  })
})

describe('loadAutofillSources', () => {
  const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  const parsed = (text: string, schemaVersion = 2) => ({ schemaVersion, parseError: null, pages: [{ text }] })
  const load = async (uploads: Array<Record<string, unknown>>, roles: Record<string, string> = {}) => {
    const blob = { get: vi.fn(async () => ({ body: Buffer.from('text from the file') })) }
    const prisma = {
      documentSource: { findMany: async () => uploads.map(u => ({ uploadId: u.id, role: roles[u.id as string] ?? 'evidence' })) },
      documentUpload: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => uploads.filter(u => where.id.in.includes(u.id as string)) },
    }
    return { sources: await loadAutofillSources(prisma as never, blob, 'd'), blob }
  }

  it('reads Word, PDF and text sources in full, whatever type the browser gave', async () => {
    const long = 'x'.repeat(30_000)
    const { sources, blob } = await load([
      { id: 'w', fileName: 'a.docx', contentType: DOCX, parsedContent: parsed(`word ${long}`) },
      { id: 'g', fileName: 'b.DOCX', contentType: 'application/octet-stream', parsedContent: parsed('general type') },
      { id: 'p', fileName: 'c.pdf', contentType: 'application/pdf', parsedContent: parsed('pdf', 1) },
      { id: 'q', fileName: 'e.pdf', contentType: 'application/pdf', parsedContent: null, extractedText: 'plain stored text' },
      { id: 't', fileName: 'd.txt', contentType: null, parsedContent: null },
    ])
    expect(sources.map(s => s.text)).toEqual([`word ${long}`, 'general type', 'pdf', 'plain stored text', 'text from the file'])
    expect(blob.get).toHaveBeenCalledTimes(1)
  })

  it('leaves out example sources, and says why a file could not be read', async () => {
    const { sources } = await load([
      { id: 'e', fileName: 'example.pdf', contentType: 'application/pdf', parsedContent: parsed('another study') },
      { id: 'x', fileName: 'slides.pptx', contentType: 'application/vnd.ms-powerpoint', parsedContent: null },
    ], { e: 'example' })
    expect(sources.map(s => s.id)).toEqual(['x'])
    expect(sources[0]!.reason).toBeTruthy()
  })
})

describe('planAutofill', () => {
  const item = (tbd: string): TbdAutofillItem => ({ tbd, marker: `[TBD: ${tbd}]` })
  const src = (id: string, text: string) => ({ id, title: id, text, reason: null })
  const filler = Array.from({ length: 200 }, (_, i) => `Paragraph ${i} about general conduct of visits and records at the site.`).join('\n')

  it('finds the passage anywhere in a long file', () => {
    const plan = planAutofill([item('randomisation ratio')], [src('a', `${filler}\nThe randomisation ratio is 2:1.\n${filler}`)])
    expect(plan.sources[0]!.text).toContain('The randomisation ratio is 2:1.')
    expect(plan.sources[0]!.text.length).toBeLessThan(6_000)
  })

  it('never sends more than one run may use, however many sources and questions there are', () => {
    const items = Array.from({ length: 300 }, (_, i) => item(`visit record paragraph ${i}`))
    const plan = planAutofill(items, Array.from({ length: 25 }, (_, i) => src(`s${i}`, filler)))
    expect(plan.ask).toHaveLength(LIMITS.questions)
    expect(plan.remaining).toBe(280)
    expect(plan.sources.reduce((n, s) => n + s.text.length, 0)).toBeLessThanOrEqual(LIMITS.sourceChars + 25 * 200)
  })

  it('does not pay for a question no source mentions', () => {
    const plan = planAutofill([item('thermography calibration'), item('visit record')], [src('a', filler)])
    expect(plan.ask.map(i => i.tbd)).toEqual(['visit record'])
    expect(plan.unmentioned.map(i => i.tbd)).toEqual(['thermography calibration'])
  })

  it('does not ask a TBD that does not say what is needed: its answer would go into every one with that text', () => {
    const plan = planAutofill([item('date'), item('number of days, e.g., 60 days'), item('reference needed'), item('visit date')], [src('a', `${filler}\nDate: 60 days, reference number 4.`)])
    expect(plan.vague.map(i => i.tbd)).toEqual(['date', 'number of days, e.g., 60 days', 'reference needed'])
    expect(plan.ask.map(i => i.tbd)).toEqual(['visit date'])
  })

  it('a second run takes the next questions, until a source is added', () => {
    const key = sourceKeyOf([{ id: 'b' }, { id: 'a' }])
    const runs = [{ details: { sourceKey: key, unanswered: ['visit record'] } }, { details: { scanned: 3 } }, { details: null }]
    expect([...alreadyAsked(runs, sourceKeyOf([{ id: 'a' }, { id: 'b' }]))]).toEqual(['visit record'])
    expect(alreadyAsked(runs, sourceKeyOf([{ id: 'a' }, { id: 'b' }, { id: 'c' }])).size).toBe(0)
  })

  it('uses the checked study facts, never an unchecked one or a working label', () => {
    expect(factSheetSource({ facts: [
      { label: 'Sponsor', value: 'S Ltd', status: 'verified' }, { label: 'Phase', value: '[TBD]', status: 'not_stated' }, { label: 'Project name', value: 'P', status: 'verified', context: true },
    ] })[0]!.text).toBe('Sponsor: S Ltd')
    expect(factSheetSource(null)).toEqual([])
  })
})

describe('checkAnswers', () => {
  it('does not fill a number the passages do not have', () => {
    const r = parseAutofillResponse(JSON.stringify({ items: [{ n: 1, value: '1,200 participants' }, { n: 2, value: '45 mg' }] }), ITEMS)
    const c = checkAnswers(r, [{ id: 'a', title: 'a', text: 'About 1200 participants receive 50 mg.', reason: null }])
    expect(c.filled.map(f => f.tbd)).toEqual(['protocol number'])
    expect(c.unresolvable[0]).toMatchObject({ tbd: 'primary endpoint', reason: expect.stringContaining('45 is not in the sources') })
  })
})
