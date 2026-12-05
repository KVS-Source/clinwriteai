// Ideation & Publishing home — mirrors the CW / SW / MW / RW home layout
// (header + stage stepper + stage tabs + filter row + projects table +
// source documents tab). Only the module-specific bits differ: amber
// accent, four IdeationStage phases (Preparation -> Under Review ->
// Reviewed -> Approved), IdeationProject shape with card/scheduled
// counts.

import { Fragment, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import type { IdeationProject, IdeationStage } from '@platform/types'
import { IDEATION_STAGE_META } from '@platform/types'
import { ideationPublishingApi } from '../../modules/ideation-publishing/api/ideationPublishing'
import { useIdeationStore } from '../../modules/ideation-publishing/store'
import { projectsApi } from '../../api/projects'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'

// Amber palette — the IP accent. Canonical colour is #D97706 (see
// apps/web/src/config/modules.ts — "disambiguated from SW's teal").
const IP_PRIMARY       = '#D97706'
const IP_PRIMARY_HOVER = '#B45309'
const IP_PRIMARY_TINT  = '#FFFBEB'

// Four workflow stages tracked on IdeationProject. Displayed label is
// "Preparation" for the 'uploaded' stage so the first step doesn't read
// like a file-manager action — matches the "Preparation" rename the RW
// home carries for the same reason.
const STAGES_ORDERED: readonly IdeationStage[] = ['uploaded', 'under-review', 'reviewed', 'approved']
const STAGE_NAMES: Record<IdeationStage, string> = {
  uploaded:       'Preparation',
  'under-review': 'Under Review',
  reviewed:       'Reviewed',
  approved:       'Approved',
}

type StageState = 'complete' | 'in-progress' | 'pending'
function computeStageProgress(items: ReadonlyArray<Pick<IdeationProject, 'status'>>): Record<IdeationStage, StageState> {
  const idx = (s: IdeationStage) => STAGES_ORDERED.indexOf(s)
  const indices = items.map(p => idx(p.status)).filter(i => i >= 0)
  const occupied = new Set(indices)
  const minIdx = indices.length === 0 ? 0 : Math.min(...indices)
  const out = {} as Record<IdeationStage, StageState>
  for (let i = 0; i < STAGES_ORDERED.length; i++) {
    const s = STAGES_ORDERED[i]!
    if (indices.length === 0)      out[s] = i === 0 ? 'in-progress' : 'pending'
    else if (occupied.has(i))      out[s] = 'in-progress'
    else if (i < minIdx)           out[s] = 'complete'
    else                           out[s] = 'pending'
  }
  return out
}

const EMPTY_PROJECTS: IdeationProject[] = []

type StageTab = 'all' | IdeationStage
const TABS: { id: StageTab; label: string }[] = [
  { id: 'all',          label: 'All' },
  { id: 'uploaded',     label: STAGE_NAMES.uploaded },
  { id: 'under-review', label: STAGE_NAMES['under-review'] },
  { id: 'reviewed',     label: STAGE_NAMES.reviewed },
  { id: 'approved',     label: STAGE_NAMES.approved },
]

function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-active={active || undefined}
      className="relative whitespace-nowrap py-3 text-sm transition-colors"
      style={{
        borderBottom: `2px solid ${active ? IP_PRIMARY : 'transparent'}`,
        color:        active ? IP_PRIMARY_HOVER : '#64748B',
        fontWeight:   active ? 600 : 500,
        marginBottom: -1,
      }}
    >
      {label}
    </button>
  )
}

function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']
  return `${String(d.getUTCDate()).padStart(2, '0')} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`
}

function ownerInitials(name: string | null | undefined, id: string | null | undefined): string {
  if (name && name.trim()) {
    const parts = name.trim().split(/\s+/)
    const first = parts[0]?.[0] ?? ''
    const last  = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : ''
    const out = (first + last).toUpperCase()
    if (out) return out
  }
  if (!id) return '—'
  const cleaned = id.replace(/^user-/, '').replace(/[^a-zA-Z0-9]/g, '')
  return cleaned.slice(0, 2).toUpperCase() || '—'
}

export function IdeationPublishingHome() {
  const { projectId } = useParams()
  const navigate      = useNavigate()

  const projects    = useIdeationStore(s => s.projects)
  const setProjects = useIdeationStore(s => s.setProjects)

  const [stageFilter, setStageFilter] = useState<StageTab>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [taFilter,    setTaFilter]    = useState<string | 'all'>('all')
  const [uploadSourceOpen, setUploadSourceOpen] = useState(false)
  const [view, setView] = useState<'ideations' | 'sources'>('ideations')

  const { data: fetched = EMPTY_PROJECTS } = useQuery({
    queryKey: ['ideation-projects', projectId],
    queryFn:  () => ideationPublishingApi.listProjects(projectId!),
    enabled:  !!projectId,
  })
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  useEffect(() => { setProjects(fetched as IdeationProject[]) }, [fetched, setProjects])

  const all = projects

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return all.filter(p => {
      if (stageFilter !== 'all' && p.status !== stageFilter) return false
      if (taFilter    !== 'all' && p.taTag  !== taFilter)    return false
      if (!q) return true
      const hay = `${p.title} ${p.compound} ${p.indication} ${p.taTag ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [all, stageFilter, taFilter, searchQuery])

  const counts = useMemo(() => {
    const map: Record<StageTab, number> = {
      all: all.length, uploaded: 0, 'under-review': 0, reviewed: 0, approved: 0,
    }
    for (const p of all) if (p.status in map) map[p.status as StageTab] += 1
    return map
  }, [all])

  const stageCounts = useMemo(() => {
    const m = new Map<IdeationStage, number>()
    for (const s of STAGES_ORDERED) m.set(s, 0)
    for (const p of all) m.set(p.status, (m.get(p.status) ?? 0) + 1)
    return m
  }, [all])
  const stageProgress = useMemo(() => computeStageProgress(all), [all])

  const activeTas = useMemo(() =>
    Array.from(new Set(all.map(p => p.taTag).filter(Boolean))).sort(),
  [all])

  const dirty = stageFilter !== 'all' || searchQuery.trim().length > 0 || taFilter !== 'all'

  const handleReset = () => {
    setStageFilter('all')
    setSearchQuery('')
    setTaFilter('all')
  }

  const handleNewProject = () =>
    navigate(`/projects/${projectId}/ideation-publishing/projects/new`)
  const handleOpen = (p: IdeationProject) =>
    navigate(`/projects/${projectId}/ideation-publishing/projects/${p.id}`)

  const subtitle = [
    project?.shortTitle ?? '—',
    project?.therapeuticArea ?? '—',
    project?.phase ? `Phase ${project.phase}` : null,
    `${all.length} ${all.length === 1 ? 'ideation project' : 'ideation projects'}`,
    'Publication planning + channel output',
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex h-full flex-col" data-screen="ideation-publishing-home">

      {/* ============ Page Header ============ */}
      <div className="flex flex-col gap-4 border-b border-slate-200 bg-white px-8 pt-5 pb-[22px]">
        <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
          <div className="flex flex-none flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: IP_PRIMARY }} />
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">Ideation &amp; Publishing</h1>
            </div>
            <p className="text-sm text-slate-500">{subtitle}</p>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleNewProject}
                data-new-ideation-project
                className="rounded-md px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors"
                style={{ backgroundColor: IP_PRIMARY }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = IP_PRIMARY_HOVER }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = IP_PRIMARY }}
              >
                + New ideation project
              </button>
              <button
                type="button"
                onClick={() => setUploadSourceOpen(true)}
                className="rounded-md border border-slate-200 bg-white px-3.5 py-2.5 text-[13px] font-semibold text-slate-900 transition-colors hover:bg-slate-50"
                data-action="upload-source"
              >
                Upload source document
              </button>
            </div>
          </div>

          {/* Right: four-stage progress stepper. */}
          <div className="flex min-w-[460px] flex-1 flex-col gap-2" style={{ maxWidth: '620px' }}>
            <p className="text-xs font-semibold text-slate-500">Stage progress</p>
            <div className="flex items-start">
              {STAGES_ORDERED.map((stage, i) => {
                const state   = stageProgress[stage] ?? 'pending'
                const count   = stageCounts.get(stage) ?? 0
                const isLast  = i === STAGES_ORDERED.length - 1
                const nextComplete = !isLast && (stageProgress[STAGES_ORDERED[i+1]!] === 'complete')
                return (
                  <Fragment key={stage}>
                    <button
                      type="button"
                      onClick={() => setStageFilter(stage)}
                      className="flex flex-none flex-1 flex-col items-center gap-2 rounded-md px-1 py-1 hover:bg-slate-50"
                      aria-label={`${STAGE_NAMES[stage]} — ${count} ${count === 1 ? 'project' : 'projects'}`}
                      data-stage-step={stage}
                      data-stage-state={state}
                    >
                      {state === 'complete' && (
                        <div className="flex h-[22px] w-[22px] items-center justify-center rounded-full text-[11px] font-extrabold text-white" style={{ backgroundColor: IP_PRIMARY }}>✓</div>
                      )}
                      {state === 'in-progress' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: `2px solid ${IP_PRIMARY}` }} />
                      )}
                      {state === 'pending' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: '2px solid #E2E8F0' }} />
                      )}
                      <div
                        className="text-center text-[11px] leading-tight"
                        style={{ color: state === 'pending' ? '#64748B' : '#1E293B', fontWeight: state === 'in-progress' ? 600 : 400 }}
                      >
                        {STAGE_NAMES[stage]}
                      </div>
                      <p className="font-mono text-[10px] font-medium tracking-wider" style={{ color: count > 0 ? IP_PRIMARY : '#94A3B8' }}>
                        {count} {count === 1 ? 'project' : 'projects'}
                      </p>
                    </button>
                    {!isLast && (
                      <div
                        className="mt-[10px] h-[2px] flex-1"
                        style={{ backgroundColor: state === 'complete' || nextComplete ? IP_PRIMARY : '#E2E8F0' }}
                      />
                    )}
                  </Fragment>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ============ Stage Tabs ============ */}
      <div className="flex flex-none gap-6 overflow-x-auto whitespace-nowrap border-b border-slate-200 bg-white px-8">
        {TABS.map(tab => (
          <TabButton
            key={String(tab.id)}
            label={`${tab.label} (${counts[tab.id]})`}
            active={view === 'ideations' && stageFilter === tab.id}
            onClick={() => { setView('ideations'); setStageFilter(tab.id) }}
          />
        ))}
        <span aria-hidden="true" className="my-3.5 w-px flex-none bg-slate-200" />
        <TabButton
          label="Source Documents"
          active={view === 'sources'}
          onClick={() => setView('sources')}
        />
      </div>

      {/* ============ Content ============ */}
      <div className="flex flex-1 items-start gap-6 overflow-auto bg-slate-50 px-8 py-6">
        {view === 'sources' && projectId ? (
          <div className="flex min-w-0 flex-1 flex-col gap-4">
            <SourceDocumentsTab
              projectId={projectId}
              onUpload={() => setUploadSourceOpen(true)}
            />
          </div>
        ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">

            {/* Filter bar */}
            <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 px-5 py-4">
              <div className="flex min-w-[200px] flex-1 items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" className="flex-none">
                  <circle cx="6" cy="6" r="4.2" fill="none" stroke="#94A3B8" strokeWidth="1.4" />
                  <rect x="8.9" y="9.6" width="4.4" height="1.4" rx="0.7" transform="rotate(45 8.9 9.6)" fill="#94A3B8" />
                </svg>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search ideation projects…"
                  data-search-input
                  className="min-w-0 flex-1 border-none bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
                />
              </div>
              <select
                value={taFilter}
                onChange={e => setTaFilter(e.target.value)}
                aria-label="Filter by therapeutic area"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All therapeutic areas</option>
                {activeTas.map(ta => <option key={ta} value={ta}>{ta}</option>)}
              </select>
              {dirty && (
                <button
                  type="button"
                  onClick={handleReset}
                  data-reset-filters
                  className="p-1 text-xs font-semibold"
                  style={{ color: IP_PRIMARY_HOVER }}
                >
                  Reset filters
                </button>
              )}
            </div>

            {/* Column headers */}
            <div className="grid grid-cols-[2.1fr_1fr_1fr_1fr_1fr_1.2fr] border-b border-slate-200 bg-slate-50 px-5 py-3 text-xs font-semibold text-slate-500">
              <div>Ideation project</div>
              <div>TA</div>
              <div>Stage</div>
              <div>Cards</div>
              <div>Updated</div>
              <div>Owner</div>
            </div>

            {filtered.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-5 py-12">
                <p className="text-sm font-semibold text-slate-900">
                  {dirty ? 'No ideation projects match these filters' : 'No ideation projects yet'}
                </p>
                <p className="text-xs text-slate-500">
                  {dirty
                    ? 'Try clearing a filter.'
                    : 'Start an ideation project from this project’s source material.'}
                </p>
                {dirty
                  ? <button onClick={handleReset} className="text-xs font-semibold" style={{ color: IP_PRIMARY_HOVER }}>Reset filters</button>
                  : <button onClick={handleNewProject} className="mt-1 rounded-md px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: IP_PRIMARY }}>+ New ideation project</button>}
              </div>
            )}

            {filtered.map((p, i) => {
              const statusMeta = IDEATION_STAGE_META[p.status] ?? { label: String(p.status), bg: '#F1F5F9', fg: '#64748B' }
              const isBlocked  = p.sourceGateStatus === 'blocked'
              return (
                <div
                  key={p.id}
                  onClick={() => handleOpen(p)}
                  data-ideation-row={p.id}
                  className="grid cursor-pointer grid-cols-[2.1fr_1fr_1fr_1fr_1fr_1.2fr] items-center border-b border-slate-100 px-5 py-4 text-sm transition-colors hover:bg-slate-50"
                  style={{ borderBottom: i === filtered.length - 1 ? 'none' : undefined }}
                >
                  <div className="pr-4 truncate">
                    <div className="font-semibold text-slate-900 truncate">{p.title || '(untitled)'}</div>
                    {(p.compound || p.indication) && (
                      <div className="mt-0.5 text-xs text-slate-500 truncate">
                        {[p.compound, p.indication].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>
                  <div className="text-slate-700">{p.taTag || '—'}</div>
                  <div>
                    <span
                      className="inline-flex items-center whitespace-nowrap rounded-full text-xs font-semibold"
                      style={{ padding: '3px 10px', backgroundColor: isBlocked ? '#FFF1F2' : statusMeta.bg, color: isBlocked ? '#BE123C' : statusMeta.fg }}
                      data-status-pill={p.status}
                    >
                      {isBlocked ? 'Blocked' : (STAGE_NAMES[p.status] ?? statusMeta.label)}
                    </span>
                  </div>
                  <div className="text-slate-700 tabular-nums">
                    {p.approvedCardCount ?? 0} / {p.contentCardCount ?? 0}
                  </div>
                  <div className="text-slate-500">{formatDate(p.updatedAt)}</div>
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className="flex h-6 w-6 flex-none items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ backgroundColor: IP_PRIMARY_TINT, color: IP_PRIMARY_HOVER }}
                    >
                      {ownerInitials(p.createdByName, p.createdBy)}
                    </div>
                    <span className="truncate text-slate-700">{p.createdByName || ownerInitials(p.createdByName, p.createdBy)}</span>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex justify-between px-1 text-xs text-slate-500">
            <span>Showing {filtered.length} of {all.length} ideation projects</span>
          </div>
        </div>
        )}
      </div>

      {/* Upload source document panel — shared CW flow; routes gated to A-E */}
      <SlidePanel
        open={uploadSourceOpen}
        onClose={() => setUploadSourceOpen(false)}
        title="Upload source document"
        subtitle="Parsed to NL + distilled; feeds the New ideation project wizard."
        storageKey="panel-width-upload-source-ip"
        minWidth={520}
        closeOnOutsideClick
      >
        {uploadSourceOpen && projectId && (
          <UploadDocumentForm
            projectId={projectId}
            onCancel={() => setUploadSourceOpen(false)}
            onSaved={() => setUploadSourceOpen(false)}
          />
        )}
      </SlidePanel>
    </div>
  )
}
