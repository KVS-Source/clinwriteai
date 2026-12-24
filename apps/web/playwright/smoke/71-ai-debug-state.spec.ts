// QA regression — the AI Debug panel tells the truth about the draft (2026-12-24).
//   - A finished draft with a failing input check shows what would block the NEXT run, without
//     "Continue drafting": pressing it on a complete draft started a new run and, refused, marked the
//     document "blocked".
//   - A refused Continue, and Stop, refresh the whole panel: it kept the old state ("Current state:
//     complete") after the refusal, and offered Pause / Stop for up to 15 s after Stop.
//   - Paused, queued and stopped drafts have their own label instead of "No draft started yet".
// The build summary counting every worker step is tested in the API (ai-debug-summary.test.ts).
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/71-ai-debug-state.spec.ts
//
// Every request is answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const PROJECT = 'PROJ-E2E-AIDBG'
const DOC = 'DOC-E2E-AIDBG'

async function setup(page: Page, initial: { state: string; purpose?: boolean; role?: string; extraIssues?: Array<{ code: string; message: string; fixPath?: string }>; snapshot?: Record<string, unknown> }) {
  await page.addInitScript(({ project, doc, initial }) => {
    const me = { id: 'u-e2e', email: 'e2e@example.com', name: 'E2E User', role: initial.role ?? 'pm', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const server = { state: initial.state, purpose: !!initial.purpose, drafted: 3, starts: 0, stops: 0, startBodies: [] as string[] }
    const w = window as unknown as { __finish: () => void; __server: typeof server }
    w.__server = server
    w.__finish = () => { server.state = 'complete'; server.drafted = 10 }
    const issues = () => [
      ...(server.purpose ? [] : [{ code: 'no_purpose', severity: 'block', message: "The document's purpose is required for this doc type." }]),
      ...(initial.extraIssues ?? []).map(i => ({ ...i, severity: 'block' })),
    ]
    const preflight = () => ({ ok: issues().length === 0, issues: issues() })
    const document = {
      id: doc, projectId: project, type: 'csr-full', title: 'Clinical Study Report', status: 'in-authoring', stage: 'study-close-out',
      version: 'v0.1', therapeuticArea: 'Dermatology', assigneeId: 'u-e2e', updatedAt: '2026-12-23T09:00:00Z', smePrompt: null,
      sections: [{ id: 's1', number: '1', title: 'Synopsis', status: 'complete', contentHtml: '<p>Synopsis text.</p>' }],
    }
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url) && method === 'GET') return json(me)
      if (url.includes(`/documents/${doc}/ai-draft/start`) && method === 'POST') {
        if (!preflight().ok) { server.state = 'blocked'; return json({ error: 'draft_blocked', issues: issues() }, 422) }
        server.starts++; server.startBodies.push(String(init?.body ?? '')); server.state = 'pending'; return json({ state: 'pending', enqueued: true })
      }
      if (url.includes(`/documents/${doc}/ai-draft/stop`) && method === 'POST') { server.stops++; server.state = 'cancelled'; return json({ state: 'cancelled', cancelled: true }) }
      if (url.includes(`/documents/${doc}/ai-draft/preflight`)) return json(preflight())
      if (url.includes(`/documents/${doc}/ai-debug`)) {
        const buildSummary = { totalInputTokens: 100, totalOutputTokens: 50, totalCostUsd: 0.01, aiCallCount: server.drafted, draftingCalls: server.drafted,
          validationCalls: 0, autofillCalls: 0, sectionsDrafted: server.drafted, sectionsErrored: 0, sectionsSkipped: 0, runs: 1, elapsedMs: 1000,
          startedAt: null, lastStepAt: null, rateCardVersion: null, perModel: [] }
        return json({ snapshotTakenAt: new Date().toISOString(), document: { id: doc, title: 'Clinical Study Report', aiDraftState: server.state }, preflight: preflight(), sections: [], buildSummary, ...(initial.snapshot ?? {}) })
      }
      if (url.includes(`/documents/${doc}/ai-draft-status`)) return json({ state: server.state, sections: [] })
      if (url.includes(`/projects/${project}/source-documents/access`)) return json({ canView: true, canUpload: false })
      if (url.includes(`/documents/${doc}/sources`)) return json({ documentId: doc, items: [] })
      if (url.includes(`/documents/${doc}/references`) || url.includes(`/projects/${project}/source-documents`)) return json({ items: [], total: 0, page: 1, pageSize: 10 })
      if (new RegExp(`/projects/${project}/documents(\\?.*)?$`).test(url) && method === 'GET') return json([document])
      if (new RegExp(`/projects/${project}(\\?.*)?$`).test(url) && method === 'GET') {
        return json({ id: project, name: 'E2E project', shortTitle: 'E2E', client: 'x', therapeuticArea: 'Dermatology', phase: '1', status: 'ongoing', activeModules: ['A'], team: [] })
      }
      if (url.includes(`/documents/${doc}/raci/can-edit`)) return json({ canEdit: true })
      if (new RegExp(`/documents/${doc}/raci(\\?.*)?$`).test(url)) return json([])
      if (new RegExp(`/documents/${doc}(\\?.*)?$`).test(url) && method === 'GET') return json(document)
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { project: PROJECT, doc: DOC, initial })
}

const panel = (page: Page) => page.locator('[data-ai-debug-panel]')
const blockers = (page: Page) => panel(page).locator('[data-ai-debug-blockers]')
const continueBtn = (page: Page) => panel(page).locator('[data-action="continue-drafting"]')

async function openDebug(page: Page) {
  await page.goto(`/projects/${PROJECT}/clinical-writing/documents/${DOC}`)
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-action="open-ai-debug"]').click()
  await expect(panel(page)).toBeVisible()
}

test('a complete draft lists what would block the next run, without Continue drafting', async ({ page }) => {
  await setup(page, { state: 'complete' })
  await openDebug(page)
  await expect(blockers(page)).toContainText('The next AI run would be blocked (1)')
  await expect(blockers(page).locator('[data-blocker="no_purpose"]')).toBeVisible()
  await expect(blockers(page).locator('[data-blockers-next-run]')).toContainText('The current draft is finished')
  await expect(continueBtn(page)).toHaveCount(0)
  await expect(panel(page)).toContainText('Draft complete')
})

test('a refused Continue shows the document as blocked straight away', async ({ page }) => {
  await setup(page, { state: 'cancelled' })
  await openDebug(page)
  await expect(panel(page)).toContainText('Draft stopped')
  await expect(blockers(page)).toContainText('Drafting is blocked (1)')
  await continueBtn(page).click()
  await expect(blockers(page)).toContainText('Still blocked')
  await expect(blockers(page)).toContainText('Document is marked "blocked".')
  await expect(panel(page)).toContainText('Drafting blocked')
  await expect(panel(page)).not.toContainText('Draft stopped')
})

test('a paused draft says so, not "No draft started yet"', async ({ page }) => {
  await setup(page, { state: 'paused', purpose: true })
  await openDebug(page)
  await expect(panel(page)).toContainText('Drafting paused')
  await expect(panel(page)).not.toContainText('No draft started yet')
})

test('Stop takes Pause and Stop away at once and shows the draft as stopped', async ({ page }) => {
  await setup(page, { state: 'drafting', purpose: true })
  await openDebug(page)
  const footer = panel(page).locator('[data-ai-debug-footer]')
  await expect(footer.locator('[data-action="stop-ai-draft"]')).toBeVisible()
  const native: string[] = []
  page.on('dialog', d => { native.push(d.message()); void d.dismiss() })
  await footer.locator('[data-action="stop-ai-draft"]').click()
  const ask = page.getByRole('alertdialog')
  await expect(ask).toContainText('Stop the AI draft?')
  await ask.getByRole('button', { name: 'Yes' }).click()
  expect(native).toEqual([])
  await expect(footer).toHaveCount(0, { timeout: 5_000 })
  await expect(panel(page)).toContainText('Draft stopped', { timeout: 5_000 })
  await expect(blockers(page)).toHaveCount(0)
})

// ── Round 2 (2026-12-24) ──

test('every blocker type has a title, and two of the same kind are both listed', async ({ page }) => {
  await setup(page, { state: 'blocked', purpose: true, extraIssues: [
    { code: 'source_distillation_awaiting_review', message: 'Source "a.pdf" distillation needs review.' },
    { code: 'source_distillation_awaiting_review', message: 'Source "b.pdf" distillation needs review.' },
    { code: 'no_evidence_sources', message: 'Every attached source is marked as an example.' },
  ] })
  await openDebug(page)
  const items = blockers(page).locator('[data-blocker]')
  await expect(items).toHaveCount(3)
  await expect(items.nth(0)).toContainText('A source summary is waiting for review')
  await expect(items.nth(0)).toContainText('a.pdf')
  await expect(items.nth(1)).toContainText('b.pdf')
  await expect(items.nth(2)).toContainText('No evidence sources, only examples')
  await expect(blockers(page)).not.toContainText('source_distillation')
  await expect(blockers(page)).not.toContainText('no_evidence_sources')
})

test('clicking in the document keeps the panel open; clicking elsewhere closes it', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true })
  await openDebug(page)
  await page.locator('[data-section-editor]').click()
  await page.locator('[data-section-nav]').click({ position: { x: 20, y: 20 } })
  await expect(panel(page)).toBeVisible()
  await page.locator('[data-screen="document-editor"] h1').first().click()
  await expect(panel(page)).toHaveCount(0)
})

test('shrunk to its strip it stays, and it opens full size next time', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true })
  await openDebug(page)
  await panel(page).locator('[data-action="collapse-ai-debug"]').click()
  await expect(page.locator('[data-ai-debug-collapsed]')).toBeVisible()
  await page.locator('[data-screen="document-editor"] h1').first().click()
  await expect(page.locator('[data-ai-debug-collapsed]')).toBeVisible()
  await page.reload()
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-action="open-ai-debug"]').click()
  await expect(panel(page)).toBeVisible()
  await expect(page.locator('[data-ai-debug-collapsed]')).toHaveCount(0)
  await expect(panel(page).locator('[data-action="refresh-ai-debug"]')).toBeVisible()
})

test('a blocked document opens AI Debug by itself once, not on every visit', async ({ page }) => {
  await setup(page, { state: 'blocked' })
  await page.goto(`/projects/${PROJECT}/clinical-writing/documents/${DOC}`)
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
  await expect(panel(page)).toBeVisible({ timeout: 15_000 })
  await page.reload()
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-section-editor]')).toBeVisible()
  await page.waitForTimeout(3_000)
  await expect(panel(page)).toHaveCount(0)
})

// ── Round 3 (2026-12-24) ──

const sectionsRow = (page: Page) => panel(page).locator('[data-ai-debug-build-summary]').getByText('Sections', { exact: true }).locator('..')

test('when a draft finishes, the build summary refreshes by itself', async ({ page }) => {
  await setup(page, { state: 'drafting', purpose: true })
  await openDebug(page)
  await expect(sectionsRow(page)).toContainText('3')
  await page.evaluate(() => (window as unknown as { __finish: () => void }).__finish())
  await expect(panel(page)).toContainText('Draft complete', { timeout: 10_000 })
  await expect(sectionsRow(page)).toContainText('10', { timeout: 5_000 })
})

test('a finished draft offers "Draft the empty sections", asking first', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true, snapshot: { emptySectionIds: ['s3', 's4'] } })
  await openDebug(page)
  const btn = panel(page).locator('[data-action="draft-empty-sections"]')
  await expect(btn).toHaveText('Draft the 2 empty sections')
  await btn.click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toContainText('drafts only the 2 sections that are still empty')
  await expect(dialog).toContainText('are not changed. The AI then checks the new sections and flags any problems, but rewrites nothing.')
  await expect(dialog).toContainText('references and abbreviations')
  await dialog.getByRole('button', { name: /cancel|no/i }).click()
  expect(await page.evaluate(() => (window as unknown as { __server: { starts: number } }).__server.starts)).toBe(0)
  await expect(panel(page)).toBeVisible()
  await btn.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Draft them' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __server: { starts: number } }).__server.starts)).toBe(1)
  // The fill-only run: the API drafts only empty sections and skips the checking pass.
  expect(await page.evaluate(() => (window as unknown as { __server: { startBodies: string[] } }).__server.startBodies)).toEqual(['{"mode":"fill_empty"}'])
  await expect(panel(page)).toContainText('Draft queued', { timeout: 10_000 })
  await expect(btn).toHaveCount(0)
})

test('no "Draft the empty sections" while something would block the run', async ({ page }) => {
  await setup(page, { state: 'complete', snapshot: { emptySectionIds: ['s3'] } })
  await openDebug(page)
  await expect(blockers(page)).toBeVisible()
  await expect(panel(page).locator('[data-action="draft-empty-sections"]')).toHaveCount(0)
})

test('Copy JSON says so when the browser refuses to copy', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true })
    document.execCommand = () => false
  })
  await openDebug(page)
  await panel(page).getByText('Advanced — raw JSON').click()
  await panel(page).locator('[data-action="copy-ai-debug"]').click()
  await expect(panel(page).locator('[data-ai-debug-copy-failed]')).toBeVisible()
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toContain('"aiDraftState"')
})

test('Copy JSON still copies through the fallback when the clipboard API is refused', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true })
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) }, configurable: true })
    document.execCommand = () => true
  })
  await openDebug(page)
  await panel(page).getByText('Advanced — raw JSON').click()
  await panel(page).locator('[data-action="copy-ai-debug"]').click()
  await expect(panel(page).locator('[data-action="copy-ai-debug"]')).toHaveText('Copied!')
  await expect(panel(page).locator('[data-ai-debug-copy-failed]')).toHaveCount(0)
})

test('sections and cut-offs from older runs are described from the server\'s facts', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true, snapshot: {
    sections: [{ sectionId: 's2', sectionNumber: '2', sectionTitle: 'Synopsis', aiConfidence: null, lastEditedAt: '2026-12-23T10:00:00Z' }],
    draftSteps: [{ id: '900', kind: 'section_skipped', sectionId: 's2', elapsedMs: null, timestamp: '2026-12-24T09:00:00Z',
      message: 'Skipped §2 Synopsis — writer already filled it in.', details: { reason: 'writer_edit' } }],
    stepFacts: {
      aiDraftedSectionIds: ['s2'],
      latestResponses: [{ id: '12', kind: 'section_response', sectionId: 's5', elapsedMs: null, timestamp: '2026-12-20T09:00:00Z', message: '§5',
        details: { cutOff: true, cutOffIn: '5.2 Dosing', sectionNumber: '5', sectionTitle: 'Dosing' } }],
      latestValidationCall: null,
    },
  } })
  await openDebug(page)
  await panel(page).locator('summary', { hasText: 'Worker activity' }).click()
  await expect(panel(page).locator('[data-worker-activity]')).toContainText('§2 Synopsis — already drafted by AI in an earlier run.')
  await expect(panel(page)).toContainText('§5 Dosing (cut off in 5.2 Dosing)')
})

// ── Round 4 (2026-12-24) ──

test('no "Draft the empty sections" when nothing is empty, or against an older API that would run the checking pass', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true, snapshot: { emptySectionIds: [] } })
  await openDebug(page)
  await expect(panel(page)).toContainText('Draft complete')
  await expect(panel(page).locator('[data-action="draft-empty-sections"]')).toHaveCount(0)
})

test('no emptySectionIds (older API): no "Draft the empty sections"', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true })
  await openDebug(page)
  await expect(panel(page)).toContainText('Draft complete')
  await expect(panel(page).locator('[data-action="draft-empty-sections"]')).toHaveCount(0)
})

test('a paused draft has one Resume button, in the bottom bar', async ({ page }) => {
  await setup(page, { state: 'paused', purpose: true })
  await openDebug(page)
  await expect(panel(page).locator('[data-ai-debug-paused]')).toContainText('Press Resume at the bottom of this panel')
  await expect(panel(page).locator('[data-action="resume-ai-draft"]')).toHaveCount(1)
  await expect(panel(page).locator('[data-ai-debug-footer] [data-action="resume-ai-draft"]')).toBeVisible()
})

test('Discard asks Yes / No in the app; No keeps the paused draft', async ({ page }) => {
  await setup(page, { state: 'paused', purpose: true })
  const native: string[] = []
  page.on('dialog', d => { native.push(d.message()); void d.dismiss() })
  await openDebug(page)
  const footer = panel(page).locator('[data-ai-debug-footer]')
  await footer.getByRole('button', { name: 'Discard' }).click()
  const ask = page.getByRole('alertdialog')
  await expect(ask).toContainText('Discard the paused draft?')
  await ask.getByRole('button', { name: 'No' }).click()
  await expect(ask).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { __server: { stops: number } }).__server.stops)).toBe(0)
  await footer.getByRole('button', { name: 'Discard' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Yes' }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __server: { stops: number } }).__server.stops)).toBe(1)
  expect(native).toEqual([])
})

test('Setup shows the document\'s own AI instructions, and which sources are examples', async ({ page }) => {
  await setup(page, { state: 'blocked', snapshot: { sources: { totalLinked: 3, usableByDrafter: 3, droppedByDrafter: 0, items: [
    { uploadId: 'u1', title: 'Protocol', role: 'evidence' }, { uploadId: 'u2', title: 'SAP', role: 'evidence' }, { uploadId: 'u3', title: 'Old CSR', role: 'example' },
  ] } } })
  await openDebug(page)
  await expect(panel(page).locator('[data-ai-debug-instructions]')).toContainText('none, and this document type requires them')
  await expect(panel(page).locator('[data-ai-debug-source-roles]')).toHaveText('(2 evidence, 1 example for style only)')
})

test('Setup quotes the instructions when the document has them', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true, snapshot: { document: { id: DOC, aiDraftState: 'complete', smePrompt: 'CSR for study 204663, Iodex balm IR thermography.' } } })
  await openDebug(page)
  await expect(panel(page).locator('[data-ai-debug-instructions]')).toContainText('CSR for study 204663, Iodex balm IR thermography.')
})

test('a blocker fixed on an admin page says who can fix it instead of a dead link', async ({ page }) => {
  await setup(page, { state: 'blocked', purpose: true, role: 'contributor', extraIssues: [
    { code: 'ai_not_configured', message: 'No AI engine is configured.', fixPath: '/admin?tab=ai-engine' },
    { code: 'no_policy_for_doctype', message: 'No policy for this document type.', fixPath: '/master-library/policies' },
  ] })
  await openDebug(page)
  await expect(blockers(page).locator('[data-blocker="ai_not_configured"] [data-blocker-owner="admin"]')).toHaveText('An admin can fix this')
  await expect(blockers(page).locator('[data-blocker="no_policy_for_doctype"] [data-blocker-owner="pm"]')).toHaveText('A project manager can fix this')
  await expect(blockers(page).locator('[data-action="fix-blocker"]')).toHaveCount(0)
})

test('a PM gets the Fix link for a Master Library blocker, but not for an admin one', async ({ page }) => {
  await setup(page, { state: 'blocked', purpose: true, extraIssues: [
    { code: 'ai_not_configured', message: 'No AI engine is configured.', fixPath: '/admin?tab=ai-engine' },
    { code: 'no_policy_for_doctype', message: 'No policy for this document type.', fixPath: '/master-library/policies' },
  ] })
  await openDebug(page)
  await expect(blockers(page).locator('[data-blocker="no_policy_for_doctype"] [data-action="fix-blocker"]')).toHaveAttribute('href', '/master-library/policies')
  await expect(blockers(page).locator('[data-blocker="ai_not_configured"] [data-blocker-owner="admin"]')).toBeVisible()
})

test('the build summary cost is in the install\'s currency, like the AI cost box', async ({ page }) => {
  await setup(page, { state: 'complete', purpose: true, snapshot: { buildSummary: {
    totalInputTokens: 100, totalOutputTokens: 50, totalCostUsd: 17.26, totalCostLocal: 1449.63, currency: 'INR', aiCallCount: 3, draftingCalls: 3,
    validationCalls: 0, autofillCalls: 0, sectionsDrafted: 3, sectionsErrored: 0, sectionsSkipped: 0, runs: 1, elapsedMs: 1000,
    startedAt: null, lastStepAt: null, rateCardVersion: null, perModel: [],
  } } })
  await openDebug(page)
  await expect(panel(page)).toContainText('1,449.63 INR')
  await expect(panel(page)).not.toContainText('$17.26')
})

// ── Round 5 (2026-12-24) ──

test('paused at the cost limit: someone who cannot raise it is told who can', async ({ page }) => {
  await setup(page, { state: 'paused', purpose: true, role: 'contributor', snapshot: { cost: { currency: 'INR', rateMissing: false, spent: 1500, spentUsd: 17.86, limit: { amount: 1500, usd: 17.86 }, reached: true, canSetLimit: false } } })
  await openDebug(page)
  await expect(panel(page).locator('[data-ai-debug-paused]')).toContainText('A project manager or admin can raise it')
  await expect(panel(page).locator('[data-ai-debug-paused]')).not.toContainText('Raise it under AI cost below')
})

test('paused at the cost limit: a PM is told to raise it below', async ({ page }) => {
  await setup(page, { state: 'paused', purpose: true, snapshot: { cost: { currency: 'INR', rateMissing: false, spent: 1500, spentUsd: 17.86, limit: { amount: 1500, usd: 17.86 }, reached: true, canSetLimit: true } } })
  await openDebug(page)
  await expect(panel(page).locator('[data-ai-debug-paused]')).toContainText('Raise it under AI cost below')
})
