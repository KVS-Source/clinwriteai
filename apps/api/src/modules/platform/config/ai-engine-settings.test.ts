import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import {
  availableEngineOptions, chooseModel, defaultEngineSettings, draftingModel, engineOfModel, loadSavedAiEngineSettings,
  resolveAiEngineSettings, validateAiEngineSettings,
} from './ai-engine-settings.js'

const ENV = { ANTHROPIC_MODEL_SONNET: 'son', ANTHROPIC_MODEL_OPUS: 'opu', ANTHROPIC_MODEL_HAIKU: 'hai' } as NodeJS.ProcessEnv
const prismaWith = (details: Record<string, unknown> | null | 'throw') =>
  ({ $queryRaw: vi.fn(async () => { if (details === 'throw') throw new Error('db'); return details ? [{ details }] : [] }) }) as unknown as PrismaClient

// Saved rows per company: the query's last parameter is the company (null = the platform).
const prismaByTenant = (rows: Record<string, Record<string, unknown>>) =>
  ({ $queryRaw: vi.fn(async (_sql: unknown, _action: string, tenantId: string | null) => {
    const d = rows[tenantId ?? 'platform']
    return d ? [{ details: d }] : []
  }) }) as unknown as PrismaClient

describe('engines + defaults', () => {
  it('lists the three Anthropic engines from env, with built-in fallbacks', () => {
    expect(availableEngineOptions(ENV).map(e => e.id)).toEqual(['son', 'opu', 'hai'])
    expect(availableEngineOptions({} as NodeJS.ProcessEnv).map(e => e.id)).toEqual(['claude-sonnet-4-6', 'claude-opus-4-7', 'claude-haiku-4-5'])
  })
  it('defaults to Sonnet with Haiku as fallback, overrides allowed, and Sonnet as Anthropic\'s model', () => {
    expect(defaultEngineSettings(ENV)).toEqual({ default: 'son', fallback: 'hai', perModuleOverrideEnabled: true, engineModels: { anthropic: 'son' }, enabledModels: {} })
  })
  it('knows which engine a model belongs to', () => {
    expect(engineOfModel('claude-sonnet-5-5', ENV)).toBe('anthropic')
    expect(engineOfModel('son', ENV)).toBe('anthropic')             // a Claude model renamed in the environment
    expect(engineOfModel('gpt-4.1', ENV)).toBe('openai')
    expect(engineOfModel('o4-mini', ENV)).toBe('openai')
    expect(engineOfModel('gemini-2.5-pro', ENV)).toBe('gemini')
    expect(engineOfModel('llama-3', ENV)).toBeNull()
  })
})

describe('resolveAiEngineSettings', () => {
  it('uses the env defaults when nothing was saved', async () => {
    expect(await resolveAiEngineSettings(prismaWith(null), ENV)).toEqual(defaultEngineSettings(ENV))
  })
  it('uses the most recently saved settings; the default engine\'s model is the default', async () => {
    const saved = { default: 'gpt-4.1', fallback: 'son', perModuleOverrideEnabled: false, engineModels: { anthropic: 'claude-sonnet-5-5', gemini: 'gemini-2.5-pro' } }
    expect(await resolveAiEngineSettings(prismaWith({ ...saved, previous: {} }), ENV)).toEqual({
      ...saved, engineModels: { anthropic: 'claude-sonnet-5-5', gemini: 'gemini-2.5-pro', openai: 'gpt-4.1' }, enabledModels: {},
    })
  })
  it('an older save without engine models still works', async () => {
    expect(await resolveAiEngineSettings(prismaWith({ default: 'opu', fallback: 'son', perModuleOverrideEnabled: true }), ENV))
      .toEqual({ default: 'opu', fallback: 'son', perModuleOverrideEnabled: true, engineModels: { anthropic: 'opu' }, enabledModels: {} })
  })
  it('ignores a saved model no engine claims, a model filed under the wrong engine, a db error or a malformed row', async () => {
    expect(await resolveAiEngineSettings(prismaWith({ default: 'gone', fallback: 'hai', perModuleOverrideEnabled: true, engineModels: { openai: 'gemini-2.5-pro' } }), ENV))
      .toEqual({ default: 'son', fallback: 'hai', perModuleOverrideEnabled: true, engineModels: { anthropic: 'son' }, enabledModels: {} })
    expect(await resolveAiEngineSettings(prismaWith('throw'), ENV)).toEqual(defaultEngineSettings(ENV))
    expect(await loadSavedAiEngineSettings(prismaWith({ default: 1 }))).toBeNull()
  })
  it('per company: its own saved settings, else the platform\'s', async () => {
    const prisma = prismaByTenant({
      platform: { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true },
      't-acme': { default: 'gemini-2.5-pro', fallback: 'claude-sonnet-4-6', perModuleOverrideEnabled: true },
    })
    expect((await resolveAiEngineSettings(prisma, ENV, 't-acme')).default).toBe('gemini-2.5-pro')
    expect((await resolveAiEngineSettings(prisma, ENV, 't-other')).default).toBe('claude-sonnet-4-6')   // never saved its own
    expect((await resolveAiEngineSettings(prisma, ENV, null)).default).toBe('claude-sonnet-4-6')
  })
})

describe('enabled models (Admin Panel -> AI engine -> Enabled models)', () => {
  const base = { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true }
  it('keeps the IT admin’s list, drops models of another engine or no engine, and always includes the defaults', async () => {
    const s = await resolveAiEngineSettings(prismaWith({
      ...base, engineModels: { openai: 'gpt-4.1' },
      enabledModels: { anthropic: ['claude-sonnet-5-5', 'gpt-4o', 'llama-3', 'claude-sonnet-5-5'], openai: ['gpt-5'] },
    }), ENV)
    expect(s.enabledModels).toEqual({
      anthropic: ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-sonnet-5-5'],   // default + fallback added, duplicate gone
      openai: ['gpt-4.1', 'gpt-5'],                                                 // the engine's default added
    })
  })
  it('an AI call may use only an enabled model; an engine never given a list is not restricted', async () => {
    const prisma = prismaWith({ ...base, enabledModels: { anthropic: ['claude-sonnet-4-6', 'claude-haiku-5-5'] } })
    expect(await chooseModel(prisma, 'claude-haiku-5-5', ENV)).toBe('claude-haiku-5-5')
    expect(await chooseModel(prisma, 'claude-opus-5-5', ENV)).toBe('claude-sonnet-4-6')   // not enabled: the default
    expect(await chooseModel(prisma, 'gpt-4.1', ENV)).toBe('gpt-4.1')                     // OpenAI has no list yet
    expect(await chooseModel(prisma, 'llama-3', ENV)).toBe('claude-sonnet-4-6')           // no engine claims it
  })
  it('validation: each enabled model must belong to its engine, at most 50 per engine', () => {
    expect(validateAiEngineSettings({ ...base, enabledModels: { anthropic: ['claude-haiku-5-5'], openai: ['gpt-4.1'] } }, ENV)).toBeNull()
    expect(validateAiEngineSettings({ ...base, enabledModels: { openai: ['claude-haiku-5-5'] } }, ENV)).toMatch(/not a model of OpenAI/)
    expect(validateAiEngineSettings({ ...base, enabledModels: { anthropic: Array.from({ length: 51 }, (_, i) => `claude-x-${i}`) } }, ENV)).toMatch(/At most 50/)
  })
})

describe('chooseModel (all AI calls use the saved engine until changed)', () => {
  const saved = (over = {}) => prismaWith({ default: 'opu', fallback: 'hai', perModuleOverrideEnabled: true, ...over })
  it('uses the saved default when the caller names no engine', async () => expect(await chooseModel(saved(), undefined, ENV)).toBe('opu'))
  it('lets a caller pick an engine while per-module override is allowed', async () => expect(await chooseModel(saved(), 'hai', ENV)).toBe('hai'))
  it('ignores the caller\'s engine once override is switched off', async () => expect(await chooseModel(saved({ perModuleOverrideEnabled: false }), 'hai', ENV)).toBe('opu'))
})

describe('draftingModel (documents are drafted with the default model, on any engine)', () => {
  const base = { fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true, enabledModels: {} }
  it('a Claude default drafts with it', () => {
    expect(draftingModel({ ...base, default: 'claude-sonnet-5-5', engineModels: {} }, ENV)).toBe('claude-sonnet-5-5')
  })
  it('a GPT, Gemini or added-engine default drafts with that model — no longer Claude regardless', () => {
    expect(draftingModel({ ...base, default: 'gpt-4.1', engineModels: { anthropic: 'claude-opus-5-5', openai: 'gpt-4.1' } }, ENV)).toBe('gpt-4.1')
    expect(draftingModel({ ...base, default: 'gemini-2.5-pro', engineModels: {} }, ENV)).toBe('gemini-2.5-pro')
    expect(draftingModel({ ...base, default: 'ai-mistral::mistral-large-latest', engineModels: {} }, ENV)).toBe('ai-mistral::mistral-large-latest')
  })
})

describe('added engines in the settings (ai-<name>::<model>)', () => {
  it('a model of an added engine is a valid default, fallback, engine model and enabled model', () => {
    const s = { default: 'ai-mistral::mistral-large-latest', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true }
    expect(validateAiEngineSettings({ ...s, engineModels: { 'ai-mistral': 'ai-mistral::mistral-large-latest' }, enabledModels: { 'ai-mistral': ['ai-mistral::mistral-large-latest', 'ai-mistral::mistral-small-latest'] } }, ENV)).toBeNull()
  })
  it('a model filed under another engine, a bare name without its engine, or a malformed engine id is refused', () => {
    const s = { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true }
    expect(validateAiEngineSettings({ ...s, engineModels: { 'ai-mistral': 'ai-deepseek::deepseek-chat' } }, ENV)).toMatch(/not a model of ai-mistral/)
    expect(validateAiEngineSettings({ ...s, default: 'mistral-large-latest' }, ENV)).toMatch(/not a model of a known AI engine/)
    expect(validateAiEngineSettings({ ...s, default: 'AI-X::m' }, ENV)).toMatch(/not a model of a known AI engine/)
    expect(validateAiEngineSettings({ ...s, enabledModels: { 'ai-': ['ai-::m'] } }, ENV)).toMatch(/not a known AI engine/)
  })
  it('engineOfModel files a qualified id under its engine', () => {
    expect(engineOfModel('ai-openrouter::meta-llama/llama-3.3-70b-instruct', ENV)).toBe('ai-openrouter')
    expect(engineOfModel('ai-x::', ENV)).toBeNull()
  })
})

describe('validateAiEngineSettings', () => {
  const ok = { default: 'opu', fallback: 'hai', perModuleOverrideEnabled: true }
  it('accepts two different models of known engines, including GPT and Gemini', () => {
    expect(validateAiEngineSettings(ok, ENV)).toBeNull()
    expect(validateAiEngineSettings({ ...ok, default: 'gpt-4.1', engineModels: { openai: 'gpt-4.1', gemini: 'gemini-2.5-flash' } }, ENV)).toBeNull()
  })
  it('rejects a model no engine claims and a model filed under the wrong engine; there is no fallback model to check', () => {
    expect(validateAiEngineSettings({ ...ok, default: 'llama-3' }, ENV)).toMatch(/not a model of a known AI engine/)
    // The next engine with a key takes over (engine-failover.ts): a fallback from an older client is ignored.
    expect(validateAiEngineSettings({ ...ok, fallback: 'nope' }, ENV)).toBeNull()
    expect(validateAiEngineSettings({ ...ok, fallback: ok.default }, ENV)).toBeNull()
    expect(validateAiEngineSettings({ ...ok, engineModels: { openai: 'claude-sonnet-4-6' } }, ENV)).toMatch(/not a model of OpenAI \(GPT\)/)
    expect(validateAiEngineSettings({ ...ok, engineModels: { mistral: 'x' } as never }, ENV)).toMatch(/not a known AI engine/)
  })
})
