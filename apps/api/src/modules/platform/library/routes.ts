// Master Library routes — Phase 4 cross-module shared service.
//
// Modules B (publications), C (med content), D (regulatory), E (ideation)
// all pull approved content from here. Writes come from compliance admins
// after new approved wording ships.
//
// Versioning model:
//   - Updating an existing section creates a NEW LibrarySection row with
//     version+1 and flips the old row's `isCurrent=false` + `supersededBy`.
//     Audit trail stays correct and consumers can still link to historical
//     wording for provenance.
//   - "Retiring" (POST /:id/retire) sets `retiredAt` without creating a
//     new version — used for sections pulled permanently.
//
// Adoption tracking:
//   - LibraryAdoptionRecord captures every consumer action. On POST
//     /:id/adopt, usage_count on the section is bumped in the same tx.

import type { FastifyInstance, FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { DATE_IN_PAST, isPastDay } from '../past-date.js'
import { likeLiteral, textExcerpt, wordStartPattern } from './search.js'
import { enabledModules, hasRole, requireAuth, type AuthenticatedUser } from '../../../auth/rbac.js'

// Who may open an earlier (superseded) version of a Master Document (demo feedback, 2026-11-23).
export const SUPERSEDED_READER_ROLES = ['pm', 'auditor'] as const
import { invalidTaBody, resolveTa } from '../taxonomy/validate.js'
import type { Prisma } from '@prisma/client'
import { visibleProjectIdsForUser } from '../../projects/visibility.js'
import { actorCanEditDocumentContent, DOCUMENT_EDIT_FORBIDDEN } from '../document-raci/access.js'
import { pushDocumentToLibrary } from './auto-push.js'
import { PROJECT_CLOSED, projectIsClosed } from '../../projects/closed.js'
import { extractTextFromBlob } from '../../clinical-writing/documents/extract-text.js'
import { fileExtension } from '../uploads/source-files.js'
import { generateBlobKey } from '../blob/local-storage.js'
import { libraryItemPdf, PDF_MAX_CHARS } from './pdf-file.js'
import { supersededBanner, viewerWatermark } from './watermark.js'
import {
  BEST_PRACTICE_NAME, firstVersionKey, isSupersededDocument, parseTags, sourceDocumentId, parseVersionLabel, sectionToBestPractice, sectionToItem, versionLabel,
  type LibraryContext, type SectionRow,
} from './shape.js'

// Read at call time (not at module load) so tests that flip the env var
// after import still see the current value — same shape as the helper
// used by the clinical-writing upload route.
function sourceDistillationEnabled(): boolean {
  const v = (process.env.FEATURE_SOURCE_DISTILLATION ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

const createSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  taTag: z.string().min(1),
  framework: z.string().min(1),
  category: z.enum(['claim', 'safety', 'boilerplate', 'best_practice']),
  tags: z.array(z.string()).default([]),
  tenantId: z.string().optional(),
})

const updateSchema = createSchema.partial().omit({ tenantId: true })

const listQuery = z.object({
  taTag: z.string().optional(),
  framework: z.string().optional(),
  category: z.enum(['claim', 'safety', 'boilerplate', 'best_practice']).optional(),
  tenantId: z.string().optional(),
  includeRetired: z.coerce.boolean().default(false),
  search: z.string().optional(),
})

// FR-A-080 / AC-A-054: the four mandatory tags are therapeutic area, module,
// document type and version. None may be omitted.
const pushSchema = z.object({
  documentId: z.string().min(1),
  taTag:      z.string().trim().min(1),
  module:     z.enum(['A', 'B', 'C', 'D', 'E']),
  docType:    z.string().trim().min(1).max(80),
  version:    z.string().trim().min(1).max(20),
})

// A document uploaded from the PM's computer: PDF or Word, with the same tags a pushed document carries.
const UPLOAD_EXTENSIONS: Record<string, RegExp> = {
  pdf:  /^application\/pdf$/,
  docx: /^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document$/,
}
const GENERIC_MIME = /^(application\/octet-stream|binary\/octet-stream)?$/    // Windows often sends no type for Office files
const uploadFields = z.object({
  title:     z.string().trim().min(1).max(200),
  docType:   z.string().trim().min(1).max(80),
  taTag:     z.string().trim().min(1),
  // No longer asked for on the upload screen; still accepted from older clients.
  projectId: z.string().trim().min(1).optional(),
  // "Upload anyway": the PM has seen the warning that the library already holds a document with this title.
  confirmDuplicate: z.enum(['true', 'false']).default('false'),
  // "This document is final and approved": the library holds no drafts, and an upload has no signatures to check.
  confirmFinal: z.enum(['true', 'false']).default('false'),
})

const retireSchema = z.object({ reason: z.string().trim().min(1).max(500).optional() }).default({})

const adoptSchema = z.object({
  adoptingModule: z.enum(['A', 'B', 'C', 'D', 'E']),
  adoptingEntity: z.string().min(1),
})

// ---- UI-facing reads (Master Library + Best Practices screens) --------------
// Lists travel as comma-separated text. A value that itself contains a comma (or a percent sign) is sent
// percent-encoded by the web app ("," as %2C, "%" as %25), so it survives the split; plain values pass through as before.
const csvValue = (x: string) => { try { return decodeURIComponent(x) } catch { return x } }
const csv = z.string().optional().transform(v => (v ? v.split(',').map(x => csvValue(x.trim())).filter(Boolean) : []))
// A real calendar day: '2026-13-01' or '2026-02-30' matches the pattern but used to reach the
// database and come back as a 500 (CW-060), so it is a 400 here.
const isoDay = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine(s => {
    const d = new Date(`${s}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
  }, 'not a real calendar date')

// A "pushed between" bound: a calendar day (the whole day, UTC) or an exact moment (ISO 8601 with
// Z or an offset, e.g. from the date-and-time picker).
const isoDayOrInstant = z.union([isoDay, z.string().datetime({ offset: true })])
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/
const rangeEdge = (v: string, edge: 'start' | 'end') =>
  new Date(DAY_ONLY.test(v) ? `${v}T${edge === 'start' ? '00:00:00.000' : '23:59:59.999'}Z` : v)

const SORTS = ['recent', 'oldest', 'name-asc', 'name-desc', 'type-asc', 'type-desc', 'ta-asc', 'ta-desc'] as const
const LIST_MAX = 200
const LIST_COLUMNS = {
  id: true, tenantId: true, title: true, taTag: true, framework: true, category: true, version: true, isCurrent: true,
  usageCount: true, approvedBy: true, approvedAt: true, supersededBy: true, retiredAt: true, tags: true, createdAt: true, updatedAt: true,
} as const

/** One page of the matching rows ordered by document type (the first doctype: tag; none last), newest first within a type. */
async function pageByDocType(app: FastifyInstance, where: Prisma.LibrarySectionWhereInput, dir: 'asc' | 'desc', skip: number, take: number) {
  const keys = await app.prisma.librarySection.findMany({ where, select: { id: true, tags: true, approvedAt: true } })
  const typeOf = (tags: string[]) => (tags.find(t => t.startsWith('doctype:'))?.slice('doctype:'.length) ?? '').toLowerCase()
  const sign = dir === 'asc' ? 1 : -1
  keys.sort((a, b) => {
    const x = typeOf(a.tags), y = typeOf(b.tags)
    if (x !== y) return !x ? 1 : !y ? -1 : x < y ? -sign : sign   // no type always last
    return b.approvedAt.getTime() - a.approvedAt.getTime() || (a.id < b.id ? -1 : 1)
  })
  const ids = keys.slice(skip, skip + take).map(k => k.id)
  const rows = await app.prisma.librarySection.findMany({ where: { id: { in: ids } }, select: LIST_COLUMNS })
  const at = new Map(ids.map((id, i) => [id, i]))
  return rows.sort((a, b) => at.get(a.id)! - at.get(b.id)!)
}

const uiListQuery = z.object({
  q:          z.string().trim().max(200).optional(),
  module:     csv,                                   // A,B,… (platform-wide = "platform")
  itemType:   csv,                                   // document | section | best-practice
  docType:    csv,
  ta:         csv,
  projectId:  z.string().optional(),
  version:    z.string().optional(),                 // "v2.0" / "2"
  from:       isoDayOrInstant.optional(),            // pushed on/after
  to:         isoDayOrInstant.optional(),            // pushed on/before
  sort:       z.enum(SORTS).default('recent'),
  limit:      z.coerce.number().int().min(1).max(LIST_MAX).default(LIST_MAX),
  cursor:     z.string().regex(/^\d{1,7}$/).optional(),   // row offset
  includeRetired: z.enum(['true', 'false']).default('false'),
})

const bestPracticeQuery = z.object({
  module:   z.string().optional(),
  category: z.string().optional(),
})

const bestPracticeCreate = z.object({
  name:               z.string().regex(BEST_PRACTICE_NAME, 'Name must follow [Module]-[Category]-[Version]-[Date], e.g. Module-D-CTD-Authoring-v1.2-2026-01'),
  module:             z.enum(['A', 'B', 'C', 'D', 'E', 'platform']),
  category:           z.string().trim().min(1).max(80),
  guidance:           z.string().trim().min(1),
  effectiveFrom:      isoDay,
  validUntil:         isoDay,
  applicableDocTypes: z.array(z.string().trim().min(1)).default([]),
  frameworkRefs:      z.array(z.string().trim().min(1)).default([]),
  therapeuticArea:    z.string().optional(),         // omitted → platform-wide
}).refine(b => b.validUntil >= b.effectiveFrom, { message: 'validUntil must not be before effectiveFrom', path: ['validUntil'] })

const PLATFORM_WIDE_TA = 'Platform-wide'


export const libraryRoutes: FastifyPluginAsync = async (app) => {
  // Rows with tenantId=null are platform-wide; a tenant row is only visible to
  // its own tenant. Platform admins (role='admin' + tenantId=null, post
  // 2026-10-27 role consolidation) see every tenant.
  const visibleTo = (user: { role: string; tenantId: string | null }): Prisma.LibrarySectionWhereInput =>
    user.tenantId == null
      ? {}
      : { OR: [{ tenantId: null }, { tenantId: user.tenantId }] }

  const isPlatformAdmin = (user: { tenantId: string | null }) => user.tenantId == null

  // Change rights on a visible row: a platform admin may change any row, a tenant
  // admin only their own tenant's. Platform-wide rows (tenantId null, e.g. best
  // practices) are platform-admin only.
  const canChange = (user: { tenantId: string | null }, row: { tenantId: string | null }) =>
    isPlatformAdmin(user) || (row.tenantId != null && row.tenantId === user.tenantId)

  const NOT_YOURS = { error: 'forbidden', message: 'Platform-wide library items can only be changed by a platform admin.' } as const

  // An earlier version of a whole document, readable by a PM or Auditor only — by every route that returns its text.
  const SUPERSEDED_FORBIDDEN = { error: 'superseded', message: 'This is an earlier version of the document. Only a Project Manager or an Auditor can open it.' } as const
  const supersededHiddenFrom = (user: AuthenticatedUser, row: { isCurrent: boolean; retiredAt: Date | null; tags: string[] }) =>
    isSupersededDocument(row) && !hasRole(user, [...SUPERSEDED_READER_ROLES])

  /** The version label of the entry that replaced this one ("v2.0"); null when unknown or itself withdrawn since. */
  async function replacedByLabel(row: { supersededBy: string | null }): Promise<string | null> {
    const next = row.supersededBy
      ? await app.prisma.librarySection.findUnique({ where: { id: row.supersededBy }, select: { version: true, retiredAt: true } })
      : null
    return next && !next.retiredAt ? versionLabel(next.version) : null
  }

  // One batched lookup for the names/projects a page of rows refers to.
  async function fetchContext(rows: SectionRow[]): Promise<LibraryContext> {
    const projectIds = [...new Set(rows.flatMap(r => r.tags.filter(t => t.startsWith('project:')).map(t => t.slice(8))))]
    const documentIds = [...new Set(rows.flatMap(r => r.tags.filter(t => t.startsWith('source:')).map(t => sourceDocumentId(t.slice(7)))))]
    const titles = [...new Set(rows.filter(r => r.category !== 'best_practice').map(r => r.title))]
    const rowTenants = [...new Set(rows.map(r => r.tenantId))]
    const tenantScope: Prisma.LibrarySectionWhereInput = {
      OR: [
        ...(rowTenants.includes(null) ? [{ tenantId: null }] : []),
        ...(rowTenants.some(t => t != null) ? [{ tenantId: { in: rowTenants.filter((t): t is string => t != null) } }] : []),
      ],
    }
    const [projects, documents, versions] = await Promise.all([
      projectIds.length ? app.prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true, status: true } }) : [],
      documentIds.length ? app.prisma.document.findMany({ where: { id: { in: documentIds } }, select: { id: true, title: true } }) : [],
      titles.length ? app.prisma.librarySection.findMany({ where: { title: { in: titles }, AND: [tenantScope] }, select: { title: true, tenantId: true, version: true, createdAt: true, approvedBy: true } }) : [],
    ])
    const firstVersions = new Map<string, { createdAt: Date; by: string; version: number }>()
    for (const v of versions) {
      const key = firstVersionKey(v)
      const seen = firstVersions.get(key)
      if (!seen || v.version < seen.version) firstVersions.set(key, { createdAt: v.createdAt, by: v.approvedBy, version: v.version })
    }

    // Only the library entry's own people (who pushed each version). The source document's creator,
    // editors, role holders and signatures are not shown in the Master Library (SME decision, 2026-11-16).
    const userIds = [...new Set([...rows.map(r => r.approvedBy), ...[...firstVersions.values()].map(f => f.by)])]
    const users = userIds.length ? await app.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : []
    const userNames = new Map(users.map(u => [u.id, u.name]))

    return {
      userNames,
      projects: new Map(projects.map(p => [p.id, { name: p.name, status: p.status }])),
      documents: new Map(documents.map(d => [d.id, d.title])),
      firstVersions,
    }
  }

  // What a search term matches on the name: anywhere in the title (that's what the reader sees), or a tag.
  const nameMatch = (term: string): Prisma.LibrarySectionWhereInput => ({ OR: [
    { title: { contains: likeLiteral(term), mode: 'insensitive' } },
    { tags:  { has: term } },
  ] })

  // The items whose text has the term at the start of a word (search.ts): "test" finds tests and testing, not
  // Gastrointestinal. Only from 3 characters: a one- or two-letter term matches almost everything and would scan
  // every document's full text for nothing.
  async function textMatchIds(term: string): Promise<string[]> {
    if (term.length < 3) return []
    const rows = await app.prisma.$queryRaw<Array<{ id: string }>>`SELECT id FROM library_sections WHERE body ~* ${wordStartPattern(term)}`
    return rows.map(r => r.id)
  }

  // The WHERE for the Master Library list — shared by the list itself and the cheap count the tab bar uses, so
  // the two can never disagree about what "the library" contains.
  async function buildListWhere(q: z.infer<typeof uiListQuery>, user: { role: string; tenantId: string | null }): Promise<{ where: Prisma.LibrarySectionWhereInput } | { error: string }> {
    const and: Prisma.LibrarySectionWhereInput[] = [visibleTo(user)]
    if (q.q) {
      const inText = await textMatchIds(q.q)
      and.push({ OR: [...nameMatch(q.q).OR as Prisma.LibrarySectionWhereInput[], ...(inText.length ? [{ id: { in: inText } }] : [])] })
    }
    if (q.module.length) and.push({ OR: q.module.map(m => m === 'platform'
      ? { NOT: { tags: { hasSome: ['A', 'B', 'C', 'D', 'E'].map(x => `module:${x}`) } } }
      : { tags: { has: `module:${m.toUpperCase()}` } }) })
    if (q.docType.length) and.push({ tags: { hasSome: q.docType.map(d => `doctype:${d}`) } })
    if (q.ta.length) and.push({ taTag: { in: q.ta } })
    if (q.projectId) and.push({ tags: { has: `project:${q.projectId}` } })
    if (q.itemType.length) and.push({ OR: q.itemType.flatMap((t): Prisma.LibrarySectionWhereInput[] =>
      t === 'best-practice' ? [{ category: 'best_practice' }]
      : t === 'document'    ? [{ category: { not: 'best_practice' }, tags: { has: 'type:document' } }]
      : t === 'section'     ? [{ category: { not: 'best_practice' }, NOT: { tags: { has: 'type:document' } } }]
      : []) })
    if (q.version) {
      const n = parseVersionLabel(q.version)
      if (n === null) return { error: 'version must look like "v2.0"' }
      and.push({ version: n })
    }
    if (q.from || q.to) and.push({ approvedAt: {
      ...(q.from && { gte: rangeEdge(q.from, 'start') }),
      ...(q.to   && { lte: rangeEdge(q.to, 'end') }),
    } })
    // A withdrawn item is no longer "current", so showing withdrawn items means
    // current rows plus retired ones (CW-062).
    return { where: {
      ...(q.includeRetired === 'false'
        ? { isCurrent: true, retiredAt: null }
        : { OR: [{ isCurrent: true }, { retiredAt: { not: null } }] }),
      AND: and,
    } }
  }

  // GET /library/count — how many items the same filters match, and nothing else. The tab bar needs only this number;
  // it used to ask for a one-row list, which also looked up names, projects and signatures for that row.
  app.get('/count', { preHandler: requireAuth() }, async (request, reply) => {
    const parsed = uiListQuery.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const built = await buildListWhere(parsed.data, request.user!)
    if ('error' in built) return reply.code(400).send({ error: 'validation', message: built.error })
    return { total: await app.prisma.librarySection.count({ where: built.where }) }
  })

  // GET /library — the Master Library screen. Filters, search, sort and
  // paging all run in the database; the page size and total travel in headers
  // so the body stays a plain array.
  app.get('/', { preHandler: requireAuth() }, async (request, reply) => {
    const parsed = uiListQuery.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const q = parsed.data

    const built = await buildListWhere(q, request.user!)
    if ('error' in built) return reply.code(400).send({ error: 'validation', message: built.error })
    const { where } = built

    const orderBy: Prisma.LibrarySectionOrderByWithRelationInput[] =
      q.sort === 'oldest'    ? [{ approvedAt: 'asc' },  { id: 'asc' }]
      : q.sort === 'name-asc'  ? [{ title: 'asc' },       { id: 'asc' }]
      : q.sort === 'name-desc' ? [{ title: 'desc' },      { id: 'asc' }]
      : q.sort === 'ta-asc'    ? [{ taTag: 'asc' },       { approvedAt: 'desc' }, { id: 'asc' }]
      : q.sort === 'ta-desc'   ? [{ taTag: 'desc' },      { approvedAt: 'desc' }, { id: 'asc' }]
      : [{ approvedAt: 'desc' }, { id: 'asc' }]
    // The document type is a tag (doctype:X), not a column, so the database can't order by it: that sort orders the
    // matching rows' tags here and then reads just the page.
    const byType = q.sort === 'type-asc' || q.sort === 'type-desc' ? (q.sort === 'type-asc' ? 'asc' as const : 'desc' as const) : null
    const page = async (w: Prisma.LibrarySectionWhereInput, skip: number, take: number) => byType
      ? pageByDocType(app, w, byType, skip, take)
      : app.prisma.librarySection.findMany({ where: w, orderBy, skip, take, select: LIST_COLUMNS })

    const skip = Number(q.cursor ?? 0)
    let total: number
    let rows: Array<Prisma.LibrarySectionGetPayload<{ select: typeof LIST_COLUMNS }>>
    // Found in the text only, with the words around the match, so the row says why it's there.
    const excerpts = new Map<string, string>()
    const inTextIds = new Set<string>()
    if (!q.q) {
      [total, rows] = await Promise.all([
        app.prisma.librarySection.count({ where }),
        // Everything but `body`: the list never shows the text, so the database doesn't read it or send it to the API.
        page(where, skip, q.limit),
      ])
    } else {
      // A search lists the items whose title matches first, then those found only in their text; each group in the
      // chosen order. Paging runs across both, as one list.
      const byName = { AND: [where, nameMatch(q.q)] }
      const byText = { AND: [where, { NOT: nameMatch(q.q) }] }
      const [nameTotal, textTotal] = await Promise.all([
        app.prisma.librarySection.count({ where: byName }),
        app.prisma.librarySection.count({ where: byText }),
      ])
      total = nameTotal + textTotal
      const named = skip < nameTotal
        ? await page(byName, skip, q.limit)
        : []
      const room = q.limit - named.length
      const inText = room > 0 && textTotal > 0
        ? await page(byText, Math.max(0, skip - nameTotal), room)
        : []
      rows = [...named, ...inText]
      for (const r of inText) inTextIds.add(r.id)
      if (inText.length > 0) {
        const bodies = await app.prisma.librarySection.findMany({ where: { id: { in: inText.map(r => r.id) } }, select: { id: true, body: true } })
        for (const b of bodies) {
          const excerpt = textExcerpt(b.body, q.q)
          if (excerpt) excerpts.set(b.id, excerpt)
        }
      }
    }
    const ctx = await fetchContext(rows as unknown as SectionRow[])

    reply.header('X-Total-Count', String(total))
    reply.header('X-Next-Cursor', skip + rows.length < total ? String(skip + rows.length) : '')
    // A document's text can be hundreds of KB; sending it with every row made a page of 50 weigh megabytes. The list
    // leaves it out (the screen needs only the summary columns); GET /library/:id returns the full item with its text.
    return rows.map(r => ({
      ...sectionToItem({ ...r, body: '' } as unknown as SectionRow, ctx),
      body: undefined,
      // Which group the row came from; the excerpt is extra, shown when the words around the match can be found.
      ...(q.q && { searchMatch: inTextIds.has(r.id) ? 'text' as const : 'title' as const }),
      ...(excerpts.has(r.id) && { matchExcerpt: excerpts.get(r.id) }),
    }))
  })

  // GET /library/best-practices (registered before /:id so it isn't read as an id)
  // The projects that have documents in the library the caller can see — what the Master
  // Library's Projects filter offers (the list shows whole documents only). It follows the library's own visibility (tenant),
  // not the caller's project membership, so every role sees the same list as the table.
  app.get('/projects', { preHandler: requireAuth() }, async (request) => {
    const rows = await app.prisma.librarySection.findMany({
      where: { AND: [visibleTo(request.user!), { category: { not: 'best_practice' }, tags: { has: 'type:document' } }] },
      select: { tags: true },
    })
    const ids = [...new Set(rows.flatMap(r => r.tags.filter(t => t.startsWith('project:')).map(t => t.slice(8))))]
    if (ids.length === 0) return []
    const projects = await app.prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
    return projects.map(p => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name))
  })

  // The writing modules this caller's tenant has switched on: the tenant's own toggles intersected with
  // the deployment kill-switch (FEATURE_MODULES_ENABLED). A platform user with no tenant gets every module
  // the deployment has on. The Best Practices filter offers only these.
  app.get('/enabled-modules', { preHandler: requireAuth() }, async (request) => {
    const user = request.user!
    const deployment = enabledModules()
    const tenant = user.tenantId
      ? await app.prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { modulesEnabled: true } })
      : null
    const modules = (['A', 'B', 'C', 'D', 'E'] as const)
      .filter(k => deployment.has(k) && (!tenant || tenant.modulesEnabled.includes(k)))
    return { modules }
  })

  app.get('/best-practices', { preHandler: requireAuth() }, async (request, reply) => {
    const parsed = bestPracticeQuery.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const { module, category } = parsed.data
    const rows = await app.prisma.librarySection.findMany({
      where: {
        category: 'best_practice', isCurrent: true, retiredAt: null,
        AND: [
          visibleTo(request.user!),
          ...(module ? [module === 'platform'
            ? { NOT: { tags: { hasSome: ['A', 'B', 'C', 'D', 'E'].map(x => `module:${x}`) } } }
            : { tags: { has: `module:${module.toUpperCase()}` } }] : []),
          ...(category ? [{ tags: { has: `category:${category}` } }] : []),
        ],
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    })
    return rows.map(r => sectionToBestPractice(r))
  })

  // POST /library/best-practices — Platform admin only (PRD sPM09). Post
  // 2026-10-27 role consolidation: platform admin = role='admin' with
  // tenantId=null. Tenant-scoped admins are blocked here because best
  // practices are platform-wide artefacts, not tenant-specific content.
  app.post('/best-practices', { preHandler: requireAuth({ roles: ['admin'] }) }, async (request, reply) => {
    if ((request.user!.tenantId ?? null) != null) {
      return reply.code(403).send({ error: 'forbidden', message: 'Platform admin only.' })
    }
    const parsed = bestPracticeCreate.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })
    const b = parsed.data
    if (isPastDay(b.effectiveFrom) || isPastDay(b.validUntil)) return reply.code(422).send(DATE_IN_PAST)

    const dup = await app.prisma.librarySection.findFirst({
      where: { title: b.name, category: 'best_practice', isCurrent: true },
      select: { id: true },
    })
    if (dup) return reply.code(409).send({ error: 'duplicate_name', message: `A best practice named "${b.name}" already exists` })

    // Platform-wide items carry no therapeutic area; anything else must be an active TA.
    let taTag = PLATFORM_WIDE_TA
    if (b.therapeuticArea) {
      const resolved = await resolveTa(app.prisma, b.therapeuticArea)
      if (!resolved) return reply.code(400).send(invalidTaBody(b.therapeuticArea))
      taTag = resolved
    }

    const major = Number(/-v(\d+)/.exec(b.name)?.[1] ?? 1)
    const tags = [
      ...(b.module === 'platform' ? [] : [`module:${b.module}`]),
      `category:${b.category}`,
      `effective:${b.effectiveFrom}`,
      `valid-until:${b.validUntil}`,
      ...b.applicableDocTypes.map(d => `doctype:${d}`),
    ]
    const created = await app.prisma.librarySection.create({
      data: {
        tenantId: null,                       // best practices are platform-wide
        title: b.name,
        body: b.guidance,
        taTag,
        framework: b.frameworkRefs.join(', ') || 'Custom',
        category: 'best_practice',
        version: Math.max(1, major),
        tags,
        approvedBy: request.user!.id,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'best_practice_created',
      entityType: 'library_section',
      entityId: created.id,
      details: { name: b.name, module: b.module, category: b.category },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(sectionToBestPractice(created))
  })

  // POST /library/push — FR-A-080 / AC-A-054. The Author (R) of a SIGNED (final)
  // document pushes the WHOLE document into the library with the four mandatory tags
  // (therapeutic area, module, document type, version). Pushing a single section is not
  // supported (400); section entries from earlier pushes stay readable.
  // Approval is the document's own e-signature chain: nothing that is not signed can
  // enter the library, and the push does not bypass it. Admins, PMs and every other
  // letter only read (action table row 6 — the same gate as editing content).
  // Pushing a later version of the same source supersedes the earlier library entry.
  app.post('/push', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    // The schema drops unknown keys, so a section scope has to be caught before it: a request that
    // names a section must fail loudly, not quietly turn into a whole-document push.
    const raw = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, unknown>
    if (raw.sectionId != null || (raw.scope != null && raw.scope !== 'document')) {
      return reply.code(400).send({ error: 'section_push_not_supported', message: 'Only a whole document can be pushed to the Master Library. Pushing a single section is not supported.' })
    }
    const parsed = pushSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request body', issues: parsed.error.issues })
    const b = parsed.data
    const user = request.user!

    const doc = await app.prisma.document.findFirst({
      where: { id: b.documentId, deletedAt: null },
      include: { currentVersion: { include: { sections: true } } },
    })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    const visibleProjects = await visibleProjectIdsForUser(app.prisma, user)
    if (visibleProjects !== 'all' && !visibleProjects.has(doc.projectId)) return reply.code(404).send({ error: 'not_found' })

    if (!(await actorCanEditDocumentContent(app.prisma, user, doc.id))) {
      return reply.code(403).send({ ...DOCUMENT_EDIT_FORBIDDEN, error: 'push_forbidden', message: 'Only the Author (R) of this document can push it to the Master Library.' })
    }
    // "Final" means signed: completing the e-signature chain is what makes a document
    // final (it sets status=signed and unlocks Final Document). It does not move the
    // stepper to Final Output, so the stage is not part of the test.
    if (doc.status !== 'signed') {
      return reply.code(409).send({ error: 'not_final', message: 'Only a signed (final) document can be pushed to the Master Library.' })
    }

    const taTag = await resolveTa(app.prisma, b.taTag)
    if (!taTag) return reply.code(400).send(invalidTaBody(b.taTag))
    if (taTag !== doc.therapeuticArea) {
      return reply.code(400).send({ error: 'ta_mismatch', message: `The therapeutic area must match the document's (${doc.therapeuticArea}).` })
    }

    // Same push as the automatic one on signing (auto-push.ts): one entry per document version, checked under a
    // lock so two pushes at the same moment can't both create one.
    const project = await app.prisma.project.findUnique({ where: { id: doc.projectId }, select: { tenantId: true } })
    const outcome = await pushDocumentToLibrary(app.prisma, {
      doc, taTag, module: b.module, docType: b.docType, tenantId: project?.tenantId ?? user.tenantId, approvedBy: user.id, fallbackVersion: b.version,
    })
    const docVersion = outcome.documentVersion
    if (outcome.status === 'empty') return reply.code(422).send({ error: 'empty', message: 'This document has no content to push.' })
    if (outcome.status === 'already') return reply.code(409).send({ error: 'already_pushed', message: `${docVersion} of this document is already in the Master Library.` })
    const { created, earlier } = outcome
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: user.id,
      action: 'library_pushed',
      entityType: 'library_section',
      entityId: created.id,
      details: {
        documentId: doc.id, scope: 'document', documentVersion: docVersion,
        taTag, module: b.module, docType: b.docType, libraryVersion: created.version,
        ...(earlier && { supersedes: earlier.id }),
      },
      ipAddress: request.ip ?? null,
    })

    const ctx = await fetchContext([created])
    return reply.code(201).send(sectionToItem(created, ctx))
  })

  // POST /library/upload — a Project Manager adds a document from their computer (PDF or Word) to the Master
  // Library. Multipart: the fields (title, docType, taTag; projectId optional, no longer asked for) first, then
  // the file. The text is read out of the file so the library can search it; the original PDF is kept and is what
  // View shows. A later upload with the same title becomes the next version.
  // Only a PM may upload (the screen shows the button to no one else); nothing here is signed or approved by a chain.
  app.post('/upload', { preHandler: requireAuth({ roles: ['pm'], modules: ['A'] }) }, async (request, reply) => {
    const user = request.user!
    const file = await request.file().catch(() => undefined)
    if (!file) return reply.code(400).send({ error: 'no_file', message: 'Choose a PDF or Word file to upload.' })
    const field = (name: string) => {
      const f = (file.fields as Record<string, { value?: unknown } | undefined>)[name]
      return typeof f?.value === 'string' ? f.value : undefined
    }
    const ext = fileExtension(file.filename)
    const typeOk = UPLOAD_EXTENSIONS[ext]?.test(file.mimetype) || (UPLOAD_EXTENSIONS[ext] && GENERIC_MIME.test(file.mimetype))
    if (!typeOk) return reply.code(400).send({ error: 'unsupported_file', message: 'Only PDF (.pdf) and Word (.docx) files can be uploaded.' })

    const parsed = uploadFields.safeParse({
      title: field('title') ?? file.filename.replace(/\.[^.]+$/, ''), docType: field('docType'), taTag: field('taTag'), projectId: field('projectId'),
      confirmDuplicate: field('confirmDuplicate'), confirmFinal: field('confirmFinal'),
    })
    if (!parsed.success) return reply.code(400).send({ error: 'validation', message: parsed.error.issues[0]?.message ?? 'invalid request', issues: parsed.error.issues })
    const b = parsed.data
    if (b.confirmFinal !== 'true') {
      return reply.code(400).send({ error: 'final_not_confirmed', message: 'Confirm that this document is final and approved. Drafts can’t be added to the Master Library.' })
    }

    // The upload screen no longer asks for a project: the document belongs to the organisation's library. An older
    // client may still send one; it is then checked and tagged as before.
    let project: { id: string; tenantId: string | null } | null = null
    if (b.projectId) {
      project = await app.prisma.project.findUnique({ where: { id: b.projectId }, select: { id: true, tenantId: true } })
      const visibleProjects = await visibleProjectIdsForUser(app.prisma, user)
      if (!project || (visibleProjects !== 'all' && !visibleProjects.has(project.id))) return reply.code(404).send({ error: 'project_not_found' })
      if (await projectIsClosed(app.prisma, project.id)) return reply.code(423).send(PROJECT_CLOSED)
    }

    const taTag = await resolveTa(app.prisma, b.taTag)
    if (!taTag) return reply.code(400).send(invalidTaBody(b.taTag))

    const buf = await file.toBuffer()
    if (file.file.truncated) return reply.code(413).send({ error: 'too_large', message: 'The file is larger than 50 MB.' })

    const tenantId = project?.tenantId ?? user.tenantId
    const projectTag = project ? `project:${project.id}` : null
    // The earlier uploads this one continues: the same exact title, in the same project when one was given, otherwise
    // among the uploads that have no project.
    const sameUpload = (c: { title: string; tags: string[] }) => c.title === b.title && c.tags.includes('origin:upload')
      && (projectTag ? c.tags.includes(projectTag) : !c.tags.some(t => t.startsWith('project:')))

    // Already in the library under this title (any letter case, whatever its type: a new version ignores the type)?
    // Say so once, and what uploading would do, before anything is stored.
    if (b.confirmDuplicate !== 'true') {
      const matches = await app.prisma.librarySection.findMany({
        where: {
          isCurrent: true, retiredAt: null, category: { not: 'best_practice' }, tags: { has: 'type:document' },
          title: { equals: b.title, mode: 'insensitive' }, AND: [visibleTo(user)],
        },
        orderBy: { approvedAt: 'desc' }, select: LIST_COLUMNS,
      })
      if (matches.length) {
        return reply.code(409).send({
          error: 'duplicate_title',
          message: 'The Master Library already has a document with this title.',
          matches: matches.map(m => ({
            name: m.title, docType: parseTags(m.tags).docTypes[0] ?? m.framework, ta: m.taTag, version: versionLabel(m.version),
            // True: uploading replaces this one with its next version. False: it adds a separate document.
            becomesNewVersion: m.tenantId === tenantId && sameUpload(m),
          })),
        })
      }
    }
    const extracted = await extractTextFromBlob(buf, UPLOAD_EXTENSIONS[ext] === UPLOAD_EXTENSIONS.pdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', { maxChars: PDF_MAX_CHARS })
    const body = extracted.text.trim()
    if (!extracted.ok || !body) {
      return reply.code(422).send({ error: 'no_text', message: 'No readable text was found in this file (a scanned PDF, for example). Upload a version with selectable text.' })
    }

    const blobKey = generateBlobKey(`library/${tenantId ?? 'platform'}`, ext)
    await app.blob.put({ bucket: 'documents', key: blobKey, body: buf, contentType: file.mimetype || 'application/octet-stream', metadata: { originalFilename: file.filename, uploadedBy: user.id, ...(project && { projectId: project.id }) } })

    const tags = ['module:A', `doctype:${b.docType}`, ...(projectTag ? [projectTag] : []), 'type:document', 'origin:upload', `file:${blobKey}`, `filename:${file.filename}`]
    const { created, earlier } = await app.prisma.$transaction(async (tx) => {
      // One upload of a title at a time (a double click, two tabs): the second waits and sees the first.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`library-upload:${tenantId ?? 'platform'}:${project?.id ?? '-'}:${b.title}`}))`
      // The same title uploaded again becomes its next version (sameUpload above). Earlier and withdrawn ones count
      // for the number, so a version number is never used twice.
      const earlierUploads = (await tx.librarySection.findMany({
        where: { tenantId, title: b.title, tags: { has: 'origin:upload' } },
        select: { id: true, title: true, tags: true, version: true, isCurrent: true, retiredAt: true },
      })).filter(sameUpload)
      const prior = earlierUploads.find(c => c.isCurrent && !c.retiredAt) ?? null
      const next = await tx.librarySection.create({
        data: { tenantId, taTag, tags, body, title: b.title, framework: b.docType, category: 'claim', version: Math.max(0, ...earlierUploads.map(c => c.version)) + 1, approvedBy: user.id },
      })
      if (prior) await tx.librarySection.update({ where: { id: prior.id }, data: { isCurrent: false, supersededBy: next.id } })
      return { created: next, earlier: prior }
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: user.id,
      action: 'library_uploaded',
      entityType: 'library_section',
      entityId: created.id,
      details: { ...(project && { projectId: project.id }), title: b.title, docType: b.docType, taTag, fileName: file.filename, fileSizeBytes: buf.length, libraryVersion: created.version, confirmedFinal: true, ...(earlier && { supersedes: earlier.id }) },
      ipAddress: request.ip ?? null,
    })

    // Source distillation (cost-optimisation Commit M, 2026-12-03).
    // Behind FEATURE_SOURCE_DISTILLATION — no-op until a tenant flips it
    // on. PDF only; the distiller skips Word docs anyway (Claude's
    // document block is PDF-only). Non-fatal — the upload already landed.
    if (sourceDistillationEnabled() && UPLOAD_EXTENSIONS[ext] === UPLOAD_EXTENSIONS.pdf) {
      try {
        await app.queue.enqueue('platform.distill_master_doc', { librarySectionId: created.id }, { jobId: `distill-master-doc-${created.id}` })
      } catch (err) {
        app.log.warn({ err, librarySectionId: created.id }, 'library_uploaded: distill_master_doc enqueue failed (non-fatal)')
      }
    }

    const ctx = await fetchContext([created])
    return reply.code(201).send(sectionToItem(created, ctx))
  })

  // GET /library/by-document/:documentId — what of this document is already in the
  // library (the whole document and, from earlier pushes, single sections; current entries only). The Final
  // Document screen uses it to show "In Master Library" and to hide the push button.
  app.get('/by-document/:documentId', { preHandler: requireAuth({ modules: ['A'] }) }, async (request, reply) => {
    const { documentId } = request.params as { documentId: string }
    const doc = await app.prisma.document.findFirst({ where: { id: documentId, deletedAt: null }, select: { projectId: true } })
    if (!doc) return reply.code(404).send({ error: 'not_found' })
    const visibleProjects = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visibleProjects !== 'all' && !visibleProjects.has(doc.projectId)) return reply.code(404).send({ error: 'not_found' })
    const rows = await app.prisma.librarySection.findMany({
      where: { isCurrent: true, retiredAt: null, tags: { has: `fromdoc:${documentId}` }, AND: [visibleTo(request.user!)] },
      orderBy: { approvedAt: 'desc' },
    })
    return rows.map(r => {
      const t = parseTags(r.tags)
      return { id: r.id, name: r.title, sectionId: t.sourceId?.split('#')[1] ?? null, documentVersion: t.docVersion, libraryVersion: versionLabel(r.version) }
    })
  })

  // GET /library/:id/pdf — the item as a PDF, for the Master Library View (shown in the app's own viewer, never
  // the browser's). Same visibility as reading the item.
  app.get('/:id/pdf', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    // An earlier version that a later one replaced (demo feedback, 2026-11-23): kept for audit, readable only by a
    // Project Manager or an Auditor, and stamped "SUPERSEDED" on every page. A withdrawn entry isn't superseded.
    if (supersededHiddenFrom(request.user!, row)) return reply.code(403).send(SUPERSEDED_FORBIDDEN)
    const banner = isSupersededDocument(row) ? supersededBanner(await replacedByLabel(row)) : undefined
    // Every page carries the reader's email and the time (watermark.ts).
    const pdf = await libraryItemPdf(app, row, { watermark: viewerWatermark(request.user!.email, new Date(), banner) })
    if (!pdf.ok) return reply.code(pdf.code).send({ error: pdf.error, message: pdf.message })
    // Who opened it in the Master Library — shown in the details panel's Audit trail (audit-trail.ts).
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'library_document_viewed',
      entityType: 'library_section',
      entityId: row.id,
      details: { libraryVersion: row.version, ...(banner && { superseded: true }) },
      ipAddress: request.ip ?? null,
    })
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${pdf.fileName}"; filename*=UTF-8''${encodeURIComponent(pdf.originalName)}`)
      .header('Content-Length', String(pdf.body.length))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-store')
      .send(pdf.body)
  })

  // GET /library/:id — one item for the detail panel.
  app.get('/:id', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    const item = sectionToItem(row, await fetchContext([row]))
    // The details of an earlier version may be seen by anyone (an old notification can link to it), its text may not.
    return supersededHiddenFrom(request.user!, row) ? { ...item, body: '' } : item
  })

  // GET /library/:id/versions — every library entry of the same document, newest first, for the details panel's
  // Version history. Never matched on the title, so two different documents that happen to share one are not mixed
  // up. The same document means: the same source document (the `source:` tag), or linked by "replaced by"
  // (supersededBy) in either direction, which is how the versions of an upload are known. Same visibility as
  // reading the item.
  app.get('/:id/versions', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    type VersionRow = Prisma.LibrarySectionGetPayload<{ select: typeof LIST_COLUMNS }>
    const found = new Map<string, VersionRow>([[row.id, row]])
    const scope = { tenantId: row.tenantId, category: row.category, AND: [visibleTo(request.user!)] }
    const sourceTag = row.tags.find(tg => tg.startsWith('source:'))
    if (sourceTag) {
      const same = await app.prisma.librarySection.findMany({ where: { ...scope, tags: { has: sourceTag } }, select: LIST_COLUMNS })
      for (const r of same) found.set(r.id, r)
    }
    // Follow the links until a round finds nothing new; the map makes a circular link harmless.
    let frontier = [...found.values()]
    while (frontier.length) {
      const ids = frontier.map(r => r.id)
      const nextIds = frontier.flatMap(r => (r.supersededBy && !found.has(r.supersededBy) ? [r.supersededBy] : []))
      const linked = await app.prisma.librarySection.findMany({
        where: { ...scope, id: { notIn: [...found.keys()] }, OR: [{ supersededBy: { in: ids } }, { id: { in: nextIds } }] },
        select: LIST_COLUMNS,
      })
      frontier = linked.filter(r => !found.has(r.id))
      for (const r of frontier) found.set(r.id, r)
    }
    // By date, not number: entries made before the numbering fix can repeat v1.0 after a withdrawal.
    const rows = [...found.values()].sort((a, b) => b.approvedAt.getTime() - a.approvedAt.getTime() || b.version - a.version) as unknown as SectionRow[]
    const ctx = await fetchContext(rows)
    return rows.map(r => ({
      id: r.id,
      version: versionLabel(r.version),
      documentVersion: parseTags(r.tags).docVersion,
      pushedAt: r.approvedAt.toISOString(),
      pushedByName: ctx.userNames.get(r.approvedBy) ?? 'Unknown user',
      isCurrent: r.isCurrent && !r.retiredAt,
      isWithdrawn: !!r.retiredAt,
    }))
  })

  app.get('/sections',{ preHandler: requireAuth() }, async (request, reply) => {
    const parsed = listQuery.safeParse(request.query)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    return app.prisma.librarySection.findMany({
      where: {
        isCurrent: true,
        AND: [visibleTo(request.user!)],
        ...(parsed.data.taTag && { taTag: parsed.data.taTag }),
        ...(parsed.data.framework && { framework: parsed.data.framework }),
        ...(parsed.data.category && { category: parsed.data.category }),
        ...(parsed.data.tenantId !== undefined && { tenantId: parsed.data.tenantId }),
        ...(!parsed.data.includeRetired && { retiredAt: null }),
        ...(parsed.data.search && {
          OR: [
            { title: { contains: likeLiteral(parsed.data.search), mode: 'insensitive' } },
            { body: { contains: likeLiteral(parsed.data.search), mode: 'insensitive' } },
          ],
        }),
      },
      orderBy: { usageCount: 'desc' },
    })
  })

  app.get('/sections/:id', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!row) return reply.code(404).send({ error: 'not_found' })
    if (supersededHiddenFrom(request.user!, row)) return reply.code(403).send(SUPERSEDED_FORBIDDEN)
    return row
  })

  // Create a brand-new section (version 1). Admin-only.
  app.post('/sections', { preHandler: requireAuth({ roles: ['admin'] }) }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    // Library entries carry a mandatory master-list TA (FR-A-080).
    const taTag = await resolveTa(app.prisma, parsed.data.taTag)
    if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag))

    const created = await app.prisma.librarySection.create({
      data: {
        // A tenant admin can only add to their own tenant; a body tenantId is honoured
        // for platform admins only (CW-059).
        tenantId: isPlatformAdmin(request.user!) ? (parsed.data.tenantId ?? null) : request.user!.tenantId,
        title: parsed.data.title,
        body: parsed.data.body,
        taTag,
        framework: parsed.data.framework,
        category: parsed.data.category,
        tags: parsed.data.tags,
        approvedBy: request.user!.id,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'library_section_created',
      entityType: 'library_section',
      entityId: created.id,
      details: { title: created.title, taTag: created.taTag, framework: created.framework, category: created.category },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  // Create a new VERSION of an existing section. Admins and Project Managers — the Master Library has no admin in the
  // loop day to day, the PM is its content owner. A PM can change only their own tenant's items (canChange below);
  // platform-wide items stay with platform admins.
  app.post('/sections/:id/versions', { preHandler: requireAuth({ roles: ['admin', 'pm'] }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = updateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (!canChange(request.user!, existing)) return reply.code(403).send(NOT_YOURS)
    if (!existing.isCurrent) {
      return reply.code(409).send({ error: 'not_current', message: 'Can only version the current section' })
    }

    // A new version may keep the section's TA; a different TA must be active.
    const taTag = parsed.data.taTag === undefined
      ? existing.taTag
      : await resolveTa(app.prisma, parsed.data.taTag, existing.taTag)
    if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag!))

    const created = await app.prisma.$transaction(async (tx) => {
      await tx.librarySection.update({
        where: { id: existing.id },
        data: { isCurrent: false, supersededBy: null },               // supersededBy set after the new row has an id
      })
      const next = await tx.librarySection.create({
        data: {
          tenantId: existing.tenantId,
          title: parsed.data.title ?? existing.title,
          body: parsed.data.body ?? existing.body,
          taTag,
          framework: parsed.data.framework ?? existing.framework,
          category: (parsed.data.category ?? existing.category) as 'claim' | 'safety' | 'boilerplate' | 'best_practice',
          tags: parsed.data.tags ?? existing.tags,
          version: existing.version + 1,
          isCurrent: true,
          approvedBy: request.user!.id,
        },
      })
      await tx.librarySection.update({
        where: { id: existing.id },
        data: { supersededBy: next.id },
      })
      return next
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'library_section_versioned',
      entityType: 'library_section',
      entityId: created.id,
      details: { fromId: existing.id, fromVersion: existing.version, toVersion: created.version },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  // Withdraw an item: same people and same own-tenant rule as a new version.
  app.post('/sections/:id/retire', { preHandler: requireAuth({ roles: ['admin', 'pm'] }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = retireSchema.safeParse(request.body ?? {})
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const existing = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (!canChange(request.user!, existing)) return reply.code(403).send(NOT_YOURS)
    if (existing.retiredAt) return reply.code(409).send({ error: 'already_retired' })
    if (!existing.isCurrent) return reply.code(409).send({ error: 'not_current', message: 'Only the current version can be withdrawn' })

    const updated = await app.prisma.librarySection.update({
      where: { id },
      data: { retiredAt: new Date(), isCurrent: false },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'library_section_retired',
      entityType: 'library_section',
      entityId: id,
      details: { title: existing.title, version: existing.version, ...(parsed.data.reason && { reason: parsed.data.reason }) },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // Record an adoption by a consuming module. Non-admin; any authenticated
  // user can adopt (modules call this on behalf of their users).
  app.post('/sections/:id/adopt', { preHandler: requireAuth({ clinicalWriting: true }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = adoptSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const section = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] } })
    if (!section) return reply.code(404).send({ error: 'not_found' })
    // An adoption into a Clinical Writing document says "this text went into that document", so only someone who may
    // edit that document can record it (the same rule as the edit itself). Otherwise anyone could inflate usage counts.
    if (parsed.data.adoptingModule === 'A' && !(await actorCanEditDocumentContent(app.prisma, request.user!, parsed.data.adoptingEntity))) {
      return reply.code(403).send({ ...DOCUMENT_EDIT_FORBIDDEN, error: 'adopt_forbidden', message: 'Only the Author (R) of that document can record text adopted into it.' })
    }
    if (section.retiredAt) {
      return reply.code(422).send({ error: 'retired', message: 'Cannot adopt a retired section' })
    }
    if (!section.isCurrent) {
      return reply.code(422).send({
        error: 'superseded',
        message: `Section is superseded. Latest version is at /library/sections/${section.supersededBy}`,
      })
    }

    const record = await app.prisma.$transaction(async (tx) => {
      const r = await tx.libraryAdoptionRecord.create({
        data: {
          libraryId: section.id,
          adoptingModule: parsed.data.adoptingModule,
          adoptingEntity: parsed.data.adoptingEntity,
          adoptedBy: request.user!.id,
        },
      })
      await tx.librarySection.update({
        where: { id: section.id },
        data: { usageCount: { increment: 1 } },
      })
      return r
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'library_section_adopted',
      entityType: 'library_section',
      entityId: section.id,
      details: {
        adoptingModule: parsed.data.adoptingModule,
        adoptingEntity: parsed.data.adoptingEntity,
      },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(record)
  })

  app.get('/sections/:id/adoptions', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const visible = await app.prisma.librarySection.findFirst({ where: { id, AND: [visibleTo(request.user!)] }, select: { id: true } })
    if (!visible) return reply.code(404).send({ error: 'not_found' })
    return app.prisma.libraryAdoptionRecord.findMany({
      where: { libraryId: id },
      orderBy: { adoptedAt: 'desc' },
    })
  })
}
