// Drafting with an engine the IT admin added (Admin Panel -> AI engine -> Add engine): the real handler drafts a
// Protocol with the company's default model on that engine — every call goes to the engine's own address in OpenAI's
// format, the sources as text (it can't read PDFs), never to Claude — and every call is in ai_call_records under the
// engine's model. Fetch is stubbed: no network. (The worker has no test runner of its own.)

import { readFileSync } from 'node:fs'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { handleAiInitialDraft } from '../../../../../worker/src/jobs/ai-initial-draft.js'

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

const state = vi.hoisted(() => ({ requests: [] as Array<{ url: string; auth?: string; body: { model: string; max_tokens?: number; messages: Array<{ role: string; content: string }> } }>, pdf: Buffer.alloc(0), refuse: false, mistralFailsFrom: 0, cutOff: '', steps: [] as Array<{ kind: string; message: string; details?: Record<string, unknown> }> }))
// Claude must not be called at all.
vi.mock('@anthropic-ai/sdk', () => ({ default: class { constructor() { throw new Error('Claude was called') } } }))
vi.mock('../../../../../worker/src/blob-reader.js', async (original) => ({
  ...(await original<object>()), createBlobReaderFromEnv: () => ({ read: async () => ({ bytes: state.pdf, contentType: 'application/pdf' }) }),
}))
vi.mock('../../../../../worker/src/jobs/resolve-anthropic-key.js', () => ({ resolveAnthropicKey: async () => '' }))
vi.mock('../../../../../worker/src/ai-engine-settings.js', () => ({
  resolveDraftModel: async () => 'ai-mistral::mistral-large-latest',
  projectTenantId: async () => null,
}))
vi.mock('../../../../../worker/src/jobs/policy-prompt.js', () => ({
  resolveForDocument: async () => null, renderPolicyPromptBlock: () => '', SECTION_GROUNDING_RULES: '',
}))
vi.mock('../../../../../worker/src/jobs/ai-draft-step.js', () => ({ createStepLogger: () => ({ emit: async (kind: string, message: string, o?: { details?: Record<string, unknown> }) => { state.steps.push({ kind, message, details: o?.details }) } }) }))

const HEADING_ONLY = { ...PLAN, headings: 'template_only' }
// The platform added Mistral for every company (a platform row: tenantId null).
const MISTRAL = { apiId: 'ai-mistral', tenantId: null, apiKey: 'mk-PLATFORM', baseUrl: 'https://api.mistral.ai/v1', username: 'Mistral AI', notes: 'preset:mistral' }
// A second engine the platform added, after Mistral: it takes over when Mistral fails.
const DEEPSEEK = { apiId: 'ai-deepseek', tenantId: null, apiKey: 'dk-PLATFORM', baseUrl: 'https://api.deepseek.com/v1', username: 'DeepSeek', notes: 'preset:deepseek' }

async function pdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage().drawText(text, { x: 20, y: 700, size: 9, font })
  return Buffer.from(await doc.save())
}

beforeEach(async () => {
  state.requests.length = 0
  state.refuse = false
  state.mistralFailsFrom = 0
  state.cutOff = ''
  state.steps.length = 0
  state.pdf = await pdf('Protocol MP-301 is a study of Moonazumab in adults with moderate asthma.')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body)
    state.requests.push({ url, auth: init.headers.authorization, body })
    if (state.refuse) return new Response(JSON.stringify({ error: { message: 'Incorrect API key provided' } }), { status: 401 })
    // Mistral goes down from its Nth section call on.
    const mistralSections = state.requests.filter(q => q.url.includes('mistral') && q.body.messages.some(m => /Draft section /.test(m.content))).length
    if (state.mistralFailsFrom && url.includes('mistral') && mistralSections >= state.mistralFailsFrom) {
      return new Response(JSON.stringify({ error: { message: 'Service unavailable' } }), { status: 503 })
    }
    const prompt = body.messages.map((m: { content: string }) => m.content).join('\n')
    const n = /Draft section (\S+) /.exec(prompt)?.[1]
    // The section named in state.cutOff reaches the length limit: the engine stops mid-row.
    const cut = !!n && n === state.cutOff
    const text = prompt.includes('Extract the key facts') ? '[]'
      : cut ? `<!-- sources-used: 1 --><p>Facts of ${n}</p><table><tr><td>Hematology</td><td>X (Day 1)</td></tr><tr><td>Chemis`
      : `<!-- sources-used: 1 --><p>Facts of ${n}</p>`
    return new Response(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: cut ? 'length' : 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 8 } }), { status: 200 })
  }))
})
afterEach(() => vi.unstubAllGlobals())

function run(opts: { engines?: Array<typeof MISTRAL> } = {}) {
  const engines = opts.engines ?? [MISTRAL]
  const written: Array<{ id: string; html: string }> = []
  const updates: Array<Record<string, unknown>> = []
  const aiCalls: Array<Record<string, unknown>> = []
  const prisma = {
    document: {
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => { updates.push(data); return {} }),
      findUnique: vi.fn(async () => ({ aiDraftState: 'drafting', policyVersionAtCreate: 1, aiInstructions: null, aiPromptRecordId: null, bestPracticeRecordId: null, factSheet: null, aiCostLimit: null, title: 'Moon protocol', projectId: 'p', createdBy: 'pm-1', assigneeId: 'writer-1' })),
    },
    project: { findUnique: async () => null },
    externalApiCredential: {
      findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => engines.find(e => e.apiId === where.apiId && where.tenantId === null) ?? null,
      findMany: async () => engines,
    },
    documentTypePolicy: { findUnique: vi.fn(async () => ({ buildPlan: HEADING_ONLY })) },
    documentTemplate: { findFirst: async () => ({ sections: TEMPLATE }) },
    documentUpload: { findMany: async () => [{ id: 'u1', title: 'Synopsis', fileName: 'syn.pdf', sourceCategory: 'protocol', blobKey: 'k', contentType: 'application/pdf' }] },
    documentSource: { findMany: async () => [] },
    sectionContent: {
      findMany: async () => TEMPLATE.map(s => ({ id: `row-${s.id}`, sectionId: s.id, contentHtml: '', templateFormatRules: null, templateInstructions: null, templateGuidance: null })),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: { contentHtml?: string } }) => { written.push({ id: where.id.replace('row-s', ''), html: data.contentHtml ?? '' }); return {} }),
    },
    editHistory: { create: async () => ({}) },
    rateCardVersion: { findFirst: async () => ({ id: 'rc', entries: [{ model: 'claude-sonnet-4-6', inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 }] }) },
    platformSettings: { findUnique: async () => ({ localisation: { currency: 'INR', usdRate: 84 } }) },
    aiDraftStep: { findMany: async () => [] },
    projectMember: { findMany: async () => [{ userId: 'pm-1' }] },
    notification: { create: async () => ({}) },
    aiSectionDraftTrace: { create: async () => ({}) },
    provenanceRecord: { create: async () => ({}) },
    aiCallRecord: { create: async ({ data }: { data: Record<string, unknown> }) => { aiCalls.push(data); return {} } },
    $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
  }
  const enqueue = vi.fn()
  return {
    written, updates, aiCalls, enqueue,
    done: handleAiInitialDraft(
      { data: { documentId: 'd', versionId: 'v', projectId: 'p', type: 'protocol', sourceUploadIds: ['u1'], assigneeId: 'u', actorId: 'u' } } as never,
      { prisma, log: { info() {}, warn() {}, error() {} }, enqueue } as never,
    ),
  }
}

describe('drafting with an added engine (Mistral, the company default)', () => {
  it('drafts every AI section on that engine, at its address with its key, from the sources’ text — never Claude', async () => {
    const r = run()
    await r.done
    const sectionCalls = state.requests.filter(q => q.body.messages.some(m => /Draft section /.test(m.content)))
    // As with Claude (draft-with-plan.test.ts): of the 54 sections written, two are built by code.
    expect(sectionCalls).toHaveLength(52)
    for (const q of state.requests) {
      expect(q.url).toBe('https://api.mistral.ai/v1/chat/completions')
      expect(q.auth).toBe('Bearer mk-PLATFORM')
      expect(q.body.model).toBe('mistral-large-latest')
    }
    // The source went as its text (a text-only engine), titled, with no PDF bytes.
    const userText = sectionCalls[0]!.body.messages.find(m => m.role === 'user')!.content
    expect(userText).toContain('Protocol MP-301 is a study of Moonazumab')
    expect(userText).toMatch(/<document title="[^"]*Synopsis/)
    expect(JSON.stringify(sectionCalls[0]!.body)).not.toContain('JVBER')        // a base64 PDF starts JVBER
    expect(r.written.find(w => w.id === '3.1')?.html).toContain('Facts of 3.1')
    expect(r.updates.map(u => u.aiDraftState)).not.toContain('failed')
  })

  it('every call is in ai_call_records under the engine’s model (AI Usage Report)', async () => {
    const r = run()
    await r.done
    const sections = r.aiCalls.filter(c => c.intent === 'draft_section')
    expect(sections).toHaveLength(52)
    expect(sections[0]).toMatchObject({ module: 'A', model: 'ai-mistral::mistral-large-latest', inputTokens: 40, outputTokens: 8, errorCode: null })
    expect(r.aiCalls.filter(c => c.intent === 'extract_fact_sheet')).toEqual([expect.objectContaining({ model: 'ai-mistral::mistral-large-latest', errorCode: null })])
  })

  it('the engine refusing the key stops the draft at the first section, says what to do, and records the failure', async () => {
    state.refuse = true
    const r = run()
    await r.done
    expect(state.requests.filter(q => q.body.messages.some(m => /Draft section /.test(m.content)))).toHaveLength(1)
    expect(r.updates.map(u => u.aiDraftState)).toContain('failed')
    expect(r.aiCalls.filter(c => c.intent === 'draft_section')).toEqual([expect.objectContaining({ errorCode: 'provider_err', model: 'ai-mistral::mistral-large-latest' })])
  })
})

describe('a section whose answer reaches the length limit (2026-12-14)', () => {
  it('is saved closed, with no marker added, and the AI Debug panel names where it stops; the other sections are as drafted', async () => {
    state.cutOff = '3.1'
    const r = run()
    await r.done
    expect(r.written.find(w => w.id === '3.1')?.html).toBe('<p>Facts of 3.1</p><table><tr><td>Hematology</td><td>X (Day 1)</td></tr><tr><td>Chemis</td></tr></table>')
    const warning = state.steps.find(x => x.kind === 'warning' && x.details?.cutOff)
    expect(warning?.message).toMatch(/^§3\.1 .+: the AI draft reached its length limit \(8 tokens\) and was cut off, after “Facts of 3\.1 Hematology X \(Day 1\) Chemis”\./)
    expect(warning?.details).toMatchObject({ sectionNumber: '3.1', cutOffIn: null, stoppedAtLimit: true })
    expect(r.written.find(w => w.id === '3.2')?.html).toBe('<p>Facts of 3.2</p>')
    expect(r.updates.map(u => u.aiDraftState)).not.toContain('failed')
  })
})

describe('an answered call is recorded once, even when its answer is unusable', () => {
  it('a fact sheet answer with no facts: the answered call is in ai_call_records once, not again as failed', async () => {
    const r = run()            // the stub answers the fact-sheet call with "[]"
    await r.done
    expect(r.aiCalls.filter(c => c.intent === 'extract_fact_sheet')).toEqual([expect.objectContaining({ errorCode: null })])
  })
})

describe('the default engine fails mid-draft: the next engine with a key takes over', () => {
  it('Mistral goes down at the 6th section: DeepSeek redrafts it and drafts the rest — every section written, the failure recorded', async () => {
    state.mistralFailsFrom = 6
    const r = run({ engines: [MISTRAL, DEEPSEEK] })
    await r.done
    const sectionCalls = state.requests.filter(q => q.body.messages.some(m => /Draft section /.test(m.content)))
    const toMistral = sectionCalls.filter(q => q.url.includes('mistral'))
    const toDeepSeek = sectionCalls.filter(q => q.url.includes('deepseek'))
    // 5 drafted by Mistral, the 6th failed there, then DeepSeek: the 6th again and the other 46.
    expect(toMistral).toHaveLength(6)
    expect(toDeepSeek).toHaveLength(47)
    expect(toDeepSeek.every(q => q.auth === 'Bearer dk-PLATFORM' && q.body.model === 'deepseek-chat')).toBe(true)
    expect(toDeepSeek[0]!.body.messages.find(m => m.role === 'user')!.content).toBe(toMistral[5]!.body.messages.find(m => m.role === 'user')!.content)
    expect(new Set(r.written.map(w => w.id)).size).toBe(54)      // 52 by AI, two built by code
    expect(r.updates.map(u => u.aiDraftState)).not.toContain('failed')
    const sections = r.aiCalls.filter(c => c.intent === 'draft_section')
    expect(sections.filter(c => c.errorCode === 'provider_err')).toEqual([expect.objectContaining({ model: 'ai-mistral::mistral-large-latest' })])
    expect(sections.filter(c => c.model === 'ai-deepseek::deepseek-chat' && c.errorCode === null)).toHaveLength(47)
  })

  it('no other engine has a key: the draft stops as before', async () => {
    state.refuse = true
    const r = run({ engines: [MISTRAL, { ...DEEPSEEK, apiKey: null }] })
    await r.done
    expect(state.requests.every(q => q.url.includes('mistral'))).toBe(true)
    expect(r.updates.map(u => u.aiDraftState)).toContain('failed')
  })
})
