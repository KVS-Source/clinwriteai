// Project CRUD + lifecycle routes.
//
// Scope boundaries this plugin DOES NOT cover (deferred):
//   - Team member assignment: Phase 1 Week 4 via /projects/:id/team sub-routes.
//   - Document / publication sub-resources: owned by their respective modules
//     (clinical-writing, scientific-writing, …) and mounted under their own
//     prefixes in Phase 3A-3E.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../auth/rbac.js'
import { findActiveTaLabel, invalidTaBody, sameTa } from '../platform/taxonomy/validate.js'
import { documentVisibilityWhere, PM_PROJECT_ROLE, visibleProjectIdsForUser } from './visibility.js'
import { DATE_IN_PAST, isPastDay } from '../platform/past-date.js'
import { actorManagesProject, addPmToProject, checkPmEmail, createInvitedPm, findSelectablePm, normaliseEmail, PM_EMAIL_TAKEN, PM_FORBIDDEN, PM_USER_NOT_ELIGIBLE } from './project-managers.js'
import {
  canTransition,
  InvalidTransitionError,
  nextStates,
  PROJECT_STATUSES,
  type ProjectStatus,
  PROJECT_STATE_CHANGED,
} from './state-machine.js'
import { PROJECT_CLOSED, projectIsClosed } from './closed.js'

const projectCreateSchema = z.object({
  id: z.string().min(3),            // human-friendly id (e.g. 'PROJ-VELORA')
  name: z.string().min(1),
  shortTitle: z.string().min(1),
  client: z.string().default(''),   // no longer asked for when creating a project
  therapeuticArea: z.string().min(1),
  indication: z.string().optional(),
  phase: z.string().min(1),
  startDate: z.string().datetime(),
  dataCutoff: z.string().datetime().optional(),
  activeModules: z.array(z.enum(['A', 'B', 'C', 'D', 'E'])).default([]),
  submissionCountries: z.array(z.string()).default([]),
  referenceTrial: z.string().optional(),
})

const projectUpdateSchema = projectCreateSchema.partial().omit({ id: true })

// Other PMs to put on a new project: picked from the list, or invited by email. The creator is always one.
const projectCreateBodySchema = projectCreateSchema.extend({
  projectManagers: z.object({
    userIds: z.array(z.string().min(1)).max(50).default([]),
    inviteEmails: z.array(z.string().trim().email()).max(50).default([]),
  }).optional(),
})

const transitionSchema = z.object({
  to: z.enum(PROJECT_STATUSES),
  reason: z.string().trim().min(3, 'A reason is required to change the project status').max(500),
})


// Shape rows for the UI's `Project` interface in packages/types. Flattens
// the Prisma teamMembers relation into the `team` array the UI consumes.
// Pulled into a helper so list + detail routes stay 1:1 aligned.
type ProjectWithTeam = Awaited<ReturnType<typeof import('@prisma/client').PrismaClient.prototype.project.findFirst>> extends infer P
  ? P & { teamMembers: Array<{ userId: string; name: string; initials: string | null; role: string; raci: string; colourKey: string | null }> }
  : never

// A field value as plain JSON for the audit chain (Dates → ISO text, undefined → null),
// so the row hashes the same after a JSONB round-trip.
function auditValue(v: unknown): unknown {
  if (v === undefined) return null
  if (v instanceof Date) return v.toISOString()
  return JSON.parse(JSON.stringify(v)) as unknown
}

// { field: { from, to } } for the submitted fields whose stored value actually changed.
export function projectChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: string[],
): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {}
  for (const f of fields) {
    const from = auditValue(before[f])
    const to = auditValue(after[f])
    if (JSON.stringify(from) !== JSON.stringify(to)) out[f] = { from, to }
  }
  return out
}

function projectShape(p: ProjectWithTeam) {
  if (!p) return p
  return {
    ...p,
    team: p.teamMembers.map(m => ({
      userId: m.userId,
      name: m.name,
      initials: m.initials ?? '',
      role: m.role,
      raci: m.raci,
      colourKey: m.colourKey ?? undefined,
    })),
    // Keep teamMembers off the serialised wire so clients don't see both.
    teamMembers: undefined,
  }
}

export const projectRoutes: FastifyPluginAsync = async (app) => {
  // List — all authenticated users see the full set. Tenant scoping (per-user
  // visibility) lands when multi-tenant goes live in Phase 2.
  //
  // Response shape: Prisma Project rows + a `team` array matching the UI's
  // packages/types `TeamMember` interface. Team is included so the UI's
  // Project.team access doesn't 500 the browser after cutover.
  app.get('/', { preHandler: requireAuth() }, async (request) => {
    // Visibility: tenant-admin/auditor see all; contributor/pm/guest see only
    // projects where they are a ProjectMember, ProjectTeamMember, or hold a
    // DocumentRaci row on any document in the project. See visibility.ts.
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    const projectWhere = visible === 'all' ? {} : { id: { in: [...visible] } }

    const rows = await app.prisma.project.findMany({
      where: projectWhere,
      orderBy: { createdAt: 'desc' },
      include: { teamMembers: true },
    })
    // Per-module document counts for the Documents column's colour chips
    // (CW / SW / MW / RW). Each groupBy is one round-trip; four parallel
    // queries beat one giant union and keep the per-module semantics
    // readable. Module E (Ideation & Publishing) uses its own project
    // concept (ideationProjectId) and isn't rolled up here — it stays 0
    // until a cross-project mapping is agreed.
    const docScope = await documentVisibilityWhere(app.prisma, request.user!)
    const visibleProjectWhere = visible === 'all' ? {} : { projectId: { in: [...visible] } }
    const [cwCounts, swCounts, mwCounts, rwCounts, aiSpend] = await Promise.all([
      app.prisma.document.groupBy({
        by: ['projectId'],
        where: { deletedAt: null, ...visibleProjectWhere, ...(docScope ?? {}) },
        _count: { _all: true },
      }),
      app.prisma.publication.groupBy({
        by: ['projectId'],
        where: { ...visibleProjectWhere },
        _count: { _all: true },
      }).catch(() => [] as Array<{ projectId: string; _count: { _all: number } }>),
      app.prisma.medContentItem.groupBy({
        by: ['projectId'],
        where: { ...visibleProjectWhere },
        _count: { _all: true },
      }).catch(() => [] as Array<{ projectId: string; _count: { _all: number } }>),
      app.prisma.regulatorySubmission.groupBy({
        by: ['projectId'],
        where: { ...visibleProjectWhere },
        _count: { _all: true },
      }).catch(() => [] as Array<{ projectId: string; _count: { _all: number } }>),
      // Per-project AI spend for the list's "AI spend" column — one
      // groupBy aggregate against AiCallRecord instead of N per-project
      // round-trips. Null projectId rows (platform-level calls) are
      // excluded by the projectId filter. Rows with errorCode still count
      // toward the sum so the column reflects everything billed.
      app.prisma.aiCallRecord.groupBy({
        by: ['projectId'],
        where: { projectId: { not: null, ...(visible === 'all' ? {} : { in: [...visible] }) } },
        _sum: { costUsd: true },
      }).catch(() => [] as Array<{ projectId: string | null; _sum: { costUsd: unknown } }>),
    ])
    const cwByProject = new Map(cwCounts.map(c => [c.projectId, c._count._all]))
    const swByProject = new Map(swCounts.map(c => [c.projectId, c._count._all]))
    const mwByProject = new Map(mwCounts.map(c => [c.projectId, c._count._all]))
    const rwByProject = new Map(rwCounts.map(c => [c.projectId, c._count._all]))
    const aiSpendByProject = new Map(
      aiSpend
        .filter((r): r is { projectId: string; _sum: { costUsd: unknown } } => r.projectId !== null)
        .map(r => [r.projectId, Number(r._sum.costUsd ?? 0)]),
    )
    return rows.map(r => {
      const cw = cwByProject.get(r.id) ?? 0
      const sw = swByProject.get(r.id) ?? 0
      const mw = mwByProject.get(r.id) ?? 0
      const rw = rwByProject.get(r.id) ?? 0
      return {
        ...projectShape(r),
        // Total kept for back-compat (used by the current "N documents" cell
        // + any out-of-tree consumer). Equal to the sum of the per-module
        // counts below so the two stay in step.
        documentCount: cw + sw + mw + rw,
        documentCountByModule: {
          clinicalWriting:    cw,
          scientificWriting:  sw,
          medicalWriting:     mw,
          regulatoryWriting:  rw,
          ideationPublishing: 0,     // Module E uses its own project concept; rollup deferred
        },
        // Running total AI spend across every call AiCallRecord has tagged
        // with this projectId. USD. Used by the Projects list's "AI spend"
        // column; detailed per-project breakdown stays on
        // /reports/projects/:id/ai-usage.
        aiSpendUsd: aiSpendByProject.get(r.id) ?? 0,
      }
    })
  })

  app.get('/:id', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(id)) {
      // 404 (not 403) so we don't leak existence to users without access.
      return reply.code(404).send({ error: 'not_found' })
    }
    const project = await app.prisma.project.findUnique({
      where: { id },
      include: { teamMembers: true },
    })
    if (!project) return reply.code(404).send({ error: 'not_found' })
    return projectShape(project)
  })

  // Everyone who works on the project, each counted once: its members (project managers included), its
  // team roster, and anyone holding a RACI letter on, assigned to, or who created one of its documents.
  // Only real accounts count (roster placeholders with no account are left out), and so does nobody who
  // has been deprovisioned. Same visibility rule as the project itself.
  app.get('/:id/people', { preHandler: requireAuth() }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(id)) return reply.code(404).send({ error: 'not_found' })
    const project = await app.prisma.project.findUnique({ where: { id }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'not_found' })

    const [members, team, documents, raci] = await Promise.all([
      app.prisma.projectMember.findMany({ where: { projectId: id, removedAt: null }, select: { userId: true } }),
      app.prisma.projectTeamMember.findMany({ where: { projectId: id }, select: { userId: true } }),
      app.prisma.document.findMany({ where: { projectId: id, deletedAt: null }, select: { assigneeId: true, createdBy: true } }),
      app.prisma.documentRaci.findMany({ where: { removedAt: null, document: { projectId: id, deletedAt: null } }, select: { userId: true, letter: true } }),
    ])
    // How each person is involved: project member, team roster, document creator / assignee, RACI letters held.
    const involvement = new Map<string, Set<string>>()
    const add = (userId: string | null | undefined, how: string) => {
      if (!userId) return
      if (!involvement.has(userId)) involvement.set(userId, new Set())
      involvement.get(userId)!.add(how)
    }
    for (const r of members) add(r.userId, 'member')
    for (const r of team) add(r.userId, 'team')
    for (const d of documents) { add(d.assigneeId, 'assignee'); add(d.createdBy, 'creator') }
    for (const r of raci) add(r.userId, `raci_${r.letter}`)

    const accounts = involvement.size === 0 ? [] : await app.prisma.user.findMany({
      where: { id: { in: [...involvement.keys()] }, status: { not: 'deprovisioned' } },
      select: { id: true, name: true, initials: true },
    })
    const ORDER = ['member', 'team', 'creator', 'assignee', 'raci_R', 'raci_A', 'raci_C', 'raci_I']
    return {
      count:   accounts.length,
      userIds: accounts.map(a => a.id),
      people:  accounts
        .map(a => ({
          userId:      a.id,
          name:        a.name ?? a.id,
          initials:    a.initials ?? null,
          involvement: [...involvement.get(a.id)!].sort((x, y) => ORDER.indexOf(x) - ORDER.indexOf(y)),
        }))
        .sort((x, y) => x.name.localeCompare(y.name)),
    }
  })

  app.post('/', { preHandler: requireAuth({ roles: ['pm'] }) }, async (request, reply) => {
    const parsedBody = projectCreateBodySchema.safeParse(request.body)
    if (!parsedBody.success) return reply.code(400).send({ error: 'validation', issues: parsedBody.error.issues })
    const { projectManagers, ...fields } = parsedBody.data
    const parsed = { data: fields }
    if (isPastDay(parsed.data.startDate) || (parsed.data.dataCutoff && isPastDay(parsed.data.dataCutoff))) {
      return reply.code(422).send(DATE_IN_PAST)
    }

    const existing = await app.prisma.project.findUnique({ where: { id: parsed.data.id } })
    if (existing) return reply.code(409).send({ error: 'conflict', message: 'Project id already exists' })

    // TA must come from the Admin-managed master list (PRD sPM17).
    const therapeuticArea = await findActiveTaLabel(app.prisma, parsed.data.therapeuticArea)
    if (!therapeuticArea) return reply.code(400).send(invalidTaBody(parsed.data.therapeuticArea))

    // Check every PM before creating anything, so a bad entry doesn't leave a half-set-up project.
    const actor = request.user!
    const pmUsers = []
    for (const userId of new Set(projectManagers?.userIds ?? [])) {
      if (userId === actor.id) continue
      const user = await findSelectablePm(app.prisma, actor, userId)
      if (!user) return reply.code(422).send(PM_USER_NOT_ELIGIBLE)
      pmUsers.push(user)
    }
    const newPmEmails: string[] = []
    for (const email of new Set((projectManagers?.inviteEmails ?? []).map(normaliseEmail))) {
      const found = await checkPmEmail(app.prisma, actor, email)
      if (found === 'refused') return reply.code(422).send({ ...PM_EMAIL_TAKEN, email })
      if (found === null) newPmEmails.push(email)
      else if (found.id !== actor.id && !pmUsers.some(u => u.id === found.id)) pmUsers.push(found)
    }

    const created = await app.prisma.project.create({
      data: {
        ...parsed.data,
        therapeuticArea,
        status: 'initiated',
        startDate: new Date(parsed.data.startDate),
        dataCutoff: parsed.data.dataCutoff ? new Date(parsed.data.dataCutoff) : null,
        tenantId: request.user!.tenantId,
        // The creating PM joins the project, otherwise visibility.ts hides it
        // from them (a new project has no documents to grant access through).
        members: { create: { userId: request.user!.id, projectRole: PM_PROJECT_ROLE, addedBy: request.user!.id } },
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'project.create',
      entityType: 'project',
      entityId: created.id,
      details: { name: created.name, status: created.status },
      ipAddress: request.ip ?? null,
    })

    const pmInvites: Array<{ email: string; emailQueued: boolean }> = []
    for (const email of newPmEmails) pmUsers.push(await createInvitedPm(app, request, email))
    for (const user of pmUsers) {
      const { emailQueued } = await addPmToProject(app, request, created, user)
      if (emailQueued !== null) pmInvites.push({ email: user.email, emailQueued })
    }

    return reply.code(201).send({ ...created, pmInvites })
  })

  app.patch('/:id', { preHandler: requireAuth({ roles: ['pm'] }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = projectUpdateSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.project.findUnique({ where: { id } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })
    if (!(await actorManagesProject(app.prisma, request.user!, id))) return reply.code(403).send(PM_FORBIDDEN)
    if (existing.status === 'closed') return reply.code(423).send(PROJECT_CLOSED)

    // Only a changed date is checked: a project whose dates have already passed can still be edited.
    const changedToPast = (next: string | undefined, current: Date | null) =>
      !!next && next.slice(0, 10) !== current?.toISOString().slice(0, 10) && isPastDay(next)
    if (changedToPast(parsed.data.startDate, existing.startDate) || changedToPast(parsed.data.dataCutoff, existing.dataCutoff)) {
      return reply.code(422).send(DATE_IN_PAST)
    }

    // Only a *changed* TA is validated, so legacy labels on existing
    // projects don't block unrelated edits.
    let therapeuticArea = parsed.data.therapeuticArea
    if (therapeuticArea !== undefined && !sameTa(therapeuticArea, existing.therapeuticArea)) {
      const canonical = await findActiveTaLabel(app.prisma, therapeuticArea)
      if (!canonical) return reply.code(400).send(invalidTaBody(therapeuticArea))
      therapeuticArea = canonical
    }

    const updated = await app.prisma.project.update({
      where: { id },
      data: {
        ...parsed.data,
        therapeuticArea,
        startDate: parsed.data.startDate ? new Date(parsed.data.startDate) : undefined,
        dataCutoff: parsed.data.dataCutoff ? new Date(parsed.data.dataCutoff) : undefined,
      },
    })

    // FR-A-061: old → new for every field this request actually changed.
    const changes = projectChanges(
      existing as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      Object.keys(parsed.data),
    )

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'project.update',
      entityType: 'project',
      entityId: id,
      details: {
        projectId: id,
        changedFields: Object.keys(changes),
        changes,
        // Kept for existing consumers that read the TA change from this key.
        ...(changes.therapeuticArea && { therapeuticArea: changes.therapeuticArea }),
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // Explicit state-machine endpoint — status changes NEVER go through PATCH.
  // Keeping them separate makes the audit trail unambiguous (every row with
  // action='project.state_changed' is a real transition, not an incidental
  // field update).
  app.post('/:id/transition', { preHandler: requireAuth({ roles: ['pm'] }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = transitionSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(id)) return reply.code(404).send({ error: 'not_found' })

    const project = await app.prisma.project.findUnique({ where: { id } })
    if (!project) return reply.code(404).send({ error: 'not_found' })

    const from = project.status as ProjectStatus
    const to = parsed.data.to
    if (!canTransition(from, to)) {
      const err = new InvalidTransitionError(from, to)
      return reply.code(409).send({ error: 'invalid_transition', message: err.message })
    }

    const updated = await app.prisma.project.update({ where: { id }, data: { status: to } })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: PROJECT_STATE_CHANGED,
      entityType: 'project',
      entityId: id,
      details: { from, to, reason: parsed.data.reason },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // The status control's data: where the project is, where it can go (the state
  // machine stays the only source of the rules), and its past moves from the audit
  // trail, newest first. For the PM, like the transition itself.
  app.get('/:id/status', { preHandler: requireAuth({ roles: ['pm'] }) }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const visible = await visibleProjectIdsForUser(app.prisma, request.user!)
    if (visible !== 'all' && !visible.has(id)) return reply.code(404).send({ error: 'not_found' })

    const project = await app.prisma.project.findUnique({ where: { id }, select: { status: true } })
    if (!project) return reply.code(404).send({ error: 'not_found' })

    const { rows } = await app.audit.pageForEntity('project', id, { action: PROJECT_STATE_CHANGED, limit: 100 })
    const actorIds = [...new Set(rows.map(r => r.actorId))]
    const actors = actorIds.length
      ? await app.prisma.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
      : []
    const nameOf = (actorId: string) => actors.find(a => a.id === actorId)?.name ?? actorId

    return {
      status: project.status,
      next: nextStates(project.status as ProjectStatus),
      history: rows.map(r => {
        const details = r.details as { from?: string; to?: string; reason?: string | null; automatic?: string; document?: string }
        return {
          id: r.id,
          at: r.timestamp,
          by: nameOf(r.actorId),
          from: details.from ?? null,
          to: details.to ?? null,
          reason: details.reason ?? null,
          // Set on a move nobody asked for by hand: which kind, and the document behind it.
          automatic: details.automatic ?? null,
          document: details.document ?? null,
        }
      }),
    }
  })

  // --------------------------------------------------------------------------
  // Team RACI assignment — Project Settings v2 (2026-10-28).
  //
  // Access model:
  //   - Any team member with raci='R' (Author) on this project can add /
  //     edit / remove team members.
  //   - Admins deliberately locked out — their domain is tenant admin,
  //     users, audit — not per-project team.
  //   - The requireAuth() shell authenticates; the per-route guard below
  //     checks RACI membership and 403s on failure.
  // --------------------------------------------------------------------------

  const RACI_LETTERS = ['R', 'A', 'C', 'I'] as const
  const addTeamSchema = z.object({
    userId: z.string().min(1),
    name:   z.string().min(1).max(120),
    role:   z.string().min(1).max(120),             // free text: 'Lead Clinical Writer' etc.
    raci:   z.enum(RACI_LETTERS),
    initials:  z.string().max(5).optional(),
    colourKey: z.string().max(32).optional(),
  })
  const patchTeamSchema = z.object({
    name:      z.string().min(1).max(120).optional(),
    role:      z.string().min(1).max(120).optional(),
    raci:      z.enum(RACI_LETTERS).optional(),
    initials:  z.string().max(5).optional(),
    colourKey: z.string().max(32).optional(),
  })

  /**
   * Resolve whether `userId` is an Author (raci='R') on this project.
   * Returns true for a direct match on project_team_members. Returns
   * false otherwise — including for admins, who do NOT have an implicit
   * bypass per the 2026-10-28 call.
   */
  async function isProjectAuthor(projectId: string, userId: string): Promise<boolean> {
    const row = await app.prisma.projectTeamMember.findFirst({
      where: { projectId, userId, raci: 'R' },
      select: { id: true },
    })
    return row !== null
  }

  app.post('/:projectId/team', { preHandler: requireAuth() }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = addTeamSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { id: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    if (!(await isProjectAuthor(projectId, request.user!.id))) {
      return reply.code(403).send({ error: 'forbidden', message: 'Only an Author on this project can change the team.' })
    }

    const user = await app.prisma.user.findUnique({ where: { id: parsed.data.userId }, select: { id: true, status: true } })
    if (!user) return reply.code(400).send({ error: 'user_not_found' })
    if (user.status !== 'active') return reply.code(422).send({ error: 'user_inactive' })

    // Explicit 409 for a dup — the (projectId, userId) unique index would
    // throw a bare Prisma error otherwise.
    const dup = await app.prisma.projectTeamMember.findUnique({
      where: { projectId_userId: { projectId, userId: parsed.data.userId } },
    })
    if (dup) return reply.code(409).send({ error: 'already_on_team', message: `User is already on this team.` })

    const created = await app.prisma.projectTeamMember.create({
      data: {
        projectId,
        userId:    parsed.data.userId,
        name:      parsed.data.name,
        role:      parsed.data.role,
        raci:      parsed.data.raci,
        initials:  parsed.data.initials  ?? null,
        colourKey: parsed.data.colourKey ?? null,
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId:   request.user!.id,
      action:    'project_team_member_added',
      entityType: 'project',
      entityId:   projectId,
      details: { userId: created.userId, name: created.name, role: created.role, raci: created.raci },
      ipAddress: request.ip ?? null,
    })

    return reply.code(201).send(created)
  })

  app.patch('/:projectId/team/:userId', { preHandler: requireAuth() }, async (request, reply) => {
    const { projectId, userId } = request.params as { projectId: string; userId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)
    const parsed = patchTeamSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    if (!(await isProjectAuthor(projectId, request.user!.id))) {
      return reply.code(403).send({ error: 'forbidden', message: 'Only an Author on this project can change the team.' })
    }

    const existing = await app.prisma.projectTeamMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    })
    if (!existing) return reply.code(404).send({ error: 'not_found' })

    const data: Record<string, unknown> = {}
    if (parsed.data.name      !== undefined) data.name      = parsed.data.name
    if (parsed.data.role      !== undefined) data.role      = parsed.data.role
    if (parsed.data.raci      !== undefined) data.raci      = parsed.data.raci
    if (parsed.data.initials  !== undefined) data.initials  = parsed.data.initials
    if (parsed.data.colourKey !== undefined) data.colourKey = parsed.data.colourKey

    const updated = await app.prisma.projectTeamMember.update({
      where: { projectId_userId: { projectId, userId } },
      data,
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId:   request.user!.id,
      action:    'project_team_member_updated',
      entityType: 'project',
      entityId:   projectId,
      details: {
        userId,
        changedFields: Object.keys(data),
        raciFrom: existing.raci,
        raciTo:   parsed.data.raci ?? existing.raci,
      },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  app.delete('/:projectId/team/:userId', { preHandler: requireAuth() }, async (request, reply) => {
    const { projectId, userId } = request.params as { projectId: string; userId: string }
    if (await projectIsClosed(app.prisma, projectId)) return reply.code(423).send(PROJECT_CLOSED)

    if (!(await isProjectAuthor(projectId, request.user!.id))) {
      return reply.code(403).send({ error: 'forbidden', message: 'Only an Author on this project can change the team.' })
    }

    const existing = await app.prisma.projectTeamMember.findUnique({
      where: { projectId_userId: { projectId, userId } },
    })
    if (!existing) return reply.code(404).send({ error: 'not_found' })

    // Refuse self-removal if the actor is the last Author — leaving the
    // project with zero Rs locks everyone (including the actor) out of
    // team edits. Any other member can be removed freely.
    if (userId === request.user!.id && existing.raci === 'R') {
      const otherAuthors = await app.prisma.projectTeamMember.count({
        where: { projectId, raci: 'R', NOT: { userId } },
      })
      if (otherAuthors === 0) {
        return reply.code(409).send({
          error: 'last_author',
          message: 'You are the last Author on this project — promote another member to R first.',
        })
      }
    }

    await app.prisma.projectTeamMember.delete({
      where: { projectId_userId: { projectId, userId } },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId:   request.user!.id,
      action:    'project_team_member_removed',
      entityType: 'project',
      entityId:   projectId,
      details: { userId, name: existing.name, role: existing.role, raci: existing.raci },
      ipAddress: request.ip ?? null,
    })

    return reply.code(204).send()
  })
}
