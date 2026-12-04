// Auth routes — login, callback, logout, me.
//
// Flow (mock + WorkOS identical):
//   1. GET /auth/login             → 302 to SSO authorize URL (opaque state cookie set)
//   2. GET /auth/callback?code=... → exchanges code → upserts User + inserts Session
//                                  → sets session cookie → 302 to /
//   3. POST /auth/logout           → revokes Session, clears cookie
//   4. GET /auth/me                → returns the authenticated user (RBAC gate)
//
// State is a short random string tied to a one-shot cookie — defends against
// cross-site callback forgery (CSRF-on-the-SSO-return path).

import type { FastifyPluginAsync } from 'fastify'
import { randomBytes } from 'node:crypto'
import type { User } from '@prisma/client'
import { z } from 'zod'
import { SESSION_COOKIE_NAME, type SessionClaims } from './jwt.js'
import { requireAuth, enabledModules, type ModuleKey, type Role } from './rbac.js'
import { INVITE_COOKIE } from './invitation-routes.js'
import { checkInvitation, hashInvitationToken, TERMS_VERSION } from '../modules/platform/users/invitations.js'
import { transition, type UserStatus } from '../modules/platform/users/status-machine.js'

const SSO_STATE_COOKIE = 'aurora_sso_state'
const SSO_STATE_TTL_SECONDS = 10 * 60

const callbackQuerySchema = z.object({
  code: z.string().min(1),
  state: z.string().min(1),
})

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.get('/auth/login', async (request, reply) => {
    const state = randomBytes(16).toString('hex')
    reply.setCookie(SSO_STATE_COOKIE, state, {
      httpOnly: true,
      secure: app.env.NODE_ENV !== 'development',
      sameSite: 'lax',
      path: '/',
      maxAge: SSO_STATE_TTL_SECONDS,
    })
    // Callback must land on THIS host (the API) — /auth/callback is a
    // Fastify route, not a SPA route. Earlier incarnations constructed
    // this from CORS_ORIGIN (the frontend host) which caused the mock
    // SSO to redirect to demo.clinwrite.ai/auth/callback → SPA 404
    // fallthrough to / → fetch /projects → 401 → /auth/login → infinite
    // bounce (observed in prod as a flashing refresh + /projects 429s
    // from rate-limit tripping on the retry storm).
    const redirectUri = resolveRedirectUri(request)

    // Invitation sign-in: the accept page set aurora_invite. If it still
    // holds a live invitation, sign in AS the invited email. The hint comes
    // from the invitation row, never from the query string, so it can't be
    // used to pick an arbitrary identity.
    let loginHint: string | undefined
    const inviteToken = request.cookies[INVITE_COOKIE]
    if (inviteToken) {
      const invitation = await app.prisma.userInvitation.findUnique({
        where: { tokenHash: hashInvitationToken(inviteToken) },
        include: { user: { select: { email: true, status: true } } },
      })
      if (invitation && checkInvitation(invitation, invitation.user.status).valid) {
        loginHint = invitation.user.email
      }
    }
    const url = await app.sso.getAuthorizationUrl({ state, redirectUri, loginHint })
    return reply.redirect(url)
  })

  app.get('/auth/callback', async (request, reply) => {
    const parsed = callbackQuerySchema.safeParse(request.query)
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_callback', message: 'Missing code/state' })
    }
    const { code, state } = parsed.data

    const expectedState = request.cookies[SSO_STATE_COOKIE]
    if (!expectedState || expectedState !== state) {
      return reply.code(400).send({ error: 'invalid_state', message: 'SSO state mismatch' })
    }
    reply.clearCookie(SSO_STATE_COOKIE, { path: '/' })

    const identity = await app.sso.exchangeCode({ code, state, redirectUri: resolveRedirectUri(request) })

    // Resolve the user. Sign-in never changes a user's status on its own:
    //   - active    → normal sign-in.
    //   - invited   → only with a live invitation link whose token (carried in
    //                 the aurora_invite cookie) belongs to THIS user; that
    //                 accepts T&C and activates the account (AC-PM-007).
    //   - suspended / deprovisioned → refused.
    // Unknown emails are created as 'read-only' with no module access — an
    // admin must grant modules/role explicitly. Keeps zero-trust:
    // "logged in" ≠ "authorized to see anything".
    const existing = await app.prisma.user.findFirst({
      where: { email: { equals: identity.email, mode: 'insensitive' } },
    })
    const inviteToken = request.cookies[INVITE_COOKIE]
    if (inviteToken) reply.clearCookie(INVITE_COOKIE, { path: '/', ...(app.env.SESSION_COOKIE_DOMAIN && { domain: app.env.SESSION_COOKIE_DOMAIN }) })

    let user: User
    if (!existing) {
      user = await app.prisma.user.create({
        data: {
          email: identity.email,
          name: identity.name,
          role: 'read-only',
          modules: [],
          ssoSubject: identity.subject,
          tenantId: identity.tenantId ?? null,
          status: 'active',
          lastActiveAt: new Date(),
        },
      })
    } else if (existing.status === 'active') {
      user = await app.prisma.user.update({
        where: { id: existing.id },
        data: { ssoSubject: identity.subject, lastActiveAt: new Date() },
      })
    } else if (existing.status === 'invited') {
      const invitation = inviteToken
        ? await app.prisma.userInvitation.findUnique({ where: { tokenHash: hashInvitationToken(inviteToken) } })
        : null
      const check = checkInvitation(invitation, existing.status)
      if (!invitation || invitation.userId !== existing.id || !check.valid) {
        await app.audit.append({
          timestamp: new Date().toISOString(),
          actorId: existing.id,
          action: 'user.invitation.accept_failed',
          entityType: 'user',
          entityId: existing.id,
          details: { reason: !inviteToken ? 'no_invitation_token' : !invitation || invitation.userId !== existing.id ? 'token_mismatch' : check.valid ? 'unknown' : check.reason },
          ipAddress: request.ip ?? null,
        })
        return reply.code(403).send({
          error: 'invitation_required',
          message: 'Open the invitation link you were sent and accept the terms before signing in',
        })
      }
      const accepted = transition(existing.status as UserStatus, 'accept')
      if (!accepted.ok) return reply.code(403).send({ error: 'forbidden', message: 'Account cannot be activated' })
      const now = new Date()
      const [activated] = await app.prisma.$transaction([
        app.prisma.user.update({
          where: { id: existing.id },
          data: {
            status: accepted.to,
            ssoSubject: identity.subject,
            lastActiveAt: now,
            termsAcceptedAt: now,
            termsVersion: TERMS_VERSION,
          },
        }),
        app.prisma.userInvitation.update({ where: { id: invitation.id }, data: { acceptedAt: now } }),
      ])
      user = activated
      await app.audit.append({
        timestamp: now.toISOString(),
        actorId: existing.id,
        action: 'user.invitation.accept',
        entityType: 'user',
        entityId: existing.id,
        details: { email: existing.email, termsVersion: TERMS_VERSION },
        ipAddress: request.ip ?? null,
      })
    } else {
      return reply.code(403).send({
        error: 'account_disabled',
        message: `This account is ${existing.status}. Contact your administrator.`,
      })
    }

    const session = await app.prisma.session.create({
      data: {
        userId: user.id,
        token: randomBytes(16).toString('hex'),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        ipAddress: request.ip ?? null,
        userAgent: request.headers['user-agent'] ?? null,
      },
    })

    const claims: SessionClaims = {
      sub: user.id,
      email: user.email,
      role: user.role as Role,
      modules: user.modules as ModuleKey[],
      tenantId: user.tenantId,
      jti: session.id,
    }

    const token = await reply.jwtSign(claims)
    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      secure: app.env.NODE_ENV !== 'development',
      // SameSite=lax works for the single-origin dev case (localhost:5173 →
      // localhost:3001 is same-site under the eTLD+1 rule). For prod/demo
      // where web + API live on different subdomains (demo.clinwrite.ai +
      // api.clinwrite.ai), the Domain attribute below widens the cookie to
      // both subdomains so SameSite=lax still delivers it.
      sameSite: 'lax',
      ...(app.env.SESSION_COOKIE_DOMAIN && { domain: app.env.SESSION_COOKIE_DOMAIN }),
      path: '/',
      maxAge: 24 * 60 * 60,
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: user.id,
      action: 'auth.login',
      entityType: 'session',
      entityId: session.id,
      details: { email: user.email, provider: app.env.SSO_PROVIDER },
      ipAddress: request.ip ?? null,
    })

    return reply.redirect(app.env.CORS_ORIGIN)
  })

  app.post('/auth/logout', { preHandler: requireAuth() }, async (request, reply) => {
    const user = request.user!
    const jti = request.authClaims?.jti
    if (jti) {
      await app.prisma.session.update({
        where: { id: jti },
        data: { revokedAt: new Date() },
      }).catch(() => undefined)  // Session may already be revoked; idempotent.
    }
    // ClearCookie must match the attrs we set — otherwise the browser
    // keeps a residual cookie with the Domain set.
    reply.clearCookie(SESSION_COOKIE_NAME, {
      path: '/',
      ...(app.env.SESSION_COOKIE_DOMAIN && { domain: app.env.SESSION_COOKIE_DOMAIN }),
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: user.id,
      action: 'auth.logout',
      entityType: 'session',
      entityId: jti ?? 'unknown',
      details: { email: user.email },
      ipAddress: request.ip ?? null,
    })

    return { ok: true }
  })

  // The SPA needs the display fields too (it can't derive a name or status
  // from the JWT claims), so enrich the authorization view with the profile.
  // name + initials are what the UI shows as "you": the server records comments,
  // signatures and audit entries under this same identity. mustChangePassword
  // lets the SPA keep a temp-password session on the set-password screen across
  // a reload, not just straight after /auth/password-login.
  app.get('/auth/me', { preHandler: requireAuth() }, async (request, reply) => {
    // Who is signed in changes with sign-in, sign-out and the account switcher: never answer from a cache.
    reply.header('Cache-Control', 'private, no-store')
    const user = request.user!
    const profile = await app.prisma.user
      .findUnique({
        where: { id: user.id },
        select: { name: true, initials: true, status: true, lastActiveAt: true, mustChangePassword: true, role: true, additionalRoles: true },
      })
      .catch(() => null)                       // synthetic users (e.g. the collab sidecar) have no row
    const name = profile?.name ?? user.email
    // role / roles are the role this request runs as (X-Active-Role, see active-role.ts); allRoles is
    // every role the user holds, primary first, so the top bar can offer the switch.
    const allRoles = profile?.role
      ? [profile.role, ...(profile.additionalRoles ?? []).filter(r => r !== profile.role)]
      : (user.roles ?? [user.role])
    return {
      ...user,
      allRoles,
      name,
      initials: profile?.initials ?? initialsOf(name),
      status: profile?.status ?? 'active',
      lastActiveAt: profile?.lastActiveAt?.toISOString() ?? null,
      mustChangePassword: profile?.mustChangePassword ?? false,
      // Modules this install is licensed for (Phase 2 — the web client
      // reads this instead of VITE_MODULES_ENABLED env). The signed-JWT
      // licence subsystem populates this on boot + after every import.
      enabledModules: Array.from(enabledModules()).sort(),
    }
  })

  // Demo "Switch persona" list. /admin/users is admin-only, so a contributor
  // persona used to fall back to a hardcoded fixture with different names.
  // This lists the same users the platform admin sees, to any persona, but
  // only while AUTH_BYPASS_EMAIL is set (dev/demo — already "no real auth").
  // Elsewhere the route answers 404. Display fields only.
  app.get('/auth/demo-personas', { preHandler: requireAuth() }, async (_request, reply) => {
    if (!(process.env.AUTH_BYPASS_EMAIL ?? '').trim()) return reply.code(404).send({ error: 'not_found' })
    // Only accounts the switcher can act as: the auth plugin refuses an inactive persona.
    const users = await app.prisma.user.findMany({
      where: { status: 'active' },
      orderBy: { createdAt: 'desc' },
      select: { id: true, name: true, email: true, role: true, additionalRoles: true, modules: true, status: true, lastActiveAt: true, tenantId: true },
    })
    // roles: every role held, primary first, so the switcher can file a Contributor + PM under Project Managers
    // and show both.
    return users.map(({ lastActiveAt, additionalRoles, ...u }) => ({
      ...u,
      roles: [u.role, ...(additionalRoles ?? []).filter(r => r !== u.role)],
      lastActive: lastActiveAt?.toISOString() ?? null,
    }))
  })
}

function resolveRedirectUri(request: { protocol: string; hostname: string; headers: Record<string, unknown> }): string {
  // SSO callback happens on the API host (/auth/callback is a Fastify
  // route). Build from the request's own origin so the mock SSO returns
  // to the API, not the frontend. Honour X-Forwarded-Proto when behind
  // nginx-tls so we don't downgrade to http.
  if (process.env.WORKOS_REDIRECT_URI) return process.env.WORKOS_REDIRECT_URI
  const forwardedProto = (request.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim()
  const forwardedHost = (request.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim()
  const proto = forwardedProto ?? request.protocol
  const host = forwardedHost ?? request.hostname
  return `${proto}://${host}/auth/callback`
}

// "Mr Rohan Iyer" -> "RI": first letters of the first two words that aren't a title.
export function initialsOf(name: string): string {
  return name
    .split(/[\s@.]+/)
    .filter(w => w && !/^(dr|mr|mrs|ms|prof)$/i.test(w))
    .slice(0, 2)
    .map(w => w[0]!.toUpperCase())
    .join('')
}
