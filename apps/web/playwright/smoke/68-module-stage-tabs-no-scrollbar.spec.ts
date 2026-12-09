import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

// The stage tabs (All / Planning / Authoring / Review / Submission / Final Output) on the Scientific, Medical,
// Regulatory and Ideation homes showed a small up/down scrollbar at the right end: the bar scrolled sideways
// (overflow-x-auto), which made it scroll up and down too, and the active tab's underline overflowed it by a pixel.
// The bar may still scroll sideways on a narrow window, but shows no scrollbar.
const MODULES = ['scientific-writing', 'medical-writing', 'regulatory-writing', 'ideation-publishing']

/** A project manager with every module, and no items yet: every tab reads (0), as in the report. */
async function open(page: Page, modulePath: string) {
  await page.addInitScript(() => {
    const me = { id: 'u-pm', email: 'pm@x.test', name: 'Pat PM', role: 'pm', modules: ['A', 'B', 'C', 'D', 'E'], status: 'active', lastActiveAt: null, tenantId: null }
    localStorage.setItem('clinwrite.uiLanguage', 'en')
    localStorage.setItem('clinwrite.demo.currentUserId', me.id)
    const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const p = new URL(url, location.origin).pathname
      if (p.startsWith('/src/') || p.startsWith('/node_modules/') || p.startsWith('/@')) return real(input, init)
      if (p.endsWith('/auth/me')) return json(me)
      return json([])
    }
  })
  await page.goto(`/projects/proj-qa/${modulePath}`)
}

for (const modulePath of MODULES) {
  test(`${modulePath}: the stage tabs show no scrollbar`, async ({ page }) => {
    await open(page, modulePath)
    const bar = page.locator('div.scrollbar-hidden').filter({ hasText: /All \(\d+\)/ }).first()
    await expect(bar).toBeVisible({ timeout: 60_000 })
    const style = await bar.evaluate(el => {
      const s = getComputedStyle(el)
      return { overflowX: s.overflowX, overflowY: s.overflowY, scrollbarWidth: s.scrollbarWidth, verticalScroll: el.scrollHeight > el.clientHeight && s.overflowY !== 'hidden' }
    })
    expect(style).toEqual({ overflowX: 'auto', overflowY: 'hidden', scrollbarWidth: 'none', verticalScroll: false })
  })
}
