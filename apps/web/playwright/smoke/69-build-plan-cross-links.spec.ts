// QA regression — Master Library → Policies → a policy's AI build plan: item "Built by code after drafting" names the
// cross-linking of sections (2026-12-18) under the package's own code-built sections, which stay as imported. A plan
// whose package lists no code-built sections still shows the item, with the cross-linking line.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/69-build-plan-cross-links.spec.ts
//
// /auth/me (a project manager) and the policy list are answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const ME = { id: 'u-pm-e2e', email: 'pm.e2e@example.com', name: 'PM E2E', role: 'pm', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
const PLAN = {
  label: 'Protocol build plan v5',
  stages: [
    { key: 'objectives', label: 'Objectives, endpoints and estimands', sections: [{ number: '3.1', title: 'Primary Objective and Endpoint' }] },
    { key: 'summary', label: 'Summary (last)', sections: [{ number: '1.1', title: 'Protocol Synopsis' }], rules: { noNewFacts: true } },
  ],
  builtByCode: [
    { number: 'iii', title: 'Table of Contents', kind: 'toc' },
    { number: 'v', title: 'Abbreviations and Definitions', kind: 'abbreviations' },
    { number: '12', title: 'References', kind: 'references' },
  ],
  dependsOn: {},
}
const policy = (docType: string, plan: object) => ({
  id: `pol-${docType}`, docType, version: 2, isCurrent: true, body: 'SME prompt', bestPracticeDigest: null, sectionRules: {},
  templateId: null, checklistTemplateId: null, ichFramework: null, ichFrameworkNames: [], requirements: { requireSources: true, requireTemplate: false, requirePurpose: false },
  buildPlan: plan, buildPlanSource: { packageId: `${docType}-build-plan`, packageVersion: 5, sha256: 'a'.repeat(64), importedAt: '2026-12-07T00:00:00Z', importedBy: 'user-admin' },
  effectiveDate: '2026-12-07T00:00:00Z', supersededBy: null, retiredAt: null, retiredBy: null, retireReason: null,
  createdBy: 'user-admin', updatedBy: 'user-admin', createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
})
const POLICIES = [policy('protocol', PLAN), policy('csr_full', { ...PLAN, label: 'CSR build plan', builtByCode: [] })]

async function open(page: Page, docType: string) {
  await page.addInitScript(({ me, policies }) => {
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url) && method === 'GET') return json(me)
      if (/\/document-type-policies(\?.*)?$/.test(url) && method === 'GET') return json({ policies })
      const m = url.match(/\/document-type-policies\/([^/?]+)(\?.*)?$/)
      if (m && method === 'GET') return json(policies.find(p => p.docType === decodeURIComponent(m[1]!)) ?? { error: 'not_found' }, 404)
      if (method !== 'GET') return json({ error: 'blocked in test' }, 500)
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { me: ME, policies: POLICIES })
  await page.goto('/master-library/policies')
  await page.locator(`[data-row="${docType}"]`).click({ timeout: 60_000 })
  await expect(page.locator('[data-section="build-plan"]')).toBeVisible()
}
const item = (page: Page) => page.locator('[data-section="build-plan"] [data-plan-stage="built-by-code"]')

test('item 8 keeps the package’s code-built sections and adds the cross-linking of sections', async ({ page }) => {
  await open(page, 'protocol')
  await expect(item(page)).toContainText('3. Built by code after drafting')
  await expect(item(page)).toContainText('iii Table of Contents · v Abbreviations and Definitions · 12 References')
  const line = item(page).locator('[data-plan-cross-links]')
  await expect(line).toContainText('Cross-linking of sections')
  await expect(line).toContainText('"Table 2" and "Figure 1" open the section the table or figure is in')
  await expect(line).toContainText('the editor, the Final Document and its PDF')
  // The earlier stages are unchanged.
  await expect(page.locator('[data-plan-stage="objectives"]')).toContainText('3.1 Primary Objective and Endpoint')
  await expect(page.locator('[data-plan-stage="summary"]')).toContainText('(only facts from earlier sections)')
})

test('a plan with no code-built sections still shows the item, with the cross-linking line', async ({ page }) => {
  await open(page, 'csr_full')
  await expect(item(page)).toContainText('3. Built by code after drafting')
  await expect(item(page).locator('[data-plan-cross-links]')).toContainText('Cross-linking of sections')
})
