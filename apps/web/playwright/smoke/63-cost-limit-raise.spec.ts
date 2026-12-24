// A draft paused at its AI cost limit: AI Debug offers a suggested higher limit already filled in, and one button
// raises it and continues the draft. The suggestion used to be a grey placeholder that read as a filled-in amount, so
// the Raise button stayed disabled and Continue was refused at the old limit; the draft looked stuck. A refused
// Resume on the progress toast is now shown readably. Once resumed, the re-draft of the sections the last validation
// pass flagged shows its progress (it kept saying "Validation pass 2 · 92%" for minutes, so the draft looked stuck).
// A refusal from before the draft carried on no longer stays in the toast next to Pause/Stop.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/63-cost-limit-raise.spec.ts
//
// The document, AI Debug snapshot and draft calls are answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'
import { PROTOTYPE_PROJECT_ID } from '../helpers/auth'

const PROJECT_ID = process.env.E2E_PROJECT_ID ?? PROTOTYPE_PROJECT_ID
const DOC_ID = 'DOC-E2E-COSTLIMIT'
test.setTimeout(120_000)

async function stub(page: Page, startState: 'paused' | 'validating' = 'paused') {
  await page.addInitScript(({ docId, projectId, startState }) => {
    window.localStorage.setItem('clinwrite.demo.currentUserId', 'user-sa')
    const log = { raised: [] as unknown[], resumes: 0 }
    ;(window as unknown as { __log: typeof log }).__log = log
    let limit = 1500
    let state = startState
    const json = (b: unknown, s = 200) => Promise.resolve(new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json' } }))
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const m = new RegExp(`/documents/${docId}(/[^?]*)?(\\?.*)?$`).exec(url)
      if (!m) return real(input, init)
      const sub = m[1] ?? ''
      const reached = 1449.63 + 50 > limit
      if (sub === '') return json({ id: docId, projectId, type: 'protocol', title: 'E2E Cost Limit Protocol', status: 'in-authoring', stage: 'pre-study', version: 'v0.1', therapeuticArea: 'Oncology', assigneeId: 'u1', updatedAt: '2026-11-30T09:00:00Z', aiDraftState: state, sections: [{ id: 's1', number: '1.1', title: 'Protocol Synopsis', status: 'in-progress', contentHtml: '<p>Hello</p>' }] })
      if (sub === '/ai-draft-status') return json({
        state, draftedSections: 62, totalSections: 66, confidenceOverall: 92, lastPassNumber: 2, lastPassAt: null, stopReason: null, sections: [], passes: [],
        activity: state === 'validating' ? { kind: 'redraft', nextPass: 3, done: 7, total: 17, current: '§8.5 Safety Oversight and Stopping Rules' } : null,
        lastSectionWrittenId: '4705',
      })
      if (sub === '/ai-cost-limit' && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { amount: number }
        log.raised.push(body); limit = body.amount
        return json({ limit: { amount: limit, currency: 'INR', usd: limit / 84 }, spent: 1449.63, spentUsd: 17.26, currency: 'INR' })
      }
      if (sub === '/ai-draft/resume' && method === 'POST') {
        log.resumes++
        if (reached) return json({ error: 'cost_limit_reached', message: 'This draft has spent 1449.63 INR of its 1500.00 INR AI cost limit, and its next AI call would pass it. A project manager or admin can raise the limit in AI Debug, then Continue.' }, 409)
        state = 'validating'
        return json({ state, resumed: true })
      }
      if (sub === '/ai-debug') return json({
        snapshotTakenAt: '2026-11-30T09:00:00Z', aiStubMode: false,
        document: { id: docId, aiDraftState: state, aiConfidenceOverall: 92, aiLastPassNumber: 2 },
        cost: { currency: 'INR', rateMissing: false, spent: 1449.63, spentUsd: 17.26, limit: { amount: limit, usd: limit / 84 }, reached, canSetLimit: true },
        preflight: { ok: true, issues: [] },
        policy: { current: null, pinnedVersionAtCreate: null }, template: null, aiPromptRecord: null, bestPracticeRecord: null,
        sources: { items: [], totalLinked: 0, usableByDrafter: 0, droppedByDrafter: 0 },
        sections: [], draftSteps: [], sectionDraftTraces: [], auditTail: [], buildSummary: null, factSheet: null,
      })
      if (sub === '/references') return json({ projectId, items: [] })
      if (sub.includes('presence')) return json({ documentId: docId, sections: [] })
      if (method !== 'GET') return json({ error: 'blocked in test' }, 500)
      return json(sub === '/versions' || sub.endsWith('s') ? [] : {})
    }
  }, { docId: DOC_ID, projectId: PROJECT_ID, startState })
}

const log = (page: Page) => page.evaluate(() => (window as unknown as { __log: { raised: Array<{ amount: number }>; resumes: number } }).__log)

test('paused at the cost limit: Resume says why it is refused; the suggested limit is filled in and one button raises it and continues', async ({ page }) => {
  await stub(page)
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}`)
  await expect(page.locator('[data-section-content]')).toBeVisible({ timeout: 60_000 })

  // The toast's Resume at the old limit: refused, and the reason is readable.
  const toastResume = page.locator('[data-action="resume-ai-draft"]').first()
  await toastResume.click()
  await expect(page.locator('[data-resume-error]')).toContainText(/AI cost limit/)

  await page.locator('[data-action="open-ai-debug"]').click()
  const box = page.locator('[data-cost-limit-reached]')
  await expect(box).toBeVisible({ timeout: 30_000 })
  await expect(box.locator('[data-field="new-cost-limit"]')).toHaveValue('2250')
  const raise = box.locator('[data-action="raise-cost-limit"]')
  await expect(raise).toBeEnabled()
  await expect(raise).toHaveText('Raise limit and continue')
  const resumesBefore = (await log(page)).resumes
  await raise.click()

  await expect.poll(async () => (await log(page)).raised).toEqual([{ amount: 2250 }])
  await expect.poll(async () => (await log(page)).resumes).toBe(resumesBefore + 1)
  await expect(page.locator('[data-cost-limit-reached]')).toBeHidden()
})

test('once the draft carries on, the old refusal is gone from the toast and Pause can be used', async ({ page }) => {
  await stub(page)
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}`)
  await expect(page.locator('[data-section-content]')).toBeVisible({ timeout: 60_000 })
  await page.locator('[data-action="resume-ai-draft"]').first().click()
  await expect(page.locator('[data-resume-error]')).toContainText(/AI cost limit/)

  // Raised and continued from AI Debug, not from the toast.
  await page.locator('[data-action="open-ai-debug"]').click()
  await page.locator('[data-cost-limit-reached] [data-action="raise-cost-limit"]').click({ timeout: 30_000 })
  await expect(page.locator('[data-cost-limit-reached]')).toBeHidden()
  await page.locator('[data-action="close-ai-debug"]').click()

  const toast = page.getByTestId('ai-drafting-toast')
  await expect(toast.locator('[data-action="pause-ai-draft"]')).toBeEnabled({ timeout: 30_000 })
  await expect(toast.locator('[data-resume-error]')).toHaveCount(0)
  await expect(toast).not.toContainText('AI cost limit')
})

test('during validation, the re-draft of the flagged sections shows how far it has got', async ({ page }) => {
  await stub(page, 'validating')
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}`)
  await expect(page.locator('[data-section-content]')).toBeVisible({ timeout: 60_000 })
  const toast = page.getByTestId('ai-drafting-toast')
  await expect(toast).toContainText('Re-drafting flagged sections: 7 of 17 · §8.5 Safety Oversight and Stopping Rules')
  await expect(toast.getByTestId('ai-redraft-progress')).toContainText('7/17')
})
