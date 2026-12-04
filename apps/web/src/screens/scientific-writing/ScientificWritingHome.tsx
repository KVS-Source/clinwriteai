import { Fragment, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { Publication, PublicationStage, PublicationStatus, PublicationType } from '@platform/types'
import { publicationsApi, projectsApi } from '../../api'
import { SlidePanel } from '../../components/ui'
import { usePublicationStore } from '../../modules/scientific-writing/store'
import { NewPublicationWizard } from './NewPublicationWizard'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'

// Scientific Writing's five stages, in lifecycle order. Mirrors the
// Clinical Writing stepper's shape so both home screens read the same
// way — the only module-specific thing is the stage names + colour.
const STAGES_ORDERED: readonly PublicationStage[] = ['planning', 'authoring', 'review', 'submission', 'published']
const STAGE_PROGRESS_LABEL: Record<PublicationStage, string> = {
  planning:   'Planning',
  authoring:  'Authoring',
  review:     'Review',
  submission: 'Submission',
  published:  'Final Output',
}

// Teal palette — the SW accent. Equivalent of the CW blue.
const SW_PRIMARY       = '#0D9488'
const SW_PRIMARY_HOVER = '#0F766E'
const SW_PRIMARY_TINT  = '#F0FDFA'

type StageState = 'complete' | 'in-progress' | 'pending'
function computeStageProgress(pubs: ReadonlyArray<Pick<Publication, 'stage'>>): Record<PublicationStage, StageState> {
  const idx = (s: PublicationStage) => STAGES_ORDERED.indexOf(s)
  const indices = pubs.map(p => idx(p.stage)).filter(i => i >= 0)
  const occupied = new Set(indices)
  const minIdx = indices.length === 0 ? 0 : Math.min(...indices)
  const out = {} as Record<PublicationStage, StageState>
  for (let i = 0; i < STAGES_ORDERED.length; i++) {
    const stage = STAGES_ORDERED[i]!
    if (indices.length === 0)      out[stage] = i === 0 ? 'in-progress' : 'pending'
    else if (occupied.has(i))      out[stage] = 'in-progress'
    else if (i < minIdx)           out[stage] = 'complete'
    else                           out[stage] = 'pending'
  }
  return out
}

// Stable empty-array fallback for useQuery — prevents React #185
// (setter-in-useEffect loops on the transient `[]` default reference).
const EMPTY_PUBS: Publication[] = []

// --- Static config ---

type Tab = 'all' | PublicationStage

const TABS: { id: Tab; label: string; stage: PublicationStage | null }[] = [
  { id: 'all',        label: 'All',           stage: null },
  { id: 'planning',   label: 'Planning',      stage: 'planning' },
  { id: 'authoring',  label: 'Authoring',     stage: 'authoring' },
  { id: 'review',     label: 'Review',        stage: 'review' },
  { id: 'submission', label: 'Submission',    stage: 'submission' },
  { id: 'published',  label: 'Final Output',  stage: 'published' },
]

// Publication type → badge colours
const TYPE_META: Record<PublicationType, { label: string; bg: string; fg: string }> = {
  'manuscript':             { label: 'MANUSCRIPT', bg: '#F0FDFA', fg: '#0F766E' },
  'abstract':               { label: 'ABSTRACT',   bg: '#F0FDFA', fg: '#0F766E' },
  'poster':                 { label: 'POSTER',     bg: '#F0FDFA', fg: '#0F766E' },
  'pls':                    { label: 'PLS',        bg: '#F1F5F9', fg: '#64748B' },
  'plain-language-summary': { label: 'PLS',        bg: '#F1F5F9', fg: '#64748B' },
  'letter':                 { label: 'LETTER',     bg: '#F1F5F9', fg: '#64748B' },
  'review':                 { label: 'REVIEW',     bg: '#F0FDFA', fg: '#0F766E' },
}

// Publication status → pill colours + label
const STATUS_META: Record<PublicationStatus, { label: string; bg: string; fg: string }> = {
  'not-started':       { label: 'Not Started',       bg: '#F8FAFC', fg: '#64748B' },
  'in-authoring':      { label: 'In Authoring',      bg: '#EFF6FF', fg: '#2563EB' },
  'in-review':         { label: 'In Review',         bg: '#FFFBEB', fg: '#B45309' },
  'under-peer-review': { label: 'Under Peer Review', bg: '#FFFBEB', fg: '#B45309' },
  'submitted':         { label: 'Submitted',         bg: '#F0FDF4', fg: '#15803D' },
  'accepted':          { label: 'Accepted',          bg: '#F0FDF4', fg: '#15803D' },
  'published':         { label: 'Published',         bg: '#F0FDF4', fg: '#15803D' },
  'withdrawn':         { label: 'Withdrawn',         bg: '#F1F5F9', fg: '#475569' },
}

// Stage label used in the mono chip inside the card header
const STAGE_LABEL: Record<PublicationStage, string> = {
  planning:   'Planning',
  authoring:  'Authoring',
  review:     'Review',
  submission: 'Submission',
  published:  'Final Output',
}

// --- Subcomponents ---

// Stage tab button — matches the CW home's TabButton shape (underline on
// active) but uses the SW teal accent.
function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-active={active || undefined}
      className="relative whitespace-nowrap py-3 text-sm transition-colors"
      style={{
        borderBottom: `2px solid ${active ? SW_PRIMARY : 'transparent'}`,
        color:        active ? SW_PRIMARY_HOVER : '#64748B',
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

// --- Screen ---

export function ScientificWritingHome() {
  const { projectId }         = useParams()
  const navigate              = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()

  // New-publication slide panel. Opens from the "+ New publication" button
  // OR from a ?new=1 query flag (used by the /scientific-writing/new
  // legacy route which redirects here so bookmarks keep working).
  const [newPubOpen, setNewPubOpen] = useState(false)
  // Upload-source slide panel. Reuses CW's UploadDocumentForm (same
  // project-scoped /documents/upload endpoint; gate opened to Module B).
  const [uploadOpen, setUploadOpen] = useState(false)
  // Which pane renders below the tab bar: 'publications' (the default
  // table) or 'sources' (the project's source-document library).
  const [view, setView] = useState<'publications' | 'sources'>('publications')
  useEffect(() => {
    if (searchParams.get('new') === '1') {
      setNewPubOpen(true)
      const next = new URLSearchParams(searchParams)
      next.delete('new')
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setSearchParams])
  const stageFilter           = usePublicationStore(s => s.stageFilter)
  const searchQuery           = usePublicationStore(s => s.searchQuery)
  const setStageFilter        = usePublicationStore(s => s.setStageFilter)
  const setSearchQuery        = usePublicationStore(s => s.setSearchQuery)
  const setPublications       = usePublicationStore(s => s.setPublications)

  // Design prop toggle — forces the empty-state render for prototyping.
  const [showEmptyState]      = useState(false)

  const { data: publications = EMPTY_PUBS } = useQuery({
    queryKey: ['publications', projectId],
    queryFn:  () => publicationsApi.list(projectId!),
    enabled:  !!projectId,
  })
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  // Type + Status dropdown filters (match CW home's filter row).
  const [typeFilter,   setTypeFilter]   = useState<PublicationType | 'all'>('all')
  const [statusFilter, setStatusFilter] = useState<PublicationStatus | 'all'>('all')

  useEffect(() => {
    setPublications(publications)
  }, [publications, setPublications])

  const all: Publication[] = showEmptyState ? [] : publications

  // Filter — stage + search + type + status
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return all.filter(p => {
      if (stageFilter !== 'all' && p.stage !== stageFilter) return false
      if (typeFilter   !== 'all' && p.type   !== typeFilter)   return false
      if (statusFilter !== 'all' && p.status !== statusFilter) return false
      if (!q) return true
      const hay = `${p.title} ${p.type} ${p.journal ?? ''} ${p.keyMessage ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [all, stageFilter, typeFilter, statusFilter, searchQuery])

  const counts = useMemo(() => {
    const map: Record<Tab, number> = {
      all: all.length, planning: 0, authoring: 0, review: 0, submission: 0, published: 0,
    }
    for (const p of all) {
      if (p.stage in map) map[p.stage as Tab] += 1
    }
    return map
  }, [all])

  // Per-stage counts for the header stepper + stage progress states.
  const stageCounts = useMemo(() => {
    const m = new Map<PublicationStage, number>()
    for (const s of STAGES_ORDERED) m.set(s, 0)
    for (const p of all) m.set(p.stage, (m.get(p.stage) ?? 0) + 1)
    return m
  }, [all])
  const stageProgress = useMemo(() => computeStageProgress(all), [all])

  // Options for the type + status dropdowns — derived from what the
  // current publications actually use so authors never see a filter
  // option that would match zero rows.
  const activeTypes = useMemo(() =>
    Array.from(new Set(all.map(p => p.type))).sort(),
  [all])
  const activeStatuses = useMemo(() =>
    Array.from(new Set(all.map(p => p.status))).sort(),
  [all])

  const dirty = stageFilter !== 'all' || searchQuery.trim().length > 0 || typeFilter !== 'all' || statusFilter !== 'all'

  const handleReset = () => {
    setStageFilter('all')
    setSearchQuery('')
    setTypeFilter('all')
    setStatusFilter('all')
  }

  const handleNewPublication = () => {
    setNewPubOpen(true)
  }

  const handleOpenPub = (pub: Publication) => {
    navigate(`/projects/${projectId}/scientific-writing/publications/${pub.id}`)
  }

  const subtitle = [
    project?.shortTitle ?? '—',
    project?.therapeuticArea ?? '—',
    project?.phase ? `Phase ${project.phase}` : null,
    `${publications.length} ${publications.length === 1 ? 'publication' : 'publications'}`,
    'GPP 2022 compliant',
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex h-full flex-col" data-screen="scientific-writing-home">

      {/* ============ Page Header ============ */}
      <div className="flex flex-col gap-4 border-b border-slate-200 bg-white px-8 pt-5 pb-[22px]">
        <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
          {/* Left: title + meta + buttons */}
          <div className="flex flex-none flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: SW_PRIMARY }} />
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">Scientific Writing</h1>
            </div>
            <p className="text-sm text-slate-500">{subtitle}</p>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleNewPublication}
                data-new-publication
                className="rounded-md px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors"
                style={{ backgroundColor: SW_PRIMARY }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = SW_PRIMARY_HOVER }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = SW_PRIMARY }}
              >
                + New publication
              </button>
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="rounded-md border border-slate-200 bg-white px-3.5 py-2.5 text-[13px] font-semibold text-slate-900 transition-colors hover:bg-slate-50"
                data-action="upload-source"
              >
                Upload source document
              </button>
            </div>
          </div>

          {/* Right: stage progress stepper — same shape as CW. */}
          <div className="flex min-w-[520px] flex-1 flex-col gap-2" style={{ maxWidth: '660px' }}>
            <p className="text-xs font-semibold text-slate-500">Stage progress</p>
            <div className="flex items-start">
              {STAGES_ORDERED.map((stage, i) => {
                const state   = stageProgress[stage]
                const count   = stageCounts.get(stage) ?? 0
                const isLast  = i === STAGES_ORDERED.length - 1
                const nextComplete = !isLast && stageProgress[STAGES_ORDERED[i+1]!] === 'complete'
                return (
                  <Fragment key={stage}>
                    <button
                      type="button"
                      onClick={() => setStageFilter(stage)}
                      className="flex flex-none flex-1 flex-col items-center gap-2 rounded-md px-1 py-1 hover:bg-slate-50"
                      aria-label={`${STAGE_PROGRESS_LABEL[stage]} — ${count} ${count === 1 ? 'pub' : 'pubs'}`}
                      data-stage-step={stage}
                      data-stage-state={state}
                    >
                      {state === 'complete' && (
                        <div className="flex h-[22px] w-[22px] items-center justify-center rounded-full text-[11px] font-extrabold text-white" style={{ backgroundColor: SW_PRIMARY }}>✓</div>
                      )}
                      {state === 'in-progress' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: `2px solid ${SW_PRIMARY}` }} />
                      )}
                      {state === 'pending' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: '2px solid #E2E8F0' }} />
                      )}
                      <div
                        className="text-center text-[11px] leading-tight"
                        style={{ color: state === 'pending' ? '#64748B' : '#1E293B', fontWeight: state === 'in-progress' ? 600 : 400 }}
                      >
                        {STAGE_PROGRESS_LABEL[stage]}
                      </div>
                      <p className="font-mono text-[10px] font-medium tracking-wider" style={{ color: count > 0 ? SW_PRIMARY : '#94A3B8' }}>
                        {count} {count === 1 ? 'pub' : 'pubs'}
                      </p>
                    </button>
                    {!isLast && (
                      <div
                        className="mt-[10px] h-[2px] flex-1"
                        style={{ backgroundColor: state === 'complete' || nextComplete ? SW_PRIMARY : '#E2E8F0' }}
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
            key={tab.id}
            label={`${tab.label} (${counts[tab.id]})`}
            active={view === 'publications' && stageFilter === tab.id}
            onClick={() => { setView('publications'); setStageFilter(tab.id) }}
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
              onUpload={() => setUploadOpen(true)}
            />
          </div>
        ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5">
          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">

            {/* Filter bar — search + type + status + reset (mirrors CW) */}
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
                  placeholder="Search publications…"
                  data-search-input
                  className="min-w-0 flex-1 border-none bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
                />
              </div>
              <select
                value={typeFilter}
                onChange={e => setTypeFilter(e.target.value as PublicationType | 'all')}
                aria-label="Filter by type"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All publication types</option>
                {activeTypes.map(ty => <option key={ty} value={ty}>{TYPE_META[ty]?.label ?? ty}</option>)}
              </select>
              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value as PublicationStatus | 'all')}
                aria-label="Filter by status"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All statuses</option>
                {activeStatuses.map(st => <option key={st} value={st}>{STATUS_META[st]?.label ?? st}</option>)}
              </select>
              {dirty && (
                <button
                  type="button"
                  onClick={handleReset}
                  data-reset-filters
                  className="p-1 text-xs font-semibold"
                  style={{ color: SW_PRIMARY_HOVER }}
                >
                  Reset filters
                </button>
              )}
            </div>

            {/* Column headers */}
            <div className="grid grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] border-b border-slate-200 bg-slate-50 px-5 py-3 text-xs font-semibold text-slate-500">
              <div>Publication</div>
              <div>Type</div>
              <div>Stage</div>
              <div>Status</div>
              <div>Updated</div>
              <div>Owner</div>
            </div>

            {/* Rows */}
            {filtered.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-5 py-12">
                <p className="text-sm font-semibold text-slate-900">
                  {dirty ? 'No publications match these filters' : 'No publications yet'}
                </p>
                <p className="text-xs text-slate-500">
                  {dirty
                    ? 'Try clearing a filter.'
                    : 'Create your first publication from this project’s source material.'}
                </p>
                {dirty
                  ? <button onClick={handleReset} className="text-xs font-semibold" style={{ color: SW_PRIMARY_HOVER }}>Reset filters</button>
                  : <button onClick={handleNewPublication} className="mt-1 rounded-md px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: SW_PRIMARY }}>+ New publication</button>}
              </div>
            )}

            {filtered.map((pub, i) => {
              const typeMeta   = TYPE_META[pub.type]   ?? { label: pub.type.toUpperCase(), bg: SW_PRIMARY_TINT, fg: SW_PRIMARY_HOVER }
              const statusMeta = STATUS_META[pub.status] ?? { label: pub.status, bg: '#F1F5F9', fg: '#64748B' }
              return (
                <div
                  key={pub.id}
                  onClick={() => handleOpenPub(pub)}
                  data-pub-row={pub.id}
                  className="grid cursor-pointer grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] items-center border-b border-slate-100 px-5 py-4 text-sm transition-colors hover:bg-slate-50"
                  style={{ borderBottom: i === filtered.length - 1 ? 'none' : undefined }}
                >
                  <div className="pr-4 truncate">
                    <div className="font-semibold text-slate-900 truncate">{pub.title || '(untitled)'}</div>
                    {pub.journal && (
                      <div className="mt-0.5 text-xs text-slate-500 truncate">{pub.journal}</div>
                    )}
                  </div>
                  <div>
                    <span
                      className="inline-flex items-center rounded font-mono text-[10px] font-medium"
                      style={{ padding: '3px 6px', backgroundColor: typeMeta.bg, color: typeMeta.fg }}
                    >
                      {typeMeta.label}
                    </span>
                  </div>
                  <div className="text-slate-700">{STAGE_LABEL[pub.stage] ?? pub.stage}</div>
                  <div>
                    <span
                      className="inline-flex items-center whitespace-nowrap rounded-full text-xs font-semibold"
                      style={{ padding: '3px 10px', backgroundColor: statusMeta.bg, color: statusMeta.fg }}
                      data-status-pill={pub.status}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <div className="text-slate-500">{formatDate(pub.updatedAt)}</div>
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className="flex h-6 w-6 flex-none items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ backgroundColor: SW_PRIMARY_TINT, color: SW_PRIMARY_HOVER }}
                    >
                      {pub.ownerInitials}
                    </div>
                    <span className="truncate text-slate-700">{pub.ownerInitials}</span>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Count footer */}
          <div className="flex justify-between px-1 text-xs text-slate-500">
            <span>Showing {filtered.length} of {publications.length} publications</span>
          </div>
        </div>
        )}
      </div>

      {/* New publication wizard — opens in a right-edge slide panel, same
          UX as the Clinical Writing "New document" flow. */}
      <SlidePanel
        open={newPubOpen}
        onClose={() => setNewPubOpen(false)}
        title="New publication"
        subtitle="Step through type, sources, authors, details, and AI."
        storageKey="panel-width-new-publication"
        minWidth={520}
        closeOnOutsideClick={false}
      >
        {newPubOpen && projectId && (
          <NewPublicationWizard onClose={() => setNewPubOpen(false)} />
        )}
      </SlidePanel>

      {/* Upload-source slide panel — reuses CW's UploadDocumentForm. The
          same project source library is shared across CW + SW (routes
          opened to both modules in upload-routes.ts). Uploads are
          classified + distilled by the shared workers, then appear in
          the New Publication wizard's source pool. */}
      <SlidePanel
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Upload source document"
        subtitle="Parsed to NL + distilled so the New Publication wizard can use it as a source."
        storageKey="panel-width-upload-source-sw"
        minWidth={520}
        closeOnOutsideClick={false}
      >
        {uploadOpen && projectId && (
          <UploadDocumentForm
            projectId={projectId}
            onCancel={() => setUploadOpen(false)}
            onSaved={() => setUploadOpen(false)}
          />
        )}
      </SlidePanel>
    </div>
  )
}
