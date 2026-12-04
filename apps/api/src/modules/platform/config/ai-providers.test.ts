// The AI engines: which engine a model belongs to, the company-then-platform key rule, and reading each engine's
// own model list (SDKs and fetch faked; no network).

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    models = {
      // Newest first, as Anthropic lists them: snapshots, aliases and older generations mixed.
      list: async function* () {
        yield { id: 'claude-opus-4-1-20250805', display_name: 'Claude Opus 4.1' }
        yield { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5' }
        yield { id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku 4.5' }
        yield { id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }
        yield { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5' }
        yield { id: 'claude-3-5-haiku-20241022', display_name: 'Claude Haiku 3.5' }
        yield { id: 'claude-3-haiku-20240307', display_name: 'Claude Haiku 3' }
      },
    }
  },
}))
vi.mock('openai', () => ({
  default: class {
    models = {
      list: async function* () {
        for (const id of ['gpt-4.1', 'text-embedding-3-large', 'gpt-4o-realtime-preview', 'whisper-1', 'o4-mini', 'dall-e-3', 'gpt-4o-mini-tts']) yield { id }
      },
    }
  },
}))

const { AI_PROVIDERS, listProviderModels, providerOf, resolveProviderKey, tidyModelList } = await import('./ai-providers.js')

afterEach(() => vi.unstubAllGlobals())

describe('providerOf', () => {
  it('files each model id under its engine', () => {
    expect(providerOf('claude-sonnet-4-6')).toBe('anthropic')
    expect(providerOf('gpt-4.1')).toBe('openai')
    expect(providerOf('o3')).toBe('openai')
    expect(providerOf('chatgpt-4o-latest')).toBe('openai')
    expect(providerOf('gemini-2.5-flash')).toBe('gemini')
    expect(providerOf('llama-3')).toBeNull()
    expect(providerOf('')).toBeNull()
  })
  it('every built-in option belongs to its own engine, and each engine\'s default is one of them', () => {
    for (const p of AI_PROVIDERS) {
      for (const m of p.models) expect(providerOf(m.id)).toBe(p.id)
      expect(p.models.map(m => m.id)).toContain(p.defaultModel)
    }
  })
})

describe('resolveProviderKey: the company\'s own key, else the platform key', () => {
  const prisma = (rows: Array<{ apiId: string; tenantId: string | null; apiKey: string | null }>) => ({
    externalApiCredential: {
      findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) =>
        rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null,
    },
  }) as never

  it('prefers the company key, falls back to the platform key, and never uses another company\'s key', async () => {
    const db = prisma([
      { apiId: 'openai', tenantId: null, apiKey: 'platform-key' },
      { apiId: 'openai', tenantId: 't-acme', apiKey: 'acme-key' },
      { apiId: 'gemini', tenantId: 't-other', apiKey: 'other-key' },
    ])
    expect(await resolveProviderKey(db, 'openai', 't-acme')).toMatchObject({ key: 'acme-key', source: 'company' })
    expect(await resolveProviderKey(db, 'openai', 't-beta')).toMatchObject({ key: 'platform-key', source: 'platform' })
    expect(await resolveProviderKey(db, 'openai', null)).toMatchObject({ key: 'platform-key', source: 'platform' })
    expect(await resolveProviderKey(db, 'gemini', 't-acme')).toMatchObject({ key: '', source: null })
  })

  it('a blank company key does not hide the platform key, and a db error is "no key"', async () => {
    const db = prisma([{ apiId: 'anthropic', tenantId: 't-acme', apiKey: '  ' }, { apiId: 'anthropic', tenantId: null, apiKey: 'p' }])
    expect(await resolveProviderKey(db, 'anthropic', 't-acme')).toMatchObject({ key: 'p', source: 'platform' })
    const broken = { externalApiCredential: { findFirst: async () => { throw new Error('db') } } } as never
    expect(await resolveProviderKey(broken, 'anthropic', 't-acme')).toEqual({ key: '', source: null, updatedAt: null })
  })
})

describe('listProviderModels: the engine\'s own list', () => {
  it('Claude: tidied like the GPT list — recommended first, no dated duplicate of a listed name, no Claude 3', async () => {
    expect(await listProviderModels('anthropic', 'k')).toEqual([
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'claude-opus-4-1-20250805', label: 'Claude Opus 4.1' },   // only listed dated: kept
    ])
  })

  it('OpenAI: only the models that answer text prompts (no embeddings, speech, images or realtime)', async () => {
    expect((await listProviderModels('openai', 'k')).map(m => m.id)).toEqual(['gpt-4.1', 'o4-mini'])
  })

  it('tidyModelList: dated snapshots collapse into the plain name, older generations go, any engine', () => {
    expect(tidyModelList('openai', [
      { id: 'gpt-4o-2024-08-06', label: 'gpt-4o-2024-08-06' }, { id: 'gpt-4o', label: 'gpt-4o' },
      { id: 'gpt-3.5-turbo', label: 'gpt-3.5-turbo' }, { id: 'gpt-4.1', label: 'gpt-4.1' }, { id: 'gpt-4-turbo', label: 'gpt-4-turbo' },
    ]).map(m => [m.id, m.label])).toEqual([['gpt-4.1', 'GPT-4.1'], ['gpt-4o', 'GPT-4o']])
    expect(tidyModelList('gemini', [
      { id: 'gemini-2.5-pro-001', label: 'Gemini 2.5 Pro 001' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }, { id: 'gemini-1.5-pro', label: 'Gemini 1.5 Pro' },
    ]).map(m => m.id)).toEqual(['gemini-2.5-pro'])
  })

  it('Gemini: models that generate content, key sent in a header (never in the URL)', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: { headers: Record<string, string> }) => new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
      ],
    }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await listProviderModels('gemini', 'AIza-SECRET')).toEqual([{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }])
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).not.toContain('AIza-SECRET')
    expect(init.headers['x-goog-api-key']).toBe('AIza-SECRET')
  })

  it('Gemini refusing the key: an error with the engine\'s reason', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 })))
    await expect(listProviderModels('gemini', 'bad')).rejects.toThrow('API key not valid.')
  })

  it('no answer in time: an error, so the caller falls back to the built-in options', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    await expect(listProviderModels('gemini', 'k', 20)).rejects.toThrow(/No answer within/)
  })
})
