// Policies shell — consolidates the five per-module policy screens
// (Doc Type / Publication / Medical Content / Regulatory / Ideation)
// behind a single Master Library tab with module sub-tabs.
//
// Mirror of the Templates sub-tab pattern. Each sub-tab renders its
// existing standalone screen; the child's MasterLibraryHeading is
// suppressed via context so only the shell's "Policies" heading shows.
//
// URL: /master-library/policies/:moduleSlug? — defaults to clinical.
// Legacy per-module URLs redirect in via the router so bookmarks keep
// landing on the right sub-tab.

import { useQuery } from '@tanstack/react-query'
import { useParams, useNavigate } from 'react-router-dom'
import { MasterLibraryHeading, MasterLibrarySlotContext } from '../components/MasterLibraryHeading'
import { platformApi, type ModuleKey } from '../api/platformApi'
import { DocumentTypePolicies } from './DocumentTypePolicies'
import { PublicationPolicies } from './PublicationPolicies'
import { MedContentPolicies } from './MedContentPolicies'
import { RegulatoryPolicies } from './RegulatoryPolicies'
import { IdeationPolicies } from './IdeationPolicies'

const MODULE_LABELS: Readonly<Record<ModuleKey, string>> = {
  A: 'Clinical Writing',
  B: 'Scientific Writing',
  C: 'Medical Writing',
  D: 'Regulatory Writing',
  E: 'Ideation & Publishing',
}

const MODULE_SLUG_TO_KEY: Record<string, ModuleKey> = {
  clinical:    'A',
  scientific:  'B',
  medical:     'C',
  regulatory:  'D',
  ideation:    'E',
}
const MODULE_KEY_TO_SLUG: Record<ModuleKey, string> = {
  A: 'clinical',
  B: 'scientific',
  C: 'medical',
  D: 'regulatory',
  E: 'ideation',
}

export function PoliciesShell() {
  const { moduleSlug } = useParams<{ moduleSlug?: string }>()
  const navigate = useNavigate()

  const activeKey: ModuleKey = (moduleSlug && MODULE_SLUG_TO_KEY[moduleSlug]) || 'A'

  const opts = { retry: false, staleTime: 30_000 } as const
  const docPoliciesQ  = useQuery({ queryKey: ['document-type-policies'],    queryFn: () => platformApi.listDocumentTypePolicies(),  ...opts })
  const pubPoliciesQ  = useQuery({ queryKey: ['publication-type-policies'], queryFn: () => platformApi.listPublicationTypePolicies(), ...opts })
  const medPoliciesQ  = useQuery({ queryKey: ['med-content-type-policies'], queryFn: () => platformApi.listMedContentTypePolicies(),  ...opts })
  const regPoliciesQ  = useQuery({ queryKey: ['regulatory-type-policies'],  queryFn: () => platformApi.listRegulatoryTypePolicies(), ...opts })
  const ideaPoliciesQ = useQuery({ queryKey: ['ideation-type-policies'],    queryFn: () => platformApi.listIdeationTypePolicies(),   ...opts })

  const countOf = (data: { policies?: unknown[] } | undefined): number | null =>
    Array.isArray(data?.policies) ? data!.policies!.length : null

  const counts: Record<ModuleKey, number | null> = {
    A: countOf(docPoliciesQ.data),
    B: countOf(pubPoliciesQ.data),
    C: countOf(medPoliciesQ.data),
    D: countOf(regPoliciesQ.data),
    E: countOf(ideaPoliciesQ.data),
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-screen="policies-shell">
      <MasterLibraryHeading>
        <h1 className="text-[20px] font-semibold text-slate-900">Policies</h1>
        <p className="mt-0.5 text-[13px] text-slate-500">
          What each doc type is wired up with — SME prompt, best-practice digest, section rules,
          template, checklist, reporting guideline. Pick a module below to see its policies. Edits
          happen inside each module's dashboard; this shell just groups them.
        </p>
      </MasterLibraryHeading>

      <div
        role="tablist" aria-label="Module"
        className="flex flex-wrap items-center gap-1 border-b border-slate-200 px-5"
        data-module-tabs
      >
        {(['A', 'B', 'C', 'D', 'E'] as const).map(key => {
          const active = activeKey === key
          const count = counts[key]
          return (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={active}
              data-module-tab={key}
              onClick={() => navigate(`/master-library/policies/${MODULE_KEY_TO_SLUG[key]}`)}
              className={[
                'relative whitespace-nowrap px-4 py-2.5 text-[13px] font-medium transition-colors',
                active
                  ? 'text-blue-700 after:absolute after:inset-x-3 after:bottom-[-1px] after:h-0.5 after:rounded-full after:bg-blue-600'
                  : 'text-slate-600 hover:text-slate-900',
              ].join(' ')}
            >
              {MODULE_LABELS[key]}
              {count !== null && (
                <span className="ml-1.5 font-mono text-[11px] opacity-70">({count})</span>
              )}
            </button>
          )
        })}
      </div>

      {/* Suppress each child's MasterLibraryHeading — the shell owns the
          heading. Children render their body (filters, table, panels) below. */}
      <MasterLibrarySlotContext.Provider value={null}>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {activeKey === 'A' && <DocumentTypePolicies />}
          {activeKey === 'B' && <PublicationPolicies />}
          {activeKey === 'C' && <MedContentPolicies />}
          {activeKey === 'D' && <RegulatoryPolicies />}
          {activeKey === 'E' && <IdeationPolicies />}
        </div>
      </MasterLibrarySlotContext.Provider>
    </div>
  )
}
