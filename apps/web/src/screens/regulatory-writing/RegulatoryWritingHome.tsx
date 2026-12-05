// Regulatory Writing home — mirrors the Clinical / Scientific / Medical
// Writing home layout (header + stage stepper + stage tabs + filter row
// + submissions table + source documents tab). Only the module-specific
// bits differ: red accent, six regulatory-submission stages, submission
// shape with HA targets and gateway status.

import { Fragment, useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import type { RegulatorySubmission, RegSubmissionType, SubmissionStatus } from '@platform/types'
import { regulatoryWritingApi } from '../../modules/regulatory-writing/api/regulatoryWriting'
import { useRegulatorySubmissionStore } from '../../modules/regulatory-writing/store'
import { projectsApi } from '../../api/projects'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'

// Red palette — the RW accent. Equivalent of CW blue / SW teal / MW purple.
const RW_PRIMARY       = '#B0200D'
const RW_PRIMARY_HOVER = '#8A1A0A'
const RW_PRIMARY_TINT  = '#FFF5F5'

const STAGES_ORDERED: readonly number[] = [1, 2, 3, 4, 5, 6]

// Human labels for the six numeric stages tracked on RegulatorySubmission.
// "Preparation" (not "Source gathering") so it doesn't visually collide
// with the Source Documents tab in the top bar — different concepts,
// one is a workflow stage, the other is an upload library.
const STAGE_NAMES: Record<number, string> = {
  1: 'Preparation',
  2: 'Authoring',
  3: 'Finalisation',
  4: 'Super review',
  5: 'Publishing',
  6: 'Submitted',
}

// Submission type → pill meta.
const TYPE_META: Record<RegSubmissionType, { label: string; bg: string; fg: string }> = {
  'ind':          { label: 'IND',         bg: '#FFF5F5', fg: '#B0200D' },
  'nda-maa':      { label: 'NDA/MAA',     bg: '#FFF5F5', fg: '#B0200D' },
  'psur-pbrer':   { label: 'PSUR/PBRER',  bg: '#FFE0E0', fg: '#B0200D' },
  'rmp-rems':     { label: 'RMP/REMS',    bg: '#FFE0E0', fg: '#B0200D' },
  'ha-response':  { label: 'HA Response', bg: '#FFF5F5', fg: '#B0200D' },
  'cer':          { label: 'CER',         bg: '#FFF5F5', fg: '#B0200D' },
  'orphan-drug':  { label: 'ODD',         bg: '#FFF5F5', fg: '#B0200D' },
}

// Submission status → pill meta.
const STATUS_META: Record<SubmissionStatus, { label: string; bg: string; fg: string }> = {
  'source-gathering':   { label: 'Preparation',        bg: '#F8FAFC', fg: '#64748B' },
  'module2-authoring':  { label: 'Authoring',          bg: '#EFF6FF', fg: '#2563EB' },
  'finalisation':       { label: 'Finalisation',       bg: '#FFFBEB', fg: '#B45309' },
  'super-review':       { label: 'Super review',       bg: '#FFFBEB', fg: '#B45309' },
  'publishing':         { label: 'Publishing',         bg: '#F0FDFA', fg: '#0F766E' },
  'submitted':          { label: 'Submitted',          bg: '#F0FDF4', fg: '#15803D' },
  'post-submission':    { label: 'Post-submission',    bg: '#F0FDF4', fg: '#15803D' },
}

type StageState = 'complete' | 'in-progress' | 'pending'
function computeStageProgress(subs: ReadonlyArray<Pick<RegulatorySubmission, 'stage'>>): Record<number, StageState> {
  const indices = subs.map(s => STAGES_ORDERED.indexOf(s.stage)).filter(i => i >= 0)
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

const EMPTY_SUBS: RegulatorySubmission[] = []

type StageTab = 'all' | 1 | 2 | 3 | 4 | 5 | 6
const TABS: { id: StageTab; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 1,     label: `Stage 1 · ${STAGE_NAMES[1]}` },
  { id: 2,     label: `Stage 2 · ${STAGE_NAMES[2]}` },
  { id: 3,     label: `Stage 3 · ${STAGE_NAMES[3]}` },
  { id: 4,     label: `Stage 4 · ${STAGE_NAMES[4]}` },
  { id: 5,     label: `Stage 5 · ${STAGE_NAMES[5]}` },
  { id: 6,     label: `Stage 6 · ${STAGE_NAMES[6]}` },
]

function TabButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-active={active || undefined}
      className="relative whitespace-nowrap py-3 text-sm transition-colors"
      style={{
        borderBottom: `2px solid ${active ? RW_PRIMARY : 'transparent'}`,
        color:        active ? RW_PRIMARY_HOVER : '#64748B',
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

function routeForStage(sub: RegulatorySubmission, projectId: string): string {
  const base = `/projects/${projectId}/regulatory-writing/submissions/${sub.id}`
  switch (sub.status) {
    case 'source-gathering':
    case 'module2-authoring':  return base
    case 'finalisation':       return `${base}/finalisation`
    case 'super-review':       return `${base}/super-review`
    case 'publishing':         return `${base}/publishing`
    case 'submitted':
    case 'post-submission':    return `${base}/final`
    default:                   return base
  }
}

export function RegulatoryWritingHome() {
  const { projectId } = useParams()
  const navigate      = useNavigate()

  const submissions    = useRegulatorySubmissionStore(s => s.submissions)
  const setSubmissions = useRegulatorySubmissionStore(s => s.setSubmissions)

  const [stageFilter,  setStageFilter]  = useState<StageTab>('all')
  const [typeFilter,   setTypeFilter]   = useState<RegSubmissionType | 'all'>('all')
  const [statusFilter, setStatusFilter] = useState<SubmissionStatus | 'all'>('all')
  const [searchQuery,  setSearchQuery]  = useState('')

  const [uploadSourceOpen, setUploadSourceOpen] = useState(false)
  const [view, setView] = useState<'submissions' | 'sources'>('submissions')

  const { data: fetchedSubs = EMPTY_SUBS } = useQuery({
    queryKey: ['reg-submissions', projectId],
    queryFn:  () => regulatoryWritingApi.listSubmissions(projectId!),
    enabled:  !!projectId,
  })
  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  useEffect(() => { setSubmissions(fetchedSubs as RegulatorySubmission[]) }, [fetchedSubs, setSubmissions])

  const all = submissions

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return all.filter(s => {
      if (stageFilter !== 'all' && s.stage !== stageFilter) return false
      if (typeFilter   !== 'all' && s.submissionType !== typeFilter) return false
      if (statusFilter !== 'all' && s.status !== statusFilter) return false
      if (!q) return true
      const hay = `${s.title} ${s.submissionType} ${s.compound} ${s.indication} ${s.taTag ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [all, stageFilter, typeFilter, statusFilter, searchQuery])

  const counts = useMemo(() => {
    const map: Record<StageTab, number> = { all: all.length, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 }
    for (const s of all) {
      if (s.stage >= 1 && s.stage <= 6) map[s.stage as StageTab] += 1
    }
    return map
  }, [all])

  const stageCounts = useMemo(() => {
    const m = new Map<number, number>()
    for (const st of STAGES_ORDERED) m.set(st, 0)
    for (const s of all) m.set(s.stage, (m.get(s.stage) ?? 0) + 1)
    return m
  }, [all])
  const stageProgress = useMemo(() => computeStageProgress(all), [all])

  const activeTypes = useMemo(() =>
    Array.from(new Set(all.map(s => s.submissionType))).sort(),
  [all])
  const activeStatuses = useMemo(() =>
    Array.from(new Set(all.map(s => s.status))).sort(),
  [all])

  const dirty = stageFilter !== 'all' || searchQuery.trim().length > 0 || typeFilter !== 'all' || statusFilter !== 'all'

  const handleReset = () => {
    setStageFilter('all')
    setSearchQuery('')
    setTypeFilter('all')
    setStatusFilter('all')
  }

  const handleNewSubmission = () =>
    navigate(`/projects/${projectId}/regulatory-writing/submissions/new`)
  const handleOpen = (s: RegulatorySubmission) => navigate(routeForStage(s, projectId!))

  const subtitle = [
    project?.shortTitle ?? '—',
    project?.therapeuticArea ?? '—',
    project?.phase ? `Phase ${project.phase}` : null,
    `${submissions.length} ${submissions.length === 1 ? 'submission' : 'submissions'}`,
    'CTD dossier authoring',
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex h-full flex-col" data-screen="regulatory-writing-home">

      {/* ============ Page Header ============ */}
      <div className="flex flex-col gap-4 border-b border-slate-200 bg-white px-8 pt-5 pb-[22px]">
        <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
          <div className="flex flex-none flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: RW_PRIMARY }} />
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">Regulatory Writing</h1>
            </div>
            <p className="text-sm text-slate-500">{subtitle}</p>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={handleNewSubmission}
                data-new-submission
                className="rounded-md px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors"
                style={{ backgroundColor: RW_PRIMARY }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = RW_PRIMARY_HOVER }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = RW_PRIMARY }}
              >
                + New submission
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

          {/* Right: stage progress stepper. */}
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
                      aria-label={`Stage ${stage} ${STAGE_NAMES[stage]} — ${count} ${count === 1 ? 'sub' : 'subs'}`}
                      data-stage-step={stage}
                      data-stage-state={state}
                    >
                      {state === 'complete' && (
                        <div className="flex h-[22px] w-[22px] items-center justify-center rounded-full text-[11px] font-extrabold text-white" style={{ backgroundColor: RW_PRIMARY }}>✓</div>
                      )}
                      {state === 'in-progress' && (
                        <div className="h-[22px] w-[22px] rounded-full" style={{ backgroundColor: '#FFFFFF', border: `2px solid ${RW_PRIMARY}` }} />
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
                      <p className="font-mono text-[10px] font-medium tracking-wider" style={{ color: count > 0 ? RW_PRIMARY : '#94A3B8' }}>
                        {count} {count === 1 ? 'sub' : 'subs'}
                      </p>
                    </button>
                    {!isLast && (
                      <div
                        className="mt-[10px] h-[2px] flex-1"
                        style={{ backgroundColor: state === 'complete' || nextComplete ? RW_PRIMARY : '#E2E8F0' }}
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
            active={view === 'submissions' && stageFilter === tab.id}
            onClick={() => { setView('submissions'); setStageFilter(tab.id) }}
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
                  placeholder="Search submissions…"
                  data-search-input
                  className="min-w-0 flex-1 border-none bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-400"
                />
              </div>
              <select
                value={typeFilter}
                onChange={e => setTypeFilter(e.target.value as RegSubmissionType | 'all')}
                aria-label="Filter by type"
                className="h-[38px] rounded-md border border-slate-200 bg-slate-50 px-3 text-sm text-slate-900"
              >
                <option value="all">All submission types</option>
                {activeTypes.map(ty => <option key={ty} value={ty}>{TYPE_META[ty]?.label ?? ty}</option>)}
              </select>
              <select
                value={statusFilter}
                onChange={e => setStatusFilter(e.target.value as SubmissionStatus | 'all')}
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
                  style={{ color: RW_PRIMARY_HOVER }}
                >
                  Reset filters
                </button>
              )}
            </div>

            {/* Column headers */}
            <div className="grid grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] border-b border-slate-200 bg-slate-50 px-5 py-3 text-xs font-semibold text-slate-500">
              <div>Submission</div>
              <div>Type</div>
              <div>Stage</div>
              <div>Status</div>
              <div>Updated</div>
              <div>Owner</div>
            </div>

            {filtered.length === 0 && (
              <div className="flex flex-col items-center gap-2 px-5 py-12">
                <p className="text-sm font-semibold text-slate-900">
                  {dirty ? 'No submissions match these filters' : 'No submissions yet'}
                </p>
                <p className="text-xs text-slate-500">
                  {dirty
                    ? 'Try clearing a filter.'
                    : 'Start a submission from this project’s source material.'}
                </p>
                {dirty
                  ? <button onClick={handleReset} className="text-xs font-semibold" style={{ color: RW_PRIMARY_HOVER }}>Reset filters</button>
                  : <button onClick={handleNewSubmission} className="mt-1 rounded-md px-3 py-1.5 text-xs font-semibold text-white" style={{ backgroundColor: RW_PRIMARY }}>+ New submission</button>}
              </div>
            )}

            {filtered.map((sub, i) => {
              const typeMeta   = TYPE_META[sub.submissionType] ?? { label: String(sub.submissionType).toUpperCase(), bg: RW_PRIMARY_TINT, fg: RW_PRIMARY_HOVER }
              const statusMeta = STATUS_META[sub.status]        ?? { label: String(sub.status), bg: '#F1F5F9', fg: '#64748B' }
              const stageName  = STAGE_NAMES[sub.stage] ?? `Stage ${sub.stage}`
              return (
                <div
                  key={sub.id}
                  onClick={() => handleOpen(sub)}
                  data-submission-row={sub.id}
                  className="grid cursor-pointer grid-cols-[2.1fr_1.2fr_1fr_1fr_1fr_1.2fr] items-center border-b border-slate-100 px-5 py-4 text-sm transition-colors hover:bg-slate-50"
                  style={{ borderBottom: i === filtered.length - 1 ? 'none' : undefined }}
                >
                  <div className="pr-4 truncate">
                    <div className="font-semibold text-slate-900 truncate">{sub.title || '(untitled)'}</div>
                    {(sub.compound || sub.indication) && (
                      <div className="mt-0.5 text-xs text-slate-500 truncate">
                        {[sub.compound, sub.indication].filter(Boolean).join(' · ')}
                      </div>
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
                  <div className="text-slate-700">Stage {sub.stage} · {stageName}</div>
                  <div>
                    <span
                      className="inline-flex items-center whitespace-nowrap rounded-full text-xs font-semibold"
                      style={{ padding: '3px 10px', backgroundColor: statusMeta.bg, color: statusMeta.fg }}
                      data-status-pill={sub.status}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <div className="text-slate-500">{formatDate(sub.updatedAt)}</div>
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className="flex h-6 w-6 flex-none items-center justify-center rounded-full text-[10px] font-bold"
                      style={{ backgroundColor: RW_PRIMARY_TINT, color: RW_PRIMARY_HOVER }}
                    >
                      {ownerInitials(sub.ownerId)}
                    </div>
                    <span className="truncate text-slate-700">{ownerInitials(sub.ownerId)}</span>
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex justify-between px-1 text-xs text-slate-500">
            <span>Showing {filtered.length} of {submissions.length} submissions</span>
          </div>
        </div>
        )}
      </div>

      {/* Upload source document panel — shared CW flow; routes gated to A/B/C/D */}
      <SlidePanel
        open={uploadSourceOpen}
        onClose={() => setUploadSourceOpen(false)}
        title="Upload source document"
        subtitle="Parsed to NL + distilled; feeds the New Submission wizard."
        storageKey="panel-width-upload-source-rw"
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
