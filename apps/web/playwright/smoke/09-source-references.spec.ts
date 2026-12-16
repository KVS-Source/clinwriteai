// QA regression — reference links from document text to uploaded source documents (PRD FR-A-022)
// and the right-hand source viewer (PDF / image).
//
//   E2E_BASE_URL=http://localhost:5173 E2E_PROJECT_ID=PROJ-AURORA \
//     npx playwright test playwright/smoke/09-source-references.spec.ts
//
// The document and its reference-link records are answered inside the page (the real database has no
// editable document, and reference links + their removals are permanent records, so a test must never write them).
// Source files are the project's REAL uploads: the viewer calls the live /preview endpoint, which only
// reads. Tests that need a particular real file skip when the project does not have it.

import { test, expect, type Page } from '@playwright/test'
import { PROTOTYPE_PROJECT_ID } from '../helpers/auth'

const PROJECT_ID = process.env.E2E_PROJECT_ID ?? PROTOTYPE_PROJECT_ID
const DOC_ID = 'DOC-E2E-REFS'
const SENTENCE = 'Median progression-free survival was 11.2 months in the treatment arm.'

test.setTimeout(120_000)

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ docId, projectId, sentence, persona }) => {
    // Admins are sent home by the router, so this runs as an author.
    window.localStorage.setItem('clinwrite.demo.currentUserId', persona)
    const refs: Array<Record<string, unknown>> = []
    const w = window as unknown as { __refPosts: Array<Record<string, unknown>>; __refRemovals: Array<Record<string, unknown>>; __aiEdits: Array<Record<string, unknown>>; __sectionSaves: Array<Record<string, unknown>> }
    w.__refPosts = []
    w.__refRemovals = []
    w.__aiEdits = []
    w.__sectionSaves = []
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
    const realFetch = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase()
      const m = new RegExp(`/documents/${docId}(/[^?]*)?(\\?.*)?$`).exec(url)
      if (!m) return realFetch(input, init)
      const sub = m[1] ?? ''
      if (sub === '/raci/can-edit') return json({ canEdit: true })
      if (sub === '/ai-draft-status') return json({ state: null, sections: [] })
      if (sub === '/raci') return json([])
      if (sub === '' && method === 'GET') {
        return json({
          id: docId, projectId, type: 'csr-full', title: 'E2E Reference Test CSR', stage: 'post-study',
          status: (window as unknown as { __docStatus?: string }).__docStatus ?? 'in-authoring',
          version: 'v0.1', therapeuticArea: 'Oncology', assigneeId: 'u1', updatedAt: '2026-10-22T09:00:00Z',
          sections: [{ id: 's11_4', number: '§11.4', title: 'Efficacy Results', status: 'in-progress', contentHtml: `<p>${sentence}</p><p>No other efficacy endpoints were reported.</p>` }],
        })
      }
      if (sub === '/references' && method === 'GET') return json({ projectId, items: refs })
      if (sub === '/references' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        w.__refPosts.push(body)
        const row = {
          id: `ref-${refs.length + 1}`, documentId: docId, ...body, fileName: body.fileName ?? null, contentType: 'application/pdf',
          previewable: true, page: body.page ?? null, locator: body.locator ?? null,
          createdBy: { id: 'u1', name: 'E2E User' }, createdAt: new Date().toISOString(),
        }
        // resolve the file name the way the server does
        const upload = (window as unknown as { __sources?: Array<{ id: string; fileName: string }> }).__sources?.find(s => s.id === body.uploadId)
        row.fileName = upload?.fileName ?? row.fileName
        refs.push(row)
        return json(row, 201)
      }
      const rm = /^\/references\/([^/]+)\/remove$/.exec(sub)
      if (rm && method === 'POST') {
        const i = refs.findIndex(r => r.id === rm[1])
        if (i < 0) return json({ error: 'not_found' }, 404)
        w.__refRemovals.push({ id: rm[1], ...JSON.parse(String(init?.body ?? '{}')) })
        refs.splice(i, 1)
        return json({ id: rm[1], removedAt: new Date().toISOString() })
      }
      if (/^\/sections\/[^/]+\/ai-suggest$/.test(sub) && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        w.__aiEdits.push(body)
        // a fenced answer with a script tag — the preview must strip both
        return json({ responseText: '<p>One-sentence revision.</p><script>window.__pwned = 1</script>', model: 'claude-test', recordId: 'rec-1', inputTokens: 1, outputTokens: 1, costUsd: 0, limitDecision: 'allowed', piiScrubbed: false, piiCategories: [] })
      }
      if (/^\/sections\/[^/]+$/.test(sub) && method === 'PATCH') {
        w.__sectionSaves.push(JSON.parse(String(init?.body ?? '{}')))
        return json({})
      }
      if (sub.includes('presence')) return json({ documentId: docId, sections: [] })
      return json(sub === '/versions' || sub.endsWith('s') ? [] : {})
    }
  }, { docId: DOC_ID, projectId: PROJECT_ID, sentence: SENTENCE, persona: process.env.E2E_CONTRIBUTOR_PERSONA ?? 'user-cw' })
})

async function openEditor(page: Page) {
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}`)
  await expect(page.locator('[data-section-content]')).toContainText(SENTENCE, { timeout: 60_000 })
}

const OTHER = 'No other efficacy endpoints were reported.'

/** Select text the way a user would, so the real selectionchange path runs. */
async function selectSentence(page: Page, text = SENTENCE) {
  await page.evaluate((sentence) => {
    const root = document.querySelector('[data-section-content]')!
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.nodeValue ?? '').indexOf(sentence)
      if (i >= 0) {
        const r = document.createRange()
        r.setStart(n, i); r.setEnd(n, i + sentence.length)
        const sel = window.getSelection()!
        sel.removeAllRanges(); sel.addRange(r)
        return
      }
    }
    throw new Error('sentence not found')
  }, text)
}

async function openPanel(page: Page) {
  await page.locator('[data-reference-toggle]').click()
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-panel="source-references"]')).toBeVisible()
  // let the real source list arrive and share it with the in-page mock
  await expect(page.locator('[data-field="source"] option').nth(1)).toBeAttached({ timeout: 60_000 })
  await page.evaluate(() => {
    const opts = [...document.querySelectorAll<HTMLOptionElement>('[data-field="source"] option')].filter(o => o.value)
    ;(window as unknown as { __sources: unknown }).__sources = opts.map(o => ({ id: o.value, fileName: o.title || o.textContent }))
  })
}

const sourceValue = (page: Page, fileName: string, idPrefix?: string) =>
  page.evaluate(({ fileName, idPrefix }) => {
    const opts = [...document.querySelectorAll<HTMLOptionElement>('[data-field="source"] option')]
    return opts.find(o => (o.title || o.textContent) === fileName && (!idPrefix || o.value.startsWith(idPrefix)))?.value ?? null
  }, { fileName, idPrefix })

test('Reference menu offers "Source References" and opens the right panel', async ({ page }) => {
  await openEditor(page)
  await page.locator('[data-reference-toggle]').click()
  await expect(page.locator('[data-reference-option="traceability"]')).toContainText('Source References')
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-panel="source-references"]')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Source References', level: 3 })).toBeVisible()
  // no references in the section: the "References in this section" block isn't shown
  await expect(page.locator('[data-reference-form]')).toBeVisible()
  await expect(page.locator('[data-references-in-section]')).toHaveCount(0)
})

test('selected text shows in the panel, and Add reference needs both text and a source', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)
  await expect(page.locator('[data-selected-empty]')).toBeVisible()
  await expect(page.locator('[data-action="add-reference"]')).toBeDisabled()

  await selectSentence(page)
  await expect(page.locator('[data-selected-text]')).toContainText('Median progression-free survival')
  await expect(page.locator('[data-action="add-reference"]')).toBeDisabled()   // still no source

  await page.locator('[data-field="source"]').selectOption({ index: 1 })
  await expect(page.locator('[data-action="add-reference"]')).toBeEnabled()

  await page.locator('[data-action="clear-selection"]').click()
  await expect(page.locator('[data-action="add-reference"]')).toBeDisabled()
})

test('adding a reference lists it, marks the text, counts it, and stores its range', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)
  const pdf = await sourceValue(page, 'SHCO-Standards-3rd-Edition.pdf', 'e44ea249')
  test.skip(!pdf, 'project does not have the expected real PDF')

  await selectSentence(page)
  await page.locator('[data-field="source"]').selectOption(pdf!)
  await page.locator('[data-field="page"]').fill('3')
  await page.locator('[data-field="locator"]').fill('§9.4 Table 3')
  await page.locator('[data-action="add-reference"]').click()

  const item = page.locator('[data-reference]').first()
  await expect(item).toContainText('Median progression-free survival')
  await expect(item).toContainText('SHCO-Standards-3rd-Edition.pdf')
  await expect(item).toContainText('p. 3')
  await expect(item).toContainText('§9.4 Table 3')
  await expect(page.locator('[data-reference-count]')).toHaveText('1')
  await expect(page.locator('[data-provenance-bar]')).toContainText('1 source reference')
  // the form resets after a successful add
  await expect(page.locator('[data-selected-empty]')).toBeVisible()

  // what was sent to the API
  const posts = await page.evaluate(() => (window as unknown as { __refPosts: unknown[] }).__refPosts)
  expect(posts).toEqual([{ sectionId: 's11_4', spanText: SENTENCE, uploadId: pdf, page: 3, locator: '§9.4 Table 3', startOffset: expect.any(Number), endOffset: expect.any(Number) }])
  const [{ startOffset, endOffset }] = posts as Array<{ startOffset: number; endOffset: number }>
  expect(endOffset - startOffset).toBe(SENTENCE.length)

  // no editing — a reference can only be viewed or removed
  await expect(item.getByRole('button', { name: /edit/i })).toHaveCount(0)

  // the cited sentence is marked in the section (CSS Custom Highlight API)
  const supported = await page.evaluate(() => typeof CSS !== 'undefined' && 'highlights' in CSS)
  if (supported) await expect.poll(() => page.evaluate(() => (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has('source-ref'))).toBe(true)
})

test('"already linked" follows the selected text, not the section: other text in it can be linked too', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)

  // link A
  await selectSentence(page)
  await page.locator('[data-field="source"]').selectOption({ index: 1 })
  await page.locator('[data-action="add-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)

  // selecting A again (or part of it) → already linked, its reference highlighted
  await selectSentence(page, 'progression-free survival')
  await expect(page.locator('[data-reference-linked]')).toBeVisible()
  await expect(page.locator('[data-reference-form]')).toHaveCount(0)
  await expect(page.locator('[data-reference][data-selected]')).toHaveCount(1)

  // selecting B in the same section → the normal add form
  await selectSentence(page, OTHER)
  await expect(page.locator('[data-reference-form]')).toBeVisible()
  await expect(page.locator('[data-reference-linked]')).toHaveCount(0)
  await expect(page.locator('[data-reference][data-selected]')).toHaveCount(0)

  // link B as well → two references in the section, each with its own range
  await page.locator('[data-field="source"]').selectOption({ index: 1 })
  await page.locator('[data-action="add-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(2)
  await expect(page.locator('[data-reference-count]')).toHaveText('2')
  const posts = await page.evaluate(() => (window as unknown as { __refPosts: Array<{ startOffset: number; endOffset: number }> }).__refPosts)
  // offsets are into the section's text (heading included): A, then B one space later
  const [a, b] = posts
  expect(a!.endOffset - a!.startOffset).toBe(SENTENCE.length)
  expect(b!.startOffset).toBe(a!.endOffset + 1)
  expect(b!.endOffset - b!.startOffset).toBe(OTHER.length)

  // removing B removes only B; A stays linked, B can be linked again
  await selectSentence(page, OTHER)
  await page.locator('[data-reference][data-selected] [data-action="remove-reference"]').click()
  await page.locator('[data-action="confirm-remove-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await expect(page.locator('[data-reference]')).toContainText('Median progression-free survival')
  await selectSentence(page, OTHER)
  await expect(page.locator('[data-reference-form]')).toBeVisible()
})

test('removing a reference asks to confirm, takes an optional reason, and brings the add form back', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)

  await selectSentence(page)
  await page.locator('[data-field="source"]').selectOption({ index: 1 })
  await page.locator('[data-action="add-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await selectSentence(page)
  await expect(page.locator('[data-reference-form]')).toHaveCount(0)   // the selection is the linked text

  // Cancel leaves it in place
  await page.locator('[data-action="remove-reference"]').click()
  await expect(page.locator('[data-remove-confirm]')).toBeVisible()
  await page.locator('[data-action="cancel-remove-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)

  await page.locator('[data-action="remove-reference"]').click()
  await page.locator('[data-field="remove-reason"]').fill('Linked the wrong source')
  await page.locator('[data-action="confirm-remove-reference"]').click()

  await expect(page.locator('[data-reference]')).toHaveCount(0)
  await expect(page.locator('[data-references-in-section]')).toHaveCount(0)   // the last one gone: the block goes too
  await expect(page.locator('[data-reference-form]')).toBeVisible()
  await expect(page.locator('[data-field="source"]')).toBeVisible()
  await expect(page.locator('[data-action="add-reference"]')).toBeVisible()
  const removals = await page.evaluate(() => (window as unknown as { __refRemovals: unknown[] }).__refRemovals)
  expect(removals).toEqual([{ id: 'ref-1', reason: 'Linked the wrong source' }])
})

test('a document in review shows references but cannot add or remove them', async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { __docStatus: string }).__docStatus = 'in-review' })
  await openEditor(page)
  await page.locator('[data-reference-toggle]').click()
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-reference-locked]')).toContainText('in review and locked for authoring')
  await expect(page.locator('[data-reference-form]')).toHaveCount(0)
  await expect(page.locator('[data-field="source"]')).toHaveCount(0)
  await expect(page.locator('[data-action="add-reference"]')).toHaveCount(0)
  await expect(page.locator('[data-action="remove-reference"]')).toHaveCount(0)
  // the project's sources can still be opened
  await expect(page.locator('[data-source-item]').first()).toBeVisible({ timeout: 60_000 })
})

test('the panel closes on an outside click, including the editor area, but not while selecting text', async ({ page }) => {
  await openEditor(page)
  const panel = page.locator('[data-panel="source-references"]')
  const open = async () => {
    await page.locator('[data-reference-toggle]').click()
    await page.locator('[data-reference-option="traceability"]').click()
    await expect(panel).toBeVisible()
  }
  await open()

  await panel.click({ position: { x: 10, y: 10 } })                     // inside the panel
  await expect(panel).toBeVisible()

  // a real drag-selection of section text keeps it open (that's how text is picked to link)
  const box = (await page.getByText(SENTENCE).boundingBox())!
  await page.mouse.move(box.x + 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 250, box.y + box.height / 2, { steps: 8 })   // stay clear of the panel
  await page.mouse.up()
  await expect(page.locator('[data-selected-text]')).toContainText('Median progression-free survival')
  await expect(panel).toBeVisible()

  // a plain click on the section text / empty editor area closes it
  await page.getByText('No other efficacy endpoints were reported.').click()
  await expect(panel).toHaveCount(0)

  await open()
  await page.locator('[data-provenance-bar]').click()                  // footer bar
  await expect(panel).toHaveCount(0)
})

test('Audit Trail and AI Suggest also close on a click outside them', async ({ page }) => {
  await openEditor(page)
  const panelTitle = (name: string) => page.getByRole('heading', { name, level: 3 })

  // Audit Trail: opened from the toolbar, a click inside it keeps it, the section text closes it
  await page.getByRole('button', { name: 'Audit trail' }).click()
  await expect(panelTitle('Audit Trail')).toBeVisible()
  await panelTitle('Audit Trail').click()
  await expect(panelTitle('Audit Trail')).toBeVisible()
  await page.getByText(OTHER).click()
  await expect(panelTitle('Audit Trail')).toHaveCount(0)

  // AI Suggest: opened from the toolbar; the footer bar (outside) closes it
  await page.getByRole('button', { name: /AI Suggest/ }).first().click()
  await expect(panelTitle('AI Suggest')).toBeVisible()
  await page.locator('[data-provenance-bar]').click()
  await expect(panelTitle('AI Suggest')).toHaveCount(0)
})

test('Edit section and AI Suggest sit in the toolbar, not under the section', async ({ page }) => {
  await openEditor(page)
  await expect(page.locator('[data-section-content]').getByRole('button', { name: /edit section|ai suggest/i })).toHaveCount(0)
  const edit = page.locator('[data-action="edit-section"]')
  await expect(edit).toBeEnabled()
  await edit.click()
  await expect(page.locator('[data-section-editor]')).toBeVisible()
  await expect(edit).toHaveCount(0)                                   // hidden while editing
  await page.getByRole('button', { name: 'Discard' }).click()
  await expect(edit).toBeVisible()
})

test('in edit mode, the AI prompt box edits the section; the change applies only on Accept and saves as AI-drafted', async ({ page }) => {
  await openEditor(page)
  await expect(page.locator('[data-section-ai-prompt]')).toHaveCount(0)            // only while editing
  await page.locator('[data-action="edit-section"]').click()
  const box = page.locator('[data-field="ai-edit-prompt"]')
  await expect(box).toBeVisible()
  await expect(page.locator('[data-action="ai-edit-send"]')).toBeDisabled()

  await box.fill('Make it one sentence')
  await box.press('Enter')
  const preview = page.locator('[data-ai-edit-preview]')
  await expect(preview).toContainText('One-sentence revision.')
  await expect(preview).toContainText('claude-test')
  expect(await page.locator('[data-ai-edit-html] script').count()).toBe(0)        // sanitised
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined()
  const sent = await page.evaluate(() => (window as unknown as { __aiEdits: Array<{ intent: string; customPrompt: string; currentContent: string }> }).__aiEdits)
  expect(sent[0]).toMatchObject({ intent: 'edit', customPrompt: 'Make it one sentence' })
  expect(sent[0]!.currentContent).toContain('Median progression-free survival')

  // nothing changed yet
  await expect(page.locator('[data-section-editor]')).toContainText('Median progression-free survival')

  // Discard keeps the text; ask again and Accept puts the suggestion in the editor
  await page.locator('[data-action="ai-edit-discard"]').click()
  await expect(preview).toHaveCount(0)
  await box.fill('Make it one sentence')
  await page.locator('[data-action="ai-edit-send"]').click()
  await page.locator('[data-action="ai-edit-accept"]').click()
  await expect(page.locator('[data-section-editor]')).toContainText('One-sentence revision.')
  await expect(page.locator('[data-section-editor]')).not.toContainText('Median progression-free survival')
  await expect(page.getByText('Unsaved AI-assisted changes')).toBeVisible()

  await page.getByRole('button', { name: /Save Section/ }).click()
  await expect.poll(() => page.evaluate(() => (window as unknown as { __sectionSaves: unknown[] }).__sectionSaves.length)).toBe(1)
  const saves = await page.evaluate(() => (window as unknown as { __sectionSaves: Array<{ contentHtml: string; aiDrafted?: boolean; aiModel?: string }> }).__sectionSaves)
  expect(saves[0]).toMatchObject({ aiDrafted: true, aiModel: 'claude-test' })
  expect(saves[0]!.contentHtml).toContain('One-sentence revision.')
})

test('Edit section is disabled while the document is in review', async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { __docStatus: string }).__docStatus = 'in-review' })
  await openEditor(page)
  await expect(page.locator('[data-action="edit-section"]')).toBeDisabled()
})

test('the expand button is hidden for now; the panel still resizes from its left edge', async ({ page }) => {
  await openEditor(page)
  await page.locator('[data-reference-toggle]').click()
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-panel="source-references"]')).toBeVisible()
  await expect(page.getByRole('button', { name: /expand panel/i })).toHaveCount(0)
  await expect(page.getByRole('separator', { name: 'Resize panel' })).toBeVisible()
})

test('View source opens the real PDF in the right panel at the cited page, with the cited text', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)
  const pdf = await sourceValue(page, 'SHCO-Standards-3rd-Edition.pdf', 'e44ea249')
  test.skip(!pdf, 'project does not have the expected real PDF')

  await selectSentence(page)
  await page.locator('[data-field="source"]').selectOption(pdf!)
  await page.locator('[data-field="page"]').fill('3')
  await page.locator('[data-action="add-reference"]').click()
  await page.locator('[data-action="open-source"]').first().click()

  // view only: our own page viewer, and no Download button
  const shownPage = page.locator('[data-protected-pdf] [data-pdf-page]')
  await expect(shownPage).toContainText(/\b3\b.*\d/, { timeout: 60_000 })
  await expect(page.locator('[data-action="viewer-download"]')).toHaveCount(0)
  await expect(page.locator('[data-viewer-quote]')).toContainText('Median progression-free survival')
  await expect(page.locator('[data-viewer-page]')).toHaveValue('3')

  // jump to another page
  await page.locator('[data-viewer-page]').fill('7')
  await expect(shownPage).toContainText(/\b7\b.*\d/)

  // the editor stays visible beside the viewer; Back returns to the list
  await expect(page.locator('[data-section-content]')).toContainText(SENTENCE)
  await page.locator('[data-action="viewer-back"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
})

test('clicking the marked text in the section opens its source', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)
  const pdf = await sourceValue(page, 'SHCO-Standards-3rd-Edition.pdf', 'e44ea249')
  test.skip(!pdf, 'project does not have the expected real PDF')
  test.skip(!(await page.evaluate(() => typeof CSS !== 'undefined' && 'highlights' in CSS)), 'browser lacks the Custom Highlight API')

  await selectSentence(page)
  await page.locator('[data-field="source"]').selectOption(pdf!)
  await page.locator('[data-field="page"]').fill('5')
  await page.locator('[data-action="add-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await page.evaluate(() => window.getSelection()?.removeAllRanges())

  // click in the middle of the linked sentence
  const pt = await page.evaluate((sentence) => {
    const root = document.querySelector('[data-section-content]')!
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.nodeValue ?? '').indexOf(sentence)
      if (i >= 0) {
        const r = document.createRange(); r.setStart(n, i + 10); r.setEnd(n, i + 12)
        const b = r.getBoundingClientRect()
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
      }
    }
    return null
  }, SENTENCE)
  await page.mouse.click(pt!.x, pt!.y)
  await expect(page.locator('[data-source-viewer]')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-viewer-quote]')).toContainText('Median progression-free survival')

  // clicking unlinked text does nothing
  await page.locator('[data-action="viewer-back"]').click()
  await page.getByText('No other efficacy endpoints were reported.').click()
  await expect(page.locator('[data-source-viewer]')).toHaveCount(0)
})

test('Word/Excel files say they cannot be previewed; a file missing from storage says so', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)

  const docx = page.locator('[data-source-item]', { hasText: '.docx' }).first()
  if (await docx.count()) {
    await docx.locator('[data-action="open-project-source"]').click()
    await expect(page.locator('[data-viewer-state="not-previewable"]')).toContainText('only PDF and image')
    await expect(page.locator('[data-viewer-frame]')).toHaveCount(0)
    await page.locator('[data-action="viewer-back"]').click()
  }

  // a PDF row whose bytes are gone from storage (uploaded from another environment)
  const missing = await sourceValue(page, 'SHCO-Standards-3rd-Edition.pdf', '731d3f80')
  if (missing) {
    await page.locator(`[data-source-item="${missing}"] [data-action="open-project-source"]`).click()
    await expect(page.locator('[data-viewer-state="error"]')).toContainText(/could not be found/i, { timeout: 60_000 })
  }
  test.skip(!(await docx.count()) && !missing, 'project has neither a Word file nor a missing-file row')
})

test('closing the panel closes the viewer', async ({ page }) => {
  await openEditor(page)
  await openPanel(page)
  await page.locator('[data-source-item] [data-action="open-project-source"]').first().click()
  await expect(page.locator('[data-source-viewer]')).toBeVisible()
  await page.getByRole('button', { name: 'Close panel' }).click()
  await page.locator('[data-reference-toggle]').click()
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-source-viewer]')).toHaveCount(0)
  // no references in the section: the "References in this section" block isn't shown
  await expect(page.locator('[data-reference-form]')).toBeVisible()
  await expect(page.locator('[data-references-in-section]')).toHaveCount(0)
})
