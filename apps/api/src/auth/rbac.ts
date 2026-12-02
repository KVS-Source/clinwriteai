// Role-based access control + module-scoped authorization.
//
// Migration 48 moved this file to the unified role model described in
// docs/roles-and-permissions.md §2. Five canonical roles:
//
//     tenant-admin | pm | contributor | auditor | guest
//
// Capabilities (['can-author','can-review','can-approve','can-publish'])
// live on User.capabilities and gate what RACI letter a contributor may
// hold — see docs §2.1 and the raci service.
//
// Legacy compat layer: existing route guards still spell their intent as
// requireAuth({ roles: ['admin'] }) or ['admin', 'reviewer']. During
// cutover, the middleware treats these legacy names as aliases:
//
//     'admin'    accepts the user if role is 'tenant-admin'
//     'reviewer' accepts the user if role is 'contributor' AND the
//                user has 'can-review' in capabilities
//     'read-only' accepts the user if role is 'auditor'
//
// This lets us flip User.role values atomically in migration 48 without
// chasing every route in the same commit. Route handlers migrate to the
// new names opportunistically; nothing is time-boxed yet.
//
// Why no library? The surface is small and the business rules — which
// role is a super-user, how module scoping composes, how legacy aliases
// resolve — need to live in code we fully own.

import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'

// Canonical post-migration-48 roles.
export type CanonicalRole =
  | 'tenant-admin'
  | 'pm'
  | 'contributor'
  | 'auditor'
  | 'qc'        // Quality Control: reads all content (like Auditor), approves framework supersede requests
  | 'guest'

// Legacy role strings. Still accepted in route guards; still appear in
// User.legacy_role for audit-trail interpretation. Will be removed from
// this union once no caller references them.
export type LegacyRole =
  | 'admin'
  | 'super-admin'
  | 'clinical-writer'
  | 'scientific-writer'
  | 'medical-writer'
  | 'regulatory-writer'
  | 'ideation-lead'
  | 'reviewer'
  | 'read-only'

export type Role = CanonicalRole | LegacyRole

export type Capability =
  | 'can-author'
  | 'can-review'
  | 'can-approve'
  | 'can-publish'
  | 'can-qc'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'

// Roles that bypass module-scope checks. Only tenant-admin after
// migration 48; 'admin' retained because post-migration there are a
// pre-cutover windows where the string hasn't been rewritten yet.
const ADMIN_ROLES: ReadonlySet<Role> = new Set<Role>(['tenant-admin', 'admin'])
const ALL_MODULES: ReadonlyArray<ModuleKey> = ['A', 'B', 'C', 'D', 'E']

export interface AuthenticatedUser {
  id: string
  email: string
  // The primary role (User.role). A user may also hold one more (User.additionalRoles);
  // `roles` lists them all, primary first. Absent = just `role`.
  role: Role
  roles?: Role[]
  capabilities?: Capability[]
  modules: ModuleKey[]
  tenantId: string | null
}

// ---- Multiple roles (docs/roles-and-permissions.md §2) -----------------------------------
// A user holds one or two roles and their rights are the union:
//   - a grant ("PMs may create projects") applies if ANY role grants it  → hasAnyRole
//   - a restriction tied to roles ("PMs never author") applies only if EVERY role the user
//     holds is restricted — another role lifts it                       → onlyRolesIn
// Which pairs are allowed at all is decided in auth/role-combos.ts (an admin role is never
// combined, so an admin still never authors or signs).

type HasRoles = { role: string; roles?: readonly string[] | null }

export function rolesOf(user: HasRoles): string[] {
  return user.roles && user.roles.length > 0 ? [...user.roles] : [user.role]
}

export function hasAnyRole(user: HasRoles, ...names: string[]): boolean {
  return rolesOf(user).some(r => names.includes(r))
}

export function onlyRolesIn(user: HasRoles, set: ReadonlySet<string> | readonly string[]): boolean {
  const has = (r: string) => ('has' in set ? (set as ReadonlySet<string>).has(r) : (set as readonly string[]).includes(r))
  return rolesOf(user).every(has)
}

export function hasModuleAccess(user: AuthenticatedUser, required: ModuleKey[]): boolean {
  const roles = rolesOf(user)
  // Admin bypass — admins see every module the tenant has licensed.
  if (roles.some(r => ADMIN_ROLES.has(r as Role))) return true
  // PM bypass (2026-12-02) — Project Managers run the tenant account
  // and must see every module the tenant has licensed, not just the
  // ones listed on their per-user profile.grant. Matches the UI's
  // ModuleGate rule so UI + API agree on who gets through.
  if (roles.includes('pm')) return true
  if (required.length === 0) return true
  return required.some(m => user.modules.includes(m))
}

export function hasCapability(user: AuthenticatedUser, cap: Capability): boolean {
  return (user.capabilities ?? []).includes(cap)
}

// Role matcher with legacy-alias support.
//
// A required role of 'admin' is satisfied by either the exact match or
// the canonical replacement 'tenant-admin'. Same shape for 'read-only' →
// 'auditor'. 'reviewer' is special: the canonical replacement is
// 'contributor', but we also require the user to carry 'can-review' in
// capabilities so a plain contributor doesn't backdoor into a
// reviewer-only route.
export function hasRole(user: AuthenticatedUser, roles: Role[]): boolean {
  if (roles.length === 0) return true
  // Any of the user's roles may satisfy the route (rights are the union).
  for (const held of rolesOf(user) as Role[]) {
    for (const required of roles) {
      if (held === required) return true
      // Legacy → canonical acceptance.
      if (required === 'admin' && held === 'tenant-admin') return true
      if (required === 'read-only' && held === 'auditor') return true
      if (required === 'reviewer' && held === 'contributor' && hasCapability(user, 'can-review')) return true
      // Canonical → legacy (if a route is already updated to use new
      // names but the DB still has the legacy value during the cutover
      // window).
      if (required === 'tenant-admin' && held === 'admin') return true
      if (required === 'auditor' && held === 'read-only') return true
      if (required === 'contributor' && isLegacyWriterOrReviewer(held)) return true
    }
  }
  return false
}

function isLegacyWriterOrReviewer(role: Role): boolean {
  return (
    role === 'clinical-writer' ||
    role === 'scientific-writer' ||
    role === 'medical-writer' ||
    role === 'regulatory-writer' ||
    role === 'ideation-lead' ||
    role === 'reviewer'
  )
}

// Deployment-wide module kill-switch.
//
// Precedence:
//   1. Licence-driven override (set by the Licensing subsystem — the
//      signed JWT in Settings → Licensing names the modules this
//      install is authorised for). This wins when non-null.
//   2. FEATURE_MODULES_ENABLED env var fallback (dev / CI without a
//      licence). Default: every module on so dev isn't blocked.
//
// Why keep the sync API: `isModuleEnabled` is called inside the
// requireAuth preHandler, which must be synchronous (Fastify pattern).
// The Licensing boot hook populates the override cache once + on every
// POST /license/import, so the sync read is always serving fresh truth
// for the current licence state. Full re-verification of the signed
// JWT still happens on every GET /license (see LicenseService.getActive).
//
// See docs/pivot-plan.md Arc 1 for the env-var origin.

let enabledModulesCache: Set<ModuleKey> | null = null

/** Licensing override. When non-null, takes precedence over the env var.
 *  Set to an empty Set (not null) to represent "licence loaded but no
 *  modules granted" — a different state from "no licence loaded yet". */
let licenseModulesOverride: Set<ModuleKey> | null = null

/** Called by the Licensing subsystem on boot + after every successful
 *  POST /license/import. Pass `null` to clear the override and fall
 *  back to the env var (useful for test teardown). */
export function setLicenseModules(modules: Iterable<string> | null): void {
  if (modules === null) {
    licenseModulesOverride = null
  } else {
    const narrowed = Array.from(modules)
      .map(s => s.trim().toUpperCase())
      .filter((s): s is ModuleKey => (ALL_MODULES as readonly string[]).includes(s))
    licenseModulesOverride = new Set(narrowed)
  }
  // Bust the env-var cache so the next read picks up the new state.
  enabledModulesCache = null
}

export function enabledModules(): Set<ModuleKey> {
  if (licenseModulesOverride !== null) return licenseModulesOverride
  if (enabledModulesCache) return enabledModulesCache
  // Default: every module (A|B|C|D|E) on. Matches the env.ts default.
  // The 2026-10-06 pivot's 'A'-only default was flipped 2026-10-21 so
  // new deployments get the full surface without a bespoke env.
  const raw = process.env.FEATURE_MODULES_ENABLED ?? 'A,B,C,D,E'
  const parsed = raw
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter((s): s is ModuleKey => (ALL_MODULES as readonly string[]).includes(s))
  enabledModulesCache = new Set(parsed.length > 0 ? parsed : ['A'])
  return enabledModulesCache
}

export function isModuleEnabled(required: ModuleKey[]): boolean {
  if (required.length === 0) return true
  const enabled = enabledModules()
  return required.some(m => enabled.has(m))
}

// Test-only reset — do not call from production code.
export function _resetEnabledModulesCache(): void {
  enabledModulesCache = null
  licenseModulesOverride = null
}

const READ_ONLY_ROLES: ReadonlySet<Role> = new Set<Role>(['auditor', 'read-only', 'qc'])
const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS'])

export const AUDITOR_READ_ONLY = {
  error: 'auditor_read_only',
  message: 'Auditors have read-only access to Clinical Writing.',
} as const

/**
 * preHandler factory — returns a Fastify hook that 401s if unauthenticated and
 * 403s if the user doesn't satisfy both the role + module gates.
 *
 * Usage:
 *   app.get('/documents', { preHandler: requireAuth({ modules: ['A'] }) }, handler)
 *   app.post('/admin/users', { preHandler: requireAuth({ roles: ['admin'] }) }, handler)
 */
export function requireAuth(opts: {
  roles?: Role[]
  modules?: ModuleKey[]
  /** For a route that changes Clinical Writing data without declaring module A: the read-only rule still applies. */
  clinicalWriting?: boolean
} = {}): preHandlerHookHandler {
  const requiredRoles = opts.roles ?? []
  const requiredModules = opts.modules ?? []
  const clinicalWriting = opts.clinicalWriting === true || requiredModules.includes('A')

  return async (request: FastifyRequest, reply: FastifyReply) => {
    // Deployment-level kill-switch runs before auth so disabled modules
    // return 503 regardless of whether the caller is signed in.
    if (!isModuleEnabled(requiredModules)) {
      reply.code(503).send({
        error: 'module_disabled',
        message: `Module(s) ${requiredModules.join(',')} are not enabled on this deployment`,
        enabledModules: Array.from(enabledModules()).sort(),
      })
      return reply
    }

    const user = request.user
    if (!user) {
      reply.code(401).send({ error: 'unauthenticated', message: 'Authentication required' })
      return reply
    }

    // An auditor only ever reads Clinical Writing. Every route with this module
    // comes through here, so a new one can't forget the rule.
    if (clinicalWriting && onlyRolesIn(user, READ_ONLY_ROLES) && !READ_METHODS.has(request.method)) {
      reply.code(403).send(AUDITOR_READ_ONLY)
      return reply
    }

    if (!hasRole(user, requiredRoles)) {
      reply.code(403).send({
        error: 'forbidden',
        message: `Role '${rolesOf(user).join(', ')}' lacks required role (needs one of: ${requiredRoles.join(', ')})`,
      })
      return reply
    }

    if (!hasModuleAccess(user, requiredModules)) {
      reply.code(403).send({
        error: 'forbidden',
        message: `User lacks access to any of required modules: ${requiredModules.join(', ')}`,
      })
      return reply
    }
  }
}
