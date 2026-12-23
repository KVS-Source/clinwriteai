// QA regression — a document's instructions for the AI drafter can be added in the editor (2026-12-23).
// A document created without them was stuck on the "Document purpose is missing" drafting blocker: the
// blocker's Fix → link pointed at an editor field that didn't exist. The header's "AI instructions"
// button, and the Fix → link (…#purpose), now open a panel that saves them through
// PATCH /documents/:id/ai-instructions (tested in the API's ai-instructions.test.ts).
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/70-ai-instructions.spec.ts
//
// Every request is answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const PROJECT = 'PROJ-E2E-AIINS'
const DOC = 'DOC-E2E-AIINS'
const FIX = `/projects/${PROJECT}/clinical-writing/documents/${DOC}#purpose`

async function setup(page: Page, opts: { role?: string; canEdit?: boolean; smePrompt?: string | null; status?: string } = {}) {
  await page.addInitScript(({ project, doc, fix, role, canEdit, smePrompt, status }) => {
    const me = { id: 'u-e2e', email: 'e2e@example.com', name: 'E2E User', role, modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const state = { smePrompt: smePrompt as string | null }
    const patches: unknown[] = []
    ;(window as unknown as { __patches: unknown[] }).__patches = patches
    const document = () => ({
      id: doc, projectId: project, type: 'csr-full', title: 'Clinical Study Report', status, stage: 'study-close-out',
      version: 'v0.1', therapeuticArea: 'Dermatology', assigneeId: 'u-other', updatedAt: '2026-12-23T09:00:00Z',
      smePrompt: state.smePrompt,
      sections: [{ id: 's1', number: '1', title: 'Synopsis', status: 'complete', contentHtml: '<p>Synopsis text.</p>' }],
    })
    const issues = () => state.smePrompt ? [] : [{
      code: 'no_purpose', severity: 'block', fixPath: fix,
      message: "The document's purpose is required for this doc type — open AI instructions in the editor header and describe what this document is for.",
    }]
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url) && method === 'GET') return json(me)
      if (url.includes(`/documents/${doc}/ai-instructions`) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { instructions: string }
        patches.push(body)
        state.smePrompt = body.instructions.trim() || null
        return json({ smePrompt: state.smePrompt })
      }
      if (url.includes(`/documents/${doc}/ai-draft/preflight`)) { const i = issues(); return json({ ok: i.length === 0, issues: i }) }
      if (url.includes(`/documents/${doc}/ai-draft/debug`) || url.includes(`/documents/${doc}/ai-debug`)) {
        const i = issues()
        return json({ document: { id: doc, aiDraftState: 'blocked', smePrompt: state.smePrompt }, preflight: { ok: i.length === 0, issues: i } })
      }
      if (url.includes(`/projects/${project}/source-documents/access`)) return json({ canView: true, canUpload: false })
      if (url.includes(`/documents/${doc}/sources`)) return json({ documentId: doc, items: [] })
      if (url.includes(`/documents/${doc}/references`) || url.includes(`/projects/${project}/source-documents`)) return json({ items: [], total: 0, page: 1, pageSize: 10 })
      if (new RegExp(`/projects/${project}/documents(\\?.*)?$`).test(url) && method === 'GET') return json([document()])
      if (new RegExp(`/projects/${project}(\\?.*)?$`).test(url) && method === 'GET') {
        return json({ id: project, name: 'E2E project', shortTitle: 'E2E', client: 'x', therapeuticArea: 'Dermatology', phase: '1', status: 'ongoing', activeModules: ['A'], team: [] })
      }
      if (url.includes(`/documents/${doc}/ai-draft-status`)) return json({ state: 'blocked', sections: [] })
      if (url.includes(`/documents/${doc}/raci/can-edit`)) return json({ canEdit })
      if (new RegExp(`/documents/${doc}/raci(\\?.*)?$`).test(url)) return json([])
      if (new RegExp(`/documents/${doc}(\\?.*)?$`).test(url) && method === 'GET') return json(document())
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { project: PROJECT, doc: DOC, fix: FIX, role: opts.role ?? 'pm', canEdit: opts.canEdit ?? false, smePrompt: opts.smePrompt ?? null, status: opts.status ?? 'in-authoring' })
}

const button = (page: Page) => page.locator('[data-action="open-ai-instructions"]')
const panel = (page: Page) => page.locator('[data-panel="ai-instructions"]')
const patches = (page: Page) => page.evaluate(() => (window as unknown as { __patches: unknown[] }).__patches)

async function openEditor(page: Page, hash = '') {
  await page.goto(`/projects/${PROJECT}/clinical-writing/documents/${DOC}${hash}`)
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
}

test('the blocker\'s Fix link (#purpose) opens AI instructions; saving clears the blocker and the header warning', async ({ page }) => {
  await setup(page)
  await openEditor(page, '#purpose')
  await expect(panel(page)).toBeVisible()
  await expect(page).not.toHaveURL(/#purpose/)
  await expect(panel(page).locator('[data-ai-instructions-required]')).toBeVisible()
  await expect(button(page)).toHaveText('AI instructions missing')

  const save = panel(page).locator('[data-action="save-ai-instructions"]')
  await expect(save).toBeDisabled()
  await panel(page).locator('[data-field="ai-instructions"]').fill('  Full CSR for GSK 204663; summarise the IR thermography results.  ')
  await save.click()
  await expect(panel(page).locator('[data-ai-instructions-saved]')).toBeVisible()
  expect(await patches(page)).toEqual([{ instructions: '  Full CSR for GSK 204663; summarise the IR thermography results.  ' }])
  await expect(button(page)).toHaveText('AI instructions')
  await expect(panel(page).locator('[data-ai-instructions-required]')).toHaveCount(0)
  await expect(save).toBeDisabled()
})

test('the header button opens the panel with the saved instructions', async ({ page }) => {
  await setup(page, { smePrompt: 'Existing purpose' })
  await openEditor(page)
  await expect(button(page)).toHaveText('AI instructions')
  await button(page).click()
  await expect(panel(page).locator('[data-field="ai-instructions"]')).toHaveValue('Existing purpose')
})

test('Fix → in the AI Debug panel opens AI instructions in the editor', async ({ page }) => {
  await setup(page)
  await openEditor(page)
  await page.locator('[data-action="open-ai-debug"]').click()
  const fix = page.locator('[data-blocker="no_purpose"] [data-action="fix-blocker"]')
  await expect(fix).toBeVisible({ timeout: 30_000 })
  await fix.click()
  await expect(panel(page)).toBeVisible()
})

test('someone who can only view the document sees the instructions read-only', async ({ page }) => {
  await setup(page, { role: 'reviewer', smePrompt: 'Existing purpose' })
  await openEditor(page)
  await button(page).click()
  await expect(panel(page).locator('[data-ai-instructions-readonly]')).toHaveText('Existing purpose')
  await expect(panel(page).locator('[data-field="ai-instructions"]')).toHaveCount(0)
})

test('a document in review shows them read-only, even to a PM', async ({ page }) => {
  await setup(page, { status: 'in-review', smePrompt: 'Existing purpose' })
  await openEditor(page)
  await button(page).click()
  await expect(panel(page).locator('[data-ai-instructions-readonly]')).toBeVisible()
  expect(await patches(page)).toEqual([])
})
