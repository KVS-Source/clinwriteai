// New Publication wizard — happy-path smoke (Commit 3/3, 2026-12-04).
//
// Walks the 5-step wizard with fetch stubs for the wizard API routes
// landed in Commit 1/3 (apps/api/src/.../wizard-routes.ts). Pre-seeds
// the user with Module B enabled via the /auth/me stub so <ModuleGate />
// renders the wizard (default Playwright build is VITE_MODULES_ENABLED='A',
// which otherwise sends scientific-writing routes to ModuleDisabledScreen).
//
// Covers:
//   - DB-driven type cards render + select
//   - Template-check runs on selection, non-blocking when template is parsed
//   - Distilled source pool renders, approval status gates selection
//   - Author step seeds the current user as R by default
//   - Submit → POST /publications fires with the new wizard fields +
//     redirects to the editor
//
//   E2E_BASE_URL=http://localhost:5173 \
//     npx playwright test playwright/smoke/63-new-publication-wizard.spec.ts

import { test, expect, type Page } from '@playwright/test'
import { PROTOTYPE_PROJECT_ID } from '../helpers/auth'

const PROJECT_ID = process.env.E2E_PROJECT_ID ?? PROTOTYPE_PROJECT_ID
test.setTimeout(120_000)

const TYPE_CARDS = [
  { docType: 'manuscript_original_research', label: 'Original research Manuscript', guidelineKey: 'CONSORT', templateId: 't-mor', checklistTemplateId: null, policyVersion: 1, policyId: 'p-mor', costLimitEnabled: false, requiresSubtype: false },
  { docType: 'abstract_conference',          label: 'Conference Abstract',          guidelineKey: null,      templateId: null,   checklistTemplateId: null, policyVersion: 1, policyId: 'p-ac',  costLimitEnabled: false, requiresSubtype: false },
]
const SOURCE_POOL = [
  { distillationId: 'd-1', contentHash: 'hA', originalFileName: 'csr-alpha.pdf',   status: 'approved',         origin: 'upload',  uploadId: 'u-1', librarySectionId: null, title: 'CSR Alpha',       pageCount: 120, approvedAt: '2026-11-10T00:00:00Z' },
  { distillationId: 'd-2', contentHash: 'hB', originalFileName: 'protocol.pdf',     status: 'awaiting_review', origin: 'upload',  uploadId: 'u-2', librarySectionId: null, title: 'Protocol v3',     pageCount: 40,  approvedAt: null },
  { distillationId: 'd-3', contentHash: 'hC', originalFileName: 'publication.pdf',  status: 'approved',         origin: 'library', uploadId: null,  librarySectionId: 'l-1', title: 'NEJM Reference',  pageCount: 25,  approvedAt: '2026-11-15T00:00:00Z' },
]
const ASSIGNABLE_USERS = [
  { id: 'u-self',   name: 'Marcus Webb',  email: 'marcus@example.com', initials: 'MW', capabilities: ['can-author'], projectRole: 'Medical writer' },
  { id: 'u-sarah',  name: 'Sarah Chen',    email: 'sarah@example.com', initials: 'SC', capabilities: ['can-author'], projectRole: 'Co-author' },
]

async function stubWizardFetches(page: Page) {
  await page.addInitScript(({ typeCards, sourcePool, users, projectId }) => {
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
    const real = window.fetch.bind(window)
    // Enable Module B by seeding the current user with enabledModules.
    const authMe = {
      id: 'u-self', name: 'Marcus Webb', email: 'marcus@example.com',
      role: 'pm', tenantId: 't1', enabledModules: ['A', 'B', 'C', 'D', 'E'],
    }
    // Track the POST body so the test can assert on it.
    ;(window as unknown as { __lastCreatePublicationBody?: unknown }).__lastCreatePublicationBody = null

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me$/.test(url))                                             return json(authMe)
      if (/\/publications\/type-cards$/.test(url))                             return json(typeCards)
      if (new RegExp(`/projects/${projectId}/publications/source-pool$`).test(url)) return json(sourcePool)
      if (/\/publications\/template-check$/.test(url) && method === 'POST')    return json({ ok: true, templateRequired: true, templateId: 't-mor', sectionCount: 9 })
      if (/\/publications\/source-check$/.test(url) && method === 'POST')      return json({ ok: true, approved: [], pending: [], rejected: [], missing: [] })
      if (/\/publications\/cost-estimate$/.test(url) && method === 'POST')     return json({ enabled: false })
      if (/\/projects\/[^/]+\/assignable-users/.test(url))                     return json(users)
      // POST /projects/:id/publications — capture the body + return a created row.
      const createRe = new RegExp(`/projects/${projectId}/publications$`)
      if (createRe.test(url) && method === 'POST') {
        try { (window as unknown as { __lastCreatePublicationBody?: unknown }).__lastCreatePublicationBody = JSON.parse(String(init?.body ?? '{}')) } catch { /* ignore */ }
        return json({
          id: 'pub-new', projectId, type: 'manuscript', subtype: 'original_research',
          title: 'Smoke Publication', stage: 'planning', status: 'not_started', version: 'v0.1',
          guideline: 'CONSORT', journal: null, targetSubmissionDate: null, keyMessage: null,
          baaStatus: 'not_applicable', sourceDocumentId: null, sourceDocumentLabel: null,
          ownerId: 'u-self', createdBy: 'u-self', createdAt: '2026-12-04T00:00:00Z',
          updatedAt: '2026-12-04T00:00:00Z', deletedAt: null,
          aiDraftState: 'pending',
        }, 201)
      }
      // Publication detail view (after redirect)
      if (/\/publications\/pub-new$/.test(url)) return json({ id: 'pub-new', projectId, title: 'Smoke Publication', stage: 'planning', status: 'not_started', version: 'v0.1', guideline: 'CONSORT', journal: null, targetSubmissionDate: null, keyMessage: null, baaStatus: 'not_applicable', type: 'manuscript', subtype: 'original_research', aiDraftState: 'pending', ownerId: 'u-self', createdBy: 'u-self', createdAt: '2026-12-04T00:00:00Z', updatedAt: '2026-12-04T00:00:00Z', sourceDocumentId: null, sourceDocumentLabel: null })
      return real(input, init)
    }
  }, { typeCards: TYPE_CARDS, sourcePool: SOURCE_POOL, users: ASSIGNABLE_USERS, projectId: PROJECT_ID })
}

test('New Publication wizard — happy path: type → sources → authors → details → AI → submit', async ({ page }) => {
  await stubWizardFetches(page)
  await page.goto(`/projects/${PROJECT_ID}/scientific-writing/publications/new`)

  // Step 1: Type
  await expect(page.locator('[data-form="new-publication"]')).toBeVisible({ timeout: 10_000 })
  await expect(page.locator('[data-step-body="1"]')).toBeVisible()
  await page.locator('[data-doctype="manuscript_original_research"]').click()
  // Template-check should resolve to ok=true (stubbed) — no error banner.
  await expect(page.locator('[data-error="template-check"]')).toHaveCount(0)
  await page.locator('[data-action="wizard-next"]').click()

  // Step 2: Sources
  await expect(page.locator('[data-step-body="2"]')).toBeVisible()
  // Pending-review distillation must be disabled; approved ones selectable.
  const pending = page.locator('[data-source-id="d-2"] input[type="checkbox"]')
  await expect(pending).toBeDisabled()
  await page.locator('[data-source-id="d-1"] input[type="checkbox"]').check()
  await page.locator('[data-source-id="d-3"] input[type="checkbox"]').check()
  await expect(page.locator('[data-count="selected-sources"]')).toContainText('2 of 3')
  await page.locator('[data-action="wizard-next"]').click()

  // Step 3: Authors
  await expect(page.locator('[data-step-body="3"]')).toBeVisible()
  // Current user seeded as R by default.
  await expect(page.getByText('Corresponding author')).toBeVisible()
  await page.locator('[data-action="wizard-next"]').click()

  // Step 4: Details
  await expect(page.locator('[data-step-body="4"]')).toBeVisible()
  await page.locator('#pub-title').fill('Smoke Publication')
  await page.locator('#pub-journal').fill('New England Journal of Medicine')
  await page.locator('[data-action="wizard-next"]').click()

  // Step 5: AI
  await expect(page.locator('[data-step-body="5"]')).toBeVisible()
  await page.locator('textarea').first().fill('Use British English. Keep abstract under 250 words.')

  // Submit
  await page.locator('[data-action="wizard-submit"]').click()
  await page.waitForURL(/\/publications\/pub-new$/, { timeout: 10_000 })

  // Confirm the POST body carried the new wizard fields.
  const body = await page.evaluate(() => (window as unknown as { __lastCreatePublicationBody?: Record<string, unknown> }).__lastCreatePublicationBody)
  expect(body).toMatchObject({
    type: 'manuscript',
    subtype: 'original_research',
    title: 'Smoke Publication',
    journal: 'New England Journal of Medicine',
    aiDraft: true,
    sourceDistillationIds: ['d-1', 'd-3'],
    aiInstructions: expect.stringContaining('British English'),
  })
  expect((body as { teamRoles: Array<{ userId: string; raci: string }> }).teamRoles).toContainEqual({ userId: 'u-self', raci: 'R' })
})

test('Step 1 shows a template-not-ready error and blocks Next when the policy pins an unparsed template', async ({ page }) => {
  await stubWizardFetches(page)
  // Override the template-check stub for this test: force ok=false.
  await page.addInitScript(() => {
    const real = window.fetch
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (/\/publications\/template-check$/.test(url) && (init?.method ?? 'GET').toUpperCase() === 'POST') {
        return new Response(JSON.stringify({
          ok: false, templateRequired: true, reason: 'template_not_parsed',
          templateId: 't-mor', message: 'The formatting template for this publication type has not been parsed yet. Ask an admin to upload + parse the template.',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return real(input, init)
    }
  })
  await page.goto(`/projects/${PROJECT_ID}/scientific-writing/publications/new`)
  await expect(page.locator('[data-form="new-publication"]')).toBeVisible({ timeout: 10_000 })
  await page.locator('[data-doctype="manuscript_original_research"]').click()
  await expect(page.locator('[data-error="template-check"]')).toContainText(/formatting template/i)
  // Next button stays disabled because template-check failed.
  await expect(page.locator('[data-action="wizard-next"]')).toBeDisabled()
})
