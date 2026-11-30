// Session sync — makes the SPA's notion of "who am I" come from the API.
//
// Before this, usePlatformStore.currentUser was always a hard-coded demo
// persona (Dr James Hartley, Admin), so a signed-in clinical-writer still saw
// admin menus and admin pages (which then 403'd). On mount we ask the API who
// the session belongs to (/auth/me) and put that user in the store.
//
// The result also drives AuthGuard when sign-in is real (AUTH_BYPASS off):
// 'signed-out' → /sign-in, mustChangePassword → /set-password. In bypass mode
// a failed lookup (offline prototype / MSW-only dev) keeps the demo persona so
// the prototype still works.

import { useEffect, useState } from 'react'
import type { PlatformUser, PlatformUserRole } from '@platform/types'
import { api, ApiError } from '../../api/client'
import { AUTH_BYPASS } from '../../config/auth'
import { applyActiveRole } from '../../config/activeRole'
import { clearPersonaOverride, personaOverrideId, usePlatformStore } from './platformStore'

interface MeResponse {
  id: string
  email: string
  name: string
  role: PlatformUserRole
  roles?: PlatformUserRole[]
  allRoles?: PlatformUserRole[]
  modules: Array<'A' | 'B' | 'C' | 'D' | 'E'>
  status: PlatformUser['status']
  lastActiveAt: string | null
  tenantId?: string | null
  mustChangePassword?: boolean
}

// A user holding two roles works as the one picked in the top bar (config/activeRole.ts).
export function toPlatformUser(me: MeResponse): PlatformUser {
  return applyActiveRole({
    id: me.id,
    name: me.name,
    email: me.email,
    role: me.role,
    roles: me.roles ?? [me.role],
    allRoles: me.allRoles ?? me.roles ?? [me.role],
    modules: me.modules,
    status: me.status,
    lastActive: me.lastActiveAt,
    // Platform admin vs tenant admin is decided on this (null = platform).
    tenantId: me.tenantId ?? null,
  }) as PlatformUser
}

export type SessionStatus = 'pending' | 'signed-in' | 'signed-out'

// Module-level so every <AuthGuard> mount shares one request and a route
// change doesn't re-flash the loading state.
let settled = false
let inflight: Promise<void> | null = null
let status: SessionStatus = 'pending'
let mustChangePassword = false

function syncOnce(): Promise<void> {
  if (settled) return Promise.resolve()
  // A demo persona picked from the top-bar menu wins over the real session
  // (otherwise the switcher would be undone on its own reload). The menu has
  // a "use my real sign-in" action to drop the override. Bypass mode only —
  // with real sign-in the API ignores the persona header.
  // The persona is still looked up: the API answers as it (X-Demo-Persona) with every role it holds, which
  // the role switcher needs. If the API answers as someone else (persona not in the database), keep the
  // persona on screen.
  const pinnedPersona = AUTH_BYPASS ? personaOverrideId() : null
  inflight ??= api
    .get<MeResponse>('/auth/me', { on401: 'throw' })
    .then(me => {
      // The API answered as someone else: it isn't honouring the switch (AUTH_BYPASS_EMAIL unset, or the account
      // is no longer active). Forget the switch and show who the API really says this is, never a stale name.
      if (pinnedPersona && me?.id && me.id !== pinnedPersona) clearPersonaOverride()
      // Ignore anything that isn't a real user payload (e.g. a mock handler).
      if (me?.id && me?.role && Array.isArray(me.modules)) {
        usePlatformStore.getState().setSessionUser(toPlatformUser(me))
        status = 'signed-in'
        mustChangePassword = me.mustChangePassword === true
      } else {
        status = AUTH_BYPASS ? 'signed-in' : 'signed-out'
      }
    })
    .catch(async (err: unknown) => {
      // Being told to slow down says nothing about who this is: ask again rather than treat them as
      // signed out, or (with the bypass) as the default demo admin, who gets sent to /home.
      if (err instanceof ApiError && err.status === 429) {
        await new Promise(resolve => setTimeout(resolve, 5_000))
        inflight = null
        return syncOnce()
      }
      // No session / API down — bypass keeps the demo persona.
      status = AUTH_BYPASS ? 'signed-in' : 'signed-out'
    })
    .finally(() => { if (status !== 'pending') settled = true })
  return inflight
}

export interface SessionState {
  ready: boolean
  status: SessionStatus
  mustChangePassword: boolean
}

/** The session lookup's outcome; `ready` once it has finished (success or failure). */
export function useSession(): SessionState {
  const [ready, setReady] = useState(settled)
  useEffect(() => {
    if (settled) { setReady(true); return }
    let live = true
    void syncOnce().then(() => { if (live) setReady(true) })
    return () => { live = false }
  }, [])
  return { ready, status: ready ? status : 'pending', mustChangePassword: ready && mustChangePassword }
}

/** Returns true once the session lookup has finished (success or failure). */
export function useSessionSync(): boolean {
  return useSession().ready
}

// Test hook — reset module state between tests.
export function _resetSessionSync(): void {
  settled = false
  inflight = null
  status = 'pending'
  mustChangePassword = false
}
