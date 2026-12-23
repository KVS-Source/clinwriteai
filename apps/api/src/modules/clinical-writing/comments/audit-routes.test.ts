// Document audit trail: GET /documents/:id/audit pages newest-first with the
// true total, the CSV export covers the whole trail (not the oldest 500), and
// the QA-review lookup returns the LATEST review.

import Fastify from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import type { AuthenticatedUser } from '../../../auth/rbac.js'
import { InMemoryAuditRepository } from '../../../audit/repository.js'
import { commentsRoutes } from './routes.js'

const DOC = 'DOC-1'

interface AppOpts {
  events: number
  reviewsAt?: number[]
  /** The caller's platform role. Default: a reviewer (a contributor holding a letter on the document). */
  role?: string
  /** Whether the caller holds a RACI letter on the document. Default: yes. */
  hasLetter?: boolean
  /** Whether the caller is a member of the document's project (what lets a PM see it). */
  projectMember?: boolean
  /** The action of the filler events. Default: a status change. */
  fillerAction?: string
}

async function buildApp(opts: AppOpts) {
  const audit = new InMemoryAuditRepository('test-audit-secret-32-bytes-long-for-vitest')
  for (let i = 1; i <= opts.events; i++) {
    await audit.append({
      timestamp: new Date(Date.UTC(2026, 9, 1, 0, 0, i)).toISOString(),
      actorId: 'user-a',
      action: opts.reviewsAt?.includes(i) ? 'qa_review_logged' : (opts.fillerAction ?? 'document_status_changed'),
      entityType: 'document',
      entityId: DOC,
      details: { seq: i },
      ipAddress: null,
    })
  }
  // Noise on other entities must never show up.
  await audit.append({ timestamp: new Date().toISOString(), actorId: 'user-a', action: 'x', entityType: 'document', entityId: 'DOC-2', details: {}, ipAddress: null })

  const app = Fastify()
  app.decorate('prisma', {
    project: { findUnique: async () => ({ status: 'ongoing' }) },

    document: {

      count: async () => 1,
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, title: 'ICF', projectId: 'PROJ-1', assigneeId: null, createdAt: new Date('2026-09-01T00:00:00Z') })),
      findMany: vi.fn(async () => []),   // "documents I work on" lookup of the project-visibility rule
    },
    documentRaci: { findFirst: vi.fn(async () => (opts.hasLetter === false ? null : { id: 'raci-1' })) },
    projectMember: { findMany: vi.fn(async () => (opts.projectMember ? [{ projectId: 'PROJ-1' }] : [])) },
    raciAssignment: { findMany: async () => [] },
    projectTeamMember: { findMany: vi.fn(async () => []) },
    crmAttendee: { findMany: async () => [] },
    user: { findMany: vi.fn(async () => [{ id: 'user-a', name: 'Alex' }]), findUnique: vi.fn(async () => null) },
  } as never)
  app.decorate('audit', audit as never)
  app.decorateRequest('user', null)
  app.addHook('onRequest', async (request) => {
    const user: AuthenticatedUser = { id: 'user-rev', email: 'r@clinwrite.ai', role: (opts.role ?? 'reviewer') as AuthenticatedUser['role'], modules: ['A'], tenantId: null }
    ;(request as unknown as { user: AuthenticatedUser }).user = user
  })
  await app.register(commentsRoutes, { prefix: '/documents' })
  await app.ready()
  return app
}

const seqOf = (entries: Array<{ details?: Record<string, unknown> }>) => entries.map(e => e.details?.seq)

describe('GET /documents/:id/audit', () => {
  it('returns newest first with the true total', async () => {
    const app = await buildApp({ events: 250 })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=100&offset=0` })).json()
    expect(body.total).toBe(250)
    expect(body.entries).toHaveLength(100)
    expect(seqOf(body.entries).slice(0, 3)).toEqual([250, 249, 248])
    expect(body.limit).toBe(100)
    expect(body.offset).toBe(0)
  })

  it('shows a CRM resolution as a resolved comment', async () => {
    const app = await buildApp({ events: 0 })
    await (app as unknown as { audit: InMemoryAuditRepository }).audit.append({
      timestamp: new Date().toISOString(), actorId: 'user-a', action: 'crm_resolution_logged',
      entityType: 'document', entityId: DOC, details: { commentId: 'CMT-001' }, ipAddress: null,
    })
    const [entry] = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit` })).json().entries
    expect(entry.action).toBe('crm_resolution_logged')
    expect(entry.eventType).toBe('comment-resolved')
  })

  it('pages through the whole trail with no gaps or repeats', async () => {
    const app = await buildApp({ events: 250 })
    const seen: unknown[] = []
    for (let offset = 0; offset < 250; offset += 100) {
      const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=100&offset=${offset}` })).json()
      seen.push(...seqOf(body.entries))
    }
    expect(seen).toHaveLength(250)
    expect(new Set(seen).size).toBe(250)
    expect(seen[249]).toBe(1)
  })

  it('last page is short and past-the-end is empty', async () => {
    const app = await buildApp({ events: 250 })
    const last = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=100&offset=200` })).json()
    expect(last.entries).toHaveLength(50)
    const past = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=100&offset=500` })).json()
    expect(past.entries).toEqual([])
    expect(past.total).toBe(250)
  })

  it('with no parameters keeps the old default size (500) and reports the true total beyond it', async () => {
    const app = await buildApp({ events: 620 })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit` })).json()
    expect(body.entries).toHaveLength(500)
    expect(body.total).toBe(620)
    expect(seqOf(body.entries)[0]).toBe(620)   // newest, not the oldest 500
  })

  it('rejects an out-of-range limit or a negative offset', async () => {
    const app = await buildApp({ events: 5 })
    for (const q of ['limit=0', 'limit=501', 'offset=-1', 'limit=abc']) {
      expect((await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?${q}` })).statusCode).toBe(400)
    }
  })

  it('carries the resolved actor name and the entry hashes', async () => {
    const app = await buildApp({ events: 3 })
    const e = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit` })).json().entries[0]
    expect(e.actor).toBe('Alex')
    expect(e.rowHash).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('GET /documents/:id/audit — date range', () => {
  // event N happened at 2026-10-01 00:00:N UTC
  const at = (sec: number) => encodeURIComponent(new Date(Date.UTC(2026, 9, 1, 0, 0, sec)).toISOString())

  it('returns only entries inside from..to, newest first, with a total for that range', async () => {
    const app = await buildApp({ events: 60 })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?from=${at(10)}&to=${at(19)}` })).json()
    expect(body.total).toBe(10)
    expect(seqOf(body.entries)).toEqual([19, 18, 17, 16, 15, 14, 13, 12, 11, 10])   // both ends inclusive
  })

  it('pages within the range', async () => {
    const app = await buildApp({ events: 60 })
    const base = `/documents/${DOC}/audit?from=${at(10)}&to=${at(39)}&limit=10`
    const p1 = (await app.inject({ method: 'GET', url: `${base}&offset=0` })).json()
    const p3 = (await app.inject({ method: 'GET', url: `${base}&offset=20` })).json()
    expect(p1.total).toBe(30)
    expect(seqOf(p1.entries)[0]).toBe(39)
    expect(seqOf(p3.entries)).toEqual([19, 18, 17, 16, 15, 14, 13, 12, 11, 10])
  })

  it('accepts a range with only one end', async () => {
    const app = await buildApp({ events: 60 })
    expect((await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?from=${at(51)}` })).json().total).toBe(10)
    expect((await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?to=${at(5)}` })).json().total).toBe(5)
  })

  it('returns an empty list, not an error, when nothing falls in the range', async () => {
    const app = await buildApp({ events: 20 })
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?from=2030-01-01T00:00:00.000Z` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ entries: [], total: 0 })
  })

  it('accepts a timezone offset in the instant', async () => {
    const app = await buildApp({ events: 20 })
    // 05:30 in +05:30 is 00:00 UTC, i.e. before event 1 at 00:00:01 UTC
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?from=${encodeURIComponent('2026-10-01T05:30:00+05:30')}` })
    expect(res.json().total).toBe(20)
  })

  it('rejects a bad date and a range whose from is after its to', async () => {
    const app = await buildApp({ events: 5 })
    for (const q of ['from=yesterday', 'to=2026-13-45', `from=${at(30)}&to=${at(10)}`]) {
      expect((await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?${q}` })).statusCode).toBe(400)
    }
  })

  it('does not narrow the export (a compliance export always covers the whole trail)', async () => {
    const app = await buildApp({ events: 30, role: 'auditor' })
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/audit/export?from=${at(10)}&to=${at(12)}` })
    expect(res.body.trim().split('\r\n')).toHaveLength(1 + 30)
  })
})

describe('GET /documents/:id/audit — section scope', () => {
  // 1,200 document-level entries (opens, presence) with a few §2 entries spread through them.
  async function withSectionEntries() {
    const app = await buildApp({ events: 1_200, fillerAction: 'document_note_logged' })
    const audit = (app as unknown as { audit: InMemoryAuditRepository }).audit
    const add = (action: string, details: Record<string, unknown>) => audit.append({
      timestamp: new Date().toISOString(), actorId: 'user-a', action, entityType: 'document', entityId: DOC, details, ipAddress: null,
    })
    await add('section_edited', { sectionId: 'sec-2', before: 'a', after: 'b' })
    await add('comment_added', { sectionRef: '§2' })
    await add('section_edited', { sectionId: 'sec-3', before: 'a', after: 'b' })
    await add('ai_draft_accepted', { sectionId: 'sec-2', aiModel: 'm' })
    return app
  }

  it("counts and returns only the section's own entries, not the document-level ones", async () => {
    const app = await withSectionEntries()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=100&offset=0&sectionId=sec-2&sectionNumber=2` })).json()
    expect(body.total).toBe(3)
    expect(body.entries.map((e: { action: string }) => e.action)).toEqual(['ai_draft_accepted', 'comment_added', 'section_edited'])
  })

  it('pages within the section', async () => {
    const app = await withSectionEntries()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?limit=2&offset=2&sectionId=sec-2&sectionNumber=2` })).json()
    expect(body.total).toBe(3)
    expect(body.entries.map((e: { action: string }) => e.action)).toEqual(['section_edited'])
  })

  it('returns an empty list with a zero total for a section with no entries', async () => {
    const app = await withSectionEntries()
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit?sectionId=toc&sectionNumber=TOC` })).json()
    expect(body).toMatchObject({ entries: [], total: 0 })
  })
})

describe('GET /documents/:id/audit — RACI, status and other document activity', () => {
  async function withActivity() {
    const app = await buildApp({ events: 0 })
    const audit = (app as unknown as { audit: InMemoryAuditRepository }).audit
    const add = (action: string, entityType: string, entityId: string, details: Record<string, unknown>, actorId = 'user-a') => audit.append({
      timestamp: new Date().toISOString(), actorId, action, entityType, entityId, details, ipAddress: null,
    })
    await add('document_raci.completed', 'document_raci', 'raci-1', { documentId: DOC, letter: 'C', sectionId: null })
    await add('document_raci.completed', 'document_raci', 'raci-2', { documentId: DOC, letter: 'Q', sectionId: 'sec-2' })
    await add('document_raci.rejection_recorded', 'document_raci', 'raci-3', { documentId: DOC, letter: 'A', sectionId: null, note: 'needs work' })
    await add('document_raci.completed', 'document_raci', 'raci-9', { documentId: 'DOC-2', letter: 'C', sectionId: null })   // another document
    await add('document_raci.rejected', 'document_raci', 'raci-3', { documentId: DOC, letter: 'A', sectionId: null, note: 'needs work', returnedByUserId: 'user-a' })
    await add('signature_chain_cancelled', 'document', DOC, { chainId: 'c1', cancelReason: 'Returned to authoring: needs work', returnedByUserId: 'user-a' })
    await add('document_status_changed', 'document', DOC, { from: 'pending_signature', to: 'in_authoring' })
    await add('crm_meeting_scheduled', 'document', DOC, { meetingId: 'm1' })
    await add('section_lock_acquired', 'document', DOC, { sectionId: 'sec-2' })
    await add('final_document_exported', 'document', DOC, { mode: 'signed' })
    await add('document_template_applied', 'document', DOC, {})
    await add('source_document_viewed', 'document', DOC, {})
    await add('section_edited', 'document', DOC, { sectionId: 'sec-3', before: 'a', after: 'b' })
    return app
  }
  const get = async (app: Awaited<ReturnType<typeof withActivity>>, query = '') =>
    (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit${query}` })).json() as { total: number; entries: Array<{ action: string; eventType: string | null; detail: string }> }

  it("lists the document's RACI entries with readable text, and no other document's", async () => {
    const body = await get(await withActivity())
    const raci = body.entries.filter(e => e.action.startsWith('document_raci.'))
    expect(raci).toHaveLength(4)
    expect(raci.every(e => e.eventType === 'review-decision')).toBe(true)
    const details = raci.map(e => e.detail)
    expect(details).toContain('Reviewer marked their review done')
    expect(details).toContain('QC released the document')
    expect(details).toContain('Approver returned the document (held until the others have finished): needs work')
    expect(details).toContain('Document returned to authoring by Alex (Approver): needs work')
  })

  it('says who returned the document on the cancelled signing and the status change', async () => {
    const body = await get(await withActivity())
    expect(body.entries.find(e => e.action === 'signature_chain_cancelled')!.detail).toBe('Returned by Alex · Reason: Returned to authoring: needs work')
  })

  it('has a chip for each kind of activity', async () => {
    const app = await withActivity()
    expect((await get(app, '?filter=review')).entries.map(e => e.action).every(a => a.startsWith('document_raci.'))).toBe(true)
    expect((await get(app, '?filter=review')).total).toBe(4)
    expect((await get(app, '?filter=status')).entries.map(e => e.action)).toEqual(['document_status_changed'])
    expect((await get(app, '?filter=crm')).entries.map(e => e.action)).toEqual(['crm_meeting_scheduled'])
    expect((await get(app, '?filter=locks')).entries.map(e => e.action)).toEqual(['section_lock_acquired'])
    expect((await get(app, '?filter=export')).entries.map(e => e.action)).toEqual(['final_document_exported'])
    expect((await get(app, '?filter=setup')).entries.map(e => e.action)).toEqual(['document_template_applied'])
  })

  it('keeps opening a source document out of "All", and in the Access chip', async () => {
    const app = await withActivity()
    expect((await get(app)).entries.map(e => e.action)).not.toContain('source_document_viewed')
    expect((await get(app, '?filter=access')).entries.map(e => e.action)).toEqual(['source_document_viewed'])
  })

  it('section view: whole-document entries show, and other sections\' entries do not', async () => {
    const body = await get(await withActivity(), '?sectionId=sec-2&sectionNumber=2')
    const actions = body.entries.map(e => e.action)
    // Whole document (no section recorded): returns, the cancelled signing, the status change, CRM, export, setup.
    expect(actions).toEqual(expect.arrayContaining([
      'document_raci.completed', 'document_raci.rejection_recorded', 'document_raci.rejected', 'signature_chain_cancelled',
      'document_status_changed', 'crm_meeting_scheduled', 'final_document_exported', 'document_template_applied',
    ]))
    // This section's own entries show; another section's do not.
    expect(actions).toContain('section_lock_acquired')
    expect(actions).not.toContain('section_edited')
    // The QC release of THIS section shows, the Reviewer's whole-document one shows too: two document_raci.completed.
    expect(actions.filter(a => a === 'document_raci.completed')).toHaveLength(2)
    expect(body.total).toBe(body.entries.length)
  })

  it('section view of a section a RACI entry does not name leaves that entry out', async () => {
    const body = await get(await withActivity(), '?sectionId=sec-3&sectionNumber=3')
    expect(body.entries.filter(e => e.action === 'document_raci.completed')).toHaveLength(1)   // only the whole-document Reviewer one
  })

  it('the CSV export includes the RACI entries', async () => {
    const app = await buildApp({ events: 0, role: 'auditor' })
    await (app as unknown as { audit: InMemoryAuditRepository }).audit.append({
      timestamp: new Date().toISOString(), actorId: 'user-a', action: 'document_raci.completed', entityType: 'document_raci',
      entityId: 'raci-1', details: { documentId: DOC, letter: 'C', sectionId: null }, ipAddress: null,
    })
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/audit/export` })
    expect(res.body).toContain('document_raci.completed')
  })
})

describe('GET /documents/:id/audit — "AI suggestion requested" entries', () => {
  async function withAiEntry(details: Record<string, unknown>) {
    const audit = new InMemoryAuditRepository('test-audit-secret-32-bytes-long-for-vitest')
    await audit.append({
      timestamp: new Date().toISOString(), actorId: 'user-a', action: 'ai_suggestion_requested',
      entityType: 'document', entityId: DOC, details, ipAddress: null,
    })
    const app = Fastify()
    app.decorate('prisma', {
      project: { findUnique: async () => ({ status: 'ongoing' }) },

      document: { count: async () => 1,  findUnique: vi.fn(async () => ({ id: DOC, title: 'ICF', projectId: 'PROJ-1', assigneeId: null, createdAt: new Date() })) },
      documentRaci: { findFirst: vi.fn(async () => ({ id: 'raci-1' })) },   // the caller holds a letter on the document
      user: { findMany: vi.fn(async () => [{ id: 'user-a', name: 'Alex' }]), findUnique: vi.fn(async () => null) },
    } as never)
    app.decorate('audit', audit as never)
    app.decorateRequest('user', null)
    app.addHook('onRequest', async (request) => {
      const user: AuthenticatedUser = { id: 'user-rev', email: 'r@clinwrite.ai', role: 'reviewer', modules: ['A'], tenantId: null }
      ;(request as unknown as { user: AuthenticatedUser }).user = user
    })
    await app.register(commentsRoutes, { prefix: '/documents' })
    await app.ready()
    return (await app.inject({ method: 'GET', url: `/documents/${DOC}/audit` })).json().entries[0]
  }

  it('shows as its own event type with the model, section and intent in the detail', async () => {
    const e = await withAiEntry({ sectionId: 's10', aiModel: 'claude-opus', intent: 'edit', outcome: 'completed' })
    expect(e.eventType).toBe('ai-requested')
    expect(e.detail).toBe('Section s10 · Model claude-opus · Intent edit')
  })

  it('says so when the request hit the quota or failed', async () => {
    expect((await withAiEntry({ sectionId: 's2', aiModel: 'm', intent: 'tighten', outcome: 'quota_reached' })).detail).toContain('Quota reached')
    expect((await withAiEntry({ sectionId: 's2', aiModel: 'm', intent: 'tighten', outcome: 'failed' })).detail).toContain('Request failed')
  })
})

describe('GET /documents/:id/audit/export', () => {
  it('includes every entry, oldest first, including ones past the first 500', async () => {
    const app = await buildApp({ events: 620, role: 'auditor' })
    const res = await app.inject({ method: 'GET', url: `/documents/${DOC}/audit/export` })
    expect(res.statusCode).toBe(200)
    const lines = res.body.trim().split('\r\n')
    expect(lines).toHaveLength(1 + 620)                 // header + every entry
    expect(lines[1]!.startsWith('1,')).toBe(true)       // oldest first (id column)
    expect(lines[620]!.startsWith('620,')).toBe(true)   // newest present
  })
})

describe('GET /documents/:id/qa-review', () => {
  it('uses the most recent review, not the first one', async () => {
    const app = await buildApp({ events: 40, reviewsAt: [5, 30] })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/qa-review` })).json()
    // review #30 happened at 00:00:30 on 1 Oct 2026
    expect(body.lastReviewedAt).toBe(new Date(Date.UTC(2026, 9, 1, 0, 0, 30)).toISOString())
  })

  it('finds a review that is older than the newest 500 entries', async () => {
    const app = await buildApp({ events: 700, reviewsAt: [10] })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/qa-review` })).json()
    expect(body.lastReviewedAt).toBe(new Date(Date.UTC(2026, 9, 1, 0, 0, 10)).toISOString())
  })

  it('reports no review when there is none', async () => {
    const app = await buildApp({ events: 10 })
    const body = (await app.inject({ method: 'GET', url: `/documents/${DOC}/qa-review` })).json()
    expect(body.lastReviewedAt).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The e-signature action table, row "Document audit trail": view for anyone with a letter on the
// document, a PM on the project or an auditor; export only for a PM or an auditor; never a tenant
// admin or a guest.
// ---------------------------------------------------------------------------

describe('document audit trail — who may view and export', () => {
  const view   = (app: Awaited<ReturnType<typeof buildApp>>) => app.inject({ method: 'GET', url: `/documents/${DOC}/audit` })
  const csv    = (app: Awaited<ReturnType<typeof buildApp>>) => app.inject({ method: 'GET', url: `/documents/${DOC}/audit/export` })
  const pdf    = (app: Awaited<ReturnType<typeof buildApp>>) => app.inject({ method: 'GET', url: `/documents/${DOC}/audit/pdf` })

  it('lets anyone holding a letter on the document view it, but not export it', async () => {
    const app = await buildApp({ events: 3, role: 'contributor', hasLetter: true })
    expect((await view(app)).statusCode).toBe(200)
    const denied = await csv(app)
    expect(denied.statusCode).toBe(403)
    expect(denied.json().error).toBe('audit_export_forbidden')
    expect((await pdf(app)).statusCode).toBe(403)
  })

  it('lets an auditor view and export it', async () => {
    const app = await buildApp({ events: 3, role: 'auditor', hasLetter: false })
    expect((await view(app)).statusCode).toBe(200)
    expect((await csv(app)).statusCode).toBe(200)
    const res = await pdf(app)
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('application/pdf')
  })

  it('lets a PM on the project view and export it, and refuses a PM outside the project', async () => {
    const inProject = await buildApp({ events: 3, role: 'pm', hasLetter: false, projectMember: true })
    expect((await view(inProject)).statusCode).toBe(200)
    expect((await csv(inProject)).statusCode).toBe(200)
    const outside = await buildApp({ events: 3, role: 'pm', hasLetter: false, projectMember: false })
    expect((await view(outside)).statusCode).toBe(403)
    expect((await csv(outside)).statusCode).toBe(403)
  })

  it('refuses a tenant admin and a guest, even for viewing', async () => {
    for (const role of ['tenant-admin', 'admin', 'guest']) {
      const app = await buildApp({ events: 3, role, hasLetter: false })
      const res = await view(app)
      expect(res.statusCode, role).toBe(403)
      expect(res.json().error).toBe('audit_access_forbidden')
      expect((await csv(app)).statusCode, role).toBe(403)
    }
  })

  it('refuses a contributor with no letter on the document', async () => {
    const app = await buildApp({ events: 3, role: 'contributor', hasLetter: false })
    expect((await view(app)).statusCode).toBe(403)
  })
})
