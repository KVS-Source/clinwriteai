// Medical Writing home — mirrors the Clinical Writing and Scientific
// Writing home layout (header + stage stepper + stage tabs + filter row
// + content table + source documents tab). Only the module-specific
// bits differ: purple accent, six MED_STAGE_NAMES stages (numeric
// 1-6), MedContentItem shape + MLR-review wording.

import { Fragment, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import type { MedContentItem, MedContentStatus, MedContentType } from '@platform/types'
import { MED_CONTENT_STATUS_META, MED_CONTENT_TYPE_META } from '@platform/types'
import { medContentApi } from '../../modules/medical-writing/api/medContent'
import { useMedContentStore } from '../../modules/medical-writing/store'
import { projectsApi } from '../../api/projects'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { NewMedContent } from './NewMedContent'
import { UploadMedContent } from './UploadMedContent'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'
import { MED_STAGE_NAMES } from './medLabels'

// Purple palette — the MW accent. Equivalent of the CW blue and SW teal.
const MW_PRIMARY       = '#7C3AED'
const MW_PRIMARY_HOVER = '#6D28D9'
const MW_PRIMARY_TINT  = '#F5F3FF'

const STAGES_ORDERED: readonly number[] = [1, 2, 3, 4, 5, 6]

type StageState = 'complete' | 'in-progress' | 'pending'
function computeStageProgress(items: ReadonlyArray<Pick<MedContentItem, 'stage'>>): Record<number, StageState> {
  const indices = items.map(i => STAGES_ORDERED.indexOf(i.stage)).filter(i => i >= 0)
  const occupied = new Set(indices)
  const minIdx = indices.length === 0 ? 0 : Math.min(...indices)
  const out: Record<number, StageState> = {}
  for (let i = 0; i < STAGES_ORDERED.length; i++) {
    const stage = STAGES_ORDERED[i]!
    if (indices.length === 0)      out[stage] = i === 0 ? 'in-progress' : 'pending'
    else if (occupied.has(i))      out[stage] = 'in-progress'
    else if (i < minIdx)           out[stage] = 'complete'
    else                           out[stage] = 'pending'
  }
  return out
}

// Stable empty-array fallback for useQuery — prevents React #185 loops.
const EMPTY_ITEMS: MedContentItem[] = []

type StageTab = 'all' | 1 | 2 | 3 | 4 | 5 | 6
const TABS: { id: StageTab; label: string; stage: number | null }[] = [
  { id: 'all', label: 'All',                  stage: null },
  { id: 1,     label: `Stage 1 · ${MED_STAGE_NAMES[1]}`, stage: 1 },
  { id: 2,     label: `Stage 2 · ${MED_STAGE_NAMES[2]}`, stage: 2 },
  { id: 3,     label: `Stage 3 · ${MED_STAGE_NAMES[3]}`, stage: 3 },
  { id: 4,     label: `Stage 4 · ${MED_STAGE_NAMES[4]}`, stage: 4 },
  { id: 5,     label: `Stage 5 · ${MED_STAGE_NAMES[5]}`, stage: 5 },
  { id: 6,     label: `Stage 6 · ${MED_STAGE_NAMES[6]}`, stage: 6 },
]

// Stage tab button — matches the CW home's TabButton shape.
function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-active={active || undefined}
      className="relative whitespace-nowrap py-3 text-sm transition-colors"
      style={{
        borderBottom: `2px solid ${active ? MW_PRIMARY : 'transparent'}`,
        color:        active ? MW_PRIMARY_HOVER : '#64748B',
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

function ownerInitials(id: string | null | undefined): string {
  if (!id) return '—'
  const cleaned = id.replace(/^user-/, '').replace(/[^a-zA-Z0-9]/g, '')
  return cleaned.slice(0, 2).toUpperCase() || '—'
}

export function MedicalWritingHome() {
  const { projectId } = useParams()
  const navigate      = useNavigate()
  const statusFilterStore = useMedContentStore(s => s.statusFilter)
  const searchQuery       = useMedContentStore(s => s.searchQuery)
  const setStatusFilterStore = useMedContentStore(s => s.setStatusFilter)
  const setSearchQuery       = useMedContentStore(s => s.setSearchQuery)
  const setContents          = useMedContentStore(s => s.setContents)

  const [stageFilter, setStageFilter] = useState<StageTab>('all')
  const [typeFilter,  setTypeFilter]  = useState<MedContentType | 'all'>('all')
  // Keep the store filter in sync with the local select — status filter
  // lives on the store so other MW screens can pick it up.
  const statusFilter = statusFilterStore
  const setStatusFilter = setStatusFilterStore

  const [newContentOpen, setNewContentOpen] = useState<false | { duplicateSourceId: string | null }>(false)
  const [uploadContentOpen, setUploadContentOpen] = useState(false)
  const [uploadSourceOpen,  setUploadSourceOpen]  = useState(false)
  const [view, setView] = useState<'content' | 'sources'>('content')

  const { data: contents = EMPTY_ITEMS } = useQuery({
    queryKey: ['medContent', projectId],
    queryFn:  () => medContentApi.list(projectId!),
    enabled:  !!projectId,
  })
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  useEffect(() => { setContents(contents) }, [contents, setContents])

  const all = contents

  // Filter — stage + search + type + status
  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return all.filter(item => {
      if (stageFilter !== 'all' && item.stage !== stageFilter) return false
      if (typeFilter   !== 'all' && item.type   !== typeFilter)   return false
      if (statusFilter !== 'all' && item.status !== statusFilter) return false
      if (!q) return true
      const hay = `${item.title} ${item.type} ${item.taTag ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [all, stageFilter, typeFilter, statusFilter, searchQuery])

  const counts = useMemo(() => {
    const map: Record<StageTab, number> = { all: all.length, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 }
    for (const i of all) {
      if (i.stage >= 1 && i.stage <= 6) map[i.stage as StageTab] += 1
    }
    return map
  }, [all])

  const stageCounts = useMemo(() => {
    const m = new Map<number, number>()
    for (const s of STAGES_ORDERED) m.set(s, 0)
    for (const i of all) m.set(i.stage, (m.get(i.stage) ?? 0) + 1)
    return m
  }, [all])
  const stageProgress = useMemo(() => computeStageProgress(all), [all])

  const activeTypes = useMemo(() =>
    Array.from(new Set(all.map(i => i.type))).sort(),
  [all])
  const activeStatuses = useMemo(() =>
    Array.from(new Set(all.map(i => i.status))).sort(),
  [all])

  const dirty = stageFilter !== 'all' || searchQuery.trim().length > 0 || typeFilter !== 'all' || statusFilter !== 'all'

  const handleReset = () => {
    setStageFilter('all')
    setSearchQuery('')
    setTypeFilter('all')
    setStatusFilter('all')
  }

  const handleNewContent = () => setNewContentOpen({ duplicateSourceId: null })
  const handleUploadContent = () => setUploadContentOpen(true)
  const handleOpen = (item: MedContentItem) =>
    navigate(`/projects/${projectId}/medical-writing/content/${item.id}`)

  const subtitle = [
    project?.shortTitle ?? '—',
    project?.therapeuticArea ?? '—',
    project?.phase ? `Phase ${project.phase}` : null,
    `${contents.length} ${contents.length === 1 ? 'content item' : 'content items'}`,
    'MLR-tracked',
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex h-full flex-col" data-screen="medical-writing-home">

      {/* ============ Page Header ============ */}
      <div className="flex flex-col gap-4 border-b border-slate-200 bg-white px-8 pt-5 pb-[22px]">
        <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
          <div className="flex flex-none flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: MW_PRIMARY }} />
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">Medical Writing</h1>
            </div>
            <p className="text-sm text-slate-500">{subtitle}</p>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleNewContent}
                data-new-content
                className="rounded-md px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors"
                style={{ backgroundColor: MW_PRIMARY }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = MW_PRIMARY_HOVER }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = MW_PRIMARY }}
              >
                + New content item
              </button>
              <button
                type="button"
                onClick={handleUploadContent}
                className="rounded-md border border-slate-200 bg-white px-3.5 py-2.5 text-[13px] font-semibold text-slate-900 transition-colors hover:bg-slate-50"
                data-action="upload-content"
              >
                Upload content item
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

          {/* Right: stage progress stepper — six MW stages. */}
          <div className="flex min-w-[600px] flex-1 flex-col gap-2" style={{ maxWidth: '760px' }}>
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
                      onClick={() => setStageFilter(stage as StageTab)}
                      className="flex flex-none flex-1 flex-col items-center gap-2 rounded-md px-1 py-1 hover:bg-slate-50"
                      aria-label={`Stage ${stage} ${MED_STAGE_NAMES[stage]} — ${count} ${count === 1 ? 'item' : 'items'}`}
                      data-stage-step={stage}
                      data-stage-state={state}
                    >
                      {state === 'complete' && (
                        <div className="flex h-[22px] w-[22px] items-center justify-center rounded-full text-[11px] font-extrabold text-white" style={{ backgroundColor: MW_PRIMARY }}>✓</div>
                      )}
                      {state === 'in-progress' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: `2px solid ${MW_PRIMARY}` }} />
                      )}
                      {state === 'pending' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: '2px solid #E2E8F0' }} />
                      )}
                      <div
                        className="text-center text-[11px] leading-tight"
                        style={{ color: state === 'pending' ? '#64748B' : '#1E293B', fontWeight: state === 'in-progress' ? 600 : 400 }}
                      >
                        {MED_STAGE_NAMES[stage]}
                      </div>
                      <p className="font-mono text-[10px] font-medium tracking-wider" style={{ color: count > 0 ? MW_PRIMARY : '#94A3B8' }}>
                        {count} {count === 1 ? 'item' : 'items'}
                      </p>
                    </button>
                    {!isLast && (
                      <div
                        className="mt-[10px] h-[2px] flex-1"
                        style={{ backgroundColor: state === 'complete' || nextComplete ? MW_PRIMARY : '#E2E8F0' }}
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
            active={view === 'content' && stageFilter === tab.id}
            onClick={() => { setView('content'); setStageFilter(tab.id) }}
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
                  placeholder="Search content items…"
                  data-search-input
                  className="min-w-0 flex-1 border-none bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
                />
              </div>
              <select
                value={typeFilter}
                onChange={e => setTypeFilter(e.target.value as MedContentType | 'all')}
                aria-label="Filter by type"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All content types</option>
                {activeTypes.map(ty => <option key={ty} value={ty}>{MED_CONTENT_TYPE_META[ty]?.label ?? ty}</option>)}
              </select>
              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value as MedContentStatus | 'all')}
                aria-label="Filter by status"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All statuses</option>
                {activeStatuses.map(st => <option key={st} value={st}>{MED_CONTENT_STATUS_META[st]?.label ?? st}</option>)}
              </select>
              {dirty && (
                <button
                  type="button"
                  onClick={handleReset}
                  data-reset-filters
                  className="p-1 text-xs font-semibold"
                  style={{ color: MW_PRIMARY_HOVER }}
                >
                  Reset filters
                </button>
              )}
            </div>

            {/* Column headers */}
            <div className="grid grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] border-b border-slate-200 bg-slate-50 px-5 py-3 text-xs font-semibold text-slate-500">
              <div>Content item</div>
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
                  {dirty ? 'No content items match these filters' : 'No content items yet'}
                </p>
                <p className="text-xs text-slate-500">
                  {dirty
                    ? 'Try clearing a filter.'
                    : 'Create your first medical-writing content item from this project’s source material.'}
                </p>
                {dirty
                  ? <button onClick={handleReset} className="text-xs font-semibold" style={{ color: MW_PRIMARY_HOVER }}>Reset filters</button>
                  : <button onClick={handleNewContent} className="mt-1 rounded-md px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: MW_PRIMARY }}>+ New content item</button>}
              </div>
            )}

            {filtered.map((item, i) => {
              const typeMeta   = MED_CONTENT_TYPE_META[item.type]   ?? { label: String(item.type).toUpperCase(), bg: MW_PRIMARY_TINT, fg: MW_PRIMARY_HOVER, code: '', patientFacing: false }
              const statusMeta = MED_CONTENT_STATUS_META[item.status] ?? { label: String(item.status), bg: '#F1F5F9', fg: '#64748B' }
              const stageName  = MED_STAGE_NAMES[item.stage] ?? `Stage ${item.stage}`
              return (
                <div
                  key={item.id}
                  onClick={() => handleOpen(item)}
                  data-content-row={item.id}
                  className="grid cursor-pointer grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] items-center border-b border-slate-100 px-5 py-4 text-sm transition-colors hover:bg-slate-50"
                  style={{ borderBottom: i === filtered.length - 1 ? 'none' : undefined }}
                >
                  <div className="pr-4 truncate">
                    <div className="font-semibold text-slate-900 truncate">{item.title || '(untitled)'}</div>
                    {item.taTag && (
                      <div className="mt-0.5 text-xs text-slate-500 truncate">{item.taTag}</div>
                    )}
                  </div>
                  <div>
                    <span
                      className="inline-flex items-center rounded font-mono text-[10px] font-medium"
                      style={{ padding: '3px 6px', backgroundColor: typeMeta.bg, color: typeMeta.fg }}
                    >
                      {typeMeta.code || typeMeta.label}
                    </span>
                  </div>
                  <div className="text-slate-700">Stage {item.stage} · {stageName}</div>
                  <div>
                    <span
                      className="inline-flex items-center whitespace-nowrap rounded-full text-xs font-semibold"
                      style={{ padding: '3px 10px', backgroundColor: statusMeta.bg, color: statusMeta.fg }}
                      data-status-pill={item.status}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <div className="text-slate-500">{formatDate(item.updatedAt)}</div>
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className="flex h-6 w-6 flex-none items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ backgroundColor: MW_PRIMARY_TINT, color: MW_PRIMARY_HOVER }}
                    >
                      {ownerInitials(item.ownerId)}
                    </div>
                    <span className="truncate text-slate-700">{ownerInitials(item.ownerId)}</span>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex justify-between px-1 text-xs text-slate-500">
            <span>Showing {filtered.length} of {contents.length} content items</span>
          </div>
        </div>
        )}
      </div>

      {/* New content item slide panel */}
      <SlidePanel
        open={!!newContentOpen}
        onClose={() => setNewContentOpen(false)}
        title="New content item"
        subtitle="Set type, compliance track, audience, and seed the draft."
        storageKey="panel-width-new-med-content"
        minWidth={520}
        closeOnOutsideClick
      >
        {newContentOpen && projectId && (
          <NewMedContent
            projectId={projectId}
            onCancel={() => setNewContentOpen(false)}
            onCreated={(id: string) => {
              setNewContentOpen(false)
              navigate(`/projects/${projectId}/medical-writing/content/${id}`)
            }}
          />
        )}
      </SlidePanel>

      {/* Upload-existing content panel (keeps the current UploadMedContent flow) */}
      <SlidePanel
        open={uploadContentOpen}
        onClose={() => setUploadContentOpen(false)}
        title="Upload content item"
        subtitle="Import an existing final asset for tracking + MLR."
        storageKey="panel-width-upload-med-content"
        minWidth={520}
        closeOnOutsideClick
      >
        {uploadContentOpen && projectId && (
          <UploadMedContent
            projectId={projectId}
            onCancel={() => setUploadContentOpen(false)}
            onCreated={() => setUploadContentOpen(false)}
          />
        )}
      </SlidePanel>

      {/* Upload source document panel — shared CW flow; routes gated to A/B/C */}
      <SlidePanel
        open={uploadSourceOpen}
        onClose={() => setUploadSourceOpen(false)}
        title="Upload source document"
        subtitle="Parsed to NL + distilled; feeds the New Content Item wizard."
        storageKey="panel-width-upload-source-mw"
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
