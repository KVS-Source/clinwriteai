// Signing in as another account shows that account. An account picked in the demo account switcher was
// remembered in the browser and sent on every request (X-Demo-Persona), and the API answers as it, so after
// signing out and in as someone else the screen still showed the switched account. Sign-in and every sign-out
// now forget it, and other open tabs reload as the new account.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/65-sign-in-switched-account.spec.ts
//
// The sign-in and "who am I" calls are answered inside the page; nobody is really signed in.

import { test, expect, type Page } from '@playwright/test'

const PERSONA_KEY = 'clinwrite.demo.currentUserId'
test.setTimeout(120_000)

async function stub(page: Page) {
  await page.addInitScript(({ key }) => {
    // The account switched to before signing out, left in storage (first load only).
    if (!sessionStorage.getItem('e2e.seeded')) {
      sessionStorage.setItem('e2e.seeded', '1')
      sessionStorage.setItem(key, 'user-old')
      localStorage.setItem(key, 'user-old')
    }
    const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      if (/\/auth\/password-login$/.test(url)) {
        return json({ ok: true, user: { id: 'user-new', email: 'new@x.test', name: 'Nora New', role: 'pm' }, mustChangePassword: false })
      }
      if (/\/auth\/me(\?.*)?$/.test(url)) {
        // Like the demo API: a persona header wins over the session.
        const persona = headers.get('X-Demo-Persona')
        localStorage.setItem('e2e.lastMePersona', persona ?? '')
        return persona === 'user-old'
          ? json({ id: 'user-old', email: 'old@x.test', name: 'Olga Old', role: 'pm', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null })
          : json({ id: 'user-new', email: 'new@x.test', name: 'Nora New', role: 'pm', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null })
      }
      return real(input, init)
    }
  }, { key: PERSONA_KEY })
}

test('signing in as another account forgets the switched account, and the new account is the one asked about', async ({ page }) => {
  await stub(page)
  await page.goto('/sign-in')
  await page.locator('#email').fill('new@x.test', { timeout: 60_000 })
  await page.locator('#password').fill('Secret-pass-1')
  await page.locator('button[type="submit"]').click()
  await expect(page).toHaveURL(/\/home$/, { timeout: 60_000 })
  await expect.poll(() => page.evaluate(() => localStorage.getItem('e2e.lastMePersona'))).toBe('')
  expect(await page.evaluate(k => [sessionStorage.getItem(k), localStorage.getItem(k)], PERSONA_KEY)).toEqual([null, null])
})

test('another open tab reloads as the new account when this one signs in', async ({ context }) => {
  const other = await context.newPage()
  await other.goto('/sign-in')
  await other.evaluate(k => { sessionStorage.setItem(k, 'user-old'); (window as unknown as { __before: boolean }).__before = true }, PERSONA_KEY)

  const page = await context.newPage()
  await page.goto('/sign-in')
  await page.evaluate(() => localStorage.setItem('clinwrite.session.changedAt', String(Date.now())))

  // The other tab reloaded (its in-memory marker is gone) and forgot its switched account.
  await expect.poll(() => other.evaluate(() => (window as unknown as { __before?: boolean }).__before ?? false), { timeout: 30_000 }).toBe(false)
  expect(await other.evaluate(k => sessionStorage.getItem(k), PERSONA_KEY)).toBeNull()
})
