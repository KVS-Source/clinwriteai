// Admin Panel -> AI engine: each company sets up several AI engines (Claude, GPT, Gemini). Every engine has its own
// API key with a Test connection button whose result shows right under the key and, once it has a key, an "Enabled
// models" field: chips for the enabled models (drag to reorder; the first is the engine's default) and a searchable list
// that opens above the field. "Use as default" makes the engine the company default.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/66-ai-engines.spec.ts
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

const ENGINES = {
  scope: 'company',
  settings: { default: 'claude-sonnet-4-6', fallback: 'claude-haiku-4-5', perModuleOverrideEnabled: true, engineModels: { anthropic: 'claude-sonnet-4-6' } },
  draftingModel: 'claude-sonnet-4-6',
  engines: [
    {
      id: 'anthropic', label: 'Anthropic (Claude)', keyUrl: 'console.anthropic.com → API keys', keyPlaceholder: 'sk-ant-…',
      key: { hasKey: true, masked: '••••a1b2', source: 'platform', updatedAt: '2026-11-20T05:39:00Z' },
      configured: true, readsPdf: true, added: null,
      defaultModel: 'claude-sonnet-4-6', enabledModels: ['claude-sonnet-4-6'], isDefault: true,
      models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' }, { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' }],
      lastTest: { status: 'connected', model: 'claude-sonnet-4-6', latency: 412, message: null, testedAt: '2026-12-01T09:00:00Z' },
    },
    {
      id: 'openai', label: 'OpenAI (GPT)', keyUrl: 'platform.openai.com → API keys', keyPlaceholder: 'sk-…',
      key: { hasKey: false, masked: null, source: null, updatedAt: null },
      configured: false, readsPdf: true, added: null,
      defaultModel: 'gpt-4.1', enabledModels: ['gpt-4.1'], isDefault: false,
      models: [{ id: 'gpt-4.1', label: 'GPT-4.1' }, { id: 'gpt-5', label: 'GPT-5' }], lastTest: null,
    },
    {
      id: 'gemini', label: 'Google (Gemini)', keyUrl: 'aistudio.google.com → Get API key', keyPlaceholder: 'AIza…',
      key: { hasKey: true, masked: '••••9z9z', source: 'company', updatedAt: '2026-12-01T10:00:00Z' },
      configured: true, readsPdf: true, added: null,
      defaultModel: 'gemini-2.5-flash', enabledModels: ['gemini-2.5-flash'], isDefault: false,
      models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }, { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' }], lastTest: null,
      // Its last call failed and the next engine took over.
      lastFailedAt: '2026-12-04T10:42:00Z',
    },
  ],
  presets: [],
}

async function open(page: Page) {
  await page.addInitScript(({ config, engines }) => {
    const me = { id: 'u-it', email: 'it@x.test', name: 'Ira IT', role: 'tenant-admin', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: 'T-A' }
    localStorage.setItem('clinwrite.uiLanguage', 'en')
    localStorage.setItem('clinwrite.demo.currentUserId', me.id)
    const w = window as unknown as { __calls: Array<{ method: string; path: string; body: unknown }> }
    w.__calls = []
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    let gptKeySaved = false          // a GPT key saved in this page: its test then connects
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const p = new URL(url, location.origin).pathname
      if (p.startsWith('/src/') || p.startsWith('/node_modules/') || p.startsWith('/@')) return real(input, init)
      const method = (init?.method ?? 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(String(init.body)) : null
      w.__calls.push({ method, path: p, body })
      if (p.endsWith('/auth/me')) return json(me)
      if (p.endsWith('/admin/config')) return json(config)
      if (p.endsWith('/admin/ai-engines')) return json(engines)
      if (/\/admin\/ai-engines\/gemini\/models$/.test(p)) {
        return json({ source: 'live', models: [{ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' }, { id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' }], message: null })
      }
      if (/\/admin\/ai-engines\/\w+\/models$/.test(p)) return json({ source: 'catalog', models: [], message: 'Save a key to see every model it can use.' })
      if (p.endsWith('/admin/external-apis/openai/credentials') && method === 'PUT') { gptKeySaved = true; return json({ apiId: 'openai' }) }
      if (/\/admin\/ai-engines\/openai\/test$/.test(p)) {
        if (gptKeySaved && !body?.apiKey) return json({ status: 'connected', model: body?.model, latency: 512, message: null, testedAt: '2026-12-02T06:05:00Z', provider: 'openai', keyTested: 'saved' })
        return json(body?.apiKey
          ? { status: 'failed', model: body.model, latency: null, message: '401 Incorrect API key provided.', testedAt: '2026-12-02T06:00:00Z', provider: 'openai', keyTested: 'typed' }
          : { status: 'not-configured', model: body?.model, latency: null, message: 'No OpenAI (GPT) API key is set. Paste the key, then Test connection.', testedAt: '2026-12-02T06:00:00Z', provider: 'openai', keyTested: 'none' })
      }
      if (/\/admin\/ai-engines\/gemini\/test$/.test(p)) {
        return json({ status: 'connected', model: body?.model, latency: 288, message: null, testedAt: '2026-12-02T06:01:00Z', provider: 'gemini', keyTested: 'saved' })
      }
      if (p.endsWith('/admin/config/ai-engine')) return json(body)
      return json([])
    }
  }, { config: CONFIG, engines: ENGINES })
  await page.goto('/admin')
  await page.locator('[data-settings-tab="ai-engine"]').click({ timeout: 60_000 })
  await expect(page.locator('[data-engine-card]')).toHaveCount(3, { timeout: 60_000 })
}

const card = (page: Page, id: string) => page.locator(`[data-engine-card="${id}"]`)
const calls = (page: Page) => page.evaluate(() => (window as unknown as { __calls: Array<{ method: string; path: string; body: unknown }> }).__calls)

test('every engine has its own key and Test connection; only an engine with a key shows its Enabled models', async ({ page }) => {
  await open(page)
  await expect(card(page, 'anthropic')).toHaveAttribute('data-engine-active', 'true')
  await expect(card(page, 'anthropic').locator('[data-engine-key-masked]')).toHaveText('••••a1b2')
  await expect(card(page, 'anthropic').locator('[data-engine-key-source="platform"]')).toBeVisible()
  await expect(card(page, 'gemini').locator('[data-engine-key-source="company"]')).toBeVisible()
  await expect(card(page, 'openai').locator('[data-engine-key-missing]')).toBeVisible()
  for (const id of ['anthropic', 'openai', 'gemini']) await expect(card(page, id).locator('[data-engine-test-button]')).toBeVisible()
  await expect(card(page, 'anthropic').locator('[data-engine-model-chip]')).toHaveCount(1)
  await expect(card(page, 'anthropic').locator('[data-engine-model-chip="claude-sonnet-4-6"]')).toHaveAttribute('data-default', 'true')
  await expect(card(page, 'gemini').locator('[data-engine-models-toggle]')).toBeVisible()
  // GPT has no key: no model list, just how to turn it on.
  await expect(card(page, 'openai').locator('[data-engine-models]')).toHaveCount(0)
  await expect(card(page, 'openai').locator('[data-engine-models-need-key]')).toBeVisible()
  // The last test is shown under Claude's key; the others have not been tested.
  await expect(card(page, 'anthropic').locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'connected')
  await expect(card(page, 'anthropic').locator('[data-engine-test-result]')).toContainText('412 ms')
  await expect(card(page, 'openai').locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'never-tested')
  // An engine without a key can't be made the default.
  await expect(card(page, 'openai').locator('[data-make-default]')).toBeDisabled()
  // Documents are drafted with the default model.
  await expect(page.locator('[data-drafting-note]')).toContainText('Claude Sonnet 4.6 — Anthropic (Claude)')
  await expect(page.locator('[data-drafting-text-only]')).toHaveCount(0)
  // No fallback picker: when Claude fails, the next engine with a key takes over (GPT has none, so Gemini).
  await expect(page.locator('[data-fallback-select]')).toHaveCount(0)
  await expect(page.locator('[data-drafting-failover]')).toContainText('If Anthropic (Claude) fails, the next engine with a key takes over, in this order: Google (Gemini). The default stays Anthropic (Claude).')
  await expect(card(page, 'gemini').locator('[data-engine-last-failed]')).toContainText('The last AI call failed (04 Dec 2026 10:42 UTC)')
  await expect(card(page, 'anthropic').locator('[data-engine-last-failed]')).toHaveCount(0)
})

test('Test connection shows its result under that engine\'s key — a typed key is tested before it is saved', async ({ page }) => {
  await open(page)
  await card(page, 'gemini').locator('[data-engine-test-button]').click()
  await expect(card(page, 'gemini').locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'connected')
  await expect(card(page, 'gemini').locator('[data-engine-test-result]')).toContainText('288 ms')

  await card(page, 'openai').locator('[data-engine-test-button]').click()
  await expect(card(page, 'openai').locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'not-configured')

  await card(page, 'openai').locator('[data-engine-key-edit]').click()
  await card(page, 'openai').locator('[data-engine-key-input]').fill('sk-wrong')
  await card(page, 'openai').locator('[data-engine-test-button]').click()
  const result = card(page, 'openai').locator('[data-engine-test-result]')
  await expect(result).toHaveAttribute('data-connection-status', 'failed')
  await expect(result).toContainText('Incorrect API key')
  await expect(result).toContainText('key not saved yet')
  const test = (await calls(page)).filter(c => c.path.endsWith('/admin/ai-engines/openai/test')).pop()
  expect(test?.body).toEqual({ model: 'gpt-4.1', apiKey: 'sk-wrong' })
  // Nothing was saved by testing.
  expect((await calls(page)).some(c => c.method === 'PUT' && c.path.includes('/external-apis/openai/'))).toBe(false)
})

const chips = (page: Page, id: string) => card(page, id).locator('[data-engine-model-chip]').evaluateAll(els => els.map(e => e.getAttribute('data-engine-model-chip')))

test('the IT admin enables several models from a searchable list above the field, and drags them into order (first = default)', async ({ page }) => {
  await open(page)
  const gemini = card(page, 'gemini')
  await gemini.locator('[data-engine-models-toggle]').click()
  const panel = gemini.locator('[data-engine-models-panel]')
  // The list opens above the field.
  const [panelBox, fieldBox] = [await panel.boundingBox(), await gemini.locator('[data-engine-models-field]').boundingBox()]
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(fieldBox!.y + 1)
  // Same list for every engine: recommended first, then the other models the key can use; enabled ones are ticked.
  await expect(panel.locator('[data-engine-model-option][data-group="recommended"]')).toHaveCount(2)
  await expect(panel.locator('[data-engine-model-option="gemini-3-pro-preview"][data-group="available"]')).toBeVisible()
  await expect(panel.locator('[data-engine-model-option="gemini-2.5-flash"]')).toHaveAttribute('aria-selected', 'true')

  await panel.locator('[data-engine-model-option="gemini-2.5-pro"]').click()
  // Search filters the list.
  await panel.locator('[data-engine-model-search]').fill('3 pro')
  await expect(panel.locator('[data-engine-model-option]')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(panel.locator('[data-engine-model-option="gemini-3-pro-preview"]')).toHaveAttribute('aria-selected', 'true')
  // A model id no list has can be added from the search; one of another engine can't.
  await panel.locator('[data-engine-model-search]').fill('gpt-4.1')
  await expect(panel.locator('[data-engine-models-empty]')).toContainText('is not a model of Google (Gemini)')
  await panel.locator('[data-engine-model-search]').fill('gemini-exp-1206')
  await panel.locator('[data-engine-model-option="gemini-exp-1206"][data-group="add"]').click()
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  expect(await chips(page, 'gemini')).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-3-pro-preview', 'gemini-exp-1206'])

  // × removes a chip.
  await gemini.locator('[data-engine-model-chip="gemini-exp-1206"] [data-engine-model-chip-remove]').click()
  // Drag Gemini 3 Pro Preview to the front: it becomes the engine's default.
  await gemini.locator('[data-engine-model-chip="gemini-3-pro-preview"]').dragTo(gemini.locator('[data-engine-model-chip="gemini-2.5-flash"]'))
  expect(await chips(page, 'gemini')).toEqual(['gemini-3-pro-preview', 'gemini-2.5-flash', 'gemini-2.5-pro'])
  await expect(gemini.locator('[data-engine-model-chip="gemini-3-pro-preview"]')).toHaveAttribute('data-default', 'true')
  // Keyboard: Alt+→ moves the focused chip.
  await gemini.locator('[data-engine-model-chip="gemini-2.5-flash"]').focus()
  await page.keyboard.press('Alt+ArrowRight')
  expect(await chips(page, 'gemini')).toEqual(['gemini-3-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'])

  await gemini.locator('[data-make-default]').click()
  await expect(gemini).toHaveAttribute('data-engine-active', 'true')
  await expect(page.locator('[data-drafting-note]')).toContainText('Gemini 3 Pro Preview — Google (Gemini)')   // drafting follows the default
  await expect(page.locator('[data-drafting-failover]')).toContainText('in this order: Anthropic (Claude).')   // Claude takes over from Gemini

  // The last model can't be removed.
  const claude = card(page, 'anthropic')
  await claude.locator('[data-engine-model-chip="claude-sonnet-4-6"] [data-engine-model-chip-remove]').click()
  await expect(claude.locator('[data-engine-models-notice]')).toContainText('At least one model')
  await expect(claude.locator('[data-engine-model-chip]')).toHaveCount(1)

  // No Save button: the changes save themselves a moment after the last one.
  await expect(page.locator('[data-save-changes]')).toHaveCount(0)
  await expect(page.locator('[data-autosave-status="saved"]')).toBeVisible()
  await expect.poll(async () => (await calls(page)).filter(c => c.method === 'PUT' && c.path.endsWith('/admin/config/ai-engine')).at(-1)?.body).toMatchObject({
    default: 'gemini-3-pro-preview',
    fallback: 'gemini-3-pro-preview',       // no separate fallback model
    engineModels: { gemini: 'gemini-3-pro-preview' },
    enabledModels: { gemini: ['gemini-3-pro-preview', 'gemini-2.5-pro', 'gemini-2.5-flash'], anthropic: ['claude-sonnet-4-6'] },
  })
})

test('the default engine’s card comes first; dragging another card onto it makes that engine the default — saved at once', async ({ page }) => {
  await open(page)
  const ids = () => page.locator('[data-engine-card]').evaluateAll(els => els.map(e => e.getAttribute('data-engine-card')))
  expect(await ids()).toEqual(['anthropic', 'openai', 'gemini'])
  // The default card isn't dragged; GPT has no key, so its card can't be. Gemini's can.
  await expect(card(page, 'anthropic').locator('[data-engine-drag-handle]')).toHaveCount(0)
  await expect(card(page, 'anthropic')).not.toHaveAttribute('draggable', 'true')
  await expect(card(page, 'openai')).toHaveAttribute('draggable', 'false')
  await expect(card(page, 'gemini')).toHaveAttribute('draggable', 'true')

  // As a person does it: press on the card (its name, not the ⠿), move over the default card, let go.
  const from = (await card(page, 'gemini').locator('p').first().boundingBox())!
  const to = (await card(page, 'anthropic').boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(from.x + from.width / 2 + 10, from.y + 10, { steps: 3 })
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
  await expect(page.locator('[data-engine-drop-default]')).toContainText('Drop here to make it the default engine')
  await page.mouse.up()
  await expect(card(page, 'gemini')).toHaveAttribute('data-engine-active', 'true')
  // Gemini is now first; Claude and GPT follow in their own order.
  expect(await ids()).toEqual(['gemini', 'anthropic', 'openai'])
  await expect(page.locator('[data-engine-drop-default]')).toHaveCount(0)
  await expect(page.locator('[data-drafting-note]')).toContainText('Gemini 2.5 Flash — Google (Gemini)')
  await expect.poll(async () => (await calls(page)).filter(c => c.method === 'PUT' && c.path.endsWith('/admin/config/ai-engine')).at(-1)?.body).toMatchObject({ default: 'gemini-2.5-flash' })
  await expect(page.locator('[data-autosave-status="saved"]')).toContainText('AI engine settings saved')

  // Nothing stays faded after a drop — the dragged card is now the default (it used to stay half-transparent).
  const opacities = () => page.locator('[data-engine-card]').evaluateAll(els => els.map(e => getComputedStyle(e).opacity))
  expect(await opacities()).toEqual(['1', '1', '1'])
  // And back: drag Claude onto Gemini.
  const from2 = (await card(page, 'anthropic').locator('p').first().boundingBox())!
  const to2 = (await card(page, 'gemini').boundingBox())!
  await page.mouse.move(from2.x + from2.width / 2, from2.y + from2.height / 2)
  await page.mouse.down()
  await page.mouse.move(from2.x + from2.width / 2 + 10, from2.y + 10, { steps: 3 })
  await page.mouse.move(to2.x + to2.width / 2, to2.y + to2.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(card(page, 'anthropic')).toHaveAttribute('data-engine-active', 'true')
  expect(await ids()).toEqual(['anthropic', 'openai', 'gemini'])
  await expect.poll(opacities).toEqual(['1', '1', '1'])
})

test('saving a new key clears the old key’s failed result and tests the new key straight away', async ({ page }) => {
  await open(page)
  const gpt = card(page, 'openai')
  await gpt.locator('[data-engine-key-edit]').click()
  await gpt.locator('[data-engine-key-input]').fill('sk-wrong')
  await gpt.locator('[data-engine-test-button]').click()
  await expect(gpt.locator('[data-engine-test-result]')).toContainText('Incorrect API key')

  // Paste the right key and save it: the old failure goes; the new key is tested with no click.
  await gpt.locator('[data-engine-key-input]').fill('sk-right')
  await gpt.locator('[data-engine-key-save]').click()
  await expect(gpt.locator('[data-engine-test-result]')).toHaveAttribute('data-connection-status', 'connected')
  await expect(gpt.locator('[data-engine-test-result]')).not.toContainText('Incorrect API key')
  const tests = (await calls(page)).filter(c => c.path.endsWith('/admin/ai-engines/openai/test'))
  expect(tests.at(-1)?.body).toEqual({ model: 'gpt-4.1' })        // the saved key, not a typed one
})
