// Auth Fastify plugin — wires @fastify/cookie, @fastify/jwt, the SSO provider,
// and the auth routes. Decorates `app.sso` and request.user.
//
// Depends on: prisma plugin (session persistence), audit plugin (login audit),
// cookie plugin (session cookie storage). Register this AFTER those.

import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'
import fastifyJwt from '@fastify/jwt'
import { createSsoProvider, type SsoProvider } from './sso.js'
import { authRoutes } from './routes.js'
import { invitationRoutes } from './invitation-routes.js'
import { passwordAuthRoutes } from './password-routes.js'
import { mailerPlugin } from '../mailer/mailer.js'
import { SESSION_COOKIE_NAME, type SessionClaims } from './jwt.js'
import type { AuthenticatedUser, Capability, ModuleKey, Role } from './rbac.js'
import { ACTIVE_ROLE_HEADER, withActiveRole } from './active-role.js'
import { markViaAccountSwitcher } from '../audit/plugin.js'

// The signed-in identity from a User row: every role the user holds (primary first, then any
// additional one — rights are the union, see rbac.ts), capabilities, modules and tenant.
function toAuthUser(u: { id: string; email: string; role: string; additionalRoles?: string[] | null; capabilities: string[]; modules: string[]; tenantId: string | null }): AuthenticatedUser {
  return {
    id: u.id,
    email: u.email,
    role: u.role as Role,
    roles: [u.role, ...(u.additionalRoles ?? []).filter(r => r !== u.role)] as Role[],
    capabilities: u.capabilities as Capability[],
    modules: u.modules as ModuleKey[],
    tenantId: u.tenantId ?? null,
  }
}

const authPlugin: FastifyPluginAsync = async (app) => {
  const jwtSecret = await app.secrets.getSecret('JWT_SECRET')
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters')
  }

  await app.register(fastifyJwt, {
    secret: jwtSecret,
    cookie: {
      cookieName: SESSION_COOKIE_NAME,
      signed: false,
    },
    sign: {
      expiresIn: app.env.JWT_EXPIRY,
    },
  })

  const sso: SsoProvider = createSsoProvider({
    provider: app.env.SSO_PROVIDER,
    workosApiKey: process.env.WORKOS_API_KEY,
    workosClientId: process.env.WORKOS_CLIENT_ID,
  })
  app.decorate('sso', sso)

  // AUTH_BYPASS_EMAIL (demo + dev only) — mirrors the SPA's VITE_BYPASS_AUTH
  // flag on the server side. When set, any request without a valid session
  // cookie is treated as the named user. Keeps the demo prototype usable
  // without the SSO roundtrip (which requires an IdP that we don't have
  // provisioned yet). MUST be unset once WorkOS lands.
  const BYPASS_EMAIL = (process.env.AUTH_BYPASS_EMAIL ?? '').trim().toLowerCase() || null
  // A production server never runs without real sign-in by accident: the demo install opts in explicitly.
  if (BYPASS_EMAIL && process.env.NODE_ENV === 'production' && process.env.ALLOW_AUTH_BYPASS_IN_PRODUCTION !== 'true') {
    throw new Error('AUTH_BYPASS_EMAIL is set on a production server. Unset it, or set ALLOW_AUTH_BYPASS_IN_PRODUCTION=true on a demo install only.')
  }
  if (BYPASS_EMAIL) {
    app.log.warn(
      { bypassEmail: BYPASS_EMAIL },
      'AUTH_BYPASS_EMAIL is set — all unauthenticated requests resolve as this user. Do NOT use in production.',
    )
  }

  // COLLAB_SYSTEM_TOKEN — shared secret the Yjs collab sidecar (apps/
  // collab-server) sends on X-System-Token when persisting a doc.
  // Lets the sidecar's unauthenticated process write via normal
  // requireAuth-gated routes. Resolves to a synthetic 'system:collab'
  // user with admin + tenantId=null (platform-admin equivalence) so
  // module gates pass.
  const COLLAB_SYSTEM_TOKEN = (process.env.COLLAB_SYSTEM_TOKEN ?? '').trim() || null

  // Decode the session cookie on every request (silent — unauth routes stay
  // open). requireAuth() enforces the gate for protected routes.
  app.addHook('onRequest', async (request) => {
    try {
      // --- System-token path (collab sidecar) ---------------------------
      // Checked first so the sidecar never pays the Prisma lookup for a
      // real user.
      if (COLLAB_SYSTEM_TOKEN) {
        const header = request.headers['x-system-token']
        const presented = Array.isArray(header) ? header[0] : header
        if (presented && presented === COLLAB_SYSTEM_TOKEN) {
          // The sidecar names the author whose edit it is saving. The request
          // then runs as that user, so the usual checks apply to them: an
          // active R row or being the assignee, the status lock, and their own
          // section lock. An unknown or inactive user leaves it unauthenticated.
          const actingHeader = request.headers['x-acting-user']
          const actingId = Array.isArray(actingHeader) ? actingHeader[0] : actingHeader
          if (actingId) {
            const acting = await app.prisma.user.findUnique({ where: { id: actingId } })
            if (acting && acting.status === 'active') {
              request.user = toAuthUser(acting)
            }
            return
          }
          // No acting user: the synthetic sidecar identity, which may not
          // change document content (see actorCanEditDocumentContent).
          request.user = {
            id: 'system:collab',
            email: 'collab-sidecar@localhost',
            role: 'tenant-admin',
            capabilities: [],
            modules: ['A', 'B', 'C', 'D', 'E'],
            tenantId: null,
          }
          return
        }
      }

      // --- Demo persona path (dev/demo only) ------------------------------
      // The SPA's "Switch persona" menu sends X-Demo-Persona: <User.id> so the
      // data the API returns matches the persona on screen. Honoured ONLY while
      // AUTH_BYPASS_EMAIL is set — that flag already means "no real auth" — so
      // it adds nothing once the bypass is unset in staging/prod. Unknown or
      // inactive ids fall through to the normal paths below.
      if (BYPASS_EMAIL) {
        const header = request.headers['x-demo-persona']
        const personaId = Array.isArray(header) ? header[0] : header
        if (personaId) {
          const persona = await app.prisma.user.findUnique({ where: { id: personaId } })
          if (persona && persona.status === 'active') {
            request.user = toAuthUser(persona)
            markViaAccountSwitcher(request)
            return
          }
        }
      }

      const token = request.cookies[SESSION_COOKIE_NAME]
      if (token) {
        const claims = await request.jwtVerify<SessionClaims>()
        // @fastify/jwt's jwtVerify() also assigns the decoded token to
        // request.user. Clear it: identity must come from the Session + User
        // rows below, otherwise a revoked/expired session or an inactive user
        // would still authenticate with the role baked into the JWT.
        ;(request as { user?: unknown }).user = undefined

        // Re-load the user so revocations and role changes propagate without
        // waiting for token expiry. If the Session row is gone or revoked,
        // treat the request as anonymous.
        const session = await app.prisma.session.findUnique({ where: { id: claims.jti } })
        if (session && !session.revokedAt && session.expiresAt >= new Date()) {
          const dbUser = await app.prisma.user.findUnique({ where: { id: claims.sub } })
          if (dbUser && dbUser.status === 'active') {
            request.user = toAuthUser(dbUser)
            request.authClaims = claims
            return
          }
        }
      }

      // Fallback — demo bypass. Only engages if no valid session was
      // established above AND AUTH_BYPASS_EMAIL is set. The X-Demo-Persona
      // path at line ~88 already handled the persona-switcher case and
      // returned early; this is the final AUTH_BYPASS_EMAIL fallback for
      // requests without a valid session or persona.
      if (BYPASS_EMAIL && !request.user) {
        const dbUser = await app.prisma.user.findUnique({ where: { email: BYPASS_EMAIL } })
        if (dbUser && dbUser.status === 'active') {
          request.user = toAuthUser(dbUser)
        }
      }
    } catch {
      // Invalid/expired token → fall through to bypass if configured.
      if (BYPASS_EMAIL && !request.user) {
        const dbUser = await app.prisma.user.findUnique({ where: { email: BYPASS_EMAIL } })
        if (dbUser && dbUser.status === 'active') {
          request.user = toAuthUser(dbUser)
        }
      }
    }
  })

  // Active role: a user holding two roles works as the one picked in the top bar (X-Active-Role).
  // Runs after the identity hook above, whichever path resolved the user. See active-role.ts.
  app.addHook('onRequest', async (request) => {
    if (request.user && !request.user.id.startsWith('system:')) {
      request.user = withActiveRole(request.user, request.headers[ACTIVE_ROLE_HEADER])
    }
  })

  // Activity: any successful request by a signed-in person counts as using the
  // app, so lastActiveAt follows use, not just sign-in (a session lasts 24h).
  // The inactivity sweep reads it, so someone working in the app is never
  // treated as inactive. Written at most once a minute per user; synthetic
  // system callers (system:*) don't count.
  const ACTIVITY_WRITE_EVERY_MS = 60_000
  const lastActivityWrite = new Map<string, number>()
  app.addHook('onResponse', async (request, reply) => {
    const user = request.user
    if (!user || user.id.startsWith('system:') || reply.statusCode >= 400) return
    const now = Date.now()
    if (now - (lastActivityWrite.get(user.id) ?? 0) < ACTIVITY_WRITE_EVERY_MS) return
    lastActivityWrite.set(user.id, now)
    await app.prisma.user.updateMany({
      where: { id: user.id, OR: [{ lastActiveAt: null }, { lastActiveAt: { lt: new Date(now - ACTIVITY_WRITE_EVERY_MS) } }] },
      data:  { lastActiveAt: new Date(now) },
    }).catch(err => request.log.warn({ err }, 'could not record user activity'))
  })

  // Mailer must be in place before password-auth routes (reset emails).
  // Safe to register at this scope: no routes outside this plugin reach
  // for app.mailer yet, and this plugin runs after env/secrets are ready.
  await app.register(mailerPlugin)

  await app.register(authRoutes)
  await app.register(invitationRoutes)
  await app.register(passwordAuthRoutes)
}

declare module 'fastify' {
  interface FastifyInstance {
    sso: SsoProvider
  }
  interface FastifyRequest {
    authClaims?: SessionClaims
  }
}

// Teach @fastify/jwt what our session payload + request.user look like so
// handlers get a strongly-typed request.user without the module-augmentation
// collision that comes from redeclaring it on FastifyRequest directly.
declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: SessionClaims
    user: AuthenticatedUser
  }
}

export default fp(authPlugin, {
  name: 'auth',
  dependencies: ['prisma', 'audit'],
})
