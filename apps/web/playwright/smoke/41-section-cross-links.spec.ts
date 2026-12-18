// QA regression — cross-references between sections are links (2026-12-18). In the editor, "see Section 1.2" opens
// Section 1.2 on a single click, like a citation number, and "Table 1" opens the section the table is in. A reference to
// another document ("Section 5 of the IB") or to the section you are in stays plain. Which references count:
// sectionLinks.ts (tested in the API's section-links.test.ts); the Final Document PDF links them too.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/41-section-cross-links.spec.ts
//
// The document and its sections are answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

test.setTimeout(120_000)

const PROJECT = 'PROJ-E2E-XREF'
const DOC = 'DOC-E2E-XREF'
const SECTIONS = [
  { id: 's1', number: '1', title: 'Protocol Summary', status: 'complete',
    contentHtml: '<p>See Section 1.2 for the schema, and the visits in table 1. Section 5 of the IB is another document; Section 1 is this one.</p>' },
  { id: 's2', number: '1.1', title: 'Synopsis', status: 'complete',
    contentHtml: '<p><strong>Table 1: Visits</strong></p><table><tbody><tr><td>Visit</td><td>Day</td></tr><tr><td>1</td><td>1</td></tr></tbody></table>' },
  { id: 's3', number: '1.2', title: 'Schema', status: 'complete', contentHtml: '<p>Back to Section 1.</p>' },
]

async function setup(page: Page, access = { canView: true, canUpload: false }, role = 'contributor', sources: object[] = [], docFailures = 0) {
  await page.addInitScript(({ project, doc, access, role, sources, docFailures, sections }) => {
    let failuresLeft = docFailures
    const me = { id: 'u-e2e', email: 'e2e@example.com', name: 'E2E User', role, modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const document = {
      id: doc, projectId: project, type: 'protocol', title: 'Protocol', status: 'in-authoring', stage: 'study-start-up',
      version: 'v0.1', therapeuticArea: 'Oncology', assigneeId: 'u-other', updatedAt: '2026-11-04T09:00:00Z',
      sections: sections,
    }
    const calls: string[] = []
    ;(window as unknown as { __sourceCalls: string[] }).__sourceCalls = calls
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } })
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url) && method === 'GET') return json(me)
      if (url.includes(`/projects/${project}/source-documents/access`)) return json(access)
      if (url.includes(`/projects/${project}/source-documents`) || url.includes(`/documents/${doc}/sources`) || url.includes(`/documents/${doc}/references`)) {
        calls.push(url)
        if (url.includes('/references')) return json({ projectId: project, items: [] })
        if (url.includes('/sources')) return json({ documentId: doc, items: sources })
        if (url.includes('/preview')) return new Response('<p>Source text</p>', { headers: { 'Content-Type': 'text/html' } })
        return json({ items: sources, total: sources.length, page: 1, pageSize: 10, summary: { files: 2, saved: 2, rejected: 0 } })
      }
      if (new RegExp(`/projects/${project}/documents(\\?.*)?$`).test(url) && method === 'GET') {
        if (failuresLeft > 0) { failuresLeft--; return json({ error: 'internal' }, 500) }
        return json([document])
      }
      if (new RegExp(`/projects/${project}(\\?.*)?$`).test(url) && method === 'GET') {
        return json({ id: project, name: 'E2E project', shortTitle: 'E2E', client: 'x', therapeuticArea: 'Oncology', phase: '1', status: 'ongoing', activeModules: ['A'], team: [] })
      }
      if (new RegExp(`/documents/${doc}/ai-draft-status`).test(url)) return json({ state: null, sections: [] })
      if (new RegExp(`/documents/${doc}/raci/can-edit`).test(url)) return json({ canEdit: false })
      if (new RegExp(`/documents/${doc}/raci(\\?.*)?$`).test(url)) return json([])
      if (new RegExp(`/documents/${doc}(\\?.*)?$`).test(url) && method === 'GET') return json(document)
      const res = await real(input, init)
      return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
    }
  }, { project: PROJECT, doc: DOC, access, role, sources, docFailures, sections: SECTIONS })
}


const openEditor = async (page: Page) => {
  await page.goto(`/projects/${PROJECT}/clinical-writing/documents/${DOC}`)
  await expect(page.locator('[data-screen="document-editor"]')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-section-editor]')).toContainText('See Section 1.2')
}
const heading = (page: Page) => page.locator('[data-section-content] h2').first()
/** The underlined cross-references, as text. */
const linked = (page: Page) => page.waitForFunction(() => {
  const h = (CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('section-link')
  return h ? [...h].map(r => r.toString()) : null
}).then(h => h.jsonValue())
/** Clicks the middle of the first occurrence of `text` in the open section. */
async function clickText(page: Page, text: string) {
  const box = await page.evaluate((needle) => {
    const root = document.querySelector('[data-section-editor]')!
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const at = (n.nodeValue ?? '').indexOf(needle)
      if (at < 0) continue
      const r = document.createRange(); r.setStart(n, at); r.setEnd(n, at + needle.length)
      const b = r.getBoundingClientRect()
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    }
    return null
  }, text)
  expect(box).not.toBeNull()
  await page.mouse.click(box!.x, box!.y)
}

test('"Section 1.2" and "table 1" are underlined; another document and this section are not', async ({ page }) => {
  await setup(page)
  await openEditor(page)
  await expect(heading(page)).toContainText('1 Protocol Summary')
  expect(await linked(page)).toEqual(['Section 1.2', 'table 1'])
})

test('one click on "Section 1.2" opens Section 1.2, and its "Section 1" leads back', async ({ page }) => {
  await setup(page)
  await openEditor(page)
  await linked(page)
  await clickText(page, 'Section 1.2')
  await expect(heading(page)).toContainText('1.2 Schema')
  await expect(page.locator('[data-section-editor]')).toContainText('Back to Section 1.')
  expect(await linked(page)).toEqual(['Section 1'])
  await clickText(page, 'Section 1')
  await expect(heading(page)).toContainText('1 Protocol Summary')
})

test('"table 1" opens the section the table is in', async ({ page }) => {
  await setup(page)
  await openEditor(page)
  await linked(page)
  await clickText(page, 'table 1')
  await expect(heading(page)).toContainText('1.1 Synopsis')
})

test('clicking plain text, or a reference to another document, stays in the section', async ({ page }) => {
  await setup(page)
  await openEditor(page)
  await linked(page)
  await clickText(page, 'Section 5 of the IB')
  await clickText(page, 'another document')
  await expect(heading(page)).toContainText('1 Protocol Summary')
})
