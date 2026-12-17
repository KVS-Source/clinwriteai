// QA regression — an AI edit of a section: the changed parts before and after, Accept through the API, an incomplete
// answer that can't be accepted, warnings, a highlighted passage that goes back where it came from, and the attached
// files option. Every API call is answered inside the page: no AI call is made and nothing is written.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/23-ai-section-answer.spec.ts

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const HTML = '<p>Visit 1 is at Day 0.</p><p>Visit 2 is at Day 14.</p>'
const ANSWER = { mode: 'section', cutOffAt: null, changes: [], warnings: [], sources: [] }
type Json = Record<string, unknown>

/** Opens the document as its author. `answer`: what ai-suggest returns; `accept`: what Accept returns. */
async function open(page: Page, o: { answer?: Json; accept?: { status?: number; body: Json }; messages?: Json[]; lockedByOther?: boolean }) {
  await page.addInitScript(({ html, answer, accept, messages, lockedByOther }) => {
    const w = window as unknown as { __sent: Array<{ what: string; body: Record<string, unknown> }>; __lockedBy?: boolean; __askLocked?: boolean }
    w.__sent = []
    w.__lockedBy = lockedByOther
    const me = { id: 'u-author', email: 'author@example.com', name: 'Cora Writer', role: 'contributor', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const section = (id: string, number: string, title: string, contentHtml: string) => ({ id, number, title, status: 'in-progress', contentHtml })
    const doc = {
      id: 'DOC-E2E-ANS', projectId: 'PROJ-E2E-ANS', type: 'protocol', title: 'Protocol', status: 'in-authoring', stage: 'study-start-up', version: 'v0.1',
      therapeuticArea: 'Oncology', assigneeId: 'u-author', updatedAt: '2026-11-04T09:00:00Z',
      sections: [section('s-3', '3', 'Visits', html), section('s-4', '4', 'Safety', '<p>Safety text.</p>')],
    }
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const note = (what: string) => w.__sent.push({ what, body: JSON.parse(String(init?.body ?? '{}')) })
      if (/\/auth\/me(\?.*)?$/.test(url)) return json(me)
      if (/\/ai\/status$/.test(url)) return json({ configured: true })
      if (/\/ai-chat-messages\/[^/]+\/accept$/.test(url)) { note('accept'); return json(accept?.body ?? {}, accept?.status ?? 200) }
      const m = /\/documents\/DOC-E2E-ANS(\/[^?]*)?(\?.*)?$/.exec(url)
      if (m) {
        const sub = m[1] ?? ''
        if (sub === '' && method === 'GET') return json(doc)
        if (sub === '/raci/can-edit') return json({ canEdit: true })
        // __lockedBy: the other author in the section. __askLocked: they came in after this page last checked.
        const other = { userId: 'u-other', acquiredAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), expiresInSeconds: 60 }
        if (/\/lock$/.test(sub) && method === 'POST') note('lock')
        if (/\/lock$/.test(sub) && w.__lockedBy) return json({ error: 'locked', holder: other, staleSeconds: 60 }, 423)
        if (/\/ai-suggest$/.test(sub) && w.__askLocked) { note('ask'); w.__lockedBy = true; return json({ error: 'locked', holder: other, staleSeconds: 60 }, 423) }
        if (/\/lock$/.test(sub)) return json({ outcome: 'acquired', holder: { userId: 'u-author', acquiredAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), expiresInSeconds: 60 }, staleSeconds: 60 })
        if (sub === '/locks') return json({ documentId: doc.id, staleSeconds: 60, locks: [] })
        if (/\/ai-suggest$/.test(sub)) { note('ask'); return json({ model: 'claude-test', recordId: 'rec-1', messageId: 'm2', cutOff: false, scope: 'section', ...answer }) }
        if (/\/ai-chat$/.test(sub)) return json({ documentId: doc.id, sectionId: 's-3', actorId: me.id, messages })
        if (/\/sections\/[^/]+$/.test(sub) && method === 'PATCH') { note('save'); return json(doc) }
        if (sub === '/sources') return json({ items: [{ uploadId: 'up-1', title: 'Operations plan', fileName: 'plan.docx', category: 'other', version: null }] })
        if (/\/access$/.test(sub)) return json({ canView: true, canRestore: false, canEdit: false })
        if (['/raci', '/comments', '/versions'].includes(sub)) return json([])
        if (sub === '/ai-draft-status') return json({ state: null, sections: [] })
      }
      // Nothing else reaches a server; the app copes with a missing answer.
      return /\/(src|node_modules|@|assets)/.test(url) ? real(input, init) : json({ error: 'e2e_not_mocked' }, 503)
    }
  }, { html: HTML, answer: o.answer ?? {}, accept: o.accept ?? null, messages: o.messages ?? [], lockedByOther: o.lockedByOther ?? false })
  await page.goto('/projects/PROJ-E2E-ANS/clinical-writing/documents/DOC-E2E-ANS')
  await expect(page.locator('.ProseMirror')).toContainText('Visit 1 is at Day 0.', { timeout: 60_000 })
  await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', o.lockedByOther ? 'false' : 'true')
}

const sent = (page: Page, what: string) =>
  page.evaluate(w => (window as unknown as { __sent: Array<{ what: string; body: Record<string, unknown> }> }).__sent.filter(s => s.what === w).map(s => s.body), what)
const editor = (page: Page) => page.locator('.ProseMirror')
const preview = (page: Page) => page.locator('[data-ai-edit-preview]')
const acceptButton = (page: Page) => page.locator('[data-action="ai-edit-accept"]')
async function ask(page: Page) {
  await page.locator('[data-field="ai-edit-prompt"]').fill('Add the window')
  await page.locator('[data-action="ai-edit-send"]').click()
  await expect(preview(page)).toBeVisible()
}
/** Select a whole paragraph the way a user does. */
const selectParagraph = (page: Page, text: string) => page.locator('.ProseMirror p', { hasText: text }).click({ clickCount: 3 })
async function rewriteParagraph(page: Page, text: string, by: string) {
  await page.locator('.ProseMirror p', { hasText: text }).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('Shift+End')
  await page.keyboard.type(by)
}

const CHANGED = HTML.replace('Day 0.', 'Day 0 (window 2 days).')

test('changed parts are shown before and after; Accept sends the current text and puts in what the API returns', async ({ page }) => {
  await open(page, {
    answer: { ...ANSWER, mode: 'blocks', responseText: CHANGED, changes: [{ op: 'replace', id: '1', before: '<p>Visit 1 is at Day 0.</p>', after: '<p>Visit 1 is at Day 0 (window 2 days).</p>' }], sources: [{ uploadId: 'up-1', title: 'Operations plan', how: 'text', chars: 900, totalChars: 9000, places: ['Page 3'], note: null }] },
    accept: { body: { id: 'm2', appliedToSection: true, appliedAt: null, aiCallRecordId: 'rec-1', html: CHANGED } },
  })
  await ask(page)
  await expect(preview(page).locator('[data-ai-change]')).toHaveCount(1)
  await expect(preview(page)).not.toContainText('Visit 2')
  await preview(page).locator('[data-ai-sources] summary').click()
  await expect(preview(page).locator('[data-ai-sources]')).toContainText('Operations plan — parts: Page 3')
  await expect(editor(page)).not.toContainText('window')
  await acceptButton(page).click()
  await expect(editor(page)).toContainText('Visit 1 is at Day 0 (window 2 days).')
  await expect(editor(page)).toContainText('Visit 2 is at Day 14.')
  await expect(preview(page)).toHaveCount(0)
  expect((await sent(page, 'accept'))[0]!.currentContent).toContain('Visit 1 is at Day 0.')
  await expect.poll(async () => (await sent(page, 'save')).length, { timeout: 10_000 }).toBeGreaterThan(0)
  expect((await sent(page, 'save'))[0]).toMatchObject({ aiDrafted: true, aiCallRecordId: 'rec-1' })
})

test('an incomplete answer is shown, says where it stopped, and has no Accept', async ({ page }) => {
  await open(page, { answer: { ...ANSWER, responseText: '<p>Visit 1 is at</p>', cutOff: true, cutOffAt: { subsection: null, lastWords: 'Visit 1 is at' } } })
  await ask(page)
  await expect(preview(page).locator('[data-ai-incomplete]')).toContainText('it stopped after “Visit 1 is at”')
  await expect(acceptButton(page)).toHaveCount(0)
  await expect(page.locator('[data-action="ai-edit-discard"]')).toBeVisible()
})

test('a much shorter answer warns, and says when the section changed meanwhile', async ({ page }) => {
  await open(page, {
    answer: { ...ANSWER, responseText: '<p>Visits.</p>', warnings: [{ code: 'much_shorter', percent: 62 }, { code: 'lost_table', count: 1 }] },
    accept: { status: 409, body: { error: 'section_changed', message: 'x' } },
  })
  await ask(page)
  await expect(preview(page).locator('[data-ai-warnings]')).toContainText('62% shorter')
  await expect(preview(page).locator('[data-ai-warnings]')).toContainText('A table of your section is missing.')
  await expect(acceptButton(page)).toHaveText('Accept anyway')
  await acceptButton(page).click()
  await expect(page.locator('[data-ai-accept-error]')).toContainText('The section changed after this suggestion was written')
  await expect(editor(page)).toContainText('Visit 2 is at Day 14.')
})

test('a highlighted passage: only that text is replaced, and nothing when it is gone', async ({ page }) => {
  await open(page, { answer: { ...ANSWER, mode: 'selection', scope: 'selection', responseText: '<p>Visit 9 is at Day 90.</p>' }, accept: { body: { id: 'm2', appliedToSection: true, appliedAt: null, aiCallRecordId: 'rec-1', html: 'Visit 9 is at Day 90.', mode: 'selection' } } })
  await selectParagraph(page, 'Visit 1')
  await ask(page)
  expect((await sent(page, 'ask'))[0]!.selectionText).toBe('Visit 1 is at Day 0.')
  await acceptButton(page).click()
  await expect(editor(page).locator('p')).toHaveText(['Visit 9 is at Day 90.', 'Visit 2 is at Day 14.'])

  await expect.poll(async () => (await sent(page, 'save')).length, { timeout: 10_000 }).toBeGreaterThan(0)   // autosave done
  await selectParagraph(page, 'Visit 2')
  await ask(page)
  await rewriteParagraph(page, 'Visit 2', 'Rewritten by hand.')
  await acceptButton(page).click()
  await expect(page.locator('[data-ai-accept-error]')).toContainText('nothing was replaced')
  await expect(editor(page).locator('p')).toHaveText(['Visit 9 is at Day 90.', 'Rewritten by hand.'])
})

test('a suggestion stays with its section', async ({ page }) => {
  await open(page, { answer: { ...ANSWER, responseText: CHANGED } })
  await ask(page)
  await page.getByText('4 Safety').first().click()
  await expect(editor(page)).toContainText('Safety text.')
  await expect(preview(page)).toHaveCount(0)
})

test('attached files: only those, unless the cited ones are asked for too', async ({ page }) => {
  await open(page, { answer: { ...ANSWER, responseText: CHANGED } })
  await expect(page.locator('[data-ai-include-cited]')).toHaveCount(0)
  await page.locator('[data-ai-prompt-attach-wrapper] > button').click()
  await page.locator('[data-ai-prompt-source-picker] input').first().check()
  await page.locator('[data-ai-prompt-source-picker]').getByRole('button', { name: 'Done' }).click()
  await ask(page)
  await page.locator('[data-action="ai-edit-discard"]').click()
  await page.locator('[data-ai-include-cited]').check()
  await ask(page)
  expect((await sent(page, 'ask')).map(b => [b.attachedSourceIds, b.includeCitedSources])).toEqual([[['up-1'], false], [['up-1'], true]])
})

test('AI Chat: an incomplete answer has no Accept, an older suggestion warns, and a passage never replaces the section', async ({ page }) => {
  const row = (id: string, over: Json): Json => ({ id, role: 'assistant', content: '<p>Text</p>', scope: null, kind: 'suggest', intent: 'edit', aiModel: 'claude-test', aiCallRecordId: id, appliedToSection: false, appliedAt: null, createdAt: '2026-12-01T00:00:00Z', answer: null, ...over })
  await open(page, { messages: [
    row('a', { kind: 'incomplete', content: '<p>Visit 1 is</p>', answer: { ...ANSWER, cutOffAt: { subsection: null, lastWords: 'Visit 1 is' }, selectionText: null } }),
    row('b', {}),
    row('c', { content: 'gone', answer: { ...ANSWER, mode: 'selection', selectionText: 'A sentence that is no longer here.' } }),
  ] })
  await page.locator('[data-action="toggle-ai-chat"]').dispatchEvent('click')
  const rows = page.locator('[data-chat-message]')
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0).locator('[data-ai-incomplete]')).toBeVisible()
  await expect(rows.nth(0).locator('[data-action="accept-into-section"]')).toHaveCount(0)
  await expect(rows.nth(1).locator('[data-ai-older]')).toBeVisible()
  await rows.nth(2).locator('[data-action="accept-into-section"]').click()
  await expect(rows.nth(2)).toContainText('nothing was replaced')
  expect(await sent(page, 'accept')).toEqual([])
  await expect(editor(page)).toContainText('Visit 1 is at Day 0.')
})

// ---- two authors in one section

const prompt = (page: Page) => page.locator('[data-field="ai-edit-prompt"]')
const lockNotice = (page: Page) => page.locator('[data-ai-prompt-locked]')
const setLock = (page: Page, v: { __lockedBy?: boolean; __askLocked?: boolean }) => page.evaluate(x => { Object.assign(window, x) }, v)

test('while another author is in the section the prompt is off, with the reason, and comes back when they leave', async ({ page }) => {
  await page.clock.install()
  await open(page, { lockedByOther: true, answer: { ...ANSWER, responseText: CHANGED } })
  await expect(lockNotice(page)).toContainText('is editing this section. AI is available once they leave it.')
  await expect(prompt(page)).toBeDisabled()
  await expect(page.locator('[data-action="ai-edit-send"]')).toBeDisabled()
  await expect(page.locator('[data-ai-prompt-attach-wrapper] > button')).toBeDisabled()
  expect(await sent(page, 'ask')).toEqual([])

  await setLock(page, { __lockedBy: false })
  await page.clock.fastForward(31_000)   // the next lock check
  await expect(lockNotice(page)).toHaveCount(0)
  await expect(prompt(page)).toBeEnabled()
  await ask(page)
  await expect(acceptButton(page)).toBeEnabled()
})

test('another author comes in first: no HTTP error, the prompt goes off and keeps what was typed', async ({ page }) => {
  await open(page, { answer: { ...ANSWER, responseText: CHANGED } })
  await setLock(page, { __askLocked: true })
  await prompt(page).fill('Add the window')
  await page.locator('[data-action="ai-edit-send"]').click()
  await expect(lockNotice(page)).toBeVisible()
  await expect(page.locator('[data-ai-edit-error]')).toHaveCount(0)
  await expect(prompt(page)).toBeDisabled()
  await expect(prompt(page)).toHaveValue('Add the window')
})

test('a suggestion waiting when another author takes the section cannot be accepted', async ({ page }) => {
  await page.clock.install()
  await open(page, { answer: { ...ANSWER, responseText: CHANGED } })
  await ask(page)
  await setLock(page, { __lockedBy: true })
  await page.clock.fastForward(31_000)
  await expect(lockNotice(page)).toBeVisible()
  await expect(acceptButton(page)).toBeDisabled()
  expect(await sent(page, 'accept')).toEqual([])
})
