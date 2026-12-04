// Signing in or out changes who this browser is, in every tab. A persona picked in the demo account switcher
// is remembered in browser storage and sent on every request (X-Demo-Persona), and the API answers as that
// persona even over a real session. It used to survive sign-out (except the switcher's own Log out) and
// sign-in, so after signing in as someone else the screen still showed the account picked before. Every
// sign-in and sign-out now forgets it, and tells the other open tabs, which reload as the new account.

import { clearPersonaOverride } from './platformStore'
import { forgetLastUser, forgetSignedInUser } from '../../config/activeRole'

export const SESSION_CHANGED_KEY = 'clinwrite.session.changedAt'

function announce() {
  try { window.localStorage.setItem(SESSION_CHANGED_KEY, String(Date.now())) } catch { /* ignore */ }
}

/** Sign-out: forget the switched account and this user's role choice, and tell the other tabs. */
export function endClientSession() {
  clearPersonaOverride()
  forgetSignedInUser()
  announce()
}

/** Signed in (the API has set the new session): forget any switched account and the previous user, and tell the other tabs. */
export function startClientSession() {
  clearPersonaOverride()
  forgetLastUser()
  announce()
}

/** Another tab signed in or out: this tab is no longer who it shows, so forget its switched account and reload. */
export function watchSessionChanges(reload: () => void = () => window.location.reload()): () => void {
  if (typeof window === 'undefined') return () => undefined
  const onStorage = (e: StorageEvent) => {
    if (e.key !== SESSION_CHANGED_KEY || e.newValue === null) return
    try { window.sessionStorage.removeItem('clinwrite.demo.currentUserId') } catch { /* ignore */ }
    reload()
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
