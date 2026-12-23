// One person who is both Author (R) and Approver (A) on a document works as Author until the document awaits
// signature, then as Approver: only the Approver View, with no Editor or CRM tab (useDocumentTabAccess).
//
//   E2E_BASE_URL=http://localhost:5173 E2E_CHANNEL=msedge \
//     npx playwright test playwright/smoke/72-author-approver-tabs.spec.ts

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const DOC = 'doc-e2e-1'
const BASE = `/projects/p-e2e/clinical-writing/documents/${DOC}`
const ME = { id: 'u-ra', email: 'ra@example.com', name: 'Author Approver', role: 'contributor', roles: ['contributor'], modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }

async function open(page: Page, status: string, path: string) {
  await page.addInitScript(({ me, doc, status }) => {
    const json = (body: unknown, s = 200) => new Response(JSON.stringify(body), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    const row = (id: string, letter: string, extra = {}) => ({
      id, documentId: doc, userId: me.id, letter, sectionId: null, approvalOrder: 1, signatureRequired: true, signatureMeaning: null,
      submittedAt: null, reviewedAt: null, rejectedAt: null, documentApprovedAt: null, removedAt: null, ...extra,
    })
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const p = new URL(url, location.origin).pathname
      if (p.endsWith('/auth/me')) return json(me)
      if (p.endsWith(`/documents/${doc}/raci`)) {
        return json([row('r-r', 'R', status === 'pending-signature' ? { submittedAt: '2026-12-22T00:00:00Z' } : {}), row('r-a', 'A')])
      }
      // Not invited to a CRM meeting.
      if (p.endsWith(`/documents/${doc}/crm`)) return json([])
      if (p.endsWith(`/documents/${doc}`) || p.endsWith(`/documents/${doc}/final`)) {
        return json({ id: doc, projectId: 'p-e2e', title: 'Protocol', documentType: 'protocol', status, version: '0.1', sections: [] })
      }
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { me: ME, doc: DOC, status })
  await page.goto(`${BASE}${path}`)
}

const tab = (page: Page, label: string) => page.locator(`[data-subnav] [data-subnav-tab="${label}"]`)

test('in authoring: the Editor and CRM tabs, no Approver View', async ({ page }) => {
  await open(page, 'in-authoring', '/diff')
  await expect(tab(page, 'Editor')).toBeVisible({ timeout: 60_000 })
  await expect(tab(page, 'CRM')).toBeVisible()
  await expect(tab(page, 'Approver View')).toHaveCount(0)
  await expect(tab(page, 'Reviewer View')).toHaveCount(0)
})

test('awaiting signature: the Approver View, no Editor or CRM tab', async ({ page }) => {
  await open(page, 'pending-signature', '/diff')
  await expect(tab(page, 'Approver View')).toBeVisible({ timeout: 60_000 })
  await expect(tab(page, 'Editor')).toHaveCount(0)
  await expect(tab(page, 'CRM')).toHaveCount(0)
})

test('awaiting signature: a link to the Editor opens the Approver View', async ({ page }) => {
  await open(page, 'pending-signature', '')
  await expect.poll(() => new URL(page.url()).pathname, { timeout: 60_000 }).toBe(`${BASE}/review`)
  await expect(tab(page, 'Approver View')).toBeVisible()
  await expect(tab(page, 'Editor')).toHaveCount(0)
})
