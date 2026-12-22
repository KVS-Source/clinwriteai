// QA regression — Editor toolbar "Insert citation" (FR-A-022): it opens the Source References panel
// with the citation form; picking a source document puts its number in the References section, "[2]", in at the
// cursor, saved as a reference on exactly that text (so it is marked and opens its source). The page and section stay
// in the reference. A file not listed yet goes in with the next number (the API adds it to the section).
//
//   E2E_BASE_URL=http://localhost:5173 E2E_CHANNEL=msedge \
//     npx playwright test playwright/smoke/32-insert-citation.spec.ts
//
// /auth/me, the document, its RACI, section lock, references and the project's source list are answered
// inside the page — reference links are permanent records, so a test must never write them. Any other API
// call that comes back 401 (no real session in the test) is turned into a 503.

import { test, expect, type Page } from '@playwright/test'

const PROJECT_ID = 'PROJ-E2E-CITE'
const DOC_ID = 'DOC-E2E-CITE'
const SENTENCE = 'Median progression-free survival was 11.2 months in the treatment arm.'
const SOURCES = [
  { id: 'up-protocol', fileName: 'Protocol_v2.pdf' },
  { id: 'up-sap',      fileName: 'SAP_final.pdf' },
  { id: 'up-brief',    fileName: '02_a_very_long_file_name_without_any_spaces_in_it_that_used_to_run_past_the_panel.docx' },
]
// In the project but not one of the document's sources (an older version): never offered for a citation.
const OLD_FILE = { id: 'up-old', fileName: 'Protocol_v1.pdf' }
const REFERENCES = '<ol><li><p>Some published work. J Test 2020.</p></li><li><p>Protocol_v2</p></li></ol>'

test.setTimeout(120_000)

type W = { __refPosts: Array<Record<string, unknown>>; __sectionSaves: Array<{ contentHtml?: string }>; __removals: Array<{ id: string; reason?: string }> }

async function open(page: Page, opts: { canEdit?: boolean; refStatus?: number; canViewSources?: boolean; references?: string | null; section?: string } = {}) {
  await page.addInitScript(({ docId, projectId, sources, canEdit, refStatus, canViewSources, references, html, oldFile }) => {
    const w = window as unknown as W
    w.__refPosts = []
    w.__sectionSaves = []
    w.__removals = []
    let sectionHtml = html
    let refs: Array<Record<string, unknown>> = []
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
    const me = { id: 'u1', email: 'me@example.com', name: 'E2E User', role: 'contributor', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url) && method === 'GET') return json(me)
      if (url.includes(`/projects/${projectId}/source-documents/access`)) return json({ canView: canViewSources, canUpload: false })
      if (url.includes(`/projects/${projectId}/source-documents`)) {
        return json({ items: [...sources, oldFile].map(s => ({ ...s, title: s.fileName.replace(/\.\w+$/, ''), contentType: s.fileName.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', previewable: true, state: 'accepted', virusScanStatus: 'clean' })), total: sources.length, page: 1, pageSize: 100 })
      }
      const m = new RegExp(`/documents/${docId}(/[^?]*)?(\\?.*)?$`).exec(url)
      if (!m) {
        const res = await real(input, init)
        return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
      }
      const sub = m[1] ?? ''
      if (sub === '' && method === 'GET') {
        return json({
          id: docId, projectId, type: 'csr-full', title: 'E2E Citation Test CSR', stage: 'post-study', status: 'in-authoring',
          version: 'v0.1', therapeuticArea: 'Oncology', assigneeId: 'u1', updatedAt: '2026-11-05T09:00:00Z',
          sections: [{ id: 's11_4', number: '§11.4', title: 'Efficacy Results', status: 'in-progress', contentHtml: sectionHtml },
            ...(references === null ? [] : [{ id: 's12', number: '§12', title: 'References', status: 'complete', contentHtml: references }])],
        })
      }
      if (sub === '/raci/can-edit') return json({ canEdit })
      if (sub === '/raci' && method === 'GET') return json(canEdit ? [{ id: 'raci-me', documentId: docId, userId: 'u1', letter: 'R', sectionId: null, submittedAt: null, rejectedAt: null, removedAt: null }] : [])
      if (/^\/sections\/[^/]+\/lock$/.test(sub)) {
        return method === 'DELETE' ? json({ released: true })
          : json({ outcome: 'acquired', holder: { userId: 'u1', acquiredAt: new Date().toISOString(), lastHeartbeatAt: new Date().toISOString(), expiresInSeconds: 90 }, staleSeconds: 90 })
      }
      if (sub === '/sources') return json({ documentId: docId, items: sources.map(s => ({ uploadId: s.id, title: s.fileName.replace(/\.\w+$/, ''), fileName: s.fileName, sections: [], contentType: s.fileName.endsWith('.pdf') ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', previewable: true })) })
      const removal = /^\/references\/([^/]+)\/remove$/.exec(sub)
      if (removal) {
        w.__removals.push({ id: removal[1]!, ...JSON.parse(String(init?.body ?? '{}')) })
        refs = refs.filter(r => r.id !== removal[1])
        return json({ id: removal[1], removedAt: new Date().toISOString() })
      }
      if (sub === '/references' && method === 'GET') return json({ projectId, items: refs })
      if (sub === '/references' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        w.__refPosts.push(body)
        if (refStatus) return json({ error: 'forbidden', message: 'Only the document’s authors can link sources.' }, refStatus)
        const row = {
          id: `ref-${w.__refPosts.length}`, documentId: docId, ...body, fileName: sources.find(s => s.id === body.uploadId)?.fileName ?? null,
          contentType: 'application/pdf', previewable: true, page: body.page ?? null, locator: body.locator ?? null,
          createdBy: { id: 'u1', name: 'E2E User' }, createdAt: new Date().toISOString(),
        }
        refs.push(row)
        return json(row, 201)
      }
      if (/^\/sections\/[^/]+$/.test(sub) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}'))
        w.__sectionSaves.push(body)
        sectionHtml = body.contentHtml
        return json({})
      }
      if (sub.includes('presence')) return json({ documentId: docId, sections: [] })
      if (/flags$/.test(sub)) return json({ flags: [], items: [] })
      if (sub === '/ai-draft-status') return json({ state: 'idle', confidenceOverall: null, sections: [], lastPassNumber: 0 })
      return json(sub === '/versions' || sub.endsWith('s') ? [] : {})
    }
  }, { docId: DOC_ID, projectId: PROJECT_ID, sources: SOURCES, oldFile: OLD_FILE, html: opts.section ?? `<p>${SENTENCE}</p>`, references: opts.references === undefined ? REFERENCES : opts.references, canEdit: opts.canEdit ?? true, refStatus: opts.refStatus ?? 0, canViewSources: opts.canViewSources ?? true })
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-section-content]')).toContainText('Median progression-free', { timeout: 60_000 })
}

const button = (page: Page) => page.locator('[data-action="insert-citation"]')

/** Put the cursor at the end of the sentence, the way a writer would. */
async function cursorAfterSentence(page: Page) {
  await page.locator('[data-section-editor] .ProseMirror').getByText(SENTENCE).click()
  await page.keyboard.press('End')
}

/** The cursor after the sentence, and the citation form open. */
async function openForm(page: Page) {
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await cursorAfterSentence(page)
  await button(page).click()
}

const paragraph = (page: Page) => page.locator('[data-section-editor] .ProseMirror p').first()
const posts = (page: Page) => page.evaluate(() => (window as unknown as W).__refPosts) as Promise<Array<Record<string, unknown> & { startOffset: number; endOffset: number }>>
const removals = (page: Page) => page.evaluate(() => (window as unknown as W).__removals)
const lastSave = (page: Page) => page.evaluate(() => (window as unknown as W).__sectionSaves.at(-1)?.contentHtml ?? '')

test('the button is live (no SOON badge) and opens the citation form in the Source References panel', async ({ page }) => {
  await open(page)
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await expect(button(page)).toHaveText('Insert citation')
  // the formatting buttons are live too, before any click in the text (they used to stay grey until then)
  await expect(page.getByTitle(/bold/i)).toBeEnabled()
  await button(page).click()
  await expect(page.locator('[data-panel="source-references"] [data-citation-form]')).toBeVisible()
  await expect(button(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('[data-action="confirm-insert-citation"]')).toBeDisabled()   // no source yet
  const options = page.locator('[data-field="citation-source"] option')
  await expect(options).toHaveCount(SOURCES.length + 1)
  await expect(options.nth(1)).toHaveText('2. Protocol_v2')      // the document's own references first, by number
  await expect(options.filter({ hasText: 'Protocol_v1' })).toHaveCount(0)   // a project file the document doesn't use
})

test('inserting puts the reference number in at the cursor and links that exact text to the source', async ({ page }) => {
  await open(page)
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await page.locator('[data-field="citation-page"]').fill('12')
  await page.locator('[data-field="citation-locator"]').fill('§9.4')
  await expect(page.locator('[data-citation-preview]')).toContainText('[2]')
  await expect(page.locator('[data-citation-place]')).toBeVisible()
  await page.locator('[data-action="confirm-insert-citation"]').click()

  // in the section, after the sentence, with a space before it; the page and section are not in the text
  await expect(paragraph(page)).toHaveText(`${SENTENCE} [2]`)

  // saved as a reference on exactly the citation text
  await expect.poll(() => posts(page).then(p => p.length)).toBe(1)
  const [post] = await posts(page)
  expect(post).toMatchObject({ sectionId: 's11_4', spanText: '[2]', uploadId: 'up-protocol', citeNumber: 2, page: 12, locator: '§9.4' })
  expect(post!.endOffset - post!.startOffset).toBe(3)

  // back to the list, which shows it
  await expect(page.locator('[data-citation-form]')).toHaveCount(0)
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await expect(page.locator('[data-reference]')).toContainText('Protocol_v2.pdf')
  await expect(page.locator('[data-reference]')).toContainText('§9.4')

  // and the section is saved with the citation in it
  await expect.poll(() => lastSave(page), { timeout: 15_000 }).toContain('[2]')

  // the citation is drawn as a link, like the other citations
  if (await page.evaluate(() => typeof CSS !== 'undefined' && 'highlights' in CSS)) {
    await expect.poll(() => page.evaluate(() => (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has('citation-ref'))).toBe(true)
    expect(await page.evaluate(() => (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has('source-ref'))).toBe(false)
  }
})

test('a file that is not in References gets the next number, and the form says it will be added', async ({ page }) => {
  await open(page)
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-sap')
  await expect(page.locator('[data-citation-preview]')).toContainText('It will be added there as number 3')
  await page.locator('[data-action="confirm-insert-citation"]').click()
  await expect(paragraph(page)).toHaveText(`${SENTENCE} [3]`)
  await expect.poll(async () => (await posts(page))[0]?.citeNumber).toBe(3)
})

test('a document without a numbered References list gets the source’s name', async ({ page }) => {
  await open(page, { references: null })
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await page.locator('[data-action="confirm-insert-citation"]').click()
  await expect(paragraph(page)).toHaveText(`${SENTENCE} (Protocol_v2)`)
  await expect.poll(async () => (await posts(page)).length).toBe(1)
  expect((await posts(page))[0]).not.toHaveProperty('citeNumber')
})

test('nothing can be inserted until the author has clicked in the text', async ({ page }) => {
  await open(page)
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await button(page).click()
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await expect(page.locator('[data-citation-blocked="no_cursor"]')).toBeVisible()
  await expect(page.locator('[data-action="confirm-insert-citation"]')).toBeDisabled()
  await cursorAfterSentence(page)
  await expect(page.locator('[data-citation-blocked]')).toHaveCount(0)
  await expect(page.locator('[data-action="confirm-insert-citation"]')).toBeEnabled()
})

test('a cursor inside a word puts the citation after the word', async ({ page }) => {
  await open(page)
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await cursorAfterSentence(page)
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowLeft')     // "treatment a|rm."
  await page.locator('[data-action="confirm-insert-citation"]').click()
  await expect(paragraph(page)).toHaveText(SENTENCE.replace('arm.', 'arm [2].'))
})

test('the page number: off for a Word file, whole numbers only for a PDF', async ({ page }) => {
  await open(page)
  await openForm(page)
  const pageField = page.locator('[data-field="citation-page"]')
  const confirm = page.locator('[data-action="confirm-insert-citation"]')
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await pageField.fill('2.5')
  await expect(confirm).toBeDisabled()
  await expect(page.locator('[data-page-invalid]')).toBeVisible()
  await page.locator('[data-field="citation-source"]').selectOption('up-brief')
  await expect(pageField).toBeDisabled()
  await expect(pageField).toHaveValue('')
  await expect(page.locator('[data-no-pages]')).toBeVisible()
  await confirm.click()
  await expect.poll(async () => (await posts(page)).length).toBe(1)
  expect((await posts(page))[0]).not.toHaveProperty('page')
  // its long name stays inside the panel
  const list = page.locator('[data-reference]')
  await expect(list).toHaveCount(1)
  expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('Remove takes the citation out of the text too, unless the author keeps it', async ({ page }) => {
  await open(page, { section: '<p>Median progression-free survival improved [2]. It was 11.2 months.</p>' })
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  const insertAtEnd = async () => {
    await page.locator('[data-section-editor] .ProseMirror p').click()
    await page.keyboard.press('Control+End')
    await button(page).click()
    await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
    await page.locator('[data-action="confirm-insert-citation"]').click()
    await expect(paragraph(page)).toHaveText('Median progression-free survival improved [2]. It was 11.2 months. [2]')
  }
  await insertAtEnd()
  await page.locator('[data-action="remove-reference"]').click()
  await expect(page.locator('[data-field="remove-citation-text"]')).toBeChecked()
  await page.locator('[data-action="confirm-remove-reference"]').click()
  await expect(paragraph(page)).toHaveText('Median progression-free survival improved [2]. It was 11.2 months.')   // the drafted [2] stays
  await expect(page.locator('[data-reference]')).toHaveCount(0)

  await insertAtEnd()
  await page.locator('[data-action="remove-reference"]').click()
  await page.locator('[data-field="remove-citation-text"]').uncheck()
  await page.locator('[data-action="confirm-remove-reference"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(0)
  await expect(paragraph(page)).toHaveText('Median progression-free survival improved [2]. It was 11.2 months. [2]')
})

test('undoing an inserted citation removes its reference too; undoing something else does not', async ({ page }) => {
  await open(page)
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await page.locator('[data-action="confirm-insert-citation"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await page.waitForTimeout(700)            // typing within half a second is undone together with the insert
  await page.locator('[data-section-editor] .ProseMirror p').click()
  await page.keyboard.press('Control+Home')
  await page.keyboard.type('Overall: ')
  await page.keyboard.press('Control+z')
  await expect(paragraph(page)).toHaveText(`${SENTENCE} [2]`)
  expect(await removals(page)).toHaveLength(0)
  await page.keyboard.press('Control+z')
  await expect(paragraph(page)).toHaveText(SENTENCE)
  await expect.poll(async () => (await removals(page)).map(r => r.id)).toEqual(['ref-1'])
  await expect(page.locator('[data-reference]')).toHaveCount(0)
})

test('if the reference cannot be saved, the citation comes out of the section and the reason shows', async ({ page }) => {
  await open(page, { refStatus: 403 })
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await cursorAfterSentence(page)
  await button(page).click()
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await page.locator('[data-action="confirm-insert-citation"]').click()

  await expect(page.locator('[data-citation-error]')).toContainText('Only the document’s authors can link sources.')
  await expect(page.locator('[data-section-editor]')).not.toContainText('[2]')
  await expect(page.locator('[data-section-editor]')).toContainText(SENTENCE)
  await expect(page.locator('[data-citation-form]')).toBeVisible()      // the author can try again or cancel
})

test('Cancel leaves the section untouched and shows the normal references panel', async ({ page }) => {
  await open(page)
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await button(page).click()
  await page.locator('[data-action="cancel-insert-citation"]').click()
  await expect(page.locator('[data-citation-form]')).toHaveCount(0)
  await expect(page.locator('[data-reference-form]')).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as W).__refPosts.length)).toBe(0)
})

test('picking "Source References" from the Reference menu shows the normal panel, not the citation form', async ({ page }) => {
  await open(page)
  await expect(button(page)).toBeEnabled({ timeout: 30_000 })
  await button(page).click()
  await expect(page.locator('[data-citation-form]')).toBeVisible()
  await page.locator('[data-reference-toggle]').click()
  await page.locator('[data-reference-option="traceability"]').click()
  await expect(page.locator('[data-citation-form]')).toHaveCount(0)
  await expect(page.locator('[data-reference-form]')).toBeVisible()
})

test('someone who may not edit the document gets a disabled button', async ({ page }) => {
  await open(page, { canEdit: false })
  await expect(button(page)).toBeDisabled()
  await expect(button(page)).toHaveAttribute('title', 'Open the section for editing to insert a citation')
})

test('someone who may not view the project’s sources does not get the button', async ({ page }) => {
  await open(page, { canViewSources: false })
  await expect(page.locator('[data-reference-toggle]')).toBeVisible({ timeout: 30_000 })
  await expect(button(page)).toHaveCount(0)
})

// ── Every citation in the text is a link that opens its source, whichever way it was written ──

const citationLinks = (page: Page) => page.evaluate(() =>
  [...((CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('citation-link') ?? [])].map(r => r.toString()))
async function clickText(page: Page, needle: string) {
  const at = await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('[data-section-editor] .ProseMirror')!, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const i = (n.nodeValue ?? '').indexOf(needle)
      if (i < 0) continue
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + needle.length)
      const b = r.getClientRects()[0]!
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    }
    return null
  }, needle)
  expect(at).not.toBeNull()
  await page.mouse.click(at!.x, at!.y)
}
const opened = (page: Page) => page.locator('[data-panel="sources-viewer"]')

test('older file-name citations and "(Title)" citations are links that open their file; other bracketed text is not', async ({ page }) => {
  await open(page, { section: '<p>Median progression-free survival [Protocol_v2.pdf, p. 3] rose (SAP_final) in (Smith 2021) [TBD: dose].</p>' })
  await expect.poll(() => citationLinks(page)).toEqual(['[Protocol_v2.pdf, p. 3]', '(SAP_final)'])
  await clickText(page, 'Protocol_v2.pdf')
  await expect(opened(page)).toContainText('Protocol_v2')
  await expect(opened(page).locator('[data-viewer-page]')).toHaveValue('3')
  await clickText(page, 'SAP_final')                       // from one open source to another
  await expect(opened(page)).toContainText('SAP_final')
})

test('clicking an inserted citation opens its source at the saved page, not the references list', async ({ page }) => {
  await open(page)
  await openForm(page)
  await page.locator('[data-field="citation-source"]').selectOption('up-protocol')
  await page.locator('[data-field="citation-page"]').fill('12')
  await page.locator('[data-action="confirm-insert-citation"]').click()
  await expect(page.locator('[data-reference]')).toHaveCount(1)
  await clickText(page, '[2]')
  await expect(opened(page)).toContainText('Protocol_v2')
  await expect(opened(page).locator('[data-viewer-page]')).toHaveValue('12')
})
