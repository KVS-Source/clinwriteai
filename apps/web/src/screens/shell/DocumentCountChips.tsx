// Per-module menu-item list for the Projects list — rendered as the
// bottom half of each project row (below the metadata grid). One row
// per module the install is licensed for AND the signed-in user has
// permission to work in, each a brand-coloured "<count> <Label> →"
// button (e.g. "7 Clinical  →"). Zero-count entries dim slightly so
// they recede without disappearing — the user always sees every
// module they have access to.
//
// Clicking a module navigates straight to that module's home for this
// project (e.g. /projects/<id>/clinical-writing). stopPropagation
// keeps the parent row's own onClick from firing.
//
// Gating (both must be true for the row to render):
//   1. License — isModuleEnabled(moduleKey) — the install's licensing
//      token lists this module.
//   2. Permission — currentUser.modules includes the module key.
//      Admins bypass this check (they see everything the install has).

import { useNavigate } from 'react-router-dom'
import type { Project } from '@platform/types'
import {
  MODULE_COLOURS,
  MODULE_LABELS,
  MODULE_SLUG_TO_KEY,
  isModuleEnabled,
  type ModuleSlug,
} from '../../config/modules'
import { usePlatformStore } from '../../platform/store'
import { isAdminRole } from '../../config/roles'

interface Props {
  project: Project
}

const MODULE_ORDER: ModuleSlug[] = [
  'clinical-writing',
  'scientific-writing',
  'medical-writing',
  'regulatory-writing',
  'ideation-publishing',
]

// Project.documentCountByModule key → ModuleSlug. Keeps the server shape
// readable (camelCase) while letting the UI reuse its slug-keyed lookups.
const COUNT_KEY_FOR_SLUG: Record<ModuleSlug, keyof NonNullable<Project['documentCountByModule']>> = {
  'clinical-writing':    'clinicalWriting',
  'scientific-writing':  'scientificWriting',
  'medical-writing':     'medicalWriting',
  'regulatory-writing':  'regulatoryWriting',
  'ideation-publishing': 'ideationPublishing',
}

// Short labels for the strip ("7 Clinical" not "7 Clinical Writing").
// The project row context + the brand colour make "Writing" redundant.
// Full label is still used on the title + aria-label for accessibility.
const SHORT_LABELS: Record<ModuleSlug, string> = {
  'clinical-writing':    'Clinical',
  'scientific-writing':  'Scientific',
  'medical-writing':     'Medical',
  'regulatory-writing':  'Regulatory',
  'ideation-publishing': 'Ideation',
}

export function DocumentCountChips({ project }: Props) {
  const navigate = useNavigate()
  const currentUser = usePlatformStore(s => s.currentUser)
  const counts = project.documentCountByModule
  const isAdmin = isAdminRole(currentUser.role)
  const userModuleKeys = new Set(currentUser.modules ?? [])

  // Back-compat: if the server didn't send per-module counts (older
  // build or non-list endpoint), fall back to the plain documentCount.
  if (!counts) {
    return (
      <span className="text-[12px] text-slate-500">
        {project.documentCount ?? 0} document{(project.documentCount ?? 0) === 1 ? '' : 's'}
      </span>
    )
  }

  const items = MODULE_ORDER
    .filter(slug => {
      const key = MODULE_SLUG_TO_KEY[slug]
      // Gate 1: licensing — install must have this module enabled.
      if (!isModuleEnabled(key)) return false
      // Gate 2: permission — admins see everything the install has;
      // module users only see what's in their profile.
      if (!isAdmin && !userModuleKeys.has(key)) return false
      return true
    })
    .map(slug => ({ slug, n: counts[COUNT_KEY_FOR_SLUG[slug]] ?? 0 }))

  if (items.length === 0) {
    return <span className="text-[12px] text-slate-400">No modules available.</span>
  }

  return (
    <div className="flex flex-col gap-0.5 text-[12px]" data-module-counts>
      {items.map(({ slug, n }) => {
        const colour    = MODULE_COLOURS[slug]
        const label     = SHORT_LABELS[slug]
        const fullLabel = MODULE_LABELS[slug]
        const isZero    = n === 0
        return (
          <button
            key={slug}
            type="button"
            onClick={(e) => {
              // stopPropagation so the parent row's onClick doesn't also
              // fire — click on a module row goes STRAIGHT to its home.
              e.stopPropagation()
              navigate(`/projects/${project.id}/${slug}`)
            }}
            title={`${n} ${fullLabel}`}
            aria-label={`${n} ${fullLabel} document${n === 1 ? '' : 's'} — click to open`}
            data-module-count={slug}
            data-panel-trigger
            className="group flex w-full items-center justify-between rounded-md px-2 py-1 font-medium transition-colors hover:bg-slate-100"
            style={{ opacity: isZero ? 0.65 : 1 }}
          >
            <span className="flex items-center gap-2" style={{ color: colour }}>
              <span className="tabular-nums font-semibold w-5 text-right">{n}</span>
              <span>{label}</span>
            </span>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden className="text-slate-300 transition-colors group-hover:text-slate-600">
              <path d="M4 2l4 4-4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )
      })}
    </div>
  )
}
