// The worker drafts with the company's default model on any engine (apps/worker/src/jobs/engine-client.ts): Claude
// through its SDK, GPT / Gemini / an added engine through an adapter that takes the drafter's Claude-format request
// and answers in Claude's format. (The worker has no test runner of its own.) No network: fetch is stubbed.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import {
  EngineCallError, engineForModel, failoverEngines, messagesClientFor, resolveDraftEngine, type DraftEngine,
} from '../../../../../worker/src/jobs/engine-client.js'
import { BUILT_IN_DEFAULT_MODELS, PRESET_DEFAULT_MODELS } from '../../../../../worker/src/jobs/engine-models.js'
import { AI_ENGINE_PRESETS, AI_PROVIDERS } from './ai-providers.js'
import { buildSourceBlocks } from '../../../../../worker/src/jobs/source-blocks.js'
import { providerAccountProblem } from '../../../../../worker/src/jobs/provider-account-problem.js'

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

type Row = { apiId: string; tenantId: string | null; apiKey: string | null; baseUrl?: string | null; username?: string | null; notes?: string | null }
const prismaWith = (rows: Row[], saved: Record<string, unknown> | null = null, deleted: string[] = []) => ({
  externalApiCredential: {
    findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null,
    // Added engines, in the order added (the rows' order here).
    findMany: async ({ where }: { where: { apiId: { startsWith: string }; OR: Array<{ tenantId: string | null }> } }) =>
      rows.filter(r => r.apiId.startsWith(where.apiId.startsWith) && where.OR.some(o => o.tenantId === r.tenantId)),
  },
  // Deleted built-in engines (Admin Panel -> AI engine -> Delete), else the saved settings.
  $queryRaw: async (sql: TemplateStringsArray) => (sql.join('').includes('ai_engine_removed')
    ? deleted.map(engine => ({ engine, action: 'ai_engine_removed' }))
    : saved ? [{ details: saved }] : []),
})

const MISTRAL: Row = { apiId: 'ai-mistral', tenantId: 't-acme', apiKey: 'mk-1', baseUrl: 'https://api.mistral.ai/v1', username: 'Mistral AI', notes: 'preset:mistral' }

const engineOf = (over: Partial<DraftEngine>): DraftEngine => ({
  id: 'ai-mistral', kind: 'openai_compatible', label: 'Mistral AI', key: 'mk-1', baseUrl: 'https://api.mistral.ai/v1', addedBy: 'platform',
  model: 'ai-mistral::mistral-large-latest', configured: true, readsPdf: false, contextTokens: 128_000, ...over,
})

function stubFetch(answer: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit & { headers: Record<string, string> } }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit & { headers: Record<string, string> }) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(answer), { status, headers: { 'content-type': 'application/json' } })
  }))
  return calls
}

async function pdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage().drawText(text, { x: 20, y: 700, size: 9, font })
  return Buffer.from(await doc.save())
}

const OPENAI_ANSWER = {
  choices: [{ message: { content: '<p>Drafted.</p>' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 } },
}

describe('the engine a company drafts with', () => {
  it('an added engine: its row (company first), its address, configured with a key — or with none for a self-hosted one', async () => {
    const e = await engineForModel(prismaWith([MISTRAL]), 'ai-mistral::mistral-large-latest', 't-acme')
    expect(e).toMatchObject({ id: 'ai-mistral', kind: 'openai_compatible', key: 'mk-1', baseUrl: 'https://api.mistral.ai/v1', addedBy: 'company', configured: true, readsPdf: false })
    const keyless = await engineForModel(prismaWith([{ apiId: 'ai-llama', tenantId: null, apiKey: null, baseUrl: 'http://10.0.0.2:11434/v1', notes: 'preset:self-hosted' }]), 'ai-llama::llama3.3', 't-acme')
    expect(keyless).toMatchObject({ configured: true, addedBy: 'platform', key: '' })
    // A preset that needs a key, without one, is not configured; another company's engine is not seen at all.
    expect(await engineForModel(prismaWith([{ ...MISTRAL, apiKey: null }]), 'ai-mistral::m', 't-acme')).toMatchObject({ configured: false })
    expect(await engineForModel(prismaWith([MISTRAL]), 'ai-mistral::m', 't-other')).toBeNull()
  })

  it('built in: the company key, else the platform key; GPT and Gemini read PDFs, with their context windows', async () => {
    const e = await engineForModel(prismaWith([{ apiId: 'openai', tenantId: null, apiKey: 'sk-p' }]), 'gpt-4.1', 't-acme')
    expect(e).toMatchObject({ kind: 'openai', key: 'sk-p', configured: true, readsPdf: true, contextTokens: 1_000_000 })
    expect(await engineForModel(prismaWith([]), 'gemini-2.5-pro', null)).toMatchObject({ kind: 'gemini', configured: false, contextTokens: 1_000_000 })
  })

  it('the default model’s engine; when it has no key, the first engine that takes over; unconfigured when none can', async () => {
    // The saved fallback is not used any more: the next engine with a key, in the order of the AI engine page.
    const saved = { default: 'gpt-4.1', fallback: 'gemini-2.5-pro', perModuleOverrideEnabled: true, engineModels: { 'ai-mistral': 'ai-mistral::mistral-small-latest' } }
    expect(await resolveDraftEngine(prismaWith([MISTRAL], saved) as never, 't-acme')).toMatchObject({ id: 'ai-mistral', model: 'ai-mistral::mistral-small-latest' })
    expect(await resolveDraftEngine(prismaWith([{ apiId: 'openai', tenantId: 't-acme', apiKey: 'sk-a' }, MISTRAL], saved) as never, 't-acme')).toMatchObject({ id: 'openai', model: 'gpt-4.1' })
    expect(await resolveDraftEngine(prismaWith([], saved) as never, 't-acme')).toMatchObject({ id: 'openai', configured: false })
  })

  it('the engines that take over: the AI engine page’s order, each with its own default model; no key, no model or deleted — left out', async () => {
    const saved = { default: 'claude-sonnet-4-6', perModuleOverrideEnabled: true, engineModels: { openai: 'gpt-5' } }
    const rows: Row[] = [
      { apiId: 'anthropic', tenantId: null, apiKey: 'sk-ant' }, { apiId: 'openai', tenantId: 't-acme', apiKey: 'sk-a' },
      MISTRAL, { apiId: 'ai-acme', tenantId: 't-acme', apiKey: 'k', baseUrl: 'https://104.18.2.3/v1', username: 'Acme', notes: 'preset:custom' },
    ]
    const steps = await failoverEngines(prismaWith(rows, saved), 't-acme', new Set(['anthropic']))
    // GPT with the model picked for it; Gemini has no key; Mistral with its preset's default; the custom engine has no model.
    expect(steps.map(e => [e.id, e.model])).toEqual([['openai', 'gpt-5'], ['ai-mistral', 'ai-mistral::mistral-large-latest']])
    expect((await failoverEngines(prismaWith(rows, saved, ['openai']), 't-acme', new Set(['anthropic']))).map(e => e.id)).toEqual(['ai-mistral'])
    // Never throws.
    expect(await failoverEngines({ externalApiCredential: { findFirst: async () => { throw new Error('db') } } }, 't-acme', new Set())).toEqual([])
  })

  it('the worker’s default models are the API’s (built-in engines and presets)', () => {
    expect(BUILT_IN_DEFAULT_MODELS).toEqual(AI_PROVIDERS.map(p => [p.id, p.defaultModel]))
    expect(PRESET_DEFAULT_MODELS).toEqual(Object.fromEntries(AI_ENGINE_PRESETS.filter(p => p.defaultModel).map(p => [p.id, p.defaultModel])))
  })
})

describe('the adapter: Claude-format request in, Claude-format answer out', () => {
  it('an added engine: chat completions at its address, Bearer key, max_tokens, the sources as text, usage mapped', async () => {
    const calls = stubFetch(OPENAI_ANSWER)
    const client = await messagesClientFor(engineOf({}), '')
    const answer = await client.messages.create({
      model: 'ai-mistral::mistral-large-latest', max_tokens: 4000, system: 'You draft clinical documents.',
      messages: [{ role: 'user', content: [
        { type: 'document', title: 'Protocol', source: { type: 'text', media_type: 'text/plain', data: '[Page 1]\nMP-301 in adults' }, cache_control: { type: 'ephemeral' } } as never,
        { type: 'text', text: 'Draft section 1.' },
      ] }],
    })
    expect(calls[0]!.url).toBe('https://api.mistral.ai/v1/chat/completions')
    expect(calls[0]!.init.headers.authorization).toBe('Bearer mk-1')
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({ model: 'mistral-large-latest', max_tokens: 4000 })
    expect(body.max_completion_tokens).toBeUndefined()
    expect(body.messages[0]).toEqual({ role: 'system', content: 'You draft clinical documents.' })
    // A text-only engine gets one string: the document (titled) then the brief; no cache markers.
    expect(body.messages[1].content).toBe('<document title="Protocol">\n[Page 1]\nMP-301 in adults\n</document>\n\nDraft section 1.')
    expect(answer).toEqual({
      content: [{ type: 'text', text: '<p>Drafted.</p>' }], stop_reason: 'end_turn',
      usage: { input_tokens: 1000, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 200 },
    })
  })

  it('a PDF that reaches a text-only engine is sent as its text', async () => {
    const calls = stubFetch(OPENAI_ANSWER)
    const client = await messagesClientFor(engineOf({}), '')
    const bytes = await pdf('Moonazumab 150 mg every four weeks')
    await client.messages.create({ model: 'ai-mistral::m', max_tokens: 10, messages: [{ role: 'user', content: [
      { type: 'document', title: 'IB', source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } },
      { type: 'text', text: 'Go.' },
    ] }] })
    const content = JSON.parse(String(calls[0]!.init.body)).messages[0].content as string
    expect(content).toContain('<document title="IB">')
    expect(content).toContain('Moonazumab 150 mg every four weeks')
    expect(content).not.toContain('base64')
  })

  it('a keyless self-hosted engine sends no Authorization header', async () => {
    const calls = stubFetch(OPENAI_ANSWER)
    const client = await messagesClientFor(engineOf({ key: '', baseUrl: 'http://10.0.0.2:11434/v1', addedBy: 'platform' }), '')
    await client.messages.create({ model: 'ai-llama::llama3.3', max_tokens: 10, messages: [{ role: 'user', content: 'Hi' }] })
    expect(calls[0]!.url).toBe('http://10.0.0.2:11434/v1/chat/completions')
    expect(calls[0]!.init.headers.authorization).toBeUndefined()
  })

  it('GPT: OpenAI’s address, max_completion_tokens, PDFs as file parts; a cut-off answer is max_tokens', async () => {
    const calls = stubFetch({ ...OPENAI_ANSWER, choices: [{ message: { content: 'x' }, finish_reason: 'length' }] })
    const client = await messagesClientFor(engineOf({ id: 'openai', kind: 'openai', key: 'sk-o', baseUrl: null, addedBy: null, readsPdf: true, model: 'gpt-4.1' }), '')
    const answer = await client.messages.create({ model: 'gpt-4.1', max_tokens: 8000, messages: [{ role: 'user', content: [
      { type: 'document', title: 'Protocol', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
      { type: 'text', text: 'Go.' },
    ] }] })
    expect(calls[0]!.url).toBe('https://api.openai.com/v1/chat/completions')
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body).toMatchObject({ model: 'gpt-4.1', max_completion_tokens: 8000 })
    expect(body.messages[0].content[0]).toEqual({ type: 'file', file: { filename: 'Protocol.pdf', file_data: 'data:application/pdf;base64,JVBERi0=' } })
    expect(answer.stop_reason).toBe('max_tokens')
  })

  it('Gemini: generateContent, key in a header (never the URL), system instruction, PDFs inline, thinking billed as output', async () => {
    const calls = stubFetch({
      candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: '<p>Done.</p>' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 100, thoughtsTokenCount: 50, cachedContentTokenCount: 0 },
    })
    const client = await messagesClientFor(engineOf({ id: 'gemini', kind: 'gemini', key: 'AIza-K', baseUrl: null, addedBy: null, readsPdf: true, model: 'gemini-2.5-pro' }), '')
    const answer = await client.messages.create({ model: 'gemini-2.5-pro', max_tokens: 2000, system: 'Sys', messages: [{ role: 'user', content: [
      { type: 'document', title: 'IB', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
      { type: 'text', text: 'Go.' },
    ] }] })
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent')
    expect(calls[0]!.url).not.toContain('AIza')
    expect(calls[0]!.init.headers['x-goog-api-key']).toBe('AIza-K')
    const body = JSON.parse(String(calls[0]!.init.body))
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Sys' }] })
    expect(body.contents[0].parts).toContainEqual({ inlineData: { mimeType: 'application/pdf', data: 'JVBERi0=' } })
    expect(body.generationConfig).toEqual({ maxOutputTokens: 2000 })
    expect(answer.content[0]!.text).toBe('<p>Done.</p>')
    expect(answer.usage).toEqual({ input_tokens: 900, output_tokens: 150, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })
  })

  it('a refusal carries the engine’s status and words, so a bad key or no credit stops the draft with what to do', async () => {
    stubFetch({ error: { message: 'Incorrect API key provided' } }, 401)
    const client = await messagesClientFor(engineOf({}), '')
    const err = await client.messages.create({ model: 'ai-mistral::m', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] }).catch(e => e)
    expect(err).toBeInstanceOf(EngineCallError)
    expect(err).toMatchObject({ status: 401, message: expect.stringContaining('Incorrect API key provided') })
    expect(providerAccountProblem(err)).toMatch(/rejected the API key/)
    expect(providerAccountProblem(new EngineCallError('429 OpenAI (GPT): You exceeded your current quota', 429))).toMatch(/run out of credit or quota/)
  })

  it('a company engine whose address now points inside is refused before any call', async () => {
    const calls = stubFetch(OPENAI_ANSWER)
    const client = await messagesClientFor(engineOf({ baseUrl: 'https://10.0.0.5/v1', addedBy: 'company' }), '')
    await expect(client.messages.create({ model: 'ai-mistral::m', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] })).rejects.toThrow(/public internet/)
    expect(calls).toHaveLength(0)
  })
})

describe('sources for an engine that reads text only', () => {
  it('every PDF goes as its text (even a short one), with no PDF blocks and no page limit', async () => {
    const bytes = await pdf('Protocol MP-301 is a study of Moonazumab in adults with moderate asthma.')
    const asPdf = await buildSourceBlocks([{ title: 'Protocol', bytes }], 'claude-sonnet-4-6')
    expect(asPdf.blocks[0]!.source.type).toBe('base64')
    const asText = await buildSourceBlocks([{ title: 'Protocol', bytes }], 'ai-mistral::m', { pdfInput: false, contextTokens: 128_000 })
    expect(asText.blocks).toHaveLength(1)
    expect(asText.blocks[0]!.source).toMatchObject({ type: 'text' })
    expect((asText.blocks[0]!.source as { data: string }).data).toContain('[Page 1]\nProtocol MP-301 is a study of Moonazumab')
  })

  it('a PDF with no text (a scan) is named as unreadable on the file, not dropped silently', async () => {
    const scan = Buffer.from(await (await PDFDocument.create()).save())
    const blank = await PDFDocument.load(scan)
    blank.addPage()
    const out = await buildSourceBlocks([{ title: 'Scan', bytes: Buffer.from(await blank.save()) }], 'ai-x::m', { pdfInput: false })
    expect((out.blocks[0]!.source as { data: string }).data).toMatch(/no readable text/)
  })
})
