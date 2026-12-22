// QA regression — in Reviewer View, citations ("[2]") and cross-references ("see Section 2") are links, as in the
// editor: a citation opens its source in the Sources panel, a cross-reference opens that section.
//
//   E2E_BASE_URL=http://localhost:5173 npx playwright test playwright/smoke/71-reviewer-view-links.spec.ts
//
// Everything the page asks the API is answered inside the page; nothing is written.

import { test, expect, type Page } from '@playwright/test'

const PROJECT_ID = 'PROJ-E2E-RVL'
const DOC_ID = 'DOC-E2E-RVL'
test.setTimeout(120_000)

async function open(page: Page, opts: { canViewSources?: boolean } = {}) {
  await page.addInitScript(({ docId, projectId, canViewSources }) => {
    const json = (body: unknown, status = 200) =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }))
    const me = { id: 'u1', email: 'me@example.com', name: 'E2E Reviewer', role: 'contributor', modules: ['A'], status: 'active', lastActiveAt: null, tenantId: null }
    const sources = [
      { uploadId: 'up-brief', title: 'Study Brief', fileName: 'brief.pdf' },
      { uploadId: 'up-plan', title: 'Operations Plan', fileName: 'plan.pdf' },
    ]
    const real = window.fetch.bind(window)
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      if (/\/auth\/me(\?.*)?$/.test(url)) return json(me)
      if (url.includes(`/projects/${projectId}/source-documents/access`)) return json({ canView: canViewSources, canUpload: false })
      if (/source-documents\/[^/]+\/preview/.test(url)) return new Response('%PDF-1.4', { headers: { 'Content-Type': 'application/pdf' } })
      if (url.includes(`/projects/${projectId}/source-documents`)) return json({ items: [], total: 0, page: 1, pageSize: 100 })
      if (new RegExp(`/projects/${projectId}(\\?.*)?$`).test(url)) return json({ id: projectId, name: 'E2E project', status: 'ongoing' })
      const m = new RegExp(`/documents/${docId}(/[^?]*)?(\\?.*)?$`).exec(url)
      if (/\/crm\b|meetings/.test(url)) return json([])
      if (!m) {
        const res = await real(input, init)
        return res.status === 401 ? json({ error: 'e2e_no_session' }, 503) : res
      }
      const sub = m[1] ?? ''
      if (sub === '' && method === 'GET') {
        return json({
          id: docId, projectId, type: 'protocol', title: 'E2E Reviewer Links', stage: 'study-start-up', status: 'in-review',
          version: 'v0.2', therapeuticArea: 'x', assigneeId: 'u2', updatedAt: '2026-12-20T09:00:00Z',
          sections: [
            { id: 's1', number: '1', title: 'Design', status: 'complete', contentHtml: '<p>Each subject is dosed twice. [2] Details are in Section 2.</p>' },
            { id: 's2', number: '2', title: 'Study Intervention', status: 'complete', contentHtml: '<p>The product is applied once. [1]</p>' },
            { id: 's3', number: '3', title: 'References', status: 'complete', contentHtml: '<ol><li><p>Study Brief</p></li><li><p>Operations Plan</p></li></ol>' },
          ],
        })
      }
      if (sub === '/sources') return json({ documentId: docId, items: sources.map(s => ({ ...s, category: 'protocol', origin: null, version: null, contentType: 'application/pdf', previewable: true, linkedAt: '2026-12-01T00:00:00Z', citable: true, sections: [] })) })
      if (sub === '/raci' && method === 'GET') return json([{ id: 'raci-c', documentId: docId, userId: 'u1', userName: 'E2E Reviewer', letter: 'C', sectionId: null, submittedAt: null, reviewedAt: null, rejectedAt: null, removedAt: null }])
      if (sub === '/raci/can-edit') return json({ canEdit: false })
      if (sub.includes('presence')) return json({ documentId: docId, sections: [] })
      if (/flags$/.test(sub)) return json({ flags: [], items: [] })
      if (sub === '/reference-links') return json({ items: [] })
      return json(sub === '' || sub.endsWith('s') || sub.endsWith('chains') ? [] : {})
    }
  }, { docId: DOC_ID, projectId: PROJECT_ID, canViewSources: opts.canViewSources ?? true })
  await page.goto(`/projects/${PROJECT_ID}/clinical-writing/documents/${DOC_ID}/review`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-section-text]')).toContainText('Each subject is dosed twice', { timeout: 60_000 })
}

const highlighted = (page: Page, name: string) => page.evaluate((name) =>
  [...((CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get(name) ?? [])].map(r => r.toString()), name)

/** Click the middle of the first occurrence of `needle` in the section text. */
async function clickText(page: Page, needle: string) {
  const at = await page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.querySelector('[data-section-text]')!, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const i = n.data.indexOf(needle)
      if (i < 0) continue
      const r = document.createRange()
      r.setStart(n, i); r.setEnd(n, i + needle.length)
      const box = r.getBoundingClientRect()
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    }
    return null
  }, needle)
  expect(at).not.toBeNull()
  await page.mouse.click(at!.x, at!.y)
}

test('citations and cross-references are links in Reviewer View', async ({ page }) => {
  await open(page)
  await expect.poll(() => highlighted(page, 'citation-link')).toEqual(['[2]'])
  await expect.poll(() => highlighted(page, 'section-link')).toEqual(['Section 2'])
})

test('a citation opens its source in the Sources panel', async ({ page }) => {
  await open(page)
  await expect.poll(() => highlighted(page, 'citation-link')).toEqual(['[2]'])
  await clickText(page, '[2]')
  await expect(page.locator('[data-panel="sources-viewer"]')).toContainText('plan.pdf')
})

test('a cross-reference opens that section', async ({ page }) => {
  await open(page)
  await expect.poll(() => highlighted(page, 'section-link')).toEqual(['Section 2'])
  await clickText(page, 'Section 2')
  await expect(page.locator('[data-section-text]')).toContainText('The product is applied once.')
  await expect.poll(() => highlighted(page, 'citation-link')).toEqual(['[1]'])
})

test('someone who may not see the sources still gets cross-references, but no citation links', async ({ page }) => {
  await open(page, { canViewSources: false })
  await expect.poll(() => highlighted(page, 'section-link')).toEqual(['Section 2'])
  expect(await highlighted(page, 'citation-link')).toEqual([])
})
