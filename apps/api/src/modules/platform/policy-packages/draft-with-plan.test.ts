// The drafting worker with a build plan: the real handler, with the AI call replaced, drafts a Protocol in the plan's
// order, gives each section the sections it depends on, leaves headings and References alone, and drafts a document
// created before the plan in the template's order.

import { readFileSync } from 'node:fs'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAiInitialDraft } from '../../../../../worker/src/jobs/ai-initial-draft.js'
import { __resetRateCardCache } from '../../../../../worker/src/jobs/claude-tracked.js'

const PLAN = JSON.parse(readFileSync(new URL('../../../../../../policy-packages/protocol-build-plan/build-plan.json', import.meta.url), 'utf8')) as {
  stages: Array<{ sections: Array<{ number: string; title: string }> }>
  builtByCode: Array<{ number: string; title: string }>
}
// The Protocol template as it is today: front sections i–v first, then main headings 1–11 with their sub-sections,
// References (12) and Appendices (13).
const FRONT = ['i', 'ii', 'iii', 'iv', 'v']
const ALL = [
  ...Array.from({ length: 11 }, (_, i) => ({ number: String(i + 1), title: `Heading ${i + 1}` })),
  ...PLAN.stages.flatMap(s => s.sections),
  ...PLAN.builtByCode.map(({ number, title }) => ({ number, title })),
]
const TEMPLATE = [
  ...FRONT.map(n => ALL.find(s => s.number === n)!),
  ...ALL.filter(s => !FRONT.includes(s.number)).sort((a, b) => a.number.localeCompare(b.number, 'en', { numeric: true })),
].map(s => ({ ...s, id: `s${s.number}` }))

type Call = { temperature?: number; prompt: string; titles: string[]; content: string }
const state = vi.hoisted(() => ({ calls: [] as Call[], pdf: Buffer.alloc(0), factAnswer: '[]', outOfCredit: false, answer: null as string | null, steps: [] as Array<{ kind: string; message: string }> }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      create: async (body: { temperature?: number; messages: Array<{ content: Array<{ type: string; text?: string; title?: string }> }> }) => {
        const prompt = body.messages[0]!.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
        state.calls.push({ temperature: body.temperature, prompt, titles: body.messages[0]!.content.filter(c => c.type === 'document').map(c => c.title!), content: JSON.stringify(body.messages[0]!.content) })
        if (prompt.includes('Extract the key facts')) return { content: [{ type: 'text', text: state.factAnswer }], usage: { input_tokens: 100, output_tokens: 50 } }
        const n = /Draft section (\S+) /.exec(prompt)?.[1]
        if (state.outOfCredit) {
          // What the provider answers when the account has no credit left (seen on demo).
          throw Object.assign(new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'), { status: 400 })
        }
        return { content: [{ type: 'text', text: `<!-- sources-used: 1 -->${state.answer ?? `<p>Facts of ${n}</p>`}` }], usage: { input_tokens: 10, output_tokens: 5 } }
      },
    }
  },
}))
vi.mock('../../../../../worker/src/blob-reader.js', async (original) => ({
  ...(await original<object>()), createBlobReaderFromEnv: () => ({ read: async () => ({ bytes: state.pdf, contentType: 'application/pdf' }) }),
}))
vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => 'k' }))
vi.mock('../../../../../worker/src/ai-engine-settings.js', () => ({ resolveDraftModel: async () => 'claude-sonnet-4-6', projectTenantId: async () => null }))
vi.mock('../../../../../worker/src/jobs/policy-prompt.js', () => ({
  resolveForDocument: async () => null, renderPolicyPromptBlock: () => '', SECTION_GROUNDING_RULES: '',
}))
vi.mock('../../../../../worker/src/jobs/ai-draft-step.js', () => ({ createStepLogger: () => ({ emit: async (kind: string, message: string) => { state.steps.push({ kind, message }) } }) }))

/** The plan with main headings kept as headings only (plans before v4); most tests here are about the sub-sections. */
const HEADING_ONLY = { ...PLAN, headings: 'template_only' }

function run(policyVersionAtCreate: number | null, opts: { plan?: unknown; factSheet?: unknown; aiCostLimit?: unknown; existing?: Record<string, string>; data?: Record<string, unknown>; upload?: Record<string, unknown>; lastPass?: number | null } = {}) {
  const written: string[] = []
  const saved: unknown[] = []
  const updates: Array<Record<string, unknown>> = []
  const notifications: Array<Record<string, unknown>> = []
  const aiCalls: Array<Record<string, unknown>> = []
  const prisma = {
    document: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { updates.push(data); return {} }),
      findUnique: vi.fn(async () => ({ aiDraftState: 'drafting', policyVersionAtCreate, aiInstructions: null, aiPromptRecordId: null, bestPracticeRecordId: null, factSheet: opts.factSheet ?? null, aiCostLimit: opts.aiCostLimit ?? null, title: 'Moon protocol', projectId: 'p', createdBy: 'pm-1', assigneeId: 'writer-1', aiLastPassNumber: opts.lastPass ?? null, useBatchValidation: false })),
    },
    project: { findUnique: async () => null },
    documentTypePolicy: { findUnique: vi.fn(async () => ({ buildPlan: opts.plan ?? HEADING_ONLY })) },
    documentTemplate: { findFirst: async () => ({ sections: TEMPLATE }) },
    documentUpload: { findMany: async () => [{ id: 'u1', title: 'Synopsis', fileName: 'syn.pdf', sourceCategory: 'protocol', blobKey: 'k', contentType: 'application/pdf', ...opts.upload }] },
    documentSource: { findMany: async () => [] },
    sectionContent: {
      findMany: async () => TEMPLATE.map(s => ({ id: `row-${s.id}`, sectionId: s.id, contentHtml: opts.existing?.[s.number] ?? '', templateFormatRules: null, templateInstructions: null, templateGuidance: null })),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data?: { contentHtml?: unknown } }) => { written.push(where.id.replace('row-s', '')); saved.push(data?.contentHtml); return {} }),
    },
    editHistory: { create: async () => ({}) },
    rateCardVersion: { findFirst: async () => ({ id: 'rc', entries: [{ model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 }] }) },
    platformSettings: { findUnique: async () => ({ localisation: { currency: 'INR', usdRate: 84 } }) },
    aiDraftStep: { findMany: async () => [] },
    projectMember: { findMany: async () => [{ userId: 'pm-1' }, { userId: 'pm-2' }] },
    notification: { create: async ({ data }: { data: Record<string, unknown> }) => { notifications.push(data); return {} } },
    aiSectionDraftTrace: { create: async () => ({}) },
    provenanceRecord: { create: async () => ({}) },
    aiCallRecord: { create: async ({ data }: { data: Record<string, unknown> }) => { aiCalls.push(data); return {} } },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  }
  const enqueue = vi.fn()
  return {
    written,
    saved,
    updates,
    notifications,
    aiCalls,
    enqueue,
    done: handleAiInitialDraft(
      { data: { documentId: 'd', versionId: 'v', projectId: 'p', type: 'protocol', sourceUploadIds: ['u1'], assigneeId: 'u', actorId: 'u', ...opts.data } } as never,
      { prisma, log: { info() {}, warn() {}, error() {} }, enqueue } as never,
    ),
  }
}

// FIGURE is a page with a drawn shape and no text (a figure or a scan); '' is a blank page.
const FIGURE = '[figure]'
async function pdf(pages: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  for (const text of pages) {
    const page = doc.addPage()
    if (text === FIGURE) page.drawRectangle({ x: 50, y: 50, width: 200, height: 100, color: rgb(0, 0, 0) })
    else page.drawText(text, { x: 20, y: 700, size: 9, font })
  }
  return Buffer.from(await doc.save())
}
const callFor = (n: string) => state.calls.find(c => c.prompt.includes(`Draft section ${n} `))!

describe('drafting with the Protocol build plan', () => {
  beforeEach(async () => {
    state.calls.length = 0
    state.factAnswer = '[]'
    state.outOfCredit = false
    state.pdf = await pdf([''])
    __resetRateCardCache()
  })

  it('the AI account is out of credit: stops at the first section, marks the draft failed, and queues no validation', async () => {
    state.outOfCredit = true
    const { written, updates, enqueue, done } = run(2)
    await done
    expect(state.calls.filter(c => c.prompt.includes('Draft section ')).length).toBe(1)   // not one refused call per section
    expect(written).toEqual([])
    expect(updates.map(u => u.aiDraftState).filter(Boolean)).toContain('failed')
    expect(updates.map(u => u.aiDraftState)).not.toContain('validating')
    // Only the self-healing re-parse of the unparsed fixtures is queued — no validation pass, no other job.
    expect(enqueue.mock.calls.map(c => c[0]).filter(q => q !== 'clinical.extract_upload_text')).toEqual([])
  })

  it('every AI call the drafter makes is in ai_call_records (AI Usage Report): priced, and a refused one as failed', async () => {
    state.pdf = await pdf(['Protocol MP-301 is a study of Moonazumab in adults with moderate asthma.'])
    state.factAnswer = JSON.stringify([{ key: 'protocol_number', value: 'MP-301', source: 1, page: 1, quote: 'Protocol MP-301 is a study of Moonazumab' }])
    const ok = run(2)
    await ok.done
    // One row per call (the cost tracker's), not one from the tracker and another from ai-call-record.ts.
    const facts = ok.aiCalls.filter(c => c.intent === 'extract_fact_sheet')
    expect(facts).toHaveLength(1)
    expect(facts[0]).toMatchObject({ module: 'A', projectId: 'p', actorId: 'u', documentId: 'd', model: 'claude-sonnet-4-6', inputTokens: 100, outputTokens: 50, errorCode: null, rateCardVersionId: 'rc' })
    expect(Number(facts[0]!.costUsd)).toBe(0.00105)   // 100 in / 50 out on claude-sonnet-4-6 at $3 / $15 per 1M
    const sections = ok.aiCalls.filter(c => c.intent === 'draft_section')
    // One per section the AI drafted: of the 54 written, the table of contents and the list of tables are built by
    // code (no AI call, so no record).
    expect(sections).toHaveLength(52)
    expect(sections[0]).toMatchObject({ sectionId: 's3.1', inputTokens: 10, outputTokens: 5, errorCode: null })

    state.calls.length = 0
    state.outOfCredit = true
    const refused = run(2)
    await refused.done
    expect(refused.aiCalls.filter(c => c.intent === 'draft_section')).toEqual([
      expect.objectContaining({ errorCode: 'provider_err', inputTokens: 0, outputTokens: 0, costUsd: 0 }),
    ])
  })

  it('drafts in the plan’s order, gives each section what it depends on, and leaves headings and References alone', async () => {
    const { written, done } = run(2)
    await done
    expect(written.slice(0, 4)).toEqual(['3.1', '3.2', '3.3', '4.1'])
    expect(written.slice(-4)).toEqual(['1.1', '1.2', 'iii', 'iv'])                          // the table of contents, then the list of
    expect(written).toHaveLength(54)                                                         // tables, both by code after everything else
    expect(state.calls.some(c => c.prompt.includes('Draft section iv '))).toBe(false)
    for (const n of ['12', 'v']) expect(written).not.toContain(n)                            // References, abbreviations: built by code at finishing
    expect(state.calls.some(c => c.prompt.includes('Draft section iii '))).toBe(false)
    expect(written).not.toContain('4')

    const prompt = (n: string) => state.calls.find(c => c.prompt.includes(`Draft section ${n} `))!.prompt
    expect(prompt('3.1')).not.toContain('EARLIER SECTIONS')
    expect(prompt('6.4')).toContain('--- 5.4 Withdrawal and Replacement ---\n<p>Facts of 5.4</p>')
    expect(prompt('6.4')).not.toContain('--- 3.1 ')
    expect(prompt('1.1')).toContain('THIS SECTION SUMMARISES THE DOCUMENT')
    expect(prompt('1.1')).toContain('--- 10.6 Interim Analyses ---')
    expect(prompt('9.1')).toContain('Standard wording from EXAMPLE sources may be reused')
    expect(prompt('7.1')).toContain('[XREF: <section number>]')
    expect(prompt('7.1')).toContain('1.3 Schedule of Activities')
    expect(prompt('2.1')).toContain('[REF: <first author surname> <year>')
    // Never sent: the API version the SDK uses rejects sampling parameters, which failed every call on demo.
    expect(state.calls.every(c => c.temperature === undefined)).toBe(true)
  })

  it('a document created before the plan drafts every section in the template’s order, as before', async () => {
    const { written, done } = run(null)
    await done
    expect(written).toHaveLength(TEMPLATE.length)
    expect(written.slice(0, 3)).toEqual(['i', 'ii', 'v'])                                    // the table of contents and the list of tables are
    expect(written.slice(-2)).toEqual(['iii', 'iv'])                                         // not drafted by the AI: code builds them at the end
    expect(state.calls.some(c => c.prompt.includes('Draft section iii '))).toBe(false)
    expect(state.calls.some(c => c.prompt.includes('EARLIER SECTIONS'))).toBe(false)
    expect(state.calls.every(c => c.temperature === undefined)).toBe(true)
  })

  it('extracts the study fact sheet first, keeps only checked facts, stores it, and gives it to every section', async () => {
    state.pdf = await pdf(['Protocol MP-301 is a study of Moonazumab in adults with moderate asthma.'])
    state.factAnswer = JSON.stringify([
      { key: 'protocol_number', value: 'MP-301', source: 1, page: 1, quote: 'Protocol MP-301 is a study of Moonazumab' },
      { key: 'sample_size', value: '500', source: 1, page: 1, quote: 'A total of 500 participants' },
    ])
    const { updates, done } = run(2)
    await done
    expect(state.calls[0]!.prompt).toContain('Extract the key facts of THIS study')
    const stored = updates.find(u => u.factSheet)!.factSheet as { sourceIds: string[]; facts: Array<{ key: string; status: string; value: string }> }
    expect(stored.sourceIds).toEqual(['u1'])
    expect(stored.facts.find(f => f.key === 'protocol_number')).toMatchObject({ status: 'verified', value: 'MP-301' })
    expect(stored.facts.find(f => f.key === 'sample_size')).toMatchObject({ status: 'failed_check', value: '[TBD]' })
    expect(stored.facts.find(f => f.key === 'sponsor')).toMatchObject({ status: 'not_stated' })
    for (const n of ['3.1', '10.1', '1.1']) {
      expect(callFor(n).prompt).toContain('- Protocol number: MP-301 (Synopsis, p. 1)')
      expect(callFor(n).prompt).toContain('- Planned number of participants: [TBD]')
    }
    expect(callFor('3.1').prompt).not.toContain('500')
  })

  it('a stored fact sheet for the same sources is reused, not extracted again', async () => {
    const sheet = { extractedAt: '', model: 'm', sourceIds: ['u1'], facts: [{ key: 'phase', label: 'Trial phase', value: 'Phase 3', status: 'verified' }] }
    const { done } = run(2, { factSheet: sheet })
    await done
    expect(state.calls.some(c => c.prompt.includes('Extract the key facts'))).toBe(false)
    expect(callFor('3.1').prompt).toContain('- Trial phase: Phase 3')
  })

  it('long sources: each section gets its matching pages, scanned pages go to every section, blank pages to none', async () => {
    state.pdf = await pdf([
      'Inclusion criteria: adults aged 18 to 75 years with moderate asthma.',
      'Hypotheses and sample size: 1200 participants give 90 percent power.',
      FIGURE,
      '',
    ])
    const plan = { ...HEADING_ONLY, sourcePages: { allBelowPages: 0, budgetChars: 10_000 } }
    const { done } = run(2, { plan })
    await done
    expect(callFor('5.1').titles).toEqual(['Synopsis (its pages 3, no text)', 'Synopsis (pages 1)'])
    expect(callFor('10.1').titles).toContain('Synopsis (pages 2)')
    expect(callFor('10.1').titles).not.toContain('Synopsis (pages 1)')
    // Page 4 has nothing drawn on it: it isn't sent to any section.
    expect(state.calls.flatMap(c => c.titles ?? []).some(t => /4/.test(t))).toBe(false)
  })

  it('with a cost limit the draft pauses before the AI call that would pass it, and says why', async () => {
    state.pdf = await pdf(['Protocol MP-301 is a study of Moonazumab in adults with moderate asthma.'])
    state.factAnswer = JSON.stringify([{ key: 'protocol_number', value: 'MP-301', source: 1, page: 1, quote: 'Protocol MP-301 is a study of Moonazumab' }])
    const { written, updates, notifications, done } = run(2, { aiCostLimit: { usd: 0.0015, amount: 0.126, currency: 'INR', usdRate: 84 } })
    expect(await done).toMatchObject({ drafted: 0 })
    // The fact sheet call (0.00105 USD) ran; a second call like it would pass 0.0015, so no section was drafted.
    expect(state.calls).toHaveLength(1)
    expect(written).toEqual([])
    expect(updates.at(-1)).toEqual({ aiDraftState: 'paused' })
    // The project managers, the creator and the assignee are told, once each, with a link to the document.
    expect(notifications.map(n => n.recipientId)).toEqual(['pm-1', 'pm-2', 'writer-1'])
    expect(notifications[0]).toMatchObject({
      kind: 'ai_draft_cost_limit', severity: 'warning', title: 'AI drafting paused: cost limit reached on "Moon protocol"',
      linkPath: '/projects/p/clinical-writing/documents/d', channels: ['in_app'],
    })
    expect(String(notifications[0]!.body)).toContain('A project manager or admin can raise the limit in AI Debug, then press Continue.')
  })

  it('without a limit nothing is paused for cost', async () => {
    const { written, done } = run(2)
    await done
    expect(written).toHaveLength(54)
  })

  it('starting again after a failure keeps what was drafted and drafts only the empty sections, in the plan order', async () => {
    // As if the first run drafted the objectives and 4.1 before it failed.
    const existing = { '3.1': '<p>Earlier 3.1</p>', '3.2': '<p>Earlier 3.2</p>', '3.3': '<p>Earlier 3.3</p>', '4.1': '<p>Earlier 4.1</p>' }
    const { written, done } = run(2, { existing })
    await done
    expect(written).toHaveLength(50)
    for (const n of Object.keys(existing)) expect(written).not.toContain(n)
    expect(written[0]).toBe('4.3')
    // The kept sections still reach the sections that depend on them.
    expect(callFor('4.2').prompt).toContain('--- 4.1 Overall Design ---\n<p>Earlier 4.1</p>')
    expect(callFor('4.2').prompt).toContain('--- 3.1 Primary Objective and Endpoint ---\n<p>Earlier 3.1</p>')
    expect(state.calls.some(c => c.prompt.includes('Draft section 3.1 '))).toBe(false)
  })

  it('plan v4: each main heading is drafted right after its own sub-sections, from them, following its guidance', async () => {
    const { written, done } = run(2, { plan: PLAN })
    await done
    expect(written).toHaveLength(65)                                                         // 53 sections + 11 main headings + the contents
    expect(written.slice(0, 4)).toEqual(['3.1', '3.2', '3.3', '3'])
    expect(written.indexOf('5')).toBe(written.indexOf('5.4') + 1)
    expect(written.slice(-5)).toEqual(['1.1', '1.2', '1', 'iii', 'iv'])                      // 1.3 is drafted earlier, with study conduct
    expect(written).not.toContain('12')
    const intro = callFor('5').prompt
    expect(intro).toContain('THIS IS A MAIN SECTION HEADING')
    for (const n of ['5.1', '5.2', '5.3', '5.4']) expect(intro).toContain(`--- ${n} `)
    expect(intro).not.toContain('--- 6.1 ')
    expect(intro).not.toContain('THIS SECTION SUMMARISES THE DOCUMENT')
  })

  it('a re-draft from the checking pass is told what was wrong with that section, and only that section', async () => {
    const reason = '[TBD: confirm the type I error rate] - Statistical Considerations Outline gives the rule: 95% CI above 1'
    const { written, done } = run(2, { data: { targetSectionIds: ['s10.1', 's10.3'], redraftReasons: { 's10.1': [reason], 's10.3': [] } } })
    await done
    expect(written.sort()).toEqual(['10.1', '10.3'])
    expect(callFor('10.1').prompt).toContain('REVIEWER NOTES on the previous draft of this section')
    expect(callFor('10.1').prompt).toContain(`- ${reason}`)
    expect(callFor('10.3').prompt).not.toContain('REVIEWER NOTES')                         // no reasons, no block
  })

  it('a first draft has no reviewer notes', async () => {
    const { done } = run(2)
    await done
    expect(state.calls.filter(c => c.prompt.includes('Draft section ')).some(c => c.prompt.includes('REVIEWER NOTES'))).toBe(false)
  })

  it('sends the stored parse as page-labelled text and queues no re-parse when the parse is current', async () => {
    const schedule = '| Procedure | Screening | Visit 1 |\n| Spirometry | X | — |'
    const parsedContent = {
      schemaVersion: 2, contentType: 'application/pdf', parsedAt: 'now', totalPages: 2, tablesHtml: null, parseError: null,
      pages: [
        { pageNumber: 1, text: 'Synopsis of the Moon study. '.repeat(30), charCount: 840, isScanned: false },
        { pageNumber: 2, text: schedule, charCount: schedule.length, isScanned: false },
      ],
    }
    const { enqueue, done } = run(2, { upload: { parsedContent } })
    await done
    const content = callFor('5.1').content
    expect(content).toContain(JSON.stringify(`[Page 2]\n${schedule}`).slice(1, -1))
    expect(enqueue.mock.calls.filter(c => c[0] === 'clinical.extract_upload_text')).toEqual([])
  })

  it('re-parses a source parsed in the old format under a new job id, and reads the file for this draft', async () => {
    const parsedContent = {
      schemaVersion: 1, contentType: 'application/pdf', parsedAt: 'then', totalPages: 1, tablesHtml: null, parseError: null,
      pages: [{ pageNumber: 1, text: 'flattened '.repeat(100), charCount: 1_000, isScanned: false }],
    }
    const { enqueue, done } = run(2, { upload: { parsedContent } })
    await done
    expect(enqueue).toHaveBeenCalledWith('clinical.extract_upload_text', { uploadId: 'u1' }, { jobId: 'extract-upload-text-u1-v2' })
    expect(callFor('5.1').content).not.toContain('flattened')
  })
  it('a past event dated after today is saved as drafted, and only reported in the AI Debug panel', async () => {
    const html = '<p>The IEC approved the protocol on 15 December 2099. First participant planned for 1 March 2099.</p>'
    state.answer = html
    state.steps.length = 0
    const parsedContent = {
      schemaVersion: 2, contentType: 'application/pdf', parsedAt: 'then', totalPages: 1, tablesHtml: null, parseError: null,
      pages: [{ pageNumber: 1, text: 'The study ran in 2015. '.repeat(40), charCount: 920, isScanned: false }],
    }
    const { saved, done } = run(2, { upload: { parsedContent } })
    await done.finally(() => { state.answer = null })
    const dated = saved.filter(h => String(h).includes('IEC approved'))
    expect(dated.length).toBeGreaterThan(50)
    expect(new Set(dated)).toEqual(new Set([html]))
    expect(saved.some(h => String(h).includes('[TBD'))).toBe(false)
    const warning = state.steps.find(s => s.kind === 'warning' && s.message.startsWith('§5.1 '))!.message
    expect(warning).toContain('“The IEC approved the protocol on 15 December 2099”')
    expect(warning).toContain('Nothing was changed')
    expect(warning).not.toContain('1 March 2099')
  })
})

// "Draft the empty sections" in AI Debug (fillEmptyOnly, 2026-12-24): a full run ends in the checking pass, which
// re-drafts the sections it flags whoever edited them. This run drafts the empty sections and stops.
describe('a "Draft the empty sections" run', () => {
  beforeEach(async () => {
    state.calls.length = 0
    state.steps.length = 0
    state.factAnswer = '[]'
    state.outOfCredit = false
    state.pdf = await pdf([''])
    __resetRateCardCache()
  })

  it('drafts only the empty sections, then queues one check that flags but never re-drafts', async () => {
    const existing = { '5.1': '<p>Written by a writer.</p>', '10.1': '<p>Drafted earlier.</p>' }
    const { written, updates, enqueue, done } = run(2, { existing, data: { fillEmptyOnly: true }, lastPass: 3 })
    await done
    expect(written).not.toContain('5.1')
    expect(written).not.toContain('10.1')
    expect(written.length).toBeGreaterThan(0)
    const checks = enqueue.mock.calls.filter(c => String(c[0]).startsWith('clinical.ai_validation_pass'))
    expect(checks).toHaveLength(1)
    const data = checks[0]![1] as Record<string, unknown>
    // The next pass number, check-only, and only the sections this run wrote (the rest keep pass 3's verdict).
    expect(data).toMatchObject({ iteration: 4, checkOnly: true })
    const checked = data.priorRedraftSectionIds as string[]
    expect(checked.length).toBeGreaterThan(0)
    for (const id of checked) expect(written).toContain(id.slice(1))       // only sections this run wrote …
    expect(checked).not.toContain('s5.1')                                 // … never the writer's
    expect(checked).not.toContain('s10.1')
    expect(updates.filter(u => u.aiDraftState).at(-1)).toEqual({ aiDraftState: 'validating' })
    expect(state.steps.map(st => st.kind)).not.toContain('checks_skipped')
  })

  it('a document never checked before has all its AI sections checked', async () => {
    const { enqueue, done } = run(2, { data: { fillEmptyOnly: true }, lastPass: null })
    await done
    const data = enqueue.mock.calls.find(c => String(c[0]).startsWith('clinical.ai_validation_pass'))![1] as Record<string, unknown>
    expect(data).toMatchObject({ iteration: 1, checkOnly: true })
    expect(data.priorRedraftSectionIds).toBeUndefined()
  })

  it('a section cleared in the editor ("<p></p>") is drafted; one with text or an image is kept', async () => {
    const existing = { '5.1': '<p></p>', '5.2': '<p>&nbsp;</p>', '10.1': '<p><img src="fig.png"></p>', '10.2': '<p>Kept.</p>' }
    const { written, done } = run(2, { existing, data: { fillEmptyOnly: true } })
    await done
    expect(written).toContain('5.1')
    expect(written).toContain('5.2')
    expect(written).not.toContain('10.1')
    expect(written).not.toContain('10.2')
  })

  it('leaves a section still holding the template\'s starting text alone, which a normal run fills in', async () => {
    const seed = '<p>[Sponsor name] [Date]</p>'
    const sec = TEMPLATE.find(t => t.number === '5.1')! as Record<string, unknown>
    Object.assign(sec, { seedContent: true, defaultContentHtml: seed })
    try {
      const fill = run(2, { existing: { '5.1': seed }, data: { fillEmptyOnly: true } })
      await fill.done
      expect(fill.written).not.toContain('5.1')
      state.steps.length = 0
      const normal = run(2, { existing: { '5.1': seed } })
      await normal.done
      expect(normal.written).toContain('5.1')
    } finally {
      delete sec.seedContent; delete sec.defaultContentHtml
    }
  })

  it('a normal run still goes on to the checking pass', async () => {
    const { updates, enqueue, done } = run(2, { existing: { '5.1': '<p>Written by a writer.</p>' } })
    await done
    expect(enqueue.mock.calls.map(c => c[0])).toContain('clinical.ai_validation_pass')
    expect(updates.map(u => u.aiDraftState)).toContain('validating')
    expect(state.steps.map(st => st.kind)).not.toContain('checks_skipped')
  })
})
