// Per-module document-count strip for the Projects list — rendered as
// the bottom half of each project row (below the metadata grid). Shows
// one entry per enabled module, each a brand-coloured "<count> <Label>"
// button (e.g. "7 Clinical"). Zero-count entries dim to 50% so they
// recede without disappearing — customers always see every module they
// are licensed for.
//
// Clicking any entry navigates the user straight to that module's home
// for this project (e.g. /projects/<id>/clinical-writing), bypassing
// the project landing page. stopPropagation keeps the parent row's
// onClick (opens the Project Overview panel) from also firing.
//
// Empty state — if the install has no modules enabled at all, renders
// a subtle "—" so the strip stays aligned with the metadata above.

import { useNavigate } from 'react-router-dom'
import type { Project } from '@platform/types'
import {
  MODULE_COLOURS,
  MODULE_LABELS,
  MODULE_SLUG_TO_KEY,
  isModuleEnabled,
  type ModuleSlug,
} from '../../config/modules'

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
  const counts = project.documentCountByModule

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
    .filter(slug => isModuleEnabled(MODULE_SLUG_TO_KEY[slug]))
    .map(slug => ({ slug, n: counts[COUNT_KEY_FOR_SLUG[slug]] ?? 0 }))

  if (items.length === 0) {
    return <span className="text-slate-400">—</span>
  }

  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-[12px]" data-module-counts>
      {items.map(({ slug, n }, idx) => {
        const colour    = MODULE_COLOURS[slug]
        const label     = SHORT_LABELS[slug]
        const fullLabel = MODULE_LABELS[slug]
        const isZero    = n === 0
        return (
          <span key={slug} className="inline-flex items-center">
            {idx > 0 && <span className="px-2 text-slate-300">·</span>}
            <button
              type="button"
              onClick={(e) => {
                // stopPropagation so the parent row's onClick (which opens
                // the Project Overview panel) doesn't also fire — click
                // on a count goes STRAIGHT to that module's home.
                e.stopPropagation()
                navigate(`/projects/${project.id}/${slug}`)
              }}
              title={`${n} ${fullLabel}`}
              aria-label={`${n} ${fullLabel} document${n === 1 ? '' : 's'} — click to open`}
              data-module-count={slug}
              // Both count + label coloured in the module's brand (as per
              // user direction: "both colored buttons"). Zero-count rows
              // drop to 50% opacity so they recede without disappearing.
              className="inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-medium transition-opacity hover:bg-slate-100 hover:opacity-80"
              style={{ color: colour, opacity: isZero ? 0.5 : 1 }}
            >
              <span className="tabular-nums font-semibold">{n}</span>
              <span>{label}</span>
            </button>
          </span>
        )
      })}
    </div>
  )
}
