// Engines the IT admin added (Admin Panel -> AI engine -> Add engine): their model ids, which row is the engine for a
// company, their model lists, the OpenAI-format client at their address, the gateway routing a call to them, and
// the credential routes never creating or deleting one. SDK and fetch faked; no network.

import Fastify from 'fastify'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'

const sdk = vi.hoisted(() => ({ made: [] as Array<Record<string, unknown>>, sent: [] as Array<Record<string, unknown>> }))
vi.mock('openai', () => ({
  default: class {
    constructor(opts: Record<string, unknown>) { sdk.made.push(opts) }
    chat = {
      completions: {
        create: async (args: Record<string, unknown>) => {
          sdk.sent.push(args)
          return { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 12, completion_tokens: 1 } }
        },
      },
    }
  },
}))

const {
  listAddedEngines, listEngineModels, modelLabel, providerOf, qualifyModel, splitModel, isEngineId,
} = await import('./ai-providers.js')
const { OpenAILlmClient } = await import('../ai-gateway/openai-client.js')
const { createLlmClient, AiNotConfiguredError } = await import('../ai-gateway/service.js')
const { externalApiCredentialsRoutes } = await import('../external-api-credentials/routes.js')

afterEach(() => { vi.unstubAllGlobals(); sdk.made.length = 0; sdk.sent.length = 0 })

type Row = { id?: string; apiId: string; tenantId: string | null; apiKey: string | null; username?: string | null; baseUrl?: string | null; notes?: string | null; updatedAt: Date; createdAt?: Date }
const when = new Date('2026-12-03T09:00:00Z')
const fakePrisma = (rows: Row[]) => ({
  externalApiCredential: {
    findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null,
    findMany: async ({ where }: { where: { apiId: { startsWith: string }; OR: Array<{ tenantId: string | null }> } }) =>
      rows.filter(r => r.apiId.startsWith(where.apiId.startsWith) && where.OR.some(o => o.tenantId === r.tenantId)),
  },
})

describe('model ids of added engines', () => {
  it('an added engine’s model id carries the engine: ai-<name>::<model>; built-in ones are filed by name', () => {
    expect(qualifyModel('ai-openrouter', 'meta-llama/llama-3.3-70b-instruct')).toBe('ai-openrouter::meta-llama/llama-3.3-70b-instruct')
    expect(splitModel('ai-openrouter::meta-llama/llama-3.3-70b-instruct')).toEqual({ engine: 'ai-openrouter', model: 'meta-llama/llama-3.3-70b-instruct' })
    expect(providerOf('ai-mistral::mistral-large-latest')).toBe('ai-mistral')
    expect(providerOf('gpt-4.1')).toBe('openai')
    for (const bad of ['mistral::x', 'ai-::x', 'ai-x::', 'AI-X::m', 'ai-x y::m']) expect(providerOf(bad), bad).toBeNull()
    expect(isEngineId('ai-mistral')).toBe(true)
    expect(isEngineId('mistral')).toBe(false)
  })

  it('a readable name: the preset’s label, else the model name without its engine', () => {
    expect(modelLabel('ai-mistral::mistral-large-latest')).toBe('Mistral Large')
    expect(modelLabel('ai-acme::acme-writer-7b')).toBe('acme-writer-7b')
  })
})

describe('listAddedEngines: the company’s own and the platform’s', () => {
  it('a company’s own engine wins over the platform’s of the same id; another company’s is never seen', async () => {
    const rows: Row[] = [
      { apiId: 'ai-mistral', tenantId: null, apiKey: 'p', username: 'Mistral (platform)', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: when },
      { apiId: 'ai-mistral', tenantId: 't-acme', apiKey: 'a', username: 'Mistral (Acme)', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: when },
      { apiId: 'ai-deepseek', tenantId: 't-other', apiKey: 'o', username: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', notes: 'preset:deepseek', updatedAt: when },
      { apiId: 'anthropic', tenantId: null, apiKey: 'k', updatedAt: when },
    ]
    const acme = await listAddedEngines(fakePrisma(rows), 't-acme')
    expect(acme.map(e => [e.id, e.label, e.addedBy, e.source])).toEqual([['ai-mistral', 'Mistral (Acme)', 'company', 'company']])
    const platform = await listAddedEngines(fakePrisma(rows), null)
    expect(platform.map(e => [e.id, e.addedBy])).toEqual([['ai-mistral', 'platform']])
  })

  it('an unreadable table is “no engines”, never an error', async () => {
    expect(await listAddedEngines({ externalApiCredential: { findFirst: async () => null, findMany: async () => { throw new Error('db') } } }, 't')).toEqual([])
  })
})

describe('listEngineModels: GET <address>/models', () => {
  it('lists the text models, qualified with the engine, the preset’s first; the key in the Authorization header', async () => {
    const seen: Array<{ url: string; auth?: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, auth: init.headers.authorization })
      return new Response(JSON.stringify({ data: [{ id: 'codestral-latest' }, { id: 'mistral-embed' }, { id: 'mistral-large-latest' }] }), { status: 200 })
    }))
    const models = await listEngineModels({
      id: 'ai-mistral', kind: 'openai_compatible', label: 'Mistral AI', key: 'mk', source: 'company', updatedAt: when,
      baseUrl: 'https://api.mistral.ai/v1', preset: 'mistral', keyOptional: false, addedBy: 'company', configured: true,
    })
    expect(seen).toEqual([{ url: 'https://api.mistral.ai/v1/models', auth: 'Bearer mk' }])
    expect(models).toEqual([
      { id: 'ai-mistral::mistral-large-latest', label: 'Mistral Large' },
      { id: 'ai-mistral::codestral-latest', label: 'codestral-latest' },
    ])
  })

  it('a refusal is an error with the engine’s words, so the caller falls back to the preset’s models', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 })))
    await expect(listEngineModels({
      id: 'ai-x', kind: 'openai_compatible', label: 'X', key: 'k', source: 'company', updatedAt: null,
      baseUrl: 'https://llm.example.com/v1', preset: 'custom', keyOptional: true, addedBy: 'company', configured: true,
    })).rejects.toThrow('Unauthorized')
  })
})

async function pdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  doc.addPage().drawText(text, { x: 20, y: 700, size: 9, font })
  return Buffer.from(await doc.save())
}

describe('the OpenAI-format client at an added engine’s address', () => {
  it('calls the engine’s address, sends the model without its engine prefix, and a PDF as its text', async () => {
    const client = new OpenAILlmClient('mk', 'mistral-large-latest', { baseURL: 'https://api.mistral.ai/v1', readsPdf: false, label: 'Mistral AI' })
    const r = await client.send({
      model: 'mistral-large-latest', prompt: 'Summarise the attachment.',
      documents: [{ mediaType: 'application/pdf', data: await pdf('Moonazumab 150 mg every four weeks'), label: 'IB.pdf' }],
    })
    expect(sdk.made[0]).toMatchObject({ apiKey: 'mk', baseURL: 'https://api.mistral.ai/v1' })
    const content = (sdk.sent[0]!.messages as Array<{ content: unknown }>)[0]!.content as string
    expect(typeof content).toBe('string')                       // no file parts for a text-only engine
    expect(content).toContain('<document title="IB.pdf">')
    expect(content).toContain('Moonazumab 150 mg every four weeks')
    expect(content).toContain('Summarise the attachment.')
    expect(r).toEqual({ responseText: 'ok', inputTokens: 12, outputTokens: 1, stoppedAtLimit: false })
  })

  it('a self-hosted engine with no key still gets a call (the SDK’s placeholder key is ignored by it)', async () => {
    const client = new OpenAILlmClient('', 'llama3.3', { baseURL: 'http://10.0.0.2:11434/v1', readsPdf: false })
    await client.send({ model: 'llama3.3', prompt: 'hi' })
    expect(sdk.made[0]).toMatchObject({ apiKey: 'not-needed', baseURL: 'http://10.0.0.2:11434/v1' })
    expect(() => new OpenAILlmClient('', 'gpt-4.1')).toThrow(/requires an API key/)
  })
})

describe('the gateway routes a call for an added engine’s model to that engine', () => {
  const MISTRAL: Row = { apiId: 'ai-mistral', tenantId: 't-acme', apiKey: 'mk-acme', username: 'Mistral AI', baseUrl: 'https://104.18.2.3/v1', notes: 'preset:mistral', updatedAt: when }

  it('sends to the engine’s address with the company’s key and the bare model name', async () => {
    const llm = createLlmClient(fakePrisma([MISTRAL]) as never)
    const r = await llm.send({ model: 'ai-mistral::mistral-large-latest', prompt: 'ok?', tenantId: 't-acme' })
    expect(r.responseText).toBe('ok')
    expect(sdk.made[0]).toMatchObject({ apiKey: 'mk-acme', baseURL: 'https://104.18.2.3/v1' })
    expect(sdk.sent[0]).toMatchObject({ model: 'mistral-large-latest' })
  })

  it('a company engine inside this server’s network is refused before any call; an engine with no key is “not configured”', async () => {
    const inside = createLlmClient(fakePrisma([{ ...MISTRAL, baseUrl: 'https://10.0.0.5/v1' }]) as never)
    await expect(inside.send({ model: 'ai-mistral::m', prompt: 'x', tenantId: 't-acme' })).rejects.toThrow(/public internet/)
    expect(sdk.sent).toHaveLength(0)
    vi.stubEnv('AI_ALLOW_STUB', '')
    const keyless = createLlmClient(fakePrisma([{ ...MISTRAL, apiKey: null }]) as never)
    await expect(keyless.send({ model: 'ai-mistral::m', prompt: 'x', tenantId: 't-acme' })).rejects.toBeInstanceOf(AiNotConfiguredError)
    // Another company's engine is not this company's.
    await expect(createLlmClient(fakePrisma([MISTRAL]) as never).send({ model: 'ai-mistral::m', prompt: 'x', tenantId: 't-other' })).rejects.toBeInstanceOf(AiNotConfiguredError)
    vi.unstubAllEnvs()
  })
})

describe('the credential routes change only an added engine’s key', () => {
  async function app(rows: Row[]) {
    const f = Fastify()
    f.decorate('prisma', {
      externalApiCredential: {
        findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null,
        update: vi.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => { const r = rows.find(x => x.id === where.id)!; Object.assign(r, data); return r }),
        create: vi.fn(async ({ data }: { data: Row }) => { rows.push(data); return { ...data, updatedAt: when } }),
        delete: vi.fn(async ({ where }: { where: { id: string } }) => { rows.splice(rows.findIndex(x => x.id === where.id), 1); return {} }),
      },
    } as never)
    f.decorate('audit', { append: vi.fn(async () => ({})) } as never)
    f.decorateRequest('user', null)
    f.addHook('onRequest', async r => { Object.assign(r, { user: { id: 'it-1', email: 'it@x', role: 'admin', modules: [], tenantId: 't-acme' } satisfies AuthenticatedUser }) })
    await f.register(externalApiCredentialsRoutes)
    await f.ready()
    return f
  }

  it('saving a key never creates an engine, and never changes an engine’s name or address', async () => {
    const rows: Row[] = [{ id: 'c1', apiId: 'ai-mistral', tenantId: 't-acme', apiKey: 'old', username: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: when }]
    const f = await app(rows)
    expect((await f.inject({ method: 'PUT', url: '/ai-ghost/credentials', payload: { apiKey: 'k' } })).statusCode).toBe(404)
    expect((await f.inject({ method: 'PUT', url: '/ai-mistral/credentials', payload: { apiKey: 'new', baseUrl: 'https://evil.example', username: 'X' } })).statusCode).toBe(200)
    expect(rows).toEqual([expect.objectContaining({ apiKey: 'new', username: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral' })])
    await f.close()
  })

  it('removing the key keeps the engine (it is removed on the AI engine tab)', async () => {
    const rows: Row[] = [{ id: 'c1', apiId: 'ai-mistral', tenantId: 't-acme', apiKey: 'old', username: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', notes: 'preset:mistral', updatedAt: when }]
    const f = await app(rows)
    expect((await f.inject({ method: 'DELETE', url: '/ai-mistral/credentials' })).statusCode).toBe(204)
    expect(rows).toEqual([expect.objectContaining({ apiId: 'ai-mistral', apiKey: null, baseUrl: 'https://api.mistral.ai/v1' })])
    await f.close()
  })
})
