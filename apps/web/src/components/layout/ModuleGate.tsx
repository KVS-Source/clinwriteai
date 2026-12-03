import { Outlet } from 'react-router-dom'
import { MODULE_SLUG_TO_KEY, isModuleSlugEnabled, type ModuleSlug } from '../../config/modules'
import { isAdminRole, holdsRole } from '../../config/roles'
import { usePlatformStore } from '../../platform/store/platformStore'
import { ModuleDisabledScreen } from './ModuleDisabledScreen'
import { ModuleNoAccessScreen } from './ModuleNoAccessScreen'

interface Props { slug: ModuleSlug }

// Route-level guard. Mount this as the `element` of a module's route
// subtree; when the module is in the frozen set, the ModuleDisabledScreen
// shows in place of nested routes. Keeps route definitions mounted so
// bookmarks don't 404 — they just land on a friendly explainer.
//
// Per-user module grant check: a module the signed-in user was not given
// (their profile's module list lacks it) shows the no-access screen.
// Bypasses:
//   - Admin roles (tenant-admin / super-admin) — same as the sidebar rule.
//   - Project Managers — PMs run the account and need to see every module
//     their tenant has licensed, even ones no per-user grant lists for
//     them. holdsRole(…, 'pm') handles multi-role users (a Contributor
//     who is also a PM still gets the PM bypass).
export function ModuleGate({ slug }: Props) {
  const currentUser = usePlatformStore(s => s.currentUser)
  if (!isModuleSlugEnabled(slug)) {
    return <ModuleDisabledScreen slug={slug} />
  }
  const isAdmin = isAdminRole(currentUser.role)
  const isPm    = holdsRole(currentUser, 'pm')
  if (!isAdmin && !isPm && !currentUser.modules.includes(MODULE_SLUG_TO_KEY[slug])) {
    return <ModuleNoAccessScreen slug={slug} />
  }
  return <Outlet />
}
