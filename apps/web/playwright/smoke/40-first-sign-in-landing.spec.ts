// QA regression — "the documents page is blank on first sign-in, fine after a refresh".
// Cause: the sign-in page sent the new user back to the page open when the PREVIOUS person's session ended
// (?return_to) — a project the new user isn't a member of, so every call for it answered 404 and the page showed
// "0 documents". Now:
//   - return_to is followed only when the same person signs back in; anyone else goes to /home;
//   - a project the user can't see says so (with a link to their projects) instead of rendering empty.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/40-first-sign-in-landing.spec.ts
//
// Every API call is answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const OTHERS_PROJECT = 'proj-someone-else'
const MINE = 'proj-mine'

async function setup(page: Page, opts: { signedIn: boolean; lastUser?: string }) {
  await page.addInitScript(({ signedIn, lastUser, others, mine }) => {
    if (lastUser && !sessionStorage.getItem('__seeded')) {
      localStorage.setItem('clinwrite.activeRole.user', lastUser)
      sessionStorage.setItem('__seeded', '1')
    }
    const me = { id: 'u-abhishek', email: 'a@example.com', name: 'Abhishek', role: 'contributor', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: 't1' }
    let session = signedIn || sessionStorage.getItem('__signed') === '1'
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    const project = { id: mine, name: 'Mine', shortTitle: 'MINE', client: 'x', therapeuticArea: 'Rheumatology', phase: '4', status: 'ongoing', activeModules: ['A'], team: [] }
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/auth/password-login') && method === 'POST') {
        session = true; sessionStorage.setItem('__signed', '1')
        return json({ ok: true, user: { id: me.id, email: me.email, name: me.name, role: me.role, modules: me.modules, tenantId: 't1', status: 'active' }, mustChangePassword: false })
      }
      if (/\/auth\/me(\?.*)?$/.test(url)) return session ? json(me) : json({ error: 'unauthenticated' }, 401)
      if (!session) return json({ error: 'unauthenticated' }, 401)
      if (url.includes(`/projects/${others}`)) return json({ error: 'not_found' }, 404)
      if (new RegExp(`/projects/${mine}/documents(\\?.*)?$`).test(url)) return json([])
      if (new RegExp(`/projects/${mine}(\\?.*)?$`).test(url)) return json(project)
      if (/\/projects(\?.*)?$/.test(url) && method === 'GET') return json([project])
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { signedIn: opts.signedIn, lastUser: opts.lastUser ?? null, others: OTHERS_PROJECT, mine: MINE })
}

async function signIn(page: Page, returnTo: string) {
  await page.goto(`/sign-in?return_to=${encodeURIComponent(returnTo)}`)
  await page.locator('#email').fill('a@example.com')
  await page.locator('input[type="password"]').fill('secret-password')
  await page.locator('form button[type="submit"]').click()
}

test('after someone else’s session ended here, signing in goes home, not to their page', async ({ page }) => {
  await setup(page, { signedIn: false, lastUser: 'u-previous-person' })
  await signIn(page, `/projects/${OTHERS_PROJECT}/clinical-writing`)
  await expect(page).toHaveURL(/\/home$/, { timeout: 60_000 })
})

test('the same person signing back in returns to the page they were on', async ({ page }) => {
  await setup(page, { signedIn: false, lastUser: 'u-abhishek' })
  await signIn(page, `/projects/${MINE}/clinical-writing`)
  await expect(page).toHaveURL(new RegExp(`/projects/${MINE}/clinical-writing$`), { timeout: 60_000 })
})

test('a project the user can’t see says so, with a link to their projects, instead of a blank page', async ({ page }) => {
  await setup(page, { signedIn: true })
  await page.goto(`/projects/${OTHERS_PROJECT}/clinical-writing`)
  const gate = page.locator('[data-project-unavailable]')
  await expect(gate).toBeVisible({ timeout: 60_000 })
  await expect(gate).toContainText('This project isn’t available to you')
  await expect(page.getByText('No documents match these filters')).toHaveCount(0)
  await gate.locator('[data-action="go-to-projects"]').click()
  await expect(page).toHaveURL(/\/projects$/)
})

test('a project the user can see still opens normally', async ({ page }) => {
  await setup(page, { signedIn: true })
  await page.goto(`/projects/${MINE}/clinical-writing`)
  await expect(page.locator('[data-screen="clinical-writing-home"]')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-project-unavailable]')).toHaveCount(0)
})
