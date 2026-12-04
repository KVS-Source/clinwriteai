// Admin Panel -> AI engine -> Add engine: the IT admin adds engines beyond Claude, GPT and Gemini — one ClinWriteAI
// knows (its address filled in) or any other OpenAI-compatible engine at its own address. The new engine gets a card
// like the built-in ones (key, Test connection, Enabled models), can be made the default — then documents are drafted
// with it, from the sources' text — and can be deleted. Claude, GPT and Gemini can be deleted too (not the default),
// and brought back with Add engine.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/67-add-ai-engine.spec.ts
//
// Everything is answered inside the page; nothing reaches the API or an AI engine.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const CONFIG = {
  clientId: 'T-A', clientName: 'Acme Oncology', plan: null, planStartDate: null, renewalDate: null, contractedTokensPerMonth: null, currency: 'USD',
  aiEngine: {
    default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-4-6' },
    availableEngines: [], lastTested: null, lastTestedLatencyMs: null, lastTestedStatus: 'never-tested',
  },
  seats: { used: 9, total: 50 }, paymentGateways: [], externalApis: [], featureFlags: [],
}

const CLAUDE = {
  id: 'anthropic', label: 'Anthropic (Claude)', keyUrl: 'console.anthropic.com → API keys', keyPlaceholder: 'sk-ant-…',
  key: { hasKey: true, masked: '••••', source: 'platform', updatedAt: '2026-11-20T05:39:00Z' }, configured: true, readsPdf: true, added: null,
  defaultModel: 'claude-sonnet-4-6', enabledModels: ['claude-sonnet-4-6', 'claude-haiku-4-5'], isDefault: true,
  models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }, { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' }], lastTest: null,
  removable: true,
}

const GPT = {
  id: 'openai', label: 'OpenAI (GPT)', keyUrl: 'platform.openai.com → API keys', keyPlaceholder: 'sk-…',
  key: { hasKey: true, masked: '••••9876', source: 'company', updatedAt: '2026-12-01T10:00:00Z' }, configured: true, readsPdf: true, added: null,
  defaultModel: 'gpt-4.1', enabledModels: ['gpt-4.1'], isDefault: false,
  models: [{ id: 'gpt-4.1', label: 'GPT-4.1' }], lastTest: null, removable: true,
}

const PRESETS = [
  { id: 'mistral', label: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', keyUrl: 'console.mistral.ai → API keys', keyPlaceholder: 'Mistral API key', keyOptional: false, editableUrl: false, defaultModel: 'mistral-large-latest',
    models: [{ id: 'mistral-large-latest', label: 'Mistral Large' }, { id: 'mistral-small-latest', label: 'Mistral Small' }], note: 'EU-hosted models from Paris.' },
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', keyUrl: 'platform.deepseek.com → API keys', keyPlaceholder: 'sk-…', keyOptional: false, editableUrl: false, defaultModel: 'deepseek-chat',
    models: [{ id: 'deepseek-chat', label: 'DeepSeek Chat' }], note: null },
  { id: 'self-hosted', label: 'Self-hosted (Ollama, vLLM)', baseUrl: 'http://localhost:11434/v1', keyUrl: 'your own server', keyPlaceholder: 'Key, if your server needs one', keyOptional: true, editableUrl: true, defaultModel: 'llama3.3',
    models: [{ id: 'llama3.3', label: 'Llama 3.3' }], note: 'An open model on your own server.' },
  { id: 'custom', label: 'Other engine (OpenAI-compatible)', baseUrl: '', keyUrl: 'the engine’s own console', keyPlaceholder: 'if the engine needs one', keyOptional: true, editableUrl: true, defaultModel: '',
    models: [], note: 'Any engine that answers OpenAI’s chat-completions format.' },
]

async function open(page: Page, opts: { withGpt?: boolean } = {}) {
  await page.addInitScript(({ config, claude, gpt, presets }) => {
    const me = { id: 'u-it', email: 'it@x.test', name: 'Ira IT', role: 'tenant-admin', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: 'T-A' }
    localStorage.setItem('clinwrite.uiLanguage', 'en')
    localStorage.setItem('clinwrite.demo.currentUserId', me.id)
    const w = window as unknown as { __calls: Array<{ method: string; path: string; body: unknown }> }
    w.__calls = []
    // The engines the company added in this page (the server keeps them as ExternalApiCredential rows).
    const added: Array<{ id: string; label: string; preset: string; baseUrl: string; hasKey: boolean }> = []
    // Built-in engines on the list (GPT only in the tests that ask for it), and the ones deleted.
    const builtIn = gpt ? [claude, gpt] : [claude]
    const deleted = new Set<string>()
    let settings = { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-4-6' } as Record<string, string>, enabledModels: {} as Record<string, string[]> }
    const view = () => ({
      scope: 'company', settings, draftingModel: settings.default, presets,
      deletedEngines: builtIn.filter(b => deleted.has(b.id)).map(b => ({ id: b.id, label: b.label })),
      engines: [
        ...builtIn.filter(b => !deleted.has(b.id)).map(b => ({ ...b, isDefault: b.id === 'anthropic' ? settings.default.startsWith('claude-') : settings.default.startsWith('gpt-') })),
        ...added.map(a => {
          const p = presets.find(x => x.id === a.preset)!
          const def = settings.engineModels[a.id] ?? (p.defaultModel ? `${a.id}::${p.defaultModel}` : '')
          return {
            id: a.id, label: a.label, keyUrl: p.keyUrl, keyPlaceholder: p.keyPlaceholder,
            key: a.hasKey ? { hasKey: true, masked: '••••ab12', source: 'company', updatedAt: '2026-12-04T05:00:00Z' } : { hasKey: false, masked: null, source: null, updatedAt: null },
            configured: a.hasKey || p.keyOptional, readsPdf: false,
            defaultModel: def, enabledModels: settings.enabledModels[a.id] ?? (def ? [def] : []),
            models: p.models.map(m => ({ id: `${a.id}::${m.id}`, label: m.label })),
            isDefault: settings.default.startsWith(`${a.id}::`), lastTest: null, removable: true,
            added: { preset: a.preset, baseUrl: a.baseUrl, addedBy: 'company', keyOptional: p.keyOptional, removable: true },
          }
        }),
      ],
    })
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const p = new URL(url, location.origin).pathname
      if (p.startsWith('/src/') || p.startsWith('/node_modules/') || p.startsWith('/@')) return real(input, init)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : null
      w.__calls.push({ method, path: p, body })
      if (p.endsWith('/auth/me')) return json(me)
      if (p.endsWith('/admin/config')) return json(config)
      if (p.endsWith('/admin/ai-engines') && method === 'GET') return json(view())
      if (p.endsWith('/admin/ai-engines') && method === 'POST') {
        if (deleted.has(body.preset)) { deleted.delete(body.preset); return json({ id: body.preset, label: builtIn.find(b => b.id === body.preset)!.label }, 201) }
        const preset = presets.find(x => x.id === body.preset)!
        const label = body.label || preset.label
        if (added.some(a => a.label.toLowerCase() === label.toLowerCase())) return json({ error: 'engine_exists', message: `An engine named “${label}” is already added.` }, 409)
        const baseUrl = preset.editableUrl ? body.baseUrl : preset.baseUrl
        if (!/^https:\/\//.test(baseUrl)) return json({ error: 'validation', message: 'A company’s engine must be on the public internet, not on a local or internal address.' }, 400)
        const id = `ai-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}`
        added.push({ id, label, preset: preset.id, baseUrl, hasKey: !!body.apiKey })
        return json({ id, label }, 201)
      }
      const del = /\/admin\/ai-engines\/([\w-]+)$/.exec(p)
      if (del && method === 'DELETE') {
        if (del[1].startsWith('ai-')) added.splice(added.findIndex(a => a.id === del[1]), 1)
        else deleted.add(del[1])
        return new Response(null, { status: 204 })
      }
      if (/\/admin\/ai-engines\/[\w-]+\/models$/.test(p)) return json({ source: 'catalog', models: [], message: 'Save a key to see every model it can use.' })
      if (/\/admin\/ai-engines\/ai-[\w-]+\/test$/.test(p)) {
        return json({ status: 'connected', model: body?.model, latency: 510, message: null, testedAt: '2026-12-04T06:00:00Z', provider: p.split('/').at(-2), keyTested: 'saved' })
      }
      if (p.endsWith('/admin/config/ai-engine')) { settings = { ...settings, ...body }; return json(body) }
      return json([])
    }
  }, { config: CONFIG, claude: CLAUDE, gpt: opts.withGpt ? GPT : null, presets: PRESETS })
  await page.goto('/admin')
  await page.locator('[data-settings-tab="ai-engine"]').click({ timeout: 60_000 })
  await expect(page.locator('[data-engine-card]')).toHaveCount(opts.withGpt ? 2 : 1, { timeout: 60_000 })
}

const card = (page: Page, id: string) => page.locator(`[data-engine-card="${id}"]`)
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: Array<{ method: string; path: string; body: unknown }> }).__calls)

test('Add engine: pick Mistral, paste the key — a new card with its address, its models, Test connection and Remove', async ({ page }) => {
  await open(page)
  await page.locator('[data-add-engine-button]').click()
  const panel = page.locator('[data-add-engine-panel]')
  await expect(panel.locator('[data-add-engine-preset]')).toHaveCount(4)
  await panel.locator('[data-add-engine-preset="mistral"]').click()
  await expect(panel.locator('[data-add-engine-preset="mistral"]')).toHaveAttribute('aria-checked', 'true')
  // A known engine's address is filled in and fixed; its name is prefilled.
  await expect(panel.locator('[data-add-engine-url-fixed]')).toHaveText('https://api.mistral.ai/v1')
  await expect(panel.locator('[data-add-engine-name]')).toHaveValue('Mistral AI')
  await expect(panel.locator('[data-add-engine-text-only]')).toHaveCount(0)
  // The key is required for Mistral.
  await panel.locator('[data-add-engine-submit]').click()
  await expect(panel.locator('[data-add-engine-error]')).toBeVisible()
  await panel.locator('[data-add-engine-key]').fill('mistral-key-ab12')
  await panel.locator('[data-add-engine-submit]').click()

  await expect(page.locator('[data-add-engine-done]')).toContainText('Mistral AI was added')
  await expect.poll(async () => (await calls(page)).find(c => c.method === 'POST' && c.path.endsWith('/admin/ai-engines'))?.body)
    .toEqual({ preset: 'mistral', label: 'Mistral AI', apiKey: 'mistral-key-ab12' })
  const mistral = card(page, 'ai-mistral-ai')
  await expect(mistral).toBeVisible()
  await expect(mistral.locator('[data-engine-base-url]')).toHaveText('https://api.mistral.ai/v1')
  await expect(mistral.locator('[data-engine-added-by="company"]')).toBeVisible()
  await expect(mistral.locator('[data-engine-text-only]')).toBeVisible()
  await expect(mistral.locator('[data-engine-key-masked]')).toHaveText('••••ab12')
  await expect(mistral.locator('[data-engine-model-chip="ai-mistral-ai::mistral-large-latest"]')).toContainText('Mistral Large')

  await mistral.locator('[data-engine-test-button]').click()
  await expect(mistral.locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'connected')
  await expect.poll(async () => (await calls(page)).find(c => c.path.endsWith('/ai-engines/ai-mistral-ai/test'))?.body).toEqual({ model: 'ai-mistral-ai::mistral-large-latest' })

  // A model the list doesn't have is typed by its own name; the engine is added to its id.
  await mistral.locator('[data-engine-models-toggle]').click()
  await mistral.locator('[data-engine-model-search]').fill('codestral-latest')
  await mistral.locator('[data-engine-model-option="ai-mistral-ai::codestral-latest"][data-group="add"]').click()
  await page.keyboard.press('Escape')
  await expect(mistral.locator('[data-engine-model-chip="ai-mistral-ai::codestral-latest"]')).toContainText('codestral-latest')

  // Delete the engine (the button in the card's corner).
  page.once('dialog', d => void d.accept())
  await mistral.locator('[data-engine-delete]').click()
  await expect(page.locator('[data-engine-card]')).toHaveCount(1)
  expect((await calls(page)).some(c => c.method === 'DELETE' && c.path.endsWith('/admin/ai-engines/ai-mistral-ai'))).toBe(true)
})

test('an added engine made the default drafts the documents, from the sources’ text; Save sends its model', async ({ page }) => {
  await open(page)
  await page.locator('[data-add-engine-button]').click()
  await page.locator('[data-add-engine-preset="deepseek"]').click()
  await page.locator('[data-add-engine-key]').fill('sk-deep')
  await page.locator('[data-add-engine-submit]').click()
  const deepseek = card(page, 'ai-deepseek')
  await expect(deepseek).toBeVisible()

  await deepseek.locator('[data-make-default]').click()
  await expect(deepseek).toHaveAttribute('data-engine-active', 'true')
  await expect(page.locator('[data-drafting-note]')).toContainText('DeepSeek Chat — DeepSeek')
  await expect(page.locator('[data-drafting-text-only]')).toContainText('DeepSeek reads the sources’ text')
  // The engine holding the default can't be deleted until another is the default.
  await expect(deepseek.locator('[data-engine-delete]')).toHaveAttribute('data-blocked', 'true')
  await deepseek.locator('[data-engine-delete]').click({ force: true })   // aria-disabled: it explains instead of deleting
  await expect(deepseek.locator('[role="alert"]')).toContainText('Make another engine the default and save, then delete this one')
  expect((await calls(page)).some(c => c.method === 'DELETE')).toBe(false)

  await page.locator('[data-save-changes]').click()
  await expect.poll(async () => (await calls(page)).find(c => c.method === 'PUT' && c.path.endsWith('/admin/config/ai-engine'))?.body).toMatchObject({
    default: 'ai-deepseek::deepseek-chat',
    engineModels: { 'ai-deepseek': 'ai-deepseek::deepseek-chat' },
  })
})

test('Other engine: name and address required; a company’s self-hosted engine needs a public https address; a duplicate name is refused', async ({ page }) => {
  await open(page)
  await page.locator('[data-add-engine-button]').click()
  const panel = page.locator('[data-add-engine-panel]')

  await panel.locator('[data-add-engine-preset="custom"]').click()
  await panel.locator('[data-add-engine-submit]').click()
  await expect(panel.locator('[data-add-engine-error]')).toContainText('name')
  await panel.locator('[data-add-engine-name]').fill('Azure OpenAI EU')
  await panel.locator('[data-add-engine-submit]').click()
  await expect(panel.locator('[data-add-engine-error]')).toContainText('address')

  // Self-hosted for a company: the platform's localhost default is not offered, and a local address is refused.
  await panel.locator('[data-add-engine-preset="self-hosted"]').click()
  await expect(panel.locator('[data-add-engine-url]')).toHaveValue('')
  await panel.locator('[data-add-engine-url]').fill('http://localhost:11434/v1')
  await panel.locator('[data-add-engine-submit]').click()
  await expect(panel.locator('[data-add-engine-error]')).toContainText('public internet')

  await panel.locator('[data-add-engine-preset="custom"]').click()
  await panel.locator('[data-add-engine-name]').fill('Azure OpenAI EU')
  await panel.locator('[data-add-engine-url]').fill('https://acme-eu.openai.azure.com/openai/v1')
  await panel.locator('[data-add-engine-key]').fill('az-key')
  await panel.locator('[data-add-engine-submit]').click()
  const azure = card(page, 'ai-azure-openai-eu')
  await expect(azure).toBeVisible()
  // A custom engine has no models yet: Test connection waits for one.
  await expect(azure.locator('[data-engine-test-button]')).toBeDisabled()

  await page.locator('[data-add-engine-button]').click()
  await panel.locator('[data-add-engine-preset="custom"]').click()
  await panel.locator('[data-add-engine-name]').fill('azure openai eu')
  await panel.locator('[data-add-engine-url]').fill('https://other.example.com/v1')
  await panel.locator('[data-add-engine-submit]').click()
  await expect(panel.locator('[data-add-engine-error]')).toContainText('already added')
})

test('Claude, GPT and Gemini have Delete too: not the default; a deleted one comes back from Add engine', async ({ page }) => {
  await open(page, { withGpt: true })
  // Claude is the default: Delete explains instead of deleting.
  await expect(card(page, 'anthropic').locator('[data-engine-delete]')).toHaveAttribute('data-blocked', 'true')
  await card(page, 'anthropic').locator('[data-engine-delete]').click({ force: true })
  await expect(card(page, 'anthropic').locator('[role="alert"]')).toContainText('Make another engine the default')

  // GPT is not: confirm, and it leaves the list.
  let asked = ''
  page.once('dialog', d => { asked = d.message(); void d.accept() })
  await card(page, 'openai').locator('[data-engine-delete]').click()
  await expect(page.locator('[data-engine-card]')).toHaveCount(1)
  expect(asked).toContain('your company’s own key for it is erased')
  expect((await calls(page)).some(c => c.method === 'DELETE' && c.path.endsWith('/admin/ai-engines/openai'))).toBe(true)

  // Add engine offers to bring it back.
  await page.locator('[data-add-engine-button]').click()
  await page.locator('[data-add-engine-restore="openai"]').click()
  await expect(page.locator('[data-add-engine-form="openai"]')).toContainText('OpenAI (GPT) goes back on the list')
  await expect(page.locator('[data-add-engine-name]')).toHaveCount(0)
  await page.locator('[data-add-engine-submit]').click()
  await expect(card(page, 'openai')).toBeVisible()
  await expect(page.locator('[data-add-engine-done]')).toContainText('OpenAI (GPT)')
  expect((await calls(page)).find(c => c.method === 'POST' && c.path.endsWith('/admin/ai-engines'))?.body).toEqual({ preset: 'openai' })
})

test('Other engine: no made-up key hints — the key field says it is needed only if the engine uses one', async ({ page }) => {
  await open(page)
  await page.locator('[data-add-engine-button]').click()
  await page.locator('[data-add-engine-preset="custom"]').click()
  await expect(page.locator('[data-add-engine-key]')).toHaveAttribute('placeholder', 'Paste the API key (if the engine needs one)')
  await expect(page.locator('[data-add-engine-form="custom"]')).toContainText('Get a key at the engine’s own console.')
})
