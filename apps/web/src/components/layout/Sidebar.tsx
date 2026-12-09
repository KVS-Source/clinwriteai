import { useMemo, useRef, useState, type ReactNode } from 'react'
import { NavLink, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { MonoLabel } from '../ui'
import { GearIcon } from '../ui/GearIcon'
import { usePlatformStore } from '../../platform/store'
import { MODULE_LABELS, MODULE_SLUG_TO_KEY, isModuleEnabled, type ModuleSlug } from '../../config/modules'
import { isAdminRole, holdsRole } from '../../config/roles'
import { useShowProjectCrm } from '../../hooks/useProjectCrmAccess'
import { projectsApi } from '../../api/projects'
import { useProjectStore } from '../../store'
import type { Project } from '@platform/types'

// Module accent colours — design-system.md Decision 10 (Platform = navy per PM00 §7 rule 1)
const MODULE_COLOURS: Record<string, string> = {
  'clinical-writing':    '#2563EB',
  'scientific-writing':  '#0D9488',
  'medical-writing':     '#7C3AED',
  'regulatory-writing':  '#B0200D',
  'ideation-publishing': '#D97706',
  'platform':            '#1A3C5E',
}

// Platform section nav — items land as their sPM screens are built (PM00 §4).
// Each entry is {labelKey, href, roles} — filtered client-side against currentUser.role.
// `labelKey` is resolved via `t(…)` in the component so switching languages
// updates every nav row in one go.
interface PlatformNavItem { labelKey: string; href: string; roles: readonly ('admin')[]; icon: ReactNode }
const PLATFORM_NAV: PlatformNavItem[] = [
  { labelKey: 'component.sidebar.platform_user_management',      href: '/admin/users',               roles: ['admin'] as const, icon: <UsersIcon /> },
  { labelKey: 'component.sidebar.platform_audit_trail',          href: '/admin/audit',               roles: ['admin'] as const, icon: <ClipboardIcon /> },
  // RACI Matrix and Subscription are hidden from the IT Admin nav (pages and routes stay).
  // Master Library (content standards) deliberately absent from the IT
  // Admin nav — admins are system operators, not content owners. The
  // Master Library sidebar entry lives in MASTER_LIBRARY_NAV below and
  // shows for non-admin roles (PM, contributor, author, auditor).
  { labelKey: 'component.sidebar.platform_notifications',        href: '/notifications',             roles: ['admin'] as const, icon: <BellIcon /> },
  { labelKey: 'component.sidebar.platform_services',             href: '/services',                  roles: ['admin'] as const, icon: <LayersIcon /> },
  // Settings sits last, below Services.
  { labelKey: 'component.sidebar.platform_admin_panel',          href: '/admin',                     roles: ['admin'] as const, icon: <GearIcon /> },
  // Reports moved to the PM nav. Subscription removed entirely — the
  // concept lives inside the Licensing tab now (signed JWT carries plan +
  // renewal); the /admin/subscription URL redirects to /admin.
]
// Master Library — single entry for non-admin users (PM = content
// admin, contributor / author / auditor = readers). Replaces the old
// LIBRARY_NAV pair; the unified shell at /master-library has horizontal
// tabs for Master Documents, Best Practices, Templates, AI Prompts,
// Checklists, ICH Frameworks, and Doc Type Policies.
const MASTER_LIBRARY_NAV: { labelKey: string; href: string; icon: ReactNode }[] = [
  { labelKey: 'component.sidebar.platform_master_library', href: '/master-library', icon: <BookIcon /> },
]
// A PM doesn't get the Platform section but can read their projects' audit trail and manages the TA tags
// (content standards, not IT admin — moved off the IT Admin nav).
const PM_NAV: { labelKey: string; href: string; icon: ReactNode }[] = [
  { labelKey: 'component.sidebar.platform_audit_trail', href: '/admin/audit', icon: <ClipboardIcon /> },
  { labelKey: 'component.sidebar.platform_ta_tags',     href: '/admin/taxonomy', icon: <TagIcon /> },
  // Reports cover the projects the PM manages (moved off the IT Admin nav).
  { labelKey: 'component.sidebar.platform_reports',     href: '/reports',        icon: <ChartIcon /> },
]
// Super Admin section retired 2026-11-19 — per-customer installs don't
// use the multi-tenant / rate-card surface. Module + feature enablement
// now flows from the signed licensing token (migration 92) shown on
// Settings → Licensing. The screens (SuperAdminPanel, TenantDirectory,
// RateCardAdmin) + their API routes stay on disk for now; the sidebar
// entry is gone and the URLs redirect to a 404 in router/index.tsx.
const SUPER_ADMIN_NAV: PlatformNavItem[] = []

// NavLink matches by path prefix, so "/admin" would stay highlighted on
// "/admin/users" (and "/library" on "/library/best-practices", ...). Items whose
// path is a prefix of another item's path must match exactly (`end`) so only
// the page you're actually on is highlighted.
const ALL_NAV_HREFS = [...PLATFORM_NAV, ...SUPER_ADMIN_NAV].map(i => i.href)
const needsExactMatch = (href: string) => ALL_NAV_HREFS.some(other => other !== href && other.startsWith(`${href}/`))

function HomeIcon()   { return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M2 6.5L8 2l6 4.5V14H2V6.5Z"/></svg> }
function FolderIcon() { return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1.5 4.5h4l1.5 2h7.5v7h-13V4.5Z"/></svg> }
function ChatIcon()   { return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M1.5 1.5h13v9h-7l-4 4V10.5h-2V1.5Z"/></svg> }
function ShieldIcon() { return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M8 1.5l5.5 2.5v4c0 3-2.5 5.5-5.5 6.5C5 13.5 2.5 11 2.5 8V4L8 1.5Z"/></svg> }
function GridIcon()   { return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="1.5" y="1.5" width="5" height="5" rx="1"/><rect x="9.5" y="1.5" width="5" height="5" rx="1"/><rect x="1.5" y="9.5" width="5" height="5" rx="1"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/></svg> }

const icon16 = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' } as const
function UsersIcon()       { return <svg {...icon16}><circle cx="6" cy="5.5" r="2.5"/><path d="M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M10.5 3.3a2.4 2.4 0 010 4.4M12 9.8c1.6.5 2.5 1.8 2.5 3.7"/></svg> }
function ClipboardIcon()   { return <svg {...icon16}><rect x="3" y="2.5" width="10" height="11.5" rx="1.5"/><path d="M6 2.5v-1h4v1M5.5 7h5M5.5 9.5h5M5.5 12h3"/></svg> }
function TagIcon()         { return <svg {...icon16}><path d="M1.5 2.5h6l7 7-5 5-7-7v-5Z"/><circle cx="5" cy="6" r="1"/></svg> }
function BellIcon()        { return <svg {...icon16}><path d="M3.5 11.5V7a4.5 4.5 0 019 0v4.5l1 1.5h-11l1-1.5ZM6.5 14.5h3"/></svg> }
function BookIcon()        { return <svg {...icon16}><path d="M2 3h4a2 2 0 012 2v9a1.5 1.5 0 00-1.5-1.5H2V3ZM14 3h-4a2 2 0 00-2 2v9a1.5 1.5 0 011.5-1.5H14V3Z"/></svg> }
function LayersIcon()      { return <svg {...icon16}><path d="M8 1.8l6.5 3.4L8 8.6 1.5 5.2 8 1.8ZM1.5 8.2L8 11.6l6.5-3.4M1.5 11l6.5 3.4 6.5-3.4"/></svg> }
function ChartIcon()       { return <svg {...icon16}><path d="M2 14V2M2 14h12M5 11V8M8.5 11V5M12 11V7"/></svg> }
// ShieldCheckIcon / BuildingIcon / ReceiptIcon retired with the
// Super Admin section (2026-11-19). Add them back if sidebar entries
// need the glyphs again.
function ChevronsLeftIcon({ flip }: { flip?: boolean }) {
  return <svg {...icon16} style={flip ? { transform: 'rotate(180deg)' } : undefined}><path d="M9 4L5 8l4 4M13 4L9 8l4 4"/></svg>
}

// ---- Collapsed rail building blocks --------------------------------------------------------
// Labels are hidden on the rail, so every control gets a hover/focus tooltip. It is positioned with
// `fixed` because the rail scrolls vertically, which would clip an absolutely positioned tooltip.
// Only one tooltip at a time: showing one dismisses whichever was open (e.g. a focused icon while hovering another).
let dismissActiveTip: (() => void) | null = null

function RailTip({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const show = () => {
    const r = box.current?.getBoundingClientRect()
    if (!r) return
    if (dismissActiveTip && dismissActiveTip !== hide) dismissActiveTip()
    dismissActiveTip = hide
    setPos({ top: r.top + r.height / 2, left: r.right + 10 })
  }
  const hide = () => { setPos(null); if (dismissActiveTip === hide) dismissActiveTip = null }
  return (
    <div ref={box} className="relative flex" onMouseEnter={show} onMouseLeave={hide} onFocus={show} onBlur={hide} onClick={hide}>
      {children}
      {pos && (
        <span
          role="tooltip"
          data-rail-tip
          className="pointer-events-none fixed z-[60] -translate-y-1/2 whitespace-nowrap rounded-md bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-white shadow-lg ring-1 ring-slate-700"
          style={{ top: pos.top, left: pos.left }}
        >
          {label}
          {hint && <span className="block text-[10px] font-normal text-slate-400">{hint}</span>}
        </span>
      )}
    </div>
  )
}

const RAIL_BTN = 'relative flex h-10 w-10 flex-none items-center justify-center rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400'

function RailLink({ to, end, label, icon, accent, data }: {
  to: string; end?: boolean; label: string; icon: ReactNode; accent: string; data?: Record<string, string>
}) {
  return (
    <RailTip label={label}>
      <NavLink
        to={to}
        end={end}
        aria-label={label}
        {...data}
        className={({ isActive }) => `${RAIL_BTN} ${isActive ? 'text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-100'}`}
        style={({ isActive }) => (isActive ? { backgroundColor: `${accent}40` } : undefined)}
      >
        {({ isActive }) => (
          <>
            {isActive && <span className="absolute -left-3 top-2 bottom-2 w-[3px] rounded-r-full" style={{ backgroundColor: accent }} />}
            <span style={{ color: isActive ? '#fff' : undefined }}>{icon}</span>
          </>
        )}
      </NavLink>
    </RailTip>
  )
}

const RailDivider = () => <div className="my-2 h-px w-6 flex-none bg-slate-700" aria-hidden="true" />

// Projects dropdown — collapsible list of the user's assigned projects.
// Modeled on the GenRAC "Assessment Cycles" picker: header with
// active/closed counts, a dropdown button that defaults to the project
// the user is currently inside, expanding to the full assigned list.
// Does NOT replace the "All Projects" link above it — the dropdown is
// a one-click switcher for day-to-day work.
function ProjectsDropdown({ activeProjectId }: { activeProjectId: string | null }) {
  const navigate = useNavigate()
  const setActiveProject = useProjectStore(s => s.setActiveProject)
  // Last-selected project (persists across routes, even on /projects where
  // there's no activeProjectId in the URL). Mirrors the GenRAC dropdown's
  // always-shows-something behaviour.
  const storedActive = useProjectStore(s => s.activeProject)
  const [open, setOpen] = useState(false)
  const { data: projects = [], isLoading } = useQuery({
    queryKey: ['sidebar-projects'],
    queryFn:  () => projectsApi.list(),
    staleTime: 60_000,
  })

  const { active, closed } = useMemo(() => {
    let a = 0, c = 0
    for (const p of projects) { if (p.status === 'closed') c += 1; else a += 1 }
    return { active: a, closed: c }
  }, [projects])

  // Which project the dropdown "shows" — prefer the URL's active project,
  // then the store's remembered one, then the first project in the list.
  const displayProject: Project | null = useMemo(() => {
    if (activeProjectId) {
      const fromUrl = projects.find(p => p.id === activeProjectId)
      if (fromUrl) return fromUrl
    }
    if (storedActive) {
      const fromStore = projects.find(p => p.id === storedActive.id)
      if (fromStore) return fromStore
    }
    return projects[0] ?? null
  }, [projects, activeProjectId, storedActive])

  // Display project first; the rest sort by shortTitle.
  const sorted = useMemo(() => {
    const byTitle = (x: Project, y: Project) => (x.shortTitle ?? '').localeCompare(y.shortTitle ?? '')
    if (!displayProject) return projects.slice().sort(byTitle)
    const rest = projects.filter(p => p.id !== displayProject.id).sort(byTitle)
    return [displayProject, ...rest]
  }, [projects, displayProject])

  const buttonLabel = displayProject ? displayProject.shortTitle : 'Select a project'

  return (
    <div className="mt-3" data-sidebar-section="projects-dropdown">
      <div className="mb-1.5 px-2.5">
        <MonoLabel className="text-slate-500">Projects</MonoLabel>
      </div>
      {!isLoading && (projects.length > 0) && (
        <div className="mb-1.5 px-2.5 font-mono text-[10px] text-slate-500">
          Active — {active} · Closed — {closed}
        </div>
      )}

      {isLoading && (
        <div className="px-2.5 text-[11px] text-slate-500">Loading…</div>
      )}

      {!isLoading && projects.length === 0 && (
        <div className="px-2.5 text-[11px] text-slate-500">No projects assigned</div>
      )}

      {projects.length > 0 && (
        <>
          <button
            type="button"
            onClick={() => setOpen(v => !v)}
            data-projects-dropdown-toggle
            aria-expanded={open}
            className="flex w-full items-center justify-between gap-2 rounded-md border border-slate-700 bg-slate-800 px-2.5 py-2 text-left text-[12px] text-slate-200 hover:bg-slate-700"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate font-semibold">{buttonLabel}</div>
              {displayProject && (
                <div className="mt-0.5 truncate font-mono text-[9px] uppercase tracking-widest text-slate-400">
                  {displayProject.status} · {displayProject.therapeuticArea}
                </div>
              )}
            </div>
            <svg
              width="12" height="12" viewBox="0 0 12 12"
              className={`flex-none text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`}
              aria-hidden="true"
            >
              <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>

          {open && (
            <div
              className="mt-1 max-h-[280px] overflow-y-auto rounded-md border border-slate-700 bg-slate-900"
              data-projects-dropdown-list
            >
              {sorted.map(p => {
                const isCurrent = p.id === (displayProject?.id ?? activeProjectId)
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => { setOpen(false); setActiveProject(p); navigate(`/projects/${p.id}/clinical-writing`) }}
                    data-project-id={p.id}
                    data-current={isCurrent || undefined}
                    className={`block w-full border-b border-slate-800 px-2.5 py-2 text-left text-[12px] last:border-b-0 ${
                      isCurrent ? 'bg-slate-800 text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <div className="truncate font-semibold">{p.shortTitle}</div>
                    <div className="mt-0.5 truncate font-mono text-[9px] uppercase tracking-widest text-slate-500">
                      {p.status} · {p.therapeuticArea}
                    </div>
                  </button>
                )
              })}
            </div>
          )}

          {/* Module menu for the currently-shown project — mirrors the
              GenRAC Cycle Workspace list under the selected cycle. */}
          {displayProject && (
            <ProjectModulesMenu projectId={displayProject.id} />
          )}
        </>
      )}
    </div>
  )
}

// Short labels + brand colours for the per-project module menu. Kept
// local to the sidebar so this file doesn't depend on the row-strip
// component's internals.
const SIDEBAR_MODULE_ORDER: ModuleSlug[] = [
  'clinical-writing', 'scientific-writing', 'medical-writing', 'regulatory-writing', 'ideation-publishing',
]
const SIDEBAR_SHORT_LABELS: Record<ModuleSlug, string> = {
  'clinical-writing':    'Clinical',
  'scientific-writing':  'Scientific',
  'medical-writing':     'Medical',
  'regulatory-writing':  'Regulatory',
  'ideation-publishing': 'Ideation',
}

function ProjectModulesMenu({ projectId }: { projectId: string }) {
  const navigate = useNavigate()
  // The open screen's entry is shown bold (a module covers all its sub-screens).
  const { pathname } = useLocation()
  const isOpen = (path: string) => pathname === path || pathname.startsWith(`${path}/`)
  const currentUser = usePlatformStore(s => s.currentUser)
  const isAdmin = isAdminRole(currentUser.role)
  const userModuleKeys = new Set(currentUser.modules ?? [])

  // Same double gate as DocumentCountChips: install must be licensed
  // AND user must have permission (admins bypass permission).
  const items = SIDEBAR_MODULE_ORDER.filter(slug => {
    const key = MODULE_SLUG_TO_KEY[slug]
    if (!isModuleEnabled(key)) return false
    if (!isAdmin && !userModuleKeys.has(key)) return false
    return true
  })
  if (items.length === 0) return null

  return (
    <div className="mt-2 flex flex-col gap-0.5" data-project-modules-menu>
      {items.map(slug => {
        const colour = MODULE_COLOURS[slug] ?? '#64748B'
        const label  = SIDEBAR_SHORT_LABELS[slug]
        const open   = isOpen(`/projects/${projectId}/${slug}`)
        return (
          <button
            key={slug}
            type="button"
            onClick={() => navigate(`/projects/${projectId}/${slug}`)}
            data-module-nav={slug}
            aria-current={open ? 'page' : undefined}
            className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-slate-800 hover:text-white ${open ? 'font-semibold text-white' : 'text-slate-300'}`}
          >
            <span className="h-1.5 w-1.5 flex-none rounded-full" style={{ backgroundColor: colour }} />
            <span>{label}</span>
          </button>
        )
      })}

      {/* Project-level Source Documents (shared across every module in
          the project). Sits below the module list so it reads as a
          project resource, not a module one. */}
      <div className="my-1 h-px w-full bg-slate-800" aria-hidden />
      <button
        type="button"
        onClick={() => navigate(`/projects/${projectId}/sources`)}
        data-project-sources-nav
        aria-current={isOpen(`/projects/${projectId}/sources`) ? 'page' : undefined}
        className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors hover:bg-slate-800 hover:text-white ${isOpen(`/projects/${projectId}/sources`) ? 'font-semibold text-white' : 'text-slate-300'}`}
      >
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden className="flex-none">
          <path d="M2 3.5h5l1 1.3h2a.5.5 0 0 1 .5.5v3.7a.5.5 0 0 1-.5.5h-8a.5.5 0 0 1-.5-.5V4a.5.5 0 0 1 .5-.5Z" stroke="currentColor" strokeWidth="1.2" />
        </svg>
        <span>Source Documents</span>
      </button>
    </div>
  )
}

interface NavItem {
  label: string
  href: string
  icon: ReactNode
}

interface Props {
  activeModule?: string
  /** When true, the sidebar shrinks to an icon-only rail (56px). AppShell
   *  flips this on when the user is inside a document editor so the content
   *  pane has more room; the icons stay clickable for cross-module nav. */
  collapsed?: boolean
  /** Opens / collapses the panel. The toggle sits under the logo in both states. */
  onToggle?: () => void
}

// Per-module nav items — each module only exposes routes that exist in the router.
type NavKey = 'home' | 'portfolio' | 'comments' | 'audit' | 'crm' | 'kol' | 'claims' | 'intelligence' | 'calendar' | 'publishing'

const MODULE_NAV: Record<string, NavKey[]> = {
  // Portfolio is hidden for Clinical Writing — the module home already covers it.
  // 'audit' (Audit & QA) is hidden for now — re-add it here to bring the link back.
  'clinical-writing':    ['home', 'comments', 'crm'],
  'scientific-writing':  ['home', 'portfolio'],
  'medical-writing':     ['home', 'portfolio', 'kol', 'claims'],
  'regulatory-writing':  ['home', 'intelligence'],
  'ideation-publishing': ['home', 'calendar', 'publishing'],
}

export function Sidebar({ activeModule = 'clinical-writing', collapsed = false, onToggle }: Props) {
  const { t }         = useTranslation()
  const { projectId } = useParams()
  const currentUser = usePlatformStore(s => s.currentUser)
  const accentColour = MODULE_COLOURS[activeModule] ?? '#2563EB'

  // Role-scoped visibility — sidebar sections only appear for users who actually
  // hold the role. Module users (Ideation Lead, Regulatory Writer, MA Team Lead,
  // Clinical Lead, CMC Lead, Content Calendar Manager, Author) see neither
  // Platform nor Super Admin sections — only their module + project navigation.
  // Post 2026-10-27 role consolidation: platform admin = role='admin' with
  // tenantId=null; tenant admin = role='admin' with a tenant id. The Platform
  // section (Tenants / Framework Registry / Rate Card) is platform-admin-only.
  // The API reports 'tenant-admin'; personas still say 'admin' — both count.
  const isAdmin      = isAdminRole(currentUser.role)
  const platformItems   = isAdmin      ? PLATFORM_NAV    : []
  const superAdminItems = SUPER_ADMIN_NAV                             // retired 2026-11-19 — kept as [] placeholder
  const showPlatform   = platformItems.length   > 0
  // Master Library is everyone's content surface — PM edits, contributor
  // + author + auditor read. Hidden from IT Admin: admins are not
  // content owners, so cluttering their sidebar with a menu they can't
  // use is noise (and any 403 from a deep link is a clear "contact
  // support" signal, logged server-side).
  const masterLibraryItems = showPlatform ? [] : MASTER_LIBRARY_NAV
  const pmItems        = holdsRole(currentUser, 'pm') ? PM_NAV : []
  const showSuperAdmin = superAdminItems.length > 0

  // Module access — admin/super-admin see all 5 modules; module users see only
  // the modules listed in their profile (`currentUser.modules`). Deployment
  // kill-switch (VITE_MODULES_ENABLED) is applied first — frozen modules are
  // hidden from everyone, including super-admins. See docs/pivot-plan.md Arc 1.
  const userModuleKeys = new Set(currentUser.modules)
  const canSeeModule = (slug: string) => {
    const key = MODULE_SLUG_TO_KEY[slug as ModuleSlug]
    if (!key || !isModuleEnabled(key)) return false
    return isAdmin || userModuleKeys.has(key)
  }
  const hasCurrentModuleAccess = canSeeModule(activeModule)

  const allNavItems: Record<NavKey, NavItem> = {
    home:         { label: t('nav.home'),                               href: `/projects/${projectId}/${activeModule}`,               icon: <HomeIcon />   },
    portfolio:    { label: t('component.sidebar.nav_portfolio'),        href: `/projects/${projectId}/${activeModule}/portfolio`,     icon: <GridIcon />   },
    comments:     { label: t('component.sidebar.nav_comments'),         href: `/projects/${projectId}/${activeModule}/comments`,      icon: <ChatIcon />   },
    audit:        { label: t('component.sidebar.nav_audit_qa'),         href: `/projects/${projectId}/${activeModule}/audit-review`,  icon: <ShieldIcon /> },
    crm:          { label: t('component.sidebar.nav_crm'),              href: `/projects/${projectId}/${activeModule}/crm`,           icon: <FolderIcon /> },
    kol:          { label: t('component.sidebar.nav_kol_sessions'),     href: `/projects/${projectId}/${activeModule}/kol-session`,   icon: <ChatIcon />   },
    claims:       { label: t('component.sidebar.nav_claims_matrix'),    href: `/projects/${projectId}/${activeModule}/claims-matrix`, icon: <ShieldIcon /> },
    intelligence: { label: t('component.sidebar.nav_intelligence'),     href: `/projects/${projectId}/${activeModule}/intelligence`,  icon: <ShieldIcon /> },
    calendar:     { label: t('component.sidebar.nav_calendar'),         href: `/projects/${projectId}/${activeModule}/calendar`,      icon: <GridIcon />   },
    publishing:   { label: t('component.sidebar.nav_publishing'),       href: `/projects/${projectId}/${activeModule}/publishing`,    icon: <FolderIcon /> },
  }

  // An Approver-only person has no CRM on any of their documents, so no CRM link either.
  const showCrm = useShowProjectCrm(projectId, activeModule === 'clinical-writing')
  const moduleNavItems: NavItem[] = projectId
    ? (MODULE_NAV[activeModule] ?? ['home']).filter(k => k !== 'crm' || showCrm).map(k => allNavItems[k])
    : []

  // Sits right under the logo in both states (top-left is never covered by the dev tools button that floats bottom-left).
  const toggleRow = onToggle && (
    <div className={`flex-none border-b border-slate-700 ${collapsed ? 'flex w-full justify-center py-2' : 'px-3 py-2'}`}>
      {collapsed ? (
        <RailTip label={t('component.sidebar.toggle_open')} hint={t('component.sidebar.toggle_open_hint')}>
          <button
            type="button" onClick={onToggle} data-sidebar-toggle
            aria-label={t('component.sidebar.toggle_open')} aria-expanded={false}
            className={`${RAIL_BTN} text-slate-400 hover:bg-slate-800 hover:text-white`}
          >
            <ChevronsLeftIcon flip />
          </button>
        </RailTip>
      ) : (
        <button
          type="button" onClick={onToggle} data-sidebar-toggle
          aria-label={t('component.sidebar.toggle_collapse')} aria-expanded
          className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-slate-400 transition-colors hover:bg-slate-800 hover:text-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
        >
          <ChevronsLeftIcon />
          <span>{t('component.sidebar.toggle_collapse')}</span>
        </button>
      )}
    </div>
  )

  // ---- Collapsed rail: icon-only, with tooltips, module badges and a pinned toggle ----
  if (collapsed) {
    return (
      <aside
        className="sidebar-scroll flex w-16 flex-none flex-col items-center overflow-y-auto border-r border-slate-700/60 transition-[width] duration-200"
        style={{ backgroundColor: '#1E293B' }}
        data-collapsed
        aria-label={t('component.sidebar.aria_navigation_collapsed')}
      >
        <div className="flex h-14 w-full flex-none items-center justify-center border-b border-slate-700">
          <RailTip label="ClinWrite.AI">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-white text-[12px] font-bold tracking-tight text-slate-900" data-brand-mark>CW</div>
          </RailTip>
        </div>
        {toggleRow}

        <div className="flex w-full flex-col items-center gap-1 px-3 pt-3" data-sidebar-section="primary">
          <RailLink to="/home" label={t('component.sidebar.nav_my_workspace')} icon={<HomeIcon />} accent="#64748B" />
          {!isAdmin && <RailLink to="/projects" label={t('component.sidebar.nav_all_projects')} icon={<GridIcon />} accent="#64748B" />}
        </div>

        {projectId && hasCurrentModuleAccess && (
          <>
            <RailDivider />
            <nav className="flex w-full flex-col items-center gap-1 px-3" data-sidebar-section="module-current" aria-label={MODULE_LABELS[activeModule as ModuleSlug]}>
              {moduleNavItems.map(item => (
                <RailLink key={item.href} to={item.href} end={item.href.endsWith(activeModule)} label={item.label} icon={item.icon} accent={accentColour} />
              ))}
            </nav>
          </>
        )}

        {showPlatform && (
          <>
            <RailDivider />
            <nav className="flex w-full flex-col items-center gap-1 px-3" data-sidebar-section="platform" aria-label={t('component.sidebar.aria_platform')}>
              {platformItems.map(item => (
                <RailLink key={item.href} to={item.href} end={needsExactMatch(item.href)} label={t(item.labelKey)} icon={item.icon} accent={MODULE_COLOURS['platform']!} data={{ 'data-platform-link': item.href }} />
              ))}
            </nav>
          </>
        )}
        {masterLibraryItems.length > 0 && (
          <>
            <RailDivider />
            <nav className="flex w-full flex-col items-center gap-1 px-3" data-sidebar-section="library" aria-label={t('component.sidebar.aria_library')}>
              {masterLibraryItems.map(item => (
                <RailLink key={item.href} to={item.href} end label={t(item.labelKey)} icon={item.icon} accent={MODULE_COLOURS['platform']!} data={{ 'data-platform-link': item.href }} />
              ))}
            </nav>
          </>
        )}
        {pmItems.length > 0 && (
          <>
            <RailDivider />
            <nav className="flex w-full flex-col items-center gap-1 px-3" data-sidebar-section="compliance" aria-label={t('component.sidebar.section_compliance')}>
              {pmItems.map(item => (
                <RailLink key={item.href} to={item.href} end label={t(item.labelKey)} icon={item.icon} accent={MODULE_COLOURS['platform']!} data={{ 'data-platform-link': item.href }} />
              ))}
            </nav>
          </>
        )}
        {showSuperAdmin && (
          <>
            <RailDivider />
            <nav className="flex w-full flex-col items-center gap-1 px-3" data-sidebar-section="super-admin" aria-label={t('component.sidebar.aria_super_admin')}>
              {superAdminItems.map(item => (
                <RailLink key={item.href} to={item.href} end={needsExactMatch(item.href)} label={t(item.labelKey)} icon={item.icon} accent={MODULE_COLOURS['platform']!} data={{ 'data-super-admin-link': item.href }} />
              ))}
            </nav>
          </>
        )}

        <div className="min-h-4 flex-1" />
      </aside>
    )
  }

  return (
    <aside
      className="sidebar-scroll flex w-56 flex-none flex-col overflow-y-auto transition-[width] duration-200"
      style={{ backgroundColor: '#1E293B' }}
    >

      {/* Brand wordmark — official ClinWrite logo on a white pill (green/red brand
          colours are unreadable directly on the dark navy sidebar). */}
      <div className="flex h-14 flex-none flex-col items-center justify-center gap-1 border-b border-slate-700 px-2">
        <div className="flex w-full items-center justify-center rounded-md bg-white px-3 py-1.5">
          <img
            src="/logo/clinwrite.svg"
            alt="ClinWrite.AI"
            className="h-6 w-auto"
            data-brand-logo
          />
        </div>
      </div>
      {toggleRow}

      {/* My workspace — role-specific landing page */}
      <div className="px-3 pt-4">
        <NavLink
          to="/home"
          className={({ isActive }) =>
            `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
              isActive
                ? 'bg-slate-700 font-semibold text-white'
                : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`
          }
          data-nav="my-workspace"
        >
          <HomeIcon />
          <span>{t('component.sidebar.nav_my_workspace')}</span>
        </NavLink>
      </div>

      {/* All Projects link — not for admins (see NonAdminGuard) */}
      {!isAdmin && (
        <div className="px-3 pt-1">
          <NavLink
            to="/projects"
            end
            className={({ isActive }) =>
              `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                isActive
                  ? 'bg-slate-700 font-semibold text-white'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`
            }
          >
            <GridIcon />
            <span>{t('component.sidebar.nav_all_projects')}</span>
          </NavLink>

          <ProjectsDropdown activeProjectId={projectId ?? null} />
        </div>
      )}

      {/* Current module nav — appears IMMEDIATELY below All Projects when inside
          a project, so users doing project work don't have to scroll past the
          Platform admin section to reach their day-to-day nav. */}
      {projectId && hasCurrentModuleAccess && (
        <div className="mt-4 px-3" data-sidebar-section="module-current">
          <div className="mb-2 px-2.5">
            <MonoLabel className="text-slate-500">
              {MODULE_LABELS[activeModule as ModuleSlug]}
            </MonoLabel>
          </div>

          <nav className="flex flex-col gap-0.5">
            {moduleNavItems.map(item => (
              <NavLink
                key={item.href}
                to={item.href}
                end={item.href.endsWith(activeModule)}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                    isActive
                      ? 'font-semibold text-white'
                      : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`
                }
                style={({ isActive }) =>
                  isActive ? { backgroundColor: `${accentColour}33` } : {}
                }
              >
                {({ isActive }) => (
                  <>
                    <span style={{ color: isActive ? accentColour : undefined }} className="flex-none">
                      {item.icon}
                    </span>
                    <span>{item.label}</span>
                  </>
                )}
              </NavLink>
            ))}
          </nav>
        </div>
      )}

      {/* Platform section (PM00 §4) — visible to Admin + Super Admin only */}
      {showPlatform && (
        <div className="mt-4 px-3" data-sidebar-section="platform">
          <div className="mb-2 px-2.5">
            <MonoLabel className="text-slate-500">{t('component.sidebar.section_platform')}</MonoLabel>
          </div>
          <nav className="flex flex-col gap-0.5">
            {platformItems.map(item => (
              <NavLink
                key={item.href}
                to={item.href}
                end={needsExactMatch(item.href)}
                data-platform-link={item.href}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                    isActive ? 'font-semibold text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`
                }
                style={({ isActive }) =>
                  isActive ? { backgroundColor: `${MODULE_COLOURS['platform']}44` } : {}
                }
              >
                {({ isActive }) => (
                  <>
                    <span style={{ color: isActive ? MODULE_COLOURS['platform'] : undefined }} className="flex-none">
                      {item.icon}
                    </span>
                    <span>{t(item.labelKey)}</span>
                  </>
                )}
              </NavLink>
            ))}
          </nav>
        </div>
      )}

      {/* Library — for users who don't get the Platform section above */}
      {masterLibraryItems.length > 0 && (
        <div className="mt-4 px-3" data-sidebar-section="library">
          <div className="mb-2 px-2.5">
            <MonoLabel className="text-slate-500">{t('component.sidebar.section_library')}</MonoLabel>
          </div>
          <nav className="flex flex-col gap-0.5">
            {masterLibraryItems.map(item => (
              // No `end`: /master-library always lands on a tab (/master-library/documents, /templates …),
              // and the entry stays highlighted on every one of them.
              <NavLink
                key={item.href}
                to={item.href}
                data-platform-link={item.href}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                    isActive ? 'font-semibold text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`
                }
                style={({ isActive }) =>
                  isActive ? { backgroundColor: `${MODULE_COLOURS['platform']}44` } : {}
                }
              >
                <span className="flex-none">{item.icon}</span>
                <span>{t(item.labelKey)}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      )}

      {/* Compliance — a PM's audit trail */}
      {pmItems.length > 0 && (
        <div className="mt-4 px-3" data-sidebar-section="compliance">
          <div className="mb-2 px-2.5">
            <MonoLabel className="text-slate-500">{t('component.sidebar.section_compliance')}</MonoLabel>
          </div>
          <nav className="flex flex-col gap-0.5">
            {pmItems.map(item => (
              <NavLink
                key={item.href}
                to={item.href}
                end
                data-platform-link={item.href}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                    isActive ? 'font-semibold text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`
                }
                style={({ isActive }) =>
                  isActive ? { backgroundColor: `${MODULE_COLOURS['platform']}44` } : {}
                }
              >
                <span className="flex-none">{item.icon}</span>
                <span>{t(item.labelKey)}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      )}

      {/* Super Admin section (PM00 §4) — visible ONLY to Super Admin (Alex Thornton) */}
      {showSuperAdmin && (
        <div className="mt-4 px-3" data-sidebar-section="super-admin">
          <div className="mb-2 px-2.5">
            <MonoLabel className="text-slate-500">{t('component.sidebar.section_super_admin')}</MonoLabel>
          </div>
          <nav className="flex flex-col gap-0.5">
            {superAdminItems.map(item => (
              <NavLink
                key={item.href}
                to={item.href}
                end={needsExactMatch(item.href)}
                data-super-admin-link={item.href}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 rounded-md px-2.5 py-2 text-sm transition-colors ${
                    isActive ? 'font-semibold text-white' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                  }`
                }
                style={({ isActive }) =>
                  isActive ? { backgroundColor: `${MODULE_COLOURS['platform']}44` } : {}
                }
              >
                <span className="flex-none">{item.icon}</span>
                <span>{t(item.labelKey)}</span>
              </NavLink>
            ))}
          </nav>
        </div>
      )}

      {/* trailing spacer keeps content from stretching if viewport is very tall */}
      <div className="flex-1 min-h-4" />
    </aside>
  )
}
