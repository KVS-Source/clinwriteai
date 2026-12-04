// The worker's drafting model and key follow Admin Panel -> AI engine for the project's company: the default model,
// on whichever engine it is (Claude, GPT, Gemini or an added engine).
// (The worker has no test runner of its own.) It used to read an audit action nothing writes ('ai.engine_saved'),
// so a saved engine never reached drafting.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { projectTenantId, resolveDraftModel } from '../../../../../worker/src/ai-engine-settings.js'
import { resolveAnthropicKey } from '../../../../../worker/src/jobs/resolve-anthropic-key.js'

afterEach(() => vi.unstubAllEnvs())

// Saved settings per company: the query's parameters are (action, tenantId).
const prismaSaved = (rows: Record<string, Record<string, unknown>>) => {
  const actions: string[] = []
  return {
    actions,
    prisma: {
      $queryRaw: vi.fn(async (_sql: unknown, action: string, tenantId: string | null) => {
        actions.push(action)
        const d = rows[tenantId ?? 'platform']
        return d ? [{ details: d }] : []
      }),
      project: { findUnique: vi.fn(async () => ({ tenantId: 't-acme' })) },
    } as never,
  }
}

describe('resolveDraftModel', () => {
  it('reads what the Admin Panel saves (ai_engine_config_saved), the company\'s own first', async () => {
    const { prisma, actions } = prismaSaved({
      platform: { default: 'claude-sonnet-4-6' },
      't-acme': { default: 'claude-sonnet-5-5' },
    })
    expect(await resolveDraftModel(prisma, 't-acme')).toBe('claude-sonnet-5-5')
    expect(await resolveDraftModel(prisma, 't-other')).toBe('claude-sonnet-4-6')
    expect(new Set(actions)).toEqual(new Set(['ai_engine_config_saved']))
  })

  it('drafts with the default model on any engine — GPT, Gemini or an added engine — and gives the fallback when asked', async () => {
    expect(await resolveDraftModel(prismaSaved({ platform: { default: 'gpt-4.1', fallback: 'gemini-2.5-pro', engineModels: { anthropic: 'claude-opus-5-5' } } }).prisma, null)).toBe('gpt-4.1')
    expect(await resolveDraftModel(prismaSaved({ platform: { default: 'ai-mistral::mistral-large-latest', fallback: 'claude-haiku-4-5' } }).prisma, null)).toBe('ai-mistral::mistral-large-latest')
    expect(await resolveDraftModel(prismaSaved({ platform: { default: 'gemini-2.5-pro', fallback: 'claude-haiku-4-5' } }).prisma, null, { withFallback: true }))
      .toEqual({ model: 'gemini-2.5-pro', fallback: 'claude-haiku-4-5' })
  })

  it('nothing saved, or no model of a known engine in it: ANTHROPIC_DRAFT_MODEL, else Sonnet 4.6', async () => {
    vi.stubEnv('ANTHROPIC_DRAFT_MODEL', '')
    expect(await resolveDraftModel(prismaSaved({}).prisma, 't-acme')).toBe('claude-sonnet-4-6')
    vi.stubEnv('ANTHROPIC_DRAFT_MODEL', 'claude-haiku-5-5')
    expect(await resolveDraftModel(prismaSaved({ platform: { default: 'mistral-large', fallback: 'ai-::x' } }).prisma, null)).toBe('claude-haiku-5-5')
  })

  it('a failing lookup never stops a draft', async () => {
    vi.stubEnv('ANTHROPIC_DRAFT_MODEL', '')
    const broken = { $queryRaw: vi.fn(async () => { throw new Error('db') }) } as never
    expect(await resolveDraftModel(broken, 't-acme')).toBe('claude-sonnet-4-6')
  })
})

describe('the drafter\'s company and Claude key', () => {
  it('projectTenantId: the project\'s company; null when it has none or can\'t be read', async () => {
    expect(await projectTenantId({ project: { findUnique: async () => ({ tenantId: 't-acme' }) } } as never, 'p1')).toBe('t-acme')
    expect(await projectTenantId({ project: { findUnique: async () => ({ tenantId: null }) } } as never, 'p1')).toBeNull()
    expect(await projectTenantId({ project: { findUnique: async () => { throw new Error('db') } } } as never, 'p1')).toBeNull()
    expect(await projectTenantId({} as never, null)).toBeNull()
  })

  it('resolveAnthropicKey: the company\'s own key, else the platform key, never another company\'s', async () => {
    const rows = [
      { apiId: 'anthropic', tenantId: null as string | null, apiKey: 'platform' },
      { apiId: 'anthropic', tenantId: 't-acme', apiKey: 'acme' },
      { apiId: 'anthropic', tenantId: 't-other', apiKey: 'other' },
    ]
    const prisma = { externalApiCredential: { findFirst: async ({ where }: { where: { apiId: string; tenantId: string | null } }) => rows.find(r => r.apiId === where.apiId && r.tenantId === where.tenantId) ?? null } }
    expect(await resolveAnthropicKey(prisma, 't-acme')).toBe('acme')
    expect(await resolveAnthropicKey(prisma, 't-beta')).toBe('platform')
    expect(await resolveAnthropicKey(prisma)).toBe('platform')
  })
})
