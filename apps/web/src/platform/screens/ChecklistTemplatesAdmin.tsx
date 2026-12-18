// Admin Panel · Checklist Templates — Phase 4b + 4c.
//
// Catalog of every checklist template the current admin can see (platform
// baselines + per-project overrides) with full edit controls on drafts:
// bump-new-draft, add/edit/delete items, reorder up/down, approve + lock.

import { MasterLibraryHeading } from '../components/MasterLibraryHeading'
import { MultiSelect } from '../components/MultiSelect'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { documentsApi } from '../../api/documents'
import { projectsApi } from '../../api/projects'
import { ApiError } from '../../api/client'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { SortIcon } from '../../components/ui/SortIcon'
import { AUTO_CHECKS, AUTO_EVENTS, RULE_FIELDS, buildRule, parseRule, ruleComplete, type AutoRuleKind, type AutoRuleState } from './checklistAutoRule'
import { PLATFORM_ACCENT } from '@platform/types'
import { CHECKLIST_CSV_SAMPLE, importChecklistCsv, type ImportResult } from './checklistCsv'
import { usePlatformStore } from '../store'
import { holdsRole } from '../../config/roles'
import { CHECKLIST_STAGE_LABEL_KEYS, CHECKLIST_STAGE_ORDER, normalizeChecklistStage, type ChecklistStageKey } from '../../utils/checklistStage'

type Template = Awaited<ReturnType<typeof documentsApi.listChecklistTemplates>>[number]
type TemplateDetail = Awaited<ReturnType<typeof documentsApi.getChecklistTemplate>>
type TemplateItem = TemplateDetail['items'][number]
type Stage = ChecklistStageKey
type Raci = TemplateItem['ownerRaci']

// --- Metadata (mirrors ChecklistPanel so the admin + authoring views look consistent)
// The same five stages as the document's stage progress. Items stored under the old six names are shown under the
// stage they map to, and saved under the new name from now on (utils/checklistStage.ts).

const STAGE_ORDER = CHECKLIST_STAGE_ORDER
const STAGE_LABEL_KEYS = CHECKLIST_STAGE_LABEL_KEYS

const DELIVERABLE_LABEL_KEYS: Record<string, string> = {
  csr_full:              'page.checklist_templates_admin.deliverable_csr_full',
  csr_synopsis:          'page.checklist_templates_admin.deliverable_csr_synopsis',
  protocol:              'page.checklist_templates_admin.deliverable_protocol',
  protocol_amendment:    'page.checklist_templates_admin.deliverable_protocol_amendment',
  ib:                    'page.checklist_templates_admin.deliverable_ib',
  icf:                   'page.checklist_templates_admin.deliverable_icf',
  safety_narrative:      'page.checklist_templates_admin.deliverable_safety_narrative',
  dsur:                  'page.checklist_templates_admin.deliverable_dsur',
  end_of_study_summary:  'page.checklist_templates_admin.deliverable_end_of_study_summary',
  patient_narrative:     'page.checklist_templates_admin.deliverable_patient_narrative',
}

const RACI_COLOUR: Record<'R' | 'A' | 'C' | 'Q' | 'I', { bg: string; fg: string }> = {
  R: { bg: '#DBEAFE', fg: '#1D4ED8' },
  A: { bg: '#FEF3C7', fg: '#B45309' },
  C: { bg: '#E0E7FF', fg: '#4338CA' },
  Q: { bg: '#DCFCE7', fg: '#15803D' },
  I: { bg: '#F1F5F9', fg: '#475569' },
}

const AUTO_LABEL_KEYS: Record<string, string> = {
  submit_for_review: 'page.checklist_templates_admin.auto_submit_for_review',
  crm_complete:      'page.checklist_templates_admin.auto_crm_complete',
  document_signed:   'page.checklist_templates_admin.auto_document_signed',
}

// A tagged rule in words, for the badge on an item: "Min. 200 words (§11.4)".
function describeRule(tag: string, t: (key: string, o?: Record<string, unknown>) => string): string {
  const r = parseRule(tag)
  if (r.kind === '') return tag
  const where = r.section ? ` (${r.section})` : ''
  switch (r.kind) {
    case 'content-min-words': return `${t('page.checklist_templates_admin.rule_content_min_words_short', { words: r.words })}${where}`
    case 'content-no-placeholders': return `${t('page.checklist_templates_admin.rule_content_no_placeholders')}${where}`
    case 'references-complete': return `${t('page.checklist_templates_admin.rule_references_complete')}${where}`
    case 'signal:esig-captured': return `${t('page.checklist_templates_admin.rule_signal_esig_captured')}${r.meaning ? ` (${r.meaning})` : ''}`
    case 'ai-pass': return `${t('page.checklist_templates_admin.rule_ai_pass')}: ${r.profile}`
    default: return t(`page.checklist_templates_admin.rule_${r.kind.replace(/[:-]/g, '_')}`)
  }
}

const TEMPLATE_STATUS_KEYS: Record<string, string> = {
  draft:  'page.checklist_templates_admin.status_draft',
  locked: 'page.checklist_templates_admin.status_locked',
}

type SortKey = 'deliverable-asc' | 'deliverable-desc' | 'version-asc' | 'version-desc' | 'items-asc' | 'items-desc' | 'recent' | 'oldest'
const PAGE_SIZES = [10, 20, 50]
const filterControl = 'h-10 w-full rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800'

function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function ChecklistTemplatesAdmin() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [approveError, setApproveError] = useState<string | null>(null)
  // When set, the project-override wizard is open for this template id.
  const [cloneForTemplateId, setCloneForTemplateId] = useState<string | null>(null)

  const deliverableTypeLabel = (key: string): string => {
    const k = DELIVERABLE_LABEL_KEYS[key]
    return k ? t(k) : key
  }

  const listQ = useQuery({
    queryKey: ['checklist-templates'],
    queryFn:  () => documentsApi.listChecklistTemplates(),
  })

  const detailQ = useQuery({
    queryKey: ['checklist-template', selected],
    queryFn:  () => documentsApi.getChecklistTemplate(selected!),
    enabled:  !!selected,
  })

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ['checklist-templates'] })
    if (selected) void qc.invalidateQueries({ queryKey: ['checklist-template', selected] })
  }

  const extractApiError = (err: unknown): string => {
    if (err instanceof ApiError) {
      const body = err.body as { message?: string } | null
      return body?.message ?? `HTTP ${err.status}`
    }
    return (err instanceof Error ? err.message : t('page.checklist_templates_admin.err_request_failed'))
  }

  // After an approval: how many in-flight documents were told a newer version is available (CW-028).
  const [approvedNotice, setApprovedNotice] = useState<string | null>(null)
  const approveMut = useMutation({
    mutationFn: (id: string) => documentsApi.approveChecklistTemplate(id),
    onSuccess:  (res) => {
      setApproveError(null)
      setApprovedNotice(t('page.checklist_templates_admin.approved_notice', { count: res.inFlightDocumentsNotified ?? 0 }))
      invalidate()
    },
    onError: (err: unknown) => setApproveError(t('page.checklist_templates_admin.err_approve', { message: extractApiError(err) })),
  })

  const bumpMut = useMutation({
    mutationFn: (id: string) => documentsApi.bumpChecklistTemplateDraft(id),
    onSuccess: (created) => {
      setApproveError(null)
      invalidate()
      setSelected(created.id)
    },
    onError: (err: unknown) => setApproveError(t('page.checklist_templates_admin.err_create_draft', { message: extractApiError(err) })),
  })

  const cloneMut = useMutation({
    mutationFn: (args: { templateId: string; projectId: string }) =>
      documentsApi.cloneChecklistTemplateToProject(args.templateId, args.projectId),
    onSuccess: (created) => {
      setApproveError(null)
      setCloneForTemplateId(null)
      invalidate()
      setSelected(created.id)
    },
    onError: (err: unknown) => setApproveError(t('page.checklist_templates_admin.err_clone', { message: extractApiError(err) })),
  })

  // "New checklist template": the dialog is open while set; on success the new draft opens in the panel.
  const [creating, setCreating] = useState(false)
  const isPm = holdsRole(usePlatformStore(s => s.currentUser), 'pm')   // only PMs change templates (the API enforces it too)
  const createMut = useMutation({
    mutationFn: (body: Parameters<typeof documentsApi.createChecklistTemplate>[0]) => documentsApi.createChecklistTemplate(body),
    onSuccess: (created) => {
      setCreating(false)
      setApproveError(null)
      setApprovedNotice(null)
      invalidate()
      setSelected(created.id)
    },
  })

  const addItemMut = useMutation({
    mutationFn: (args: Parameters<typeof documentsApi.addChecklistTemplateItem>[1] & { templateId: string }) =>
      documentsApi.addChecklistTemplateItem(args.templateId, args),
    onSuccess: invalidate,
  })
  const patchItemMut = useMutation({
    mutationFn: (args: { itemId: string } & Parameters<typeof documentsApi.patchChecklistTemplateItem>[1]) => {
      const { itemId, ...rest } = args
      return documentsApi.patchChecklistTemplateItem(itemId, rest)
    },
    onSuccess: invalidate,
  })
  const deleteItemMut = useMutation({
    mutationFn: (itemId: string) => documentsApi.deleteChecklistTemplateItem(itemId),
    onSuccess: invalidate,
  })
  const moveItemMut = useMutation({
    mutationFn: (args: { itemId: string; direction: 'up' | 'down' }) =>
      documentsApi.moveChecklistTemplateItem(args.itemId, args.direction),
    onSuccess: invalidate,
  })

  // --- List: filters, sort and paging (the same controls as Master Documents; the list is small, so they run in the browser)
  const [search,       setSearch]       = useState('')
  const [deliverables, setDeliverables] = useState<string[]>([])
  const [statuses,     setStatuses]     = useState<string[]>([])
  const [scopes,       setScopes]       = useState<string[]>([])
  const [sort,         setSort]         = useState<SortKey>('deliverable-asc')
  const [page,         setPage]         = useState(1)
  const [pageSize,     setPageSize]     = useState(PAGE_SIZES[0]!)

  const deliverableOptions = useMemo(
    () => Array.from(new Set((listQ.data ?? []).map(r => r.deliverableType)))
      .map(k => ({ value: k, label: deliverableTypeLabel(k) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  [listQ.data, t])
  const statusOptions = ['draft', 'locked'].map(k => ({ value: k, label: TEMPLATE_STATUS_KEYS[k] ? t(TEMPLATE_STATUS_KEYS[k]) : k }))
  const scopeOptions = [
    { value: 'platform', label: t('page.checklist_templates_admin.projects_default', { defaultValue: 'All other projects (default)' }) },
    { value: 'project',  label: t('page.checklist_templates_admin.projects_specific', { defaultValue: 'Specific projects' }) },
  ]

  const filtersDirty = search.trim() !== '' || deliverables.length > 0 || statuses.length > 0 || scopes.length > 0
  const resetFilters = () => { setSearch(''); setDeliverables([]); setStatuses([]); setScopes([]) }

  // One row per template (deliverable + scope): its latest version, i.e. the highest version number. Older versions
  // sit in the panel's version history. On a tie, the correctly-spelled version wins, then the draft.
  const groupKey = (r: Template) => `${r.deliverableType}|${r.projectId ?? ''}`
  const latestRows = useMemo(() => {
    const best = new Map<string, Template>()
    for (const r of listQ.data ?? []) {
      const k = groupKey(r); const cur = best.get(k)
      const better = !cur
        || r.version > cur.version
        || (r.version === cur.version && ((cur.legacySpelling && !r.legacySpelling)
          || (!!cur.legacySpelling === !!r.legacySpelling && r.templateStatus === 'draft')))
      if (better) best.set(k, r)
    }
    return [...best.values()]
  }, [listQ.data])
  const versionCount = useMemo(() => {
    const n = new Map<string, number>()
    for (const r of listQ.data ?? []) n.set(groupKey(r), (n.get(groupKey(r)) ?? 0) + 1)
    return n
  }, [listQ.data])
  const selectedGroup = useMemo(() => {
    const r = (listQ.data ?? []).find(x => x.id === selected)
    return r ? groupKey(r) : null
  }, [listQ.data, selected])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = latestRows.filter(r => {
      if (deliverables.length > 0 && !deliverables.includes(r.deliverableType)) return false
      if (statuses.length > 0 && !statuses.includes(r.templateStatus)) return false
      if (scopes.length > 0 && !scopes.includes(r.projectId == null ? 'platform' : 'project')) return false
      if (q && ![deliverableTypeLabel(r.deliverableType), r.projectId ?? '', r.changeReason ?? '', r.createdByName ?? r.createdBy ?? '', r.approvedByName ?? r.approvedBy ?? '']
        .some(v => v.toLowerCase().includes(q))) return false
      return true
    })
    const label = (r: Template) => deliverableTypeLabel(r.deliverableType)
    const time = (v: string | null) => (v ? new Date(v).getTime() : 0)
    const by: Record<SortKey, (x: Template, y: Template) => number> = {
      'deliverable-asc':  (x, y) => label(x).localeCompare(label(y)) || y.version - x.version,
      'deliverable-desc': (x, y) => label(y).localeCompare(label(x)) || y.version - x.version,
      'version-asc':      (x, y) => x.version - y.version,
      'version-desc':     (x, y) => y.version - x.version,
      'items-asc':        (x, y) => x.itemCount - y.itemCount,
      'items-desc':       (x, y) => y.itemCount - x.itemCount,
      'recent':           (x, y) => time(y.effectiveDate) - time(x.effectiveDate),
      'oldest':           (x, y) => time(x.effectiveDate) - time(y.effectiveDate),
    }
    return [...rows].sort(by[sort])
  }, [latestRows, search, deliverables, statuses, scopes, sort, t])

  useEffect(() => { setPage(1) }, [search, deliverables, statuses, scopes, sort, pageSize])
  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize))
  const pageRows  = filtered.slice((Math.min(page, pageCount) - 1) * pageSize, Math.min(page, pageCount) * pageSize)

  const sortFor = (asc: SortKey, desc: SortKey): 'asc' | 'desc' | null => sort === asc ? 'asc' : sort === desc ? 'desc' : null
  const SortHead = ({ label, asc, desc }: { label: string; asc: SortKey; desc: SortKey }) => (
    <th className="px-4 py-3 text-left" aria-sort={sort === asc ? 'ascending' : sort === desc ? 'descending' : 'none'}>
      <button type="button" onClick={() => setSort(sort === asc ? desc : asc)} data-sort={asc}
        className="inline-flex items-center gap-1.5 uppercase tracking-widest hover:text-slate-800">
        {label}<SortIcon state={sortFor(asc, desc)} />
      </button>
    </th>
  )
  const PlainHead = ({ label }: { label: string }) => <th className="px-4 py-3 text-left uppercase tracking-widest">{label}</th>

  const detail = detailQ.data
  const openRow = (id: string) => { setSelected(id); setApproveError(null); setApprovedNotice(null) }
  const closePanel = () => { setSelected(null); setApproveError(null); setApprovedNotice(null) }

  return (
    <div className="bg-slate-50" data-screen="checklist-templates-admin">
      <div className="flex flex-col gap-4" style={{ maxWidth: 1600, padding: '20px 24px 48px' }}>
        <MasterLibraryHeading>
          <h1 className="text-[20px] font-semibold text-slate-900">{t('page.checklist_templates_admin.title')}</h1>
          <p className="mt-0.5 text-[13px] text-slate-500">
            {t('page.checklist_templates_admin.subtitle')}
          </p>
        </MasterLibraryHeading>

        {/* Filters — search, Deliverable, Status, Scope and reset in one row, like Master Documents, then "New checklist
            template" (a new draft, optionally with items imported from a CSV). Further drafts and project overrides
            are made from a template's panel. */}
        <div className="[container-type:inline-size]" data-filter-panel>
          <div className="flex flex-wrap items-center gap-3 [@container_(min-width:900px)]:flex-nowrap">
            <input
              type="search" value={search} onChange={e => setSearch(e.currentTarget.value)}
              placeholder={t('page.checklist_templates_admin.search_placeholder', { defaultValue: 'Search checklists' })}
              aria-label={t('page.checklist_templates_admin.search_placeholder', { defaultValue: 'Search checklists' })}
              data-filter-search
              className={`${filterControl} basis-full min-w-0 [@container_(min-width:900px)]:min-w-[180px] [@container_(min-width:900px)]:flex-[2_1_0%] [@container_(min-width:900px)]:basis-auto`}
            />
            <div data-filter-deliverable className="min-w-[150px] flex-[1_1_150px] [@container_(min-width:900px)]:flex-[1_1_0%]">
              <MultiSelect label={t('page.checklist_templates_admin.col_deliverable', { defaultValue: 'Document type' })} allLabel={t('page.checklist_templates_admin.all_deliverables', { defaultValue: 'All document types' })}
                options={deliverableOptions} value={deliverables} onChange={setDeliverables} optionAttr="data-deliverable-option" className={filterControl} />
            </div>
            <div data-filter-status className="min-w-[140px] flex-[1_1_140px] [@container_(min-width:900px)]:flex-[1_1_0%]">
              <MultiSelect label={t('page.checklist_templates_admin.versions_col_status')} allLabel={t('page.checklist_templates_admin.all_statuses', { defaultValue: 'All statuses' })}
                options={statusOptions} value={statuses} onChange={setStatuses} optionAttr="data-status-option" className={filterControl} />
            </div>
            <div data-filter-scope className="min-w-[140px] flex-[1_1_140px] [@container_(min-width:900px)]:flex-[1_1_0%]">
              <MultiSelect label={t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })} allLabel={t('page.checklist_templates_admin.all_projects', { defaultValue: 'All projects' })}
                options={scopeOptions} value={scopes} onChange={setScopes} optionAttr="data-scope-option" className={filterControl} />
            </div>
            <button
              type="button" onClick={resetFilters} disabled={!filtersDirty}
              title={filtersDirty ? t('page.master_library.reset_filters') : t('page.master_library.filters_at_defaults')}
              aria-label={t('page.master_library.reset_filters')}
              className="flex h-10 w-10 flex-none items-center justify-center rounded-md border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-white"
              data-action="reset-filters"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" />
                <path d="M2.5 2.5v2.8h2.8" />
              </svg>
            </button>
            {isPm && <button
              type="button" onClick={() => { createMut.reset(); setCreating(true) }}
              className="h-10 flex-none whitespace-nowrap rounded-md bg-blue-600 px-4 text-[13px] font-semibold text-white hover:bg-blue-700"
              data-action="new-checklist-template"
            >
              + {t('page.checklist_templates_admin.new_template', { defaultValue: 'New checklist template' })}
            </button>}
          </div>
        </div>

        {listQ.isError && (
          <p className="rounded-md bg-red-50 p-3 text-[12px] text-red-800" role="alert" data-state="error">{t('page.checklist_templates_admin.load_failed_list')}</p>
        )}

        <section className="overflow-hidden rounded-lg border border-slate-200 bg-white" data-results-list>
          <table className="w-full border-collapse text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[10px] font-semibold text-slate-500">
              <tr>
                <SortHead label={t('page.checklist_templates_admin.col_deliverable', { defaultValue: 'Document type' })} asc="deliverable-asc" desc="deliverable-desc" />
                <SortHead label={t('page.checklist_templates_admin.versions_col_version')} asc="version-asc" desc="version-desc" />
                <PlainHead label={t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })} />
                <PlainHead label={t('page.checklist_templates_admin.versions_col_status')} />
                <SortHead label={t('page.checklist_templates_admin.col_items', { defaultValue: 'Items' })} asc="items-asc" desc="items-desc" />
                <SortHead label={t('page.checklist_templates_admin.versions_col_effective')} asc="oldest" desc="recent" />
                <PlainHead label={t('page.checklist_templates_admin.versions_col_people')} />
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="loading">{t('page.checklist_templates_admin.loading_list')}</td></tr>
              )}
              {!listQ.isLoading && !listQ.isError && pageRows.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="empty">
                  {filtersDirty ? t('page.checklist_templates_admin.empty_filtered', { defaultValue: 'No checklists match these filters.' }) : t('page.checklist_templates_admin.empty_list')}
                  {filtersDirty && (
                    <div><button type="button" onClick={resetFilters} className="mt-2 font-semibold text-slate-700 underline">{t('page.master_library.reset_filters')}</button></div>
                  )}
                </td></tr>
              )}
              {pageRows.map(tpl => {
                const isActive = groupKey(tpl) === selectedGroup
                const older    = (versionCount.get(groupKey(tpl)) ?? 1) - 1
                return (
                  <tr key={tpl.id} onClick={() => openRow(tpl.id)} tabIndex={0}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRow(tpl.id) } }}
                    data-template-row={tpl.id} data-template-active={isActive || undefined} data-panel-trigger aria-current={isActive || undefined}
                    className="cursor-pointer border-b border-slate-100 last:border-b-0 hover:bg-slate-50"
                    style={{ backgroundColor: isActive ? PLATFORM_ACCENT.bgTint : undefined }}>
                    <td className="px-4 py-3 font-semibold text-slate-900">
                      {deliverableTypeLabel(tpl.deliverableType)}
                      {tpl.legacySpelling && (
                        <span className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-slate-700" title={t('page.checklist_templates_admin.legacy_spelling_tooltip', { stored: tpl.storedType })} data-legacy-template>
                          {t('page.checklist_templates_admin.legacy_spelling_badge')}
                        </span>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-slate-700">
                      v{tpl.version}
                      {tpl.isCurrent && <span className="ml-1.5 rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">{t('page.checklist_templates_admin.version_current')}</span>}
                      {older > 0 && <span className="ml-1.5 text-[11px] text-slate-400" data-older-versions={older}>{t('page.checklist_templates_admin.older_versions', { count: older })}</span>}
                    </td>
                    <td className="px-4 py-3 text-slate-700" data-template-projects>
                      {(tpl.projects ?? []).length === 0
                        ? <span className="text-slate-500">{t('page.checklist_templates_admin.projects_default', { defaultValue: 'All other projects (default)' })}</span>
                        : (tpl.projects ?? []).map(p => p.name).join(', ')}
                    </td>
                    <td className="px-4 py-3">
                      <span className="rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase"
                        style={tpl.templateStatus === 'locked' ? { backgroundColor: '#DCFCE7', color: '#15803D' } : { backgroundColor: '#FEF3C7', color: '#B45309' }}>
                        {TEMPLATE_STATUS_KEYS[tpl.templateStatus] ? t(TEMPLATE_STATUS_KEYS[tpl.templateStatus]) : tpl.templateStatus}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-700">{tpl.itemCount}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-slate-700">{tpl.templateStatus === 'locked' ? fmtDate(tpl.effectiveDate) : '—'}</td>
                    <td className="px-4 py-3 text-[12px] text-slate-600" data-template-row-history>
                      {tpl.createdByName ?? tpl.createdBy}
                      {tpl.approvedAt && <> → {tpl.approvedByName ?? tpl.approvedBy ?? '—'}</>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3" data-pagination>
            <select className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]" value={pageSize}
              onChange={e => setPageSize(Number(e.target.value))} aria-label={t('page.master_library.rows_per_page')} data-page-size>
              {PAGE_SIZES.map(n => <option key={n} value={n}>{n}</option>)}
            </select>
            <div className="flex items-center gap-3 font-mono text-[12px] text-slate-600">
              <span>{t('page.master_library.page_status', { page: Math.min(page, pageCount), pages: pageCount, count: filtered.length })}</span>
              <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1} data-action="prev-page"
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px] text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40">
                ‹ {t('page.master_library.previous')}
              </button>
              <button type="button" onClick={() => setPage(p => Math.min(pageCount, p + 1))} disabled={page >= pageCount} data-action="next-page"
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px] text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40">
                {t('page.master_library.next')} ›
              </button>
            </div>
          </div>
        </section>
      </div>

      {/* The template's items and actions open in a right-hand panel; a click outside it closes it, like every
          Master Library panel. */}
      <SlidePanel open={!!selected} onClose={closePanel}
        title={detail ? `${deliverableTypeLabel(detail.deliverableType)} · ${t('page.checklist_templates_admin.detail_version', { version: detail.version })}` : t('page.checklist_templates_admin.title')}
        subtitle={detail && (
          <span className="mt-1 block truncate text-[12px] text-slate-500">
            {detail.projectId == null ? t('page.checklist_templates_admin.scope_platform_baseline') : t('page.checklist_templates_admin.scope_project', { projectId: detail.projectId })}
          </span>
        )}
        storageKey="checklist-detail" defaultWidth={880} belowTopBar closeOnOutsideClick>
        {selected && detailQ.isLoading && (
          <p className="px-5 py-10 text-sm text-slate-400">{t('page.checklist_templates_admin.loading_detail')}</p>
        )}
        {selected && detailQ.isError && (
          <p className="px-5 py-10 text-sm text-red-700" role="alert">{t('page.checklist_templates_admin.load_failed_detail')}</p>
        )}
        {selected && detail && (
          <TemplateDetailView
            template={detail}
            deliverableTypeLabel={deliverableTypeLabel}
            onApprove={() => approveMut.mutate(detail.id)}
            approving={approveMut.isPending}
            approveError={approveError}
            approvedNotice={approvedNotice}
            versions={(listQ.data ?? []).filter(r => r.deliverableType === detail.deliverableType && r.projectId === detail.projectId)}
            onSelectVersion={openRow}
            onBumpDraft={() => bumpMut.mutate(detail.id)}
            bumping={bumpMut.isPending}
            onCloneToProject={() => setCloneForTemplateId(detail.id)}
            onAddItem={(body) => addItemMut.mutate({ templateId: detail.id, ...body })}
            onPatchItem={(itemId, body) => patchItemMut.mutate({ itemId, ...body })}
            onDeleteItem={(itemId) => deleteItemMut.mutate(itemId)}
            onMoveItem={(itemId, direction) => moveItemMut.mutate({ itemId, direction })}
            anyMutating={addItemMut.isPending || patchItemMut.isPending || deleteItemMut.isPending || moveItemMut.isPending}
          />
        )}
      </SlidePanel>

      {cloneForTemplateId && (
        <CloneToProjectModal
          templateId={cloneForTemplateId}
          onCancel={() => setCloneForTemplateId(null)}
          onConfirm={(projectId) => cloneMut.mutate({ templateId: cloneForTemplateId, projectId })}
          submitting={cloneMut.isPending}
          error={cloneMut.isError ? extractApiError(cloneMut.error) : null}
        />
      )}

      {creating && (
        <NewTemplateModal
          deliverableTypeLabel={deliverableTypeLabel}
          onCancel={() => setCreating(false)}
          onConfirm={(body) => createMut.mutate(body)}
          submitting={createMut.isPending}
          error={createMut.isError ? extractApiError(createMut.error) : null}
        />
      )}
    </div>
  )
}

// --- Projects that use a project checklist (one template, many projects) ---

function TemplateProjects({ template, canEdit }: { template: TemplateDetail; canEdit: boolean }) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const current = (template.projects ?? []).map(p => p.id)
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState<string[]>(current)
  const projectsQ = useQuery({ queryKey: ['projects'], queryFn: () => projectsApi.list(), enabled: editing })
  const saveMut = useMutation({
    mutationFn: (ids: string[]) => documentsApi.setChecklistTemplateProjects(template.id, ids),
    onSuccess: () => {
      setEditing(false)
      void qc.invalidateQueries({ queryKey: ['checklist-templates'] })
      void qc.invalidateQueries({ queryKey: ['checklist-template', template.id] })
    },
  })
  const error = saveMut.error instanceof ApiError ? ((saveMut.error.body as { message?: string } | null)?.message ?? `HTTP ${saveMut.error.status}`) : null

  if (template.projectId == null) {
    return (
      <p className="mt-2 text-[12px] text-slate-600" data-template-projects-panel>
        <span className="font-semibold">{t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })}:</span>{' '}
        {t('page.checklist_templates_admin.projects_default_long', { defaultValue: 'All projects that have no checklist of their own (default)' })}
      </p>
    )
  }
  return (
    <div className="mt-2 text-[12px] text-slate-600" data-template-projects-panel>
      {!editing ? (
        <p>
          <span className="font-semibold">{t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })}:</span>{' '}
          <span data-template-projects-names>{(template.projects ?? []).map(p => p.name).join(', ') || template.projectId}</span>
          {canEdit && (
            <button type="button" onClick={() => { setValue(current); saveMut.reset(); setEditing(true) }}
              className="ml-2 font-semibold text-blue-700 hover:underline" data-action="edit-template-projects">
              {t('page.checklist_templates_admin.projects_edit', { defaultValue: 'Change' })}
            </button>
          )}
        </p>
      ) : (
        <div className="flex max-w-md flex-col gap-2">
          <MultiSelect label={t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })}
            allLabel={t('page.checklist_templates_admin.projects_pick', { defaultValue: 'Choose projects' })}
            options={(projectsQ.data ?? []).map(p => ({ value: p.id, label: p.shortTitle ?? p.name }))}
            value={value} onChange={setValue} optionAttr="data-project-option"
            className="flex h-9 w-full items-center justify-between rounded border border-slate-200 bg-white px-2 text-[13px]" />
          <p className="text-[11px] text-slate-500">
            {t('page.checklist_templates_admin.projects_edit_hint', { defaultValue: 'Applies to every version of this checklist. Projects you remove go back to the default checklist.' })}
          </p>
          {error && <p className="rounded border border-red-200 bg-red-50 px-2 py-1 text-red-700" role="alert">{error}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={() => setEditing(false)} disabled={saveMut.isPending}
              className="rounded border border-slate-200 bg-white px-3 py-1 text-[12px] font-semibold text-slate-700 hover:bg-slate-50">
              {t('button.cancel')}
            </button>
            <button type="button" onClick={() => saveMut.mutate(value)} disabled={value.length === 0 || saveMut.isPending}
              className="rounded bg-blue-600 px-3 py-1 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300" data-action="save-template-projects">
              {t('page.checklist_templates_admin.projects_save', { defaultValue: 'Save projects' })}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// --- New checklist template: deliverable type, reason, and items imported from a CSV (optional) ---

function NewTemplateModal({ deliverableTypeLabel, onCancel, onConfirm, submitting, error }: {
  deliverableTypeLabel: (key: string) => string
  onCancel: () => void
  onConfirm: (body: Parameters<typeof documentsApi.createChecklistTemplate>[0]) => void
  submitting: boolean
  error: string | null
}) {
  const { t } = useTranslation()
  const [deliverableType, setDeliverableType] = useState('')
  const [changeReason, setChangeReason] = useState('')
  const [projectIds, setProjectIds] = useState<string[]>([])
  const projectsQ = useQuery({ queryKey: ['projects'], queryFn: () => projectsApi.list() })
  const [fileName, setFileName] = useState<string | null>(null)
  const [imported, setImported] = useState<ImportResult | null>(null)

  const onFile = async (file: File | undefined) => {
    if (!file) { setFileName(null); setImported(null); return }
    setFileName(file.name)
    if (!/\.csv$/i.test(file.name)) {
      setImported({ items: [], errors: [t('page.checklist_templates_admin.new_csv_only', { defaultValue: 'Only .csv files can be imported. In Excel or Google Sheets, use File → Save as / Download → CSV.' })] })
      return
    }
    setImported(importChecklistCsv(await file.text()))
  }
  const sampleHref = `data:text/csv;charset=utf-8,${encodeURIComponent(CHECKLIST_CSV_SAMPLE)}`
  const blocked = !!imported && imported.errors.length > 0
  const ready = !!deliverableType && !blocked && !submitting

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6" role="dialog" aria-modal="true" aria-labelledby="new-template-title" onClick={onCancel}>
      <div className="w-full max-w-lg rounded-lg bg-white p-6 shadow-xl" onClick={e => e.stopPropagation()} data-dialog="new-checklist-template">
        <h3 id="new-template-title" className="text-base font-semibold text-slate-900">
          {t('page.checklist_templates_admin.new_title', { defaultValue: 'New checklist template' })}
        </h3>
        <p className="mt-1 text-[12px] text-slate-500">
          {t('page.checklist_templates_admin.new_hint', { defaultValue: 'Creates a draft for the chosen document type. Import the items from a CSV file, or leave it empty and add items in the panel. The draft goes live when another Project Manager approves it.' })}
        </p>

        <label className="mt-4 block">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.checklist_templates_admin.col_deliverable', { defaultValue: 'Document type' })}</span>
          <select value={deliverableType} onChange={e => setDeliverableType(e.target.value)} data-field="deliverable-type"
            className="mt-1 h-9 w-full rounded border border-slate-200 bg-white px-2 text-[13px] outline-none focus:border-blue-600">
            <option value="">{t('page.checklist_templates_admin.new_select_deliverable', { defaultValue: '— Select a document type —' })}</option>
            {Object.keys(DELIVERABLE_LABEL_KEYS).map(k => <option key={k} value={k}>{deliverableTypeLabel(k)}</option>)}
          </select>
        </label>

        <div className="mt-3" data-field="project-ids">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.checklist_templates_admin.new_projects', { defaultValue: 'Projects (optional)' })}</span>
          <div className="mt-1">
            <MultiSelect label={t('page.checklist_templates_admin.col_projects', { defaultValue: 'Projects' })}
              allLabel={t('page.checklist_templates_admin.projects_default', { defaultValue: 'All other projects (default)' })}
              options={(projectsQ.data ?? []).map(p => ({ value: p.id, label: p.shortTitle ?? p.name }))}
              value={projectIds} onChange={setProjectIds} optionAttr="data-project-option"
              className="flex h-9 w-full items-center justify-between rounded border border-slate-200 bg-white px-2 text-[13px]" />
          </div>
          <p className="mt-1 text-[11px] text-slate-500">
            {t('page.checklist_templates_admin.new_projects_hint', { defaultValue: 'Leave empty for the default checklist every project uses. Pick projects to make a checklist only those projects use.' })}
          </p>
        </div>

        <label className="mt-3 block">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.checklist_templates_admin.new_reason', { defaultValue: 'Reason (optional)' })}</span>
          <input value={changeReason} onChange={e => setChangeReason(e.target.value)} maxLength={500} data-field="change-reason"
            placeholder={t('page.checklist_templates_admin.new_reason_placeholder', { defaultValue: 'e.g. Checklist from the shared drive, Nov 2026' })}
            className="mt-1 h-9 w-full rounded border border-slate-200 bg-white px-2 text-[13px] outline-none focus:border-blue-600" />
        </label>

        <div className="mt-3">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.checklist_templates_admin.new_items_file', { defaultValue: 'Items file (optional, .csv)' })}</span>
          <input type="file" accept=".csv,text/csv" onChange={e => void onFile(e.currentTarget.files?.[0])} data-field="items-file"
            className="mt-1 block w-full text-[12px] text-slate-700 file:mr-3 file:rounded file:border file:border-slate-200 file:bg-white file:px-3 file:py-1.5 file:text-[12px] file:font-semibold file:text-slate-700 hover:file:bg-slate-50" />
          <p className="mt-1 text-[11px] text-slate-500">
            {t('page.checklist_templates_admin.new_columns', { defaultValue: 'Columns: Item, Framework, Stage (required); Mandatory, Owner, Auto complete (optional).' })}{' '}
            <a href={sampleHref} download="checklist-template-sample.csv" className="font-semibold text-blue-700 hover:underline" data-action="download-sample">
              {t('page.checklist_templates_admin.new_sample', { defaultValue: 'Download a sample' })}
            </a>
          </p>
          {fileName && imported && imported.errors.length === 0 && (
            <p className="mt-2 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800" role="status" data-import-ok>
              {t('page.checklist_templates_admin.new_import_ok', { defaultValue: '{{count}} items ready from {{file}}', count: imported.items.length, file: fileName })}
            </p>
          )}
          {imported && imported.errors.length > 0 && (
            <div className="mt-2 max-h-32 overflow-auto rounded border border-warning-200 bg-warning-50 px-3 py-2 text-[12px] text-warning-900" role="alert" data-import-errors>
              <p className="font-semibold">{t('page.checklist_templates_admin.new_import_fix', { defaultValue: 'Fix the file and choose it again:' })}</p>
              <ul className="mt-1 list-disc pl-4">{imported.errors.slice(0, 20).map(e => <li key={e}>{e}</li>)}</ul>
            </div>
          )}
        </div>

        {error && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" role="alert">{error}</div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={submitting}
            className="rounded border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50">
            {t('button.cancel')}
          </button>
          <button type="button" disabled={!ready} data-action="confirm-new-template"
            onClick={() => ready && onConfirm({ deliverableType, changeReason: changeReason.trim() || undefined, items: imported?.items ?? [], projectIds })}
            className="rounded bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300">
            {submitting ? t('page.checklist_templates_admin.creating_draft') : t('page.checklist_templates_admin.new_create', { defaultValue: 'Create draft' })}
          </button>
        </div>
      </div>
    </div>
  )
}

// --- Project-override wizard ---

function CloneToProjectModal({ templateId, onCancel, onConfirm, submitting, error }: {
  templateId: string
  onCancel: () => void
  onConfirm: (projectId: string) => void
  submitting: boolean
  error: string | null
}) {
  const { t } = useTranslation()
  const [projectId, setProjectId] = useState<string>('')
  const projectsQ = useQuery({
    queryKey: ['projects'],
    queryFn:  () => projectsApi.list(),
  })

  // Hint: templates coming from one project can still be cloned onto another;
  // the backend only blocks when the target already has an override. The
  // modal label stays generic because the user picks the destination.
  void templateId

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="clone-modal-title"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-md rounded-lg bg-white p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <h3 id="clone-modal-title" className="text-base font-semibold text-slate-900">
          {t('page.checklist_templates_admin.clone_title')}
        </h3>
        <p className="mt-1 text-[12px] text-slate-500">
          {t('page.checklist_templates_admin.clone_hint_prefix')} <span className="font-semibold">{t('page.checklist_templates_admin.clone_hint_draft_word')}</span>
          {' '}{t('page.checklist_templates_admin.clone_hint_suffix')}
        </p>

        <label className="mt-4 block">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.checklist_templates_admin.clone_project_label')}</span>
          {projectsQ.isLoading && (
            <p className="mt-1 text-[12px] text-slate-400">{t('page.checklist_templates_admin.loading_projects')}</p>
          )}
          {projectsQ.isError && (
            <p className="mt-1 text-[12px] text-red-700">{t('page.checklist_templates_admin.err_load_projects')}</p>
          )}
          {projectsQ.data && (
            <select
              value={projectId}
              onChange={e => setProjectId(e.target.value)}
              className="mt-1 h-9 w-full rounded border border-slate-200 bg-white px-2 text-[13px] outline-none focus:border-blue-600"
              data-field="project-id"
            >
              <option value="">{t('page.checklist_templates_admin.clone_select_project')}</option>
              {projectsQ.data.map(p => (
                <option key={p.id} value={p.id}>
                  {p.shortTitle ?? p.name} ({p.id})
                </option>
              ))}
            </select>
          )}
        </label>

        {error && (
          <div className="mt-3 rounded border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700" role="alert">
            {error}
          </div>
        )}

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={submitting}
            className="rounded border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50"
          >
            {t('button.cancel')}
          </button>
          <button
            type="button"
            onClick={() => projectId && onConfirm(projectId)}
            disabled={!projectId || submitting}
            className="rounded bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300"
            data-action="confirm-clone"
          >
            {submitting ? t('page.checklist_templates_admin.creating_draft') : t('page.checklist_templates_admin.create_override_draft')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface TemplateDetailViewProps {
  template: TemplateDetail
  deliverableTypeLabel: (key: string) => string
  onApprove: () => void
  approving: boolean
  approveError: string | null
  approvedNotice: string | null
  /** Every version of this template (same deliverable type and scope), newest first. */
  versions: Template[]
  onSelectVersion: (id: string) => void
  onBumpDraft: () => void
  bumping: boolean
  onCloneToProject: () => void
  onAddItem: (body: Parameters<typeof documentsApi.addChecklistTemplateItem>[1]) => void
  onPatchItem: (itemId: string, body: Parameters<typeof documentsApi.patchChecklistTemplateItem>[1]) => void
  onDeleteItem: (itemId: string) => void
  onMoveItem: (itemId: string, direction: 'up' | 'down') => void
  anyMutating: boolean
}

function TemplateDetailView(props: TemplateDetailViewProps) {
  const { t } = useTranslation()
  const { template } = props
  const [editingId, setEditingId] = useState<string | null>(null)
  const [addingStage, setAddingStage] = useState<Stage | null>(null)

  // Group items by stage for the detail view, mirroring the per-document
  // ChecklistPanel so the admin preview matches what writers will see.
  const byStage = useMemo(() => {
    const bins = new Map<string, TemplateDetail['items']>()
    for (const it of template.items) {
      const stage = normalizeChecklistStage(it.stage) ?? 'authoring'
      const list = bins.get(stage) ?? []
      list.push(it)
      bins.set(stage, list)
    }
    // A stage can hold items stored under several old ones: keep the order the template gives them.
    for (const list of bins.values()) list.sort((a, b) => a.sortOrder - b.sortOrder)
    const ordered: Array<{ stage: Stage; label: string; items: TemplateDetail['items'] }> = []
    for (const s of STAGE_ORDER) {
      if (bins.has(s)) ordered.push({ stage: s, label: t(STAGE_LABEL_KEYS[s]), items: bins.get(s)! })
    }
    return ordered
  }, [template, t])

  const isDraft   = template.templateStatus === 'draft'
  // Approval cycle (CW-029): an author of the draft can't approve it. The API says so (canApprove).
  // A template filed under the old spelling is read-only: no document uses it (CW-089).
  const legacy        = template.legacySpelling
  // Only Project Managers change templates; everyone else gets a read-only view (no edit / approve / new draft / override).
  const canEdit       = template.canEdit !== false
  const canChange     = isDraft && !legacy && canEdit
  const showApprove   = canChange
  const selfAuthored  = canChange && template.canApprove === false
  const canBump    = template.templateStatus === 'locked' && !legacy && canEdit
  const versions = [...props.versions].sort((a, b) => b.version - a.version)

  return (
    <div className="flex flex-col">
      <div className="flex flex-none items-start justify-between gap-4 border-b border-slate-200 bg-white px-5 py-5">
        <div>
          <p className="text-[12px] text-slate-500">
            {t('page.checklist_templates_admin.detail_summary', { items: template.items.length, docs: template.instanceCount, effective: fmtDate(template.effectiveDate) })}
            {template.approvedAt && t('page.checklist_templates_admin.detail_approved_suffix', { date: fmtDate(template.approvedAt) })}
          </p>
          <p className="mt-1 text-[11px] italic text-slate-500">{template.changeReason}</p>
          <TemplateProjects template={template} canEdit={canEdit && !legacy} />
          {legacy && (
            <p className="mt-2 max-w-xl rounded-md bg-amber-50 p-2 text-[12px] text-amber-900" role="note" data-legacy-notice>
              {t('page.checklist_templates_admin.legacy_spelling_notice', { stored: template.storedType, canonical: template.deliverableType })}
            </p>
          )}
          <p className="mt-1 text-[11px] text-slate-600" data-template-people>
            {t('page.checklist_templates_admin.detail_drafted_by', { name: template.createdByName ?? template.createdBy })}
            {template.approvedAt && <> · {t('page.checklist_templates_admin.detail_approved_by', { name: template.approvedByName ?? template.approvedBy ?? '—', date: fmtDate(template.approvedAt) })}</>}
            {isDraft && (template.draftAuthors?.length ?? 0) > 1 && <> · {t('page.checklist_templates_admin.detail_draft_authors', { names: template.draftAuthors!.join(', ') })}</>}
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          <span
            className="rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase"
            style={isDraft
              ? { backgroundColor: '#FEF3C7', color: '#B45309' }
              : { backgroundColor: '#DCFCE7', color: '#15803D' }}
          >
            {TEMPLATE_STATUS_KEYS[template.templateStatus] ? t(TEMPLATE_STATUS_KEYS[template.templateStatus]) : template.templateStatus}
          </span>
          {showApprove && (
            <button
              type="button"
              onClick={props.onApprove}
              disabled={props.approving || selfAuthored}
              className="rounded-md bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300"
              data-action="approve-template"
              title={selfAuthored ? t('page.checklist_templates_admin.self_approval_note') : undefined}
            >
              {props.approving ? t('page.checklist_templates_admin.approving') : t('page.checklist_templates_admin.approve_and_lock')}
            </button>
          )}
          {selfAuthored && (
            <p className="max-w-[260px] text-right text-[11px] text-slate-500" data-self-approval-note>
              {t('page.checklist_templates_admin.self_approval_note')}
            </p>
          )}
          {props.approvedNotice && !isDraft && (
            <p className="max-w-[260px] rounded border border-emerald-200 bg-emerald-50 px-2 py-1 text-right text-[11px] text-emerald-800" role="status" data-approved-notice>
              {props.approvedNotice}
            </p>
          )}
          {canBump && (
            <button
              type="button"
              onClick={props.onBumpDraft}
              disabled={props.bumping}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-900 hover:bg-slate-50 disabled:text-muted-400"
              data-action="bump-draft"
              title={t('page.checklist_templates_admin.bump_draft_tooltip')}
            >
              {props.bumping ? t('page.checklist_templates_admin.creating_draft') : t('page.checklist_templates_admin.bump_new_draft')}
            </button>
          )}
          {/* Project override — allowed from any locked template (baseline
              or an existing project override). Hidden on drafts to keep the
              workflow linear: approve the current draft first. */}
          {!isDraft && canEdit && (
            <button
              type="button"
              onClick={props.onCloneToProject}
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-900 hover:bg-slate-50"
              data-action="clone-to-project"
              title={t('page.checklist_templates_admin.create_project_override_tooltip')}
            >
              {t('page.checklist_templates_admin.create_project_override')}
            </button>
          )}
          {props.approveError && (
            <p className="max-w-[260px] rounded border border-red-200 bg-red-50 px-2 py-1 text-right text-[11px] text-red-700" role="alert">
              {props.approveError}
            </p>
          )}
        </div>
      </div>

      <div className="bg-slate-50 pb-4">
        {byStage.length === 0 && !isDraft && (
          <p className="px-5 py-10 text-sm text-slate-500">
            {t('page.checklist_templates_admin.empty_template')}
          </p>
        )}
        {/* On a draft, always render every stage so the admin can add
            items into an empty stage via the "+ Add item" button. */}
        {(isDraft ? STAGE_ORDER : byStage.map(g => g.stage)).map(stageKey => {
          const stage = stageKey as Stage
          const group = byStage.find(g => g.stage === stage)
          const items = group?.items ?? []
          return (
            <section key={stage} className="mt-4 first:mt-0" data-stage-group={stage}>
              <h3 className="px-5 pt-4 pb-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
                {t('page.checklist_templates_admin.stage_heading', { stage: t(STAGE_LABEL_KEYS[stage]), count: items.length })}
              </h3>
              <div className="mx-5 overflow-hidden rounded-lg border border-slate-200 bg-white">
                {items.map((it, i) => (
                  editingId === it.id ? (
                    <EditItemRow
                      key={it.id}
                      item={it}
                      onCancel={() => setEditingId(null)}
                      onSave={(body) => { props.onPatchItem(it.id, body); setEditingId(null) }}
                      disabled={props.anyMutating}
                    />
                  ) : (
                    <ReadItemRow
                      key={it.id}
                      item={it}
                      isLast={i === items.length - 1}
                      canEdit={canChange}
                      canMoveUp={canChange && i > 0}
                      canMoveDown={canChange && i < items.length - 1}
                      onEdit={() => setEditingId(it.id)}
                      onDelete={() => props.onDeleteItem(it.id)}
                      onMove={(dir) => props.onMoveItem(it.id, dir)}
                      busy={props.anyMutating}
                    />
                  )
                ))}
                {canChange && addingStage !== stage && (
                  <button
                    type="button"
                    onClick={() => setAddingStage(stage)}
                    className="w-full border-t border-slate-100 px-4 py-2 text-left text-[12px] font-semibold text-blue-600 hover:bg-slate-50"
                    data-action="add-item"
                    data-stage={stage}
                  >
                    {t('page.checklist_templates_admin.add_item')}
                  </button>
                )}
                {canChange && addingStage === stage && (
                  <AddItemRow
                    stage={stage}
                    onCancel={() => setAddingStage(null)}
                    onSave={(body) => { props.onAddItem(body); setAddingStage(null) }}
                    disabled={props.anyMutating}
                  />
                )}
              </div>
            </section>
          )
        })}
        {/* Template library (CW-029): every version of this template, its status and effective date. Collapsed by
            default, below the last stage (Final Output). */}
        {versions.length > 1 && (
          <details className="group mx-5 mt-6 overflow-hidden rounded-lg border border-slate-200 bg-white" data-template-versions>
            <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500 hover:bg-slate-50 group-open:border-b group-open:border-slate-100 [&::-webkit-details-marker]:hidden" data-versions-toggle>
              {t('page.checklist_templates_admin.versions_heading', { count: versions.length })}
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" className="transition-transform group-open:rotate-180" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
            </summary>
            <table className="w-full text-left text-[12px]">
              <thead className="text-[10px] uppercase tracking-wide text-slate-400">
                <tr>
                  <th className="px-4 py-1.5 font-semibold">{t('page.checklist_templates_admin.versions_col_version')}</th>
                  <th className="px-4 py-1.5 font-semibold">{t('page.checklist_templates_admin.versions_col_status')}</th>
                  <th className="px-4 py-1.5 font-semibold">{t('page.checklist_templates_admin.versions_col_effective')}</th>
                  <th className="px-4 py-1.5 font-semibold">{t('page.checklist_templates_admin.versions_col_people')}</th>
                  <th className="px-4 py-1.5 font-semibold">{t('page.checklist_templates_admin.versions_col_reason')}</th>
                </tr>
              </thead>
              <tbody>
                {versions.map(v => (
                  <tr
                    key={v.id}
                    onClick={() => props.onSelectVersion(v.id)}
                    className={`cursor-pointer border-t border-slate-100 hover:bg-slate-50 ${v.id === template.id ? 'bg-blue-50/60' : ''}`}
                    data-template-version-row={v.version}
                  >
                    <td className="px-4 py-1.5 font-semibold text-slate-900">v{v.version}</td>
                    <td className="px-4 py-1.5">
                      {v.templateStatus === 'draft'
                        ? t('page.checklist_templates_admin.status_draft')
                        : v.isCurrent ? t('page.checklist_templates_admin.version_current') : t('page.checklist_templates_admin.version_superseded')}
                    </td>
                    <td className="px-4 py-1.5 text-slate-600">{v.templateStatus === 'locked' ? fmtDate(v.effectiveDate) : '—'}</td>
                    <td className="px-4 py-1.5 text-slate-600">
                      {v.createdByName ?? v.createdBy}
                      {v.approvedAt && <> → {v.approvedByName ?? v.approvedBy}</>}
                    </td>
                    <td className="px-4 py-1.5 text-slate-500">{v.changeReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        )}
      </div>
    </div>
  )
}

// --- Row sub-components ---

function ReadItemRow({ item, isLast, canEdit, canMoveUp, canMoveDown, onEdit, onDelete, onMove, busy }: {
  item: TemplateItem
  isLast: boolean
  canEdit: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  onEdit: () => void
  onDelete: () => void
  onMove: (dir: 'up' | 'down') => void
  busy: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      className={`flex items-start gap-3 px-4 py-3 ${isLast ? '' : 'border-b border-slate-100'}`}
      data-item-id={item.id}
    >
      <div className="min-w-0 flex-1">
        <p className="text-[13px] font-semibold text-slate-900">{item.text}</p>
        <p className="mt-0.5 text-[11px] text-slate-500">
          {item.framework}
          {item.frameworkMandatory ? t('page.checklist_templates_admin.mandatory_suffix') : t('page.checklist_templates_admin.recommended_suffix')}
        </p>
        <div className="mt-1 flex flex-wrap gap-1.5">
          <span
            className="inline-flex items-center rounded-full px-1.5 py-px text-[10px] font-semibold uppercase tracking-wide"
            style={{ backgroundColor: RACI_COLOUR[item.ownerRaci].bg, color: RACI_COLOUR[item.ownerRaci].fg }}
          >
            {item.ownerRaci}
          </span>
          {item.autoCompleteOn && (
            <span
              className="inline-flex items-center gap-0.5 rounded-full border px-1.5 py-px text-[10px] font-medium"
              style={{ backgroundColor: '#F0F9FF', borderColor: '#BAE6FD', color: '#0369A1' }}
            >
              ⚡ {AUTO_LABEL_KEYS[item.autoCompleteOn] ? t(AUTO_LABEL_KEYS[item.autoCompleteOn]) : describeRule(item.autoCompleteOn, t)}
            </span>
          )}
        </div>
      </div>
      {canEdit && (
        <div className="flex items-center gap-1" onClick={e => e.stopPropagation()}>
          <button type="button" onClick={() => onMove('up')}   disabled={!canMoveUp   || busy} className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50 disabled:text-muted-300" title={t('page.checklist_templates_admin.move_up')}   data-action="move-up">↑</button>
          <button type="button" onClick={() => onMove('down')} disabled={!canMoveDown || busy} className="rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-slate-700 hover:bg-slate-50 disabled:text-muted-300" title={t('page.checklist_templates_admin.move_down')} data-action="move-down">↓</button>
          <button type="button" onClick={onEdit} disabled={busy} className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:text-muted-300" data-action="edit-item">{t('page.checklist_templates_admin.edit')}</button>
          <button
            type="button"
            onClick={onDelete}
            disabled={busy || item.frameworkMandatory}
            className="rounded border border-red-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:border-slate-200 disabled:text-muted-300"
            title={item.frameworkMandatory ? t('page.checklist_templates_admin.delete_mandatory_tooltip') : t('page.checklist_templates_admin.delete_item_tooltip')}
            data-action="delete-item"
          >
            {t('page.checklist_templates_admin.delete')}
          </button>
        </div>
      )}
    </div>
  )
}

interface ItemFormValues {
  text: string
  framework: string
  frameworkMandatory: boolean
  ownerRaci: Raci
  stage: Stage
  rule: AutoRuleState
}

function AddItemRow({ stage, onCancel, onSave, disabled }: {
  stage: Stage
  onCancel: () => void
  onSave: (body: Parameters<typeof documentsApi.addChecklistTemplateItem>[1]) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const [v, setV] = useState<ItemFormValues>({
    text: '',
    framework: 'Custom',
    frameworkMandatory: false,
    ownerRaci: 'R',
    stage,
    rule: parseRule(null),
  })
  const submit = () => {
    if (!v.text.trim()) return
    onSave({
      text: v.text.trim(),
      framework: v.framework.trim() || 'Custom',
      frameworkMandatory: v.frameworkMandatory,
      ownerRaci: v.ownerRaci,
      stage: v.stage,
      autoCompleteOn: buildRule(v.rule),
    })
  }
  return (
    <div className="border-t border-slate-100 bg-slate-50 px-4 py-3" data-form="add-item">
      <ItemFormFields v={v} setV={setV} />
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={disabled} className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50">{t('button.cancel')}</button>
        <button type="button" onClick={submit} disabled={disabled || !v.text.trim() || !ruleComplete(v.rule)} className="rounded bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300">{t('page.checklist_templates_admin.add')}</button>
      </div>
    </div>
  )
}

function EditItemRow({ item, onCancel, onSave, disabled }: {
  item: TemplateItem
  onCancel: () => void
  onSave: (body: Parameters<typeof documentsApi.patchChecklistTemplateItem>[1]) => void
  disabled: boolean
}) {
  const { t } = useTranslation()
  const [v, setV] = useState<ItemFormValues>({
    text: item.text,
    framework: item.framework,
    frameworkMandatory: item.frameworkMandatory,
    ownerRaci: item.ownerRaci,
    stage: normalizeChecklistStage(item.stage) ?? 'authoring',
    rule: parseRule(item.autoCompleteOn),
  })
  const submit = () => {
    if (!v.text.trim()) return
    onSave({
      text: v.text.trim(),
      framework: v.framework.trim() || 'Custom',
      frameworkMandatory: v.frameworkMandatory,
      ownerRaci: v.ownerRaci,
      stage: v.stage,
      // A rule this editor can't show (set some other way) is left as it is, not cleared by saving.
      ...(item.autoCompleteOn && parseRule(item.autoCompleteOn).kind === '' && v.rule.kind === '' ? {} : { autoCompleteOn: buildRule(v.rule) }),
    })
  }
  return (
    <div className="border-b border-slate-100 bg-amber-50/40 px-4 py-3" data-form="edit-item" data-item-id={item.id}>
      <ItemFormFields v={v} setV={setV} />
      <div className="mt-2 flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={disabled} className="rounded border border-slate-200 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50">{t('button.cancel')}</button>
        <button type="button" onClick={submit} disabled={disabled || !v.text.trim() || !ruleComplete(v.rule)} className="rounded bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:bg-slate-300">{t('page.checklist_templates_admin.save')}</button>
      </div>
    </div>
  )
}

function ItemFormFields({ v, setV }: { v: ItemFormValues; setV: (next: ItemFormValues) => void }) {
  const { t } = useTranslation()
  const inputCls = 'h-8 rounded border border-slate-200 bg-white px-2 text-[12px] outline-none focus:border-blue-600'
  return (
    <div className="flex flex-col gap-2">
      <input
        type="text"
        value={v.text}
        onChange={e => setV({ ...v, text: e.target.value })}
        placeholder={t('page.checklist_templates_admin.item_description_placeholder')}
        className={inputCls}
        autoFocus
      />
      <div className="grid grid-cols-5 gap-2">
        <input
          type="text"
          value={v.framework}
          onChange={e => setV({ ...v, framework: e.target.value })}
          placeholder={t('page.checklist_templates_admin.framework_placeholder')}
          className={inputCls}
        />
        <select value={v.stage} onChange={e => setV({ ...v, stage: e.target.value as Stage })} className={inputCls}>
          {STAGE_ORDER.map(s => <option key={s} value={s}>{t(STAGE_LABEL_KEYS[s])}</option>)}
        </select>
        <select value={v.ownerRaci} onChange={e => setV({ ...v, ownerRaci: e.target.value as Raci })} className={inputCls}>
          <option value="R">{t('page.checklist_templates_admin.raci_r')}</option>
          <option value="A">{t('page.checklist_templates_admin.raci_a')}</option>
          <option value="C">{t('page.checklist_templates_admin.raci_c')}</option>
          <option value="Q">{t('page.checklist_templates_admin.raci_q')}</option>
          <option value="I">{t('page.checklist_templates_admin.raci_i')}</option>
        </select>
        <select
          value={v.rule.kind}
          onChange={e => setV({ ...v, rule: { ...v.rule, kind: e.target.value as AutoRuleKind } })}
          className={inputCls}
          title={t('page.checklist_templates_admin.auto_complete_tooltip')}
          data-field="auto-rule"
        >
          <option value="">{t('page.checklist_templates_admin.auto_manual')}</option>
          <optgroup label={t('page.checklist_templates_admin.auto_group_events')}>
            {AUTO_EVENTS.map(k => <option key={k} value={k}>{t(`page.checklist_templates_admin.auto_${k}`)}</option>)}
          </optgroup>
          <optgroup label={t('page.checklist_templates_admin.auto_group_checks')}>
            {AUTO_CHECKS.map(k => <option key={k} value={k}>{t(`page.checklist_templates_admin.rule_${k.replace(/[:-]/g, '_')}`)}</option>)}
          </optgroup>
        </select>
        <label className="flex items-center gap-1.5 px-1 text-[12px] text-slate-700">
          <input
            type="checkbox"
            checked={v.frameworkMandatory}
            onChange={e => setV({ ...v, frameworkMandatory: e.target.checked })}
          />
          {t('page.checklist_templates_admin.mandatory_checkbox')}
        </label>
      </div>
      {RULE_FIELDS[v.rule.kind].length > 0 && (
        <div className="flex flex-wrap items-center gap-2" data-rule-fields>
          {RULE_FIELDS[v.rule.kind].map(f => (
            <input
              key={f}
              type={f === 'words' ? 'number' : 'text'}
              min={f === 'words' ? 1 : undefined}
              value={v.rule[f]}
              onChange={e => setV({ ...v, rule: { ...v.rule, [f]: e.target.value } })}
              placeholder={t(`page.checklist_templates_admin.rule_arg_${f}`)}
              title={t(`page.checklist_templates_admin.rule_arg_${f}_hint`)}
              className={`${inputCls} ${f === 'words' ? 'w-28' : 'w-56'}`}
              data-rule-arg={f}
            />
          ))}
        </div>
      )}
    </div>
  )
}
