// Template Library — admin screen.
//
// One DocumentTemplate row per doc type (ICH E3 CSR, Protocol, IB, …).
// Admins upload a PDF of a completed exemplar; the parser (worker:
// platform.distill_template) extracts the section outline via Claude and
// writes it onto the template row. The New Document wizard then uses
// that outline to seed empty sections into every new document of that
// type, and the AI drafter fills them in.
//
// Laid out like Master Documents: a search box + Framework filter + reset + "New template" above a sortable,
// paged table (one row per doc type). A row opens the template in a right-hand panel (metadata, parser,
// sections JSON editor); "New template" opens the create form in the same panel.
//
// English-only copy for now (same scope as AiPrompts / DocumentTypePolicies —
// super-admin facing, Phase 1 i18n is UI chrome).

import { MasterLibraryHeading } from '../components/MasterLibraryHeading'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../api/client'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { SortIcon } from '../../components/ui/SortIcon'
import { ConfirmDialog } from '../../components/ui/ConfirmDialog'
import { MultiSelect } from '../components/MultiSelect'
import { PLATFORM_ACCENT } from '@platform/types'
import {
  platformApi,
  type DocumentTemplateAdmin,
  type DocumentTemplateSection,
  type UnifiedTemplate,
  type ModuleKey,
} from '../api/platformApi'
import { useAiReadiness, isAiReady, AiReadinessBanner } from '../ai-readiness'

function errMessage(err: unknown, fallback = 'Request failed'): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.message) return body.message
    if (body?.error)   return body.error
    return `${err.status}`
  }
  return err instanceof Error ? err.message : fallback
}

const SLUG_RE = /^[a-zA-Z0-9_.\-§]+$/
function parseSections(text: string): { ok: DocumentTemplateSection[] } | { err: string } {
  const trimmed = text.trim()
  if (trimmed.length === 0) return { ok: [] }
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) }
  catch (err) { return { err: `JSON parse: ${err instanceof Error ? err.message : String(err)}` } }
  if (!Array.isArray(parsed)) return { err: 'Must be a JSON array of sections.' }
  if (parsed.length > 200) return { err: 'Too many sections (max 200).' }
  const out: DocumentTemplateSection[] = []
  const ids = new Set<string>()
  for (const [i, s] of parsed.entries()) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return { err: `[${i}] must be an object` }
    const sec = s as Record<string, unknown>
    const id = typeof sec.id === 'string' ? sec.id.trim() : ''
    const number = typeof sec.number === 'string' ? sec.number.trim() : ''
    const title  = typeof sec.title  === 'string' ? sec.title.trim()  : ''
    if (!SLUG_RE.test(id))    return { err: `[${i}].id must be a slug` }
    if (number.length === 0)  return { err: `[${i}].number required` }
    if (title.length === 0)   return { err: `[${i}].title required` }
    if (title.length > 300)   return { err: `[${i}].title exceeds 300 chars` }
    if (ids.has(id))          return { err: `[${i}].id duplicate: ${id}` }
    ids.add(id)
    const usOnly = sec.usOnly === true ? true : undefined
    // Keep every other field (hierarchy, guidance, tables…) as it came: saving must not strip them.
    const { usOnly: _drop, ...rest } = sec
    out.push({ ...rest, id, number, title, ...(usOnly ? { usOnly: true } : {}) })
  }
  return { ok: out }
}

type SortKey = 'name-asc' | 'name-desc' | 'sections-asc' | 'sections-desc' | 'recent' | 'oldest'
const PAGE_SIZES = [10, 20, 50]
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function formatDay(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}
const filterControl = 'h-10 w-full rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800'
const sectionCountOf = (t: DocumentTemplateAdmin) => (t.sections as DocumentTemplateSection[]).length

export function TemplateLibrary() {
  const qc = useQueryClient()
  // Clinical Writing (Module A) uses the legacy per-module endpoint
  // because it owns the full editor + framework column. B/C/D/E read
  // from the unified /templates endpoint (migration 124) for a
  // read-only parsed-section list until their editors land.
  // A parse started from "Create + parse": the editor that opens on the new template waits for it to finish.
  const [startedParse, setStartedParse] = useState<StartedParse | null>(null)
  const { data: templates = [], isLoading: loadingA, error: errorA } = useQuery({
    queryKey: ['document-templates-admin'],
    queryFn:  () => platformApi.listDocumentTemplatesAdmin(),
  })
  const { data: unified, isLoading: loadingUnified, error: errorUnified } = useQuery({
    queryKey: ['templates-unified', 'all'],
    queryFn:  () => platformApi.listUnifiedTemplates(),
  })
  const unifiedRows = unified?.templates ?? []
  const { data: readiness } = useAiReadiness()
  const aiReady = isAiReady(readiness)

  // Active module sub-tab. Default Clinical Writing (A) — the only
  // module with a full editor today.
  const [moduleTab, setModuleTab] = useState<ModuleKey>('A')

  // Filters, sort and paging — the same controls as Master Documents (here they run in the browser: the list is small).
  const [search,     setSearch]     = useState('')
  const [frameworks, setFrameworks] = useState<string[]>([])
  const [sort,       setSort]       = useState<SortKey>('name-asc')
  const [page,       setPage]       = useState(1)
  const [pageSize,   setPageSize]   = useState(PAGE_SIZES[0]!)

  // The panel: a template opened for editing, or the "New template" form.
  const [openId,   setOpenId]   = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const selected = templates.find(t => t.id === openId) ?? null
  const selectedUnified = unifiedRows.find(t => t.id === openId) ?? null
  const closePanel = () => { setOpenId(null); setCreating(false) }
  // A started parse belongs to the editor it was opened with: once another template (or none) is open, a later
  // visit to this one simply shows its sections as saved.
  useEffect(() => {
    if (startedParse && openId !== startedParse.templateId) setStartedParse(null)
  }, [openId, startedParse])

  // Counts per module — Clinical from the legacy endpoint, B/C/D/E from
  // the unified endpoint.
  const counts = useMemo(() => {
    const out: Record<ModuleKey, number> = { A: templates.length, B: 0, C: 0, D: 0, E: 0 }
    for (const t of unifiedRows) if (t.moduleKey !== 'A') out[t.moduleKey] += 1
    return out
  }, [templates, unifiedRows])

  const isClinicalTab = moduleTab === 'A'

  const frameworkOptions = useMemo(
    () => isClinicalTab
      ? Array.from(new Set(templates.map(t => t.framework).filter(Boolean))).sort((x, y) => x.localeCompare(y))
      : [],
    [templates, isClinicalTab],
  )

  const filtersDirty = search.trim() !== '' || frameworks.length > 0
  const resetFilters = () => { setSearch(''); setFrameworks([]) }

  // Reset filters + page when switching module tabs so stale values from
  // the previous tab don't hide rows on the new one.
  useEffect(() => { resetFilters(); setPage(1); setOpenId(null); setCreating(false) }, [moduleTab])

  const sectionCountU = (t: UnifiedTemplate) => Array.isArray(t.sections) ? t.sections.length : 0

  const filteredClinical = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = templates.filter(t => {
      if (frameworks.length > 0 && !frameworks.includes(t.framework)) return false
      if (q && ![t.label, t.type, t.description, t.framework].some(v => (v ?? '').toLowerCase().includes(q))) return false
      return true
    })
    const by: Record<SortKey, (x: DocumentTemplateAdmin, y: DocumentTemplateAdmin) => number> = {
      'name-asc':      (x, y) => x.label.localeCompare(y.label),
      'name-desc':     (x, y) => y.label.localeCompare(x.label),
      'sections-asc':  (x, y) => sectionCountOf(x) - sectionCountOf(y),
      'sections-desc': (x, y) => sectionCountOf(y) - sectionCountOf(x),
      'recent':        (x, y) => new Date(y.updatedAt).getTime() - new Date(x.updatedAt).getTime(),
      'oldest':        (x, y) => new Date(x.updatedAt).getTime() - new Date(y.updatedAt).getTime(),
    }
    return [...rows].sort(by[sort])
  }, [templates, search, frameworks, sort])

  const filteredUnified = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = unifiedRows.filter(t => {
      if (t.moduleKey !== moduleTab) return false
      if (q && ![t.label, t.docType, t.description].some(v => (v ?? '').toLowerCase().includes(q))) return false
      return true
    })
    const by: Record<SortKey, (x: UnifiedTemplate, y: UnifiedTemplate) => number> = {
      'name-asc':      (x, y) => x.label.localeCompare(y.label),
      'name-desc':     (x, y) => y.label.localeCompare(x.label),
      'sections-asc':  (x, y) => sectionCountU(x) - sectionCountU(y),
      'sections-desc': (x, y) => sectionCountU(y) - sectionCountU(x),
      'recent':        (x, y) => new Date(y.updatedAt).getTime() - new Date(x.updatedAt).getTime(),
      'oldest':        (x, y) => new Date(x.updatedAt).getTime() - new Date(y.updatedAt).getTime(),
    }
    return [...rows].sort(by[sort])
  }, [unifiedRows, moduleTab, search, sort])

  const filteredCount = isClinicalTab ? filteredClinical.length : filteredUnified.length
  const isLoading = isClinicalTab ? loadingA : loadingUnified
  const error     = isClinicalTab ? errorA  : errorUnified

  useEffect(() => { setPage(1) }, [search, frameworks, sort, pageSize])
  const pageCount = Math.max(1, Math.ceil(filteredCount / pageSize))
  const startIdx  = (Math.min(page, pageCount) - 1) * pageSize
  const endIdx    = Math.min(page, pageCount) * pageSize
  const pageRowsClinical = filteredClinical.slice(startIdx, endIdx)
  const pageRowsUnified  = filteredUnified.slice(startIdx, endIdx)

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['document-templates-admin'] })
    qc.invalidateQueries({ queryKey: ['templates-unified', 'all'] })
  }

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

  return (
    <div className="bg-slate-50" data-screen="template-library">
      <div className="flex flex-col gap-4" style={{ maxWidth: 1600, padding: '20px 24px 48px' }}>
        <MasterLibraryHeading>
          <h1 className="text-[20px] font-semibold text-slate-900">Template Library</h1>
          <p className="mt-0.5 text-[13px] text-slate-500">
            One template per doc type: the section outline each module's wizard seeds + the AI drafter
            fills in. Upload a PDF of a completed exemplar and the unified parser extracts the sections
            into JSON for the right module automatically.
          </p>
        </MasterLibraryHeading>

        <AiReadinessBanner
          readiness={readiness}
          context="Creating or parsing a template is blocked until an AI engine is configured — the drafter is what populates these sections."
        />

        {/* Module sub-tabs — one per module. Each tab scopes the table +
            filters below. Clinical Writing (A) has the full editor; the
            other tabs show the parsed-section skeleton read-only until
            their editors land. */}
        <div role="tablist" aria-label="Module" className="flex flex-wrap items-center gap-1 border-b border-slate-200" data-module-tabs>
          {(['A', 'B', 'C', 'D', 'E'] as const).map(key => {
            const active = moduleTab === key
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                data-module-tab={key}
                onClick={() => setModuleTab(key)}
                className={[
                  'relative whitespace-nowrap px-4 py-2.5 text-[13px] font-medium transition-colors',
                  active
                    ? 'text-blue-700 after:absolute after:inset-x-3 after:bottom-[-1px] after:h-0.5 after:rounded-full after:bg-blue-600'
                    : 'text-slate-600 hover:text-slate-900',
                ].join(' ')}
              >
                {MODULE_LABELS[key]}
                <span className="ml-1.5 font-mono text-[11px] opacity-70">({counts[key]})</span>
              </button>
            )
          })}
        </div>

        {/* Filters — search, Framework (Clinical only), reset and New template, in one row like Master Documents. */}
        <div className="[container-type:inline-size]" data-filter-panel>
          <div className="flex flex-wrap items-center gap-3 [@container_(min-width:700px)]:flex-nowrap">
            <input
              type="search" value={search} onChange={e => setSearch(e.currentTarget.value)}
              placeholder={`Search ${MODULE_LABELS[moduleTab].toLowerCase()} templates`} aria-label="Search templates" data-filter-search
              className={`${filterControl} basis-full min-w-0 [@container_(min-width:700px)]:min-w-[180px] [@container_(min-width:700px)]:flex-[2_1_0%] [@container_(min-width:700px)]:basis-auto`}
            />
            {isClinicalTab && (
              <div data-filter-framework className="min-w-[160px] flex-[1_1_160px] [@container_(min-width:700px)]:flex-[1_1_0%]">
                <MultiSelect label="Framework" allLabel="All frameworks"
                  options={frameworkOptions.map(fw => ({ value: fw, label: fw }))} value={frameworks} onChange={setFrameworks}
                  optionAttr="data-framework-option" className={filterControl} />
              </div>
            )}
            <button
              type="button" onClick={resetFilters} disabled={!filtersDirty}
              title={filtersDirty ? 'Reset filters' : 'Filters are at their defaults'} aria-label="Reset filters"
              className="flex h-10 w-10 flex-none items-center justify-center rounded-md border border-slate-300 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-white"
              data-action="reset-filters"
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" />
                <path d="M2.5 2.5v2.8h2.8" />
              </svg>
            </button>
            {isClinicalTab ? (
              <button
                type="button" onClick={() => { setOpenId(null); setCreating(true) }}
                className="h-10 flex-none rounded-md px-4 text-[13px] font-semibold text-white"
                style={{ backgroundColor: PLATFORM_ACCENT.primary }}
                data-action="new-template"
                data-existing-types={templates.map(t => t.type).join(',')}
              >+ New template</button>
            ) : (
              <div
                className="h-10 flex-none rounded-md border border-dashed border-slate-300 bg-white px-3 text-[12px] leading-[38px] text-slate-500"
                title="Templates for this module are created via its module's wizard — full editor lands here next."
              >
                Create via {MODULE_LABELS[moduleTab]} wizard
              </div>
            )}
          </div>
        </div>

        {error && <p className="rounded-md bg-red-50 p-3 text-[12px] text-red-800" role="alert" data-state="error">{errMessage(error, 'Could not load templates')}</p>}

        <section className="overflow-hidden rounded-lg border border-slate-200 bg-white" data-results-list data-active-module={moduleTab}>
          <table className="w-full border-collapse text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[10px] font-semibold text-slate-500">
              <tr>
                <SortHead label="Template" asc="name-asc" desc="name-desc" />
                <PlainHead label="Doc type" />
                {isClinicalTab && <PlainHead label="Framework" />}
                <SortHead label="Sections" asc="sections-asc" desc="sections-desc" />
                <PlainHead label="Version" />
                <SortHead label="Updated" asc="oldest" desc="recent" />
              </tr>
            </thead>
            <tbody>
              {isLoading && (
                <tr><td colSpan={isClinicalTab ? 6 : 5} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="loading">Loading templates…</td></tr>
              )}
              {!isLoading && !error && filteredCount === 0 && (
                <tr><td colSpan={isClinicalTab ? 6 : 5} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="empty">
                  {filtersDirty
                    ? 'No templates match these filters.'
                    : isClinicalTab
                      ? 'No templates authored yet. Use + New template to add one.'
                      : `No ${MODULE_LABELS[moduleTab]} templates yet.`}
                  {filtersDirty && (
                    <div><button type="button" onClick={resetFilters} className="mt-2 font-semibold text-slate-700 underline">Reset filters</button></div>
                  )}
                </td></tr>
              )}
              {isClinicalTab && pageRowsClinical.map(tpl => {
                const isActive = tpl.id === openId
                return (
                  <tr key={tpl.id} onClick={() => { setCreating(false); setOpenId(tpl.id) }} tabIndex={0}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCreating(false); setOpenId(tpl.id) } }}
                    data-template-id={tpl.id} data-template-active={isActive || undefined} data-panel-trigger aria-current={isActive || undefined}
                    className="cursor-pointer border-b border-slate-100 last:border-b-0 hover:bg-slate-50"
                    style={{ backgroundColor: isActive ? PLATFORM_ACCENT.bgTint : undefined }}>
                    <td className="px-4 py-3 font-semibold text-slate-900">{tpl.label}</td>
                    <td className="px-4 py-3 font-mono text-[12px] text-slate-700">{tpl.type}</td>
                    <td className="px-4 py-3 text-slate-700">{tpl.framework || '—'}</td>
                    <td className="px-4 py-3 text-slate-700">{sectionCountOf(tpl)}</td>
                    <td className="px-4 py-3 font-mono text-[12px] text-slate-700">v{tpl.version}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-slate-700">{formatDay(tpl.updatedAt)}</td>
                  </tr>
                )
              })}
              {!isClinicalTab && pageRowsUnified.map(tpl => {
                const isActive = tpl.id === openId
                return (
                  <tr key={tpl.id} onClick={() => { setCreating(false); setOpenId(tpl.id) }} tabIndex={0}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setCreating(false); setOpenId(tpl.id) } }}
                    data-template-id={tpl.id} data-template-active={isActive || undefined} data-module-key={tpl.moduleKey} data-panel-trigger aria-current={isActive || undefined}
                    className="cursor-pointer border-b border-slate-100 last:border-b-0 hover:bg-slate-50"
                    style={{ backgroundColor: isActive ? PLATFORM_ACCENT.bgTint : undefined }}>
                    <td className="px-4 py-3 font-semibold text-slate-900">{tpl.label}</td>
                    <td className="px-4 py-3 font-mono text-[12px] text-slate-700">{tpl.docType}</td>
                    <td className="px-4 py-3 text-slate-700">{sectionCountU(tpl)}</td>
                    <td className="px-4 py-3 font-mono text-[12px] text-slate-700">v{tpl.version}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-slate-700">{formatDay(tpl.updatedAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>

          <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-4 py-3" data-pagination>
            <select className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]" value={pageSize}
              onChange={e => setPageSize(Number(e.target.value))} aria-label="Rows per page" data-page-size>
              {PAGE_SIZES.map(n => <option key={n} value={n}>{n}</option>)}
            </select>
            <div className="flex items-center gap-3 font-mono text-[12px] text-slate-600">
              <span>Page {Math.min(page, pageCount)} of {pageCount} · {filteredCount} {filteredCount === 1 ? 'template' : 'templates'}</span>
              <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1} data-action="prev-page"
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px] text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40">‹ Previous</button>
              <button type="button" onClick={() => setPage(p => Math.min(pageCount, p + 1))} disabled={page >= pageCount} data-action="next-page"
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px] text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40">Next ›</button>
            </div>
          </div>
        </section>
      </div>

      {/* Right-hand panel: the template's details and editor, or the New template form. A click
          outside it closes it, like every Master Library panel. Non-Clinical-Writing
          rows open a read-only preview until each module's editor lands. */}
      <SlidePanel open={creating || !!selected || !!selectedUnified} onClose={closePanel}
        title={creating ? 'New template' : (selected?.label ?? selectedUnified?.label ?? '')}
        subtitle={
          !creating && (selected || selectedUnified) && (
            <span className="mt-1 block truncate font-mono text-[11px] text-slate-500" data-active-meta>
              {selected
                ? `${selected.type} · v${selected.version} · ${sectionCountOf(selected)} section${sectionCountOf(selected) === 1 ? '' : 's'} · Updated ${formatDay(selected.updatedAt)}`
                : selectedUnified
                  ? `${selectedUnified.docType} · v${selectedUnified.version} · ${sectionCountU(selectedUnified)} section${sectionCountU(selectedUnified) === 1 ? '' : 's'} · ${MODULE_LABELS[selectedUnified.moduleKey]}`
                  : ''}
            </span>
          )
        }
        storageKey="template-detail" defaultWidth={760} belowTopBar closeOnOutsideClick>
        <div className="px-5 py-5" data-detail-panel>
          {creating && (
            <NewTemplateForm
              aiReady={aiReady}
              existingTypes={templates.map(t => t.type)}
              onCreated={(id, parse) => { invalidate(); setCreating(false); setOpenId(id); setStartedParse(parse ?? null) }}
            />
          )}
          {!creating && selected && (
            <TemplateEditor key={selected.id} template={selected} aiReady={aiReady} onChanged={invalidate} onRetired={closePanel}
              startedParse={startedParse?.templateId === selected.id ? startedParse : null} />
          )}
          {!creating && !selected && selectedUnified && (
            <UnifiedTemplatePreview template={selectedUnified} />
          )}
        </div>
      </SlidePanel>
    </div>
  )
}

// Read-only preview for B/C/D/E unified templates until their editors
// land. Shows the structural section skeleton + a note.
function UnifiedTemplatePreview({ template }: { template: UnifiedTemplate }) {
  const sections = Array.isArray(template.sections) ? template.sections as Array<Record<string, unknown>> : []
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800">
        Read-only preview. Full editing for {MODULE_LABELS[template.moduleKey]} templates lands next — for now, use the module's wizard to make changes.
      </div>
      {template.description && (
        <p className="text-[12px] text-slate-600">{template.description}</p>
      )}
      <div className="rounded-md border border-slate-200 bg-white">
        <div className="border-b border-slate-200 bg-slate-50 px-3 py-2 text-[11px] font-semibold uppercase tracking-widest text-slate-500">
          Sections ({sections.length})
        </div>
        {sections.length === 0 && (
          <p className="px-3 py-3 text-[12px] text-slate-500">No sections parsed yet.</p>
        )}
        {sections.length > 0 && (
          <ol className="divide-y divide-slate-100">
            {sections.map((s, i) => {
              const number = typeof s.number === 'string' ? s.number : ''
              const title  = typeof s.title  === 'string' ? s.title  : ''
              return (
                <li key={(s.id as string) ?? i} className="flex items-baseline gap-3 px-3 py-2 text-[13px]">
                  <span className="w-12 flex-none font-mono text-[11px] text-slate-500">{number}</span>
                  <span className="text-slate-800">{title || '(untitled)'}</span>
                </li>
              )
            })}
          </ol>
        )}
      </div>
    </div>
  )
}

// ---- sections as plain language -----------------------------------------

type SectionRec = DocumentTemplateSection & Record<string, unknown>

/** The field that holds a section's instructions in plain words: `instructions` (headings), else `guidance`. */
const instructionKey = (s: SectionRec): 'instructions' | 'guidance' =>
  'instructions' in s ? 'instructions' : 'guidance' in s ? 'guidance' : 'instructions'

/** The default text a new document would start from for these instructions (only used to keep it in step). */
function defaultFor(s: SectionRec, text: string): string {
  if (instructionKey(s) === 'instructions') return `<p>AUTHORING INSTRUCTIONS | ${text}</p>`
  const ph = typeof s.placeholder === 'string' ? s.placeholder : ''
  return `<p>${ph ? `${ph} ` : ''}${text}</p>`
}

/** Edits the instructions; the section's default text and template text follow only if they still matched the old ones. */
function withInstructions(s: SectionRec, text: string): SectionRec {
  const key = instructionKey(s)
  const old = typeof s[key] === 'string' ? (s[key] as string) : ''
  const next: SectionRec = { ...s, [key]: text }
  if (s.defaultContentHtml === defaultFor(s, old)) next.defaultContentHtml = defaultFor(s, text)
  const ph = typeof s.placeholder === 'string' ? s.placeholder : ''
  if (ph && s.templateText === `${ph} ${old}`) next.templateText = `${ph} ${text}`
  return next
}

function SectionsOutline({ sections, onChange }: { sections: DocumentTemplateSection[]; onChange: (s: DocumentTemplateSection[]) => void }) {
  const list = sections as SectionRec[]
  const update = (i: number, patch: Partial<SectionRec>) => onChange(list.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const move = (i: number, by: -1 | 1) => {
    const j = i + by
    if (j < 0 || j >= list.length) return
    const copy = [...list]; [copy[i], copy[j]] = [copy[j]!, copy[i]!]
    onChange(copy)
  }
  const remove = (i: number) => onChange(list.filter((_, j) => j !== i))
  const add = () => onChange([...list, { id: `s-${Date.now().toString(36)}`, number: '', title: '', level: 1, style: 'Heading1', instructions: '' } as SectionRec])

  return (
    <div className="flex flex-col gap-2" data-sections-outline>
      <div className="flex max-h-[520px] flex-col gap-2 overflow-y-auto rounded-md border border-slate-200 bg-slate-50 p-2">
        {list.length === 0 && <p className="p-3 text-[12px] text-slate-500">No sections yet. Add the first one below.</p>}
        {list.map((s, i) => {
          const level = typeof s.level === 'number' ? s.level : 1
          const key = instructionKey(s)
          const tables = Array.isArray(s.tables) ? s.tables.length : 0
          return (
            <div key={s.id} className="rounded-md border border-slate-200 bg-white p-2.5" style={{ marginLeft: Math.min(level - 1, 3) * 18 }} data-section-card={s.id}>
              <div className="flex items-center gap-2">
                <input
                  value={s.number}
                  onChange={e => update(i, { number: e.currentTarget.value })}
                  placeholder="No."
                  aria-label="Section number"
                  className="h-8 w-16 flex-none rounded-md border border-slate-300 px-2 text-[12px] font-semibold"
                />
                <input
                  value={s.title}
                  onChange={e => update(i, { title: e.currentTarget.value })}
                  placeholder="Section title"
                  aria-label="Section title"
                  className="h-8 min-w-0 flex-1 rounded-md border border-slate-300 px-2 text-[13px] font-semibold text-slate-900"
                />
                <div className="flex flex-none items-center">
                  <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up" className="h-7 w-7 rounded text-slate-500 hover:bg-slate-100 disabled:opacity-30">↑</button>
                  <button type="button" onClick={() => move(i, 1)} disabled={i === list.length - 1} aria-label="Move down" className="h-7 w-7 rounded text-slate-500 hover:bg-slate-100 disabled:opacity-30">↓</button>
                  <button type="button" onClick={() => remove(i)} aria-label="Remove section" className="h-7 w-7 rounded text-rose-600 hover:bg-rose-50">✕</button>
                </div>
              </div>
              <textarea
                value={typeof s[key] === 'string' ? (s[key] as string) : ''}
                onChange={e => onChange(list.map((x, j) => (j === i ? withInstructions(x, e.currentTarget.value) : x)))}
                rows={2}
                placeholder="What the author writes here, in plain words"
                aria-label="Instructions"
                className="mt-2 w-full resize-y rounded-md border border-slate-200 px-2 py-1.5 text-[12px] leading-relaxed text-slate-800"
              />
              {/* The plain-language rules for this section: copied into every new document when it is created, and
                  followed by the AI drafter. One rule per line. */}
              <label className="mt-2 block text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                How it should be written (rules copied into new documents)
                <textarea
                  value={typeof s.formatRules === 'string' ? s.formatRules : ''}
                  onChange={e => update(i, { formatRules: e.currentTarget.value })}
                  rows={4}
                  placeholder="One rule per line: heading style, font, paragraphs, tables, references…"
                  aria-label="Formatting rules"
                  className="mt-1 w-full resize-y rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5 text-[12px] font-normal normal-case leading-relaxed tracking-normal text-slate-800"
                  data-field="format-rules"
                />
              </label>
              {(tables > 0 || s.frontMatter === true || s.autoGenerated === true || s.usOnly === true) && (
                <div className="mt-1.5 flex flex-wrap gap-1.5 text-[10px] font-semibold text-slate-500">
                  {s.frontMatter === true && <span className="rounded bg-slate-100 px-1.5 py-0.5">Front matter</span>}
                  {s.autoGenerated === true && <span className="rounded bg-slate-100 px-1.5 py-0.5">Built on export</span>}
                  {tables > 0 && <span className="rounded bg-slate-100 px-1.5 py-0.5">{tables} table{tables === 1 ? '' : 's'}</span>}
                  {s.usOnly === true && <span className="rounded bg-slate-100 px-1.5 py-0.5">US only</span>}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div>
        <button
          type="button"
          onClick={add}
          className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50"
          data-action="add-section"
        >
          + Add section
        </button>
      </div>
    </div>
  )
}

// ---- editor -------------------------------------------------------------

function TemplateEditor({
  template, aiReady, onChanged, onRetired, startedParse,
}: {
  template:  DocumentTemplateAdmin
  aiReady:   boolean
  onChanged: () => void
  onRetired: () => void
  /** A parse already started for this template (Create + parse), to wait for like an upload made here. */
  startedParse?: StartedParse | null
}) {
  const qc = useQueryClient()
  const [label,        setLabel]        = useState(template.label)
  const [description,  setDescription]  = useState(template.description)
  const [framework,    setFramework]    = useState(template.framework)
  // The document's fonts (spec.format.fonts): the Editor, Reviewer View and Final Document show the text in them.
  const savedFonts = fontsOf(template.spec)
  const [bodyFont,     setBodyFont]     = useState(savedFonts.body)
  const [headingFont,  setHeadingFont]  = useState(savedFonts.heading)
  // The fonts the fields started from. When the saved fonts change while this panel is open (a Word upload filled
  // them in), a field the admin has not touched follows them, and Save compares against them, so it never clears a
  // font it did not show.
  const [baseFonts,    setBaseFonts]    = useState(savedFonts)
  useEffect(() => {
    if (savedFonts.body === baseFonts.body && savedFonts.heading === baseFonts.heading) return
    if (bodyFont.trim() === baseFonts.body) setBodyFont(savedFonts.body)
    if (headingFont.trim() === baseFonts.heading) setHeadingFont(savedFonts.heading)
    setBaseFonts(savedFonts)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedFonts.body, savedFonts.heading])
  const fontError = [bodyFont, headingFont].some(f => f.trim() !== '' && !FONT_NAME.test(f.trim()))
  const fontsChanged = bodyFont.trim() !== baseFonts.body || headingFont.trim() !== baseFonts.heading
  // The fonts the template names (its file, its settings, its text), offered under the fields.
  const fontSuggestions = useMemo(() => fontCandidates(template.spec, template.sections, template.description),
    [template.spec, template.sections, template.description])
  // The sections are edited as a readable list (number, title, instructions). The raw JSON stays available under
  // "Advanced" for fields the list does not show (tables, cross references…), which the list never strips.
  const [sections, setSections] = useState<DocumentTemplateSection[]>(() => template.sections ?? [])
  const [advancedText, setAdvancedText] = useState('')
  const [advancedErr,  setAdvancedErr]  = useState<string | null>(null)
  const [pdfFile,      setPdfFile]      = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Clears the chosen file everywhere: our copy of it AND the name the browser's file box is still showing.
  const clearFile = () => { setPdfFile(null); if (fileInputRef.current) fileInputRef.current.value = '' }
  const [actionError,  setActionError]  = useState<string | null>(null)
  const [actionInfo,   setActionInfo]   = useState<string | null>(null)

  // A success message ("Template saved", "Parser enqueued…") goes away by itself after 4 seconds. Each new message
  // restarts the timer; errors stay until the next action.
  useEffect(() => {
    if (!actionInfo) return
    const id = setTimeout(() => setActionInfo(null), 4000)
    return () => clearTimeout(id)
  }, [actionInfo])

  const [confirmRetire, setConfirmRetire] = useState(false)

  // An uploaded file is parsed in the background. Until it finishes, the sections shown here are the old ones, so
  // Save is held (it would put them back over the new ones) and the job is checked every few seconds. When it ends
  // the sections are reloaded from the server, whether it worked or not.
  const [parseJob, setParseJob] = useState<{ jobId: string; fileName: string; since: number } | null>(
    () => (startedParse ? { jobId: startedParse.jobId, fileName: startedParse.fileName, since: Date.now() } : null))
  const parseStatus = useQuery({
    queryKey: ['template-parse-status', template.id, parseJob?.jobId],
    queryFn:  () => platformApi.getTemplateParseStatus(template.id, parseJob!.jobId),
    enabled:  !!parseJob,
    refetchInterval: PARSE_POLL_MS,
    gcTime:   0,
  })
  useEffect(() => {
    if (!parseJob) return
    const state = parseStatus.data?.state
    const stillGoing = !parseStatus.isError && (state === undefined || state === 'waiting' || state === 'running')
    const gaveUp = Date.now() - parseJob.since > PARSE_GIVE_UP_MS
    if (stillGoing && !gaveUp) return
    const job = parseJob
    setParseJob(null)
    void (async () => {
      await qc.refetchQueries({ queryKey: ['document-templates-admin'] })
      const fresh = qc.getQueryData<DocumentTemplateAdmin[]>(['document-templates-admin'])?.find(t => t.id === template.id)
      if (fresh) { setSections(fresh.sections ?? []); setAdvancedText(''); setAdvancedErr(null) }
      onChanged()
      const n = fresh?.sections?.length ?? 0
      if (stillGoing) {
        setActionError(`${job.fileName} is still being read. Close and open this template again later to see its sections.`); setActionInfo(null)
      } else if (state === 'failed') {
        setActionError(`${job.fileName} could not be read: ${parseFailureText(parseStatus.data?.reason)}`); setActionInfo(null)
      } else {
        setActionInfo(`${job.fileName} has been read: ${n} section${n === 1 ? '' : 's'} loaded.`); setActionError(null)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parseJob, parseStatus.data, parseStatus.dataUpdatedAt, parseStatus.isError])
  const parsing = !!parseJob

  const parse = useMemo(() => parseSections(JSON.stringify(sections)), [sections])
  const sectionsOk = 'ok' in parse

  const save = useMutation({
    mutationFn: () => platformApi.updateDocumentTemplate(template.id, {
      label,
      description,
      framework,
      sections: sectionsOk ? (parse as { ok: DocumentTemplateSection[] }).ok : undefined,
      // Only when a font changed, and keeping everything else in the spec (page, styles, standards…) as it is.
      ...(fontsChanged ? { spec: withFonts(template.spec, bodyFont.trim(), headingFont.trim()) } : {}),
    }),
    onSuccess: () => { setActionInfo('Template saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const retire = useMutation({
    mutationFn: () => platformApi.retireDocumentTemplate(template.id),
    onSuccess: () => { setActionInfo('Template retired.'); setActionError(null); onChanged(); onRetired() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Retire failed')); setActionInfo(null) },
  })

  const parseFile = useMutation({
    mutationFn: () => {
      if (!pdfFile) throw new Error('Pick a PDF or Word file first')
      return platformApi.parseTemplateFile(pdfFile, { templateId: template.id })
    },
    onSuccess: (res) => {
      setParseJob({ jobId: res.jobId, fileName: res.fileName, since: Date.now() })
      setActionInfo(null)
      setActionError(null)
      clearFile()
    },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Parser enqueue failed')); setActionInfo(null) },
  })

  return (
    <div className="flex flex-col gap-4" data-editor={template.id}>
      {/* The title and meta line are in the panel header; this bar keeps the actions. */}
      <header className="flex items-center justify-end gap-3 border-b border-slate-200 pb-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => save.mutate()}
            disabled={save.isPending || !sectionsOk || !aiReady || fontError || parsing}
            title={!aiReady ? 'AI is not set up — configure an AI engine first.' : parsing ? 'Wait for the uploaded file to be read. Saving now would put the old sections back.' : undefined}
            className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            data-action="save"
          >
            {save.isPending ? 'Saving…' : 'Save changes'}
          </button>
          <button
            type="button"
            onClick={() => setConfirmRetire(true)}
            disabled={retire.isPending}
            className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
            data-action="retire"
          >
            Retire
          </button>
        </div>
      </header>

      {actionError && <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{actionError}</p>}
      {actionInfo  && <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800">{actionInfo}</p>}

      <Field label="Parse a PDF or Word template" help="Upload the template (or a completed document) of this type. The parser extracts its sections into the sections below. Overwrites the current sections on success.">
        <div className="flex flex-col gap-2 rounded-md border border-slate-200 bg-slate-50 p-3" data-parse-upload>
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept={TEMPLATE_FILE_ACCEPT}
              onChange={e => setPdfFile(e.currentTarget.files?.[0] ?? null)}
              className="min-w-0 flex-1 text-[12px]"
              data-field="template-pdf-file"
            />
            {pdfFile && !parseFile.isPending && <ClearFileButton onClick={clearFile} />}
            <button
              type="button"
              onClick={() => parseFile.mutate()}
              disabled={parseFile.isPending || parsing || !pdfFile || (!aiReady && !isWordFile(pdfFile))}
              title={!aiReady && !isWordFile(pdfFile) ? 'AI is not set up — reading a PDF needs an AI engine. A Word file does not.' : undefined}
              className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              data-action="parse-file"
            >
              {parseFile.isPending ? 'Uploading + parsing…' : 'Upload + parse'}
            </button>
          </div>
          {pdfFile && (
            <p className="text-[11px] text-slate-600">
              Selected <span className="font-mono">{pdfFile.name}</span>{' · '}
              {(pdfFile.size / (1024 * 1024)).toFixed(2)} MB
            </p>
          )}
          <p className="text-[11px] text-slate-500">
            PDF or Word (.docx), up to 50 MB. A Word file is read directly: its headings, tables and the fonts and
            formatting of its styles are used as they are. A PDF is read by the AI engine.
          </p>
          {parseJob && (
            <p className="flex items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-[12px] text-blue-800" role="status" data-parse-progress>
              <span className="h-3 w-3 flex-none animate-spin rounded-full border-2 border-blue-300 border-t-blue-700" aria-hidden />
              <span>
                Reading <span className="font-mono">{parseJob.fileName}</span>{parseStatus.data?.state === 'running' ? '' : ' (waiting to start)'}…
                The sections below are replaced when it finishes{/\.docx$/i.test(parseJob.fileName) ? '' : ' (a PDF can take a few minutes)'}. Saving is paused until then.
              </span>
            </p>
          )}
        </div>
      </Field>

      <PlanCheckWarnings templateId={template.id} sectionCount={template.sections?.length ?? 0} />

      <Field
        label={`Sections (${sections.length})`}
        help={sectionsOk
          ? 'One card per heading: its number, its title, what to write, and the plain-language rules that are copied into each new document and followed by the AI drafter.'
          : (parse as { err: string }).err}
      >
        <SectionsOutline sections={sections} onChange={setSections} />
        <details
          className="mt-2 rounded-md border border-slate-200"
          onToggle={e => { if ((e.currentTarget as HTMLDetailsElement).open) { setAdvancedText(JSON.stringify(sections, null, 2)); setAdvancedErr(null) } }}
          data-advanced-json
        >
          <summary className="cursor-pointer select-none px-3 py-2 text-[12px] font-semibold text-slate-600">Advanced: raw JSON</summary>
          <div className="flex flex-col gap-2 border-t border-slate-200 p-3">
            <textarea
              value={advancedText}
              onChange={e => { setAdvancedText(e.currentTarget.value); setAdvancedErr(null) }}
              rows={14}
              className="w-full resize-y rounded-md border border-slate-300 px-3 py-2 font-mono text-[12px]"
              data-field="sections-json"
            />
            {advancedErr && <p className="text-[11px] text-rose-700">{advancedErr}</p>}
            <div>
              <button
                type="button"
                onClick={() => {
                  const res = parseSections(advancedText)
                  if ('err' in res) { setAdvancedErr(res.err); return }
                  setSections(res.ok); setAdvancedErr(null)
                }}
                className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50"
                data-action="apply-json"
              >
                Apply JSON to the list
              </button>
            </div>
          </div>
        </details>
      </Field>

      <ConfirmDialog
        open={confirmRetire}
        tone="danger"
        title={`Retire template "${template.label}"?`}
        message="The New Document wizard will stop offering this document type until a replacement is added."
        confirmLabel="Retire"
        busy={retire.isPending}
        onConfirm={() => { setConfirmRetire(false); retire.mutate() }}
        onCancel={() => setConfirmRetire(false)}
      />

      <div className="grid grid-cols-3 items-start gap-3">
        <Field helpBelow label="Label" help="Human-readable name shown in the New Document wizard dropdown.">
          <input
            type="text"
            value={label}
            onChange={e => setLabel(e.currentTarget.value)}
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-[13px]"
            data-field="label"
          />
        </Field>
        <Field helpBelow label="Description" help="One-line hint shown under the dropdown.">
          <input
            type="text"
            value={description}
            onChange={e => setDescription(e.currentTarget.value)}
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-[13px]"
            data-field="description"
          />
        </Field>
        <Field helpBelow label="Framework" help="e.g. 'ICH E3', 'ICH E6(R3)'.">
          <input
            type="text"
            value={framework}
            onChange={e => setFramework(e.currentTarget.value)}
            className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-[13px]"
            data-field="framework"
          />
        </Field>
      </div>

      <div className="grid grid-cols-2 items-start gap-3" data-template-fonts>
        <Field helpBelow label="Body font" help="The font of the document's text in the Editor, Reviewer View and Final Document (not the PDF yet). Empty: the usual font.">
          <FontPicker value={bodyFont} onChange={setBodyFont} emptyLabel="The usual font" placeholder="Choose or type a font" field="body-font" />
          <FontHint templateId={template.id} which="body" current={bodyFont.trim()} candidates={fontSuggestions.body} onUse={setBodyFont} />
        </Field>
        <Field helpBelow label="Heading font" help="The font of section headings. Empty: the body font.">
          <FontPicker value={headingFont} onChange={setHeadingFont} emptyLabel="Same as the body font" placeholder="Same as the body font" field="heading-font" />
          <FontHint templateId={template.id} which="heading" current={headingFont.trim()} candidates={fontSuggestions.heading} onUse={setHeadingFont} />
        </Field>
        {fontError && (
          <p className="col-span-2 text-[11px] text-rose-700" role="alert" data-font-error>
            A font name may only use letters, numbers, spaces, dots, hyphens and underscores (at most 64 characters).
          </p>
        )}
      </div>
    </div>
  )
}

// A template's fonts live in its spec (spec.format.fonts: body and heading). The API reads them with the same rule
// for a name (documents/routes.ts templateFontsOf), and refuses a template saved with anything else.
const FONT_NAME = /^[A-Za-z0-9 ._-]{1,64}$/
// Suggested in the font picker, each shown in its own typeface. Any other font name can be typed.
const FONT_GROUPS: Array<{ label: string; generic: string; fonts: string[] }> = [
  { label: 'Serif',      generic: 'serif',      fonts: ['Times New Roman', 'Cambria', 'Georgia', 'Garamond', 'Book Antiqua', 'Palatino Linotype'] },
  { label: 'Sans-serif', generic: 'sans-serif', fonts: ['Arial', 'Calibri', 'Aptos', 'Aptos Display', 'Helvetica', 'Segoe UI', 'Verdana', 'Tahoma'] },
]

/**
 * The font fields' picker: a text box that opens a list of suggested fonts, each shown in its own typeface, narrowed
 * as you type. Pick one with the mouse or the arrow keys and Enter; a name not in the list can be used as typed. The
 * first entry empties the field (the usual font / the body font).
 */
function FontPicker({ value, onChange, emptyLabel, placeholder, field }: {
  value: string
  onChange: (font: string) => void
  emptyLabel: string
  placeholder: string
  field: string
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [upward, setUpward] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listId = `font-options-${field}`

  // Closes when the click lands anywhere outside the picker.
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const q = query.trim().toLowerCase()
  const groups = FONT_GROUPS
    .map(g => ({ ...g, fonts: g.fonts.filter(f => !q || f.toLowerCase().includes(q)) }))
    .filter(g => g.fonts.length > 0)
  const typed = query.trim()
  const known = FONT_GROUPS.some(g => g.fonts.some(f => f.toLowerCase() === typed.toLowerCase()))
  // Every choice in order, for the arrow keys: the empty choice, the typed name (when new), then the fonts.
  const choices: string[] = ['', ...(typed && !known ? [typed] : []), ...groups.flatMap(g => g.fonts)]

  const openList = () => {
    // Opens upwards when there's no room below (the field sits near the bottom of the panel).
    const rect = boxRef.current?.getBoundingClientRect()
    setUpward(!!rect && window.innerHeight - rect.bottom < 300 && rect.top > 300)
    setQuery('')
    setActive(Math.max(0, choices.indexOf(value)))
    setOpen(true)
  }
  const choose = (font: string) => { onChange(font); setOpen(false); setQuery('') }

  useEffect(() => {
    if (open) listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [open, active])

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { openList(); return }
      setActive(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length)
    } else if (e.key === 'Enter' && open) {
      e.preventDefault()
      choose(choices[active] ?? '')
    } else if (e.key === 'Escape' && open) {
      e.preventDefault()
      setOpen(false); setQuery('')
    }
  }

  const option = (font: string, index: number, label: React.ReactNode, style?: React.CSSProperties) => (
    <li
      key={`${index}-${font}`}
      role="option"
      aria-selected={value === font}
      data-index={index}
      data-font-option={font || 'none'}
      // Picks on click, not on mouse-down: picking closes the list, and a list removed during mouse-down made
      // the side panel think the click landed outside it, so the panel closed. preventDefault on mouse-down
      // keeps focus in the field; on click it stops the wrapping <label> from re-opening the list.
      onMouseDown={e => e.preventDefault()}
      onClick={e => { e.preventDefault(); choose(font) }}
      onMouseEnter={() => setActive(index)}
      className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-1.5 text-[14px] ${index === active ? 'bg-blue-50 text-blue-900' : 'text-slate-800'}`}
      style={style}
    >
      <span className="truncate">{label}</span>
      {value === font && <span aria-hidden="true" className="flex-none text-[12px] text-blue-600">✓</span>}
    </li>
  )

  let index = 0
  return (
    <div ref={boxRef} className="relative">
      <div className="relative">
        <input
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          value={open ? query : value}
          placeholder={open ? (value || placeholder) : placeholder}
          onFocus={() => { if (!open) openList() }}
          onClick={() => { if (!open) openList() }}
          onChange={e => { setQuery(e.currentTarget.value); setActive(e.currentTarget.value.trim() ? 1 : 0); if (!open) setOpen(true) }}
          onKeyDown={onKeyDown}
          // Tabbing away closes the list without changing the font (a click outside does the same).
          onBlur={e => { if (!boxRef.current?.contains(e.relatedTarget as Node | null)) { setOpen(false); setQuery('') } }}
          className="w-full rounded-md border border-slate-300 py-1.5 pl-3 pr-8 text-[13px] focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-100"
          style={!open && value ? { fontFamily: `"${value}"` } : undefined}
          data-field={field}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label={open ? 'Close the font list' : 'Open the font list'}
          onMouseDown={e => { e.preventDefault(); if (open) setOpen(false); else openList() }}
          className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-slate-500 hover:text-slate-800"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" className={open ? 'rotate-180' : ''}>
            <path d="M2.5 4.5 6 8l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      {open && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          className={`absolute left-0 right-0 z-30 max-h-72 overflow-y-auto rounded-md border border-slate-200 bg-white py-1 shadow-lg ${upward ? 'bottom-full mb-1' : 'top-full mt-1'}`}
          data-font-list={field}
        >
          {option('', index++, <span className="italic text-slate-500">{emptyLabel}</span>)}
          {typed && !known && option(typed, index++, <>Use “<span style={{ fontFamily: `"${typed}"` }}>{typed}</span>”</>)}
          {groups.map(g => (
            <li key={g.label} role="presentation">
              <p className="px-3 pb-0.5 pt-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">{g.label}</p>
              <ul role="group" aria-label={g.label}>
                {g.fonts.map(f => option(f, index++, f, { fontFamily: `"${f}", ${g.generic}` }))}
              </ul>
            </li>
          ))}
          {groups.length === 0 && !typed && <li className="px-3 py-2 text-[12px] text-slate-500">No matching fonts</li>}
        </ul>
      )}
    </div>
  )
}

function fontsOf(spec: Record<string, unknown> | null | undefined): { body: string; heading: string } {
  const fonts = (spec as { format?: { fonts?: { body?: unknown; heading?: unknown } } } | null | undefined)?.format?.fonts
  return {
    body:    typeof fonts?.body    === 'string' ? fonts.body.trim()    : '',
    heading: typeof fonts?.heading === 'string' ? fonts.heading.trim() : '',
  }
}

// ---- waiting for an uploaded file to be read ---------------------------------------------------------------------

interface StartedParse { templateId: string; jobId: string; fileName: string }

const PARSE_POLL_MS = 3_000
const PARSE_GIVE_UP_MS = 15 * 60_000

/** The parser's reason (distill-template.ts) in words. */
function parseFailureText(reason: string | undefined): string {
  switch (reason) {
    case 'not_a_docx':         return 'it is not a Word file that can be opened.'
    case 'no_headings':        return 'no headings were found in it. Use Word heading styles (Heading 1, Heading 2…) for the sections.'
    case 'docx_parse_failed':  return 'the Word file could not be read.'
    case 'not_pdf':            return 'it is not a PDF or Word file.'
    case 'blob_read_failed':   return 'the uploaded file could not be opened. Try uploading it again.'
    case 'ai_not_configured':  return 'reading a PDF needs an AI engine, and none is set up.'
    case 'ai_call_failed':     return 'the AI engine could not read the PDF. Try again, or upload a Word file.'
    case 'template_not_found': return 'the template no longer exists.'
    default:                   return 'something went wrong while reading it. Try uploading it again.'
  }
}

// ---- fonts the template names, offered under the font fields --------------------------------------------------------
//
// Only the Word file's own styles ever fill the fields (the parser does that, when both are empty). Everything here is
// a suggestion the admin accepts or not: the fonts the last uploaded file used, fonts stored in the template's
// settings, the importer's "Body text:" / "Heading:" rule lines, and real font names mentioned anywhere in the
// section rules, instructions, guidance or description, each shown with where it was found.

type FontOrigin = 'word' | 'pdf' | 'settings' | 'rules' | 'mention'

interface FontCandidate {
  font:   string
  origin: FontOrigin
  /** For a mention: where it is ("section 5.1's rules") and a short quote around it. */
  where?: string
  quote?: string
  count:  number
}

/** Most trusted first: a mention never outranks the file or the template's settings. */
const ORIGIN_RANK: Record<FontOrigin, number> = { word: 0, pdf: 1, settings: 2, rules: 3, mention: 4 }

const FONT_IN_RULE = String.raw`([A-Za-z][A-Za-z0-9 ._-]*?)\s+\d+(?:\.\d+)?\s*pt\b`

// The font names recognised in free text, longest first so "Aptos Display" wins over "Aptos".
const KNOWN_FONT_NAMES = [...new Set([
  ...FONT_GROUPS.flatMap(g => g.fonts),
  'Arial Narrow', 'Calibri Light', 'Courier New', 'Century Gothic', 'Trebuchet MS', 'Franklin Gothic', 'Gill Sans',
  'Lucida Sans', 'Open Sans', 'Roboto', 'Lato', 'Source Sans Pro', 'Liberation Sans', 'Liberation Serif', 'Noto Sans', 'Noto Serif',
])].sort((a, b) => b.length - a.length)
const KNOWN_FONT_RE = new RegExp(`\\b(${KNOWN_FONT_NAMES.map(f => f.replace(/ /g, '\\s+')).join('|')})\\b`, 'gi')
// Also a place name: only counted when the sentence is plainly about type.
const AMBIGUOUS_FONTS = new Set(['georgia', 'cambria'])
const TYPE_WORDS = /\b(font|fonts|typeface|pt|point|bold|italic|style)\b/i
// "Do not use Aptos", "avoid Arial", "instead of Calibri": not a font to use.
const NEGATIVE_BEFORE = /\b(not|never|avoid|instead of|rather than|except|no longer)\b[^.;:]{0,30}$/i
const HEADING_WORDS = /\b(heading|headings|title|titles)\b/i

const canonicalFont = (name: string) =>
  KNOWN_FONT_NAMES.find(f => f.toLowerCase() === name.replace(/\s+/g, ' ').toLowerCase()) ?? name

function fontCandidates(
  spec: Record<string, unknown> | null | undefined,
  sections: DocumentTemplateSection[] | null | undefined,
  description: string | null | undefined,
): Record<'body' | 'heading', FontCandidate[]> {
  const out: Record<'body' | 'heading', FontCandidate[]> = { body: [], heading: [] }
  const name = (v: unknown) => (typeof v === 'string' && FONT_NAME.test(v.trim()) ? v.trim() : undefined)
  const add = (which: 'body' | 'heading', font: string | undefined, c: Omit<FontCandidate, 'font' | 'count'>) => {
    if (!font) return
    const list = out[which]
    const same = list.find(x => x.font.toLowerCase() === font.toLowerCase())
    if (!same) { list.push({ font, count: 1, ...c }); return }
    same.count += 1
    if (ORIGIN_RANK[c.origin] < ORIGIN_RANK[same.origin]) Object.assign(same, c)
  }

  // 1. What the last uploaded file used (recorded by the parser).
  const at = (o: unknown, ...path: string[]): unknown =>
    path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o)
  const format = at(spec, 'format')
  const source = at(format, 'detectedFonts', 'source')
  if (source === 'word' || source === 'pdf') {
    add('body', name(at(format, 'detectedFonts', 'body')), { origin: source })
    add('heading', name(at(format, 'detectedFonts', 'heading')), { origin: source })
  }

  // 2. Fonts stored in the template's settings (older templates keep them under other keys).
  add('body', name(at(format, 'bodyFont', 'family')) ?? name(at(format, 'styles', 'normal', 'font')), { origin: 'settings' })
  add('heading', name(at(format, 'headingFont', 'family')) ?? name(at(format, 'styles', 'heading1', 'font')) ?? name(at(format, 'styles', 'title', 'font')), { origin: 'settings' })

  // 3. The lines the Word importer writes into the rules.
  const list = sections ?? []
  const rules = list.map(s => (typeof s.formatRules === 'string' ? s.formatRules : '')).join('\n')
  const ruleBody = name(new RegExp(`^Body text:\\s*${FONT_IN_RULE}`, 'm').exec(rules)?.[1])
  const ruleHeading = name(
    new RegExp(`^Heading: ".*?" in Heading 1 \\(${FONT_IN_RULE}`, 'm').exec(rules)?.[1]
    ?? new RegExp(`^Heading: ".*?" in [^(\\n]*\\(${FONT_IN_RULE}`, 'm').exec(rules)?.[1],
  )
  add('body', ruleBody, { origin: 'rules' })
  if (ruleHeading && ruleHeading !== ruleBody) add('heading', ruleHeading, { origin: 'rules' })

  // 4. Real font names mentioned anywhere else in the template.
  const texts: Array<{ where: string; text: string }> = []
  for (const s of list) {
    const label = `section ${(s.number || s.title || '').toString().trim()}`.trim()
    const pick = (v: unknown) => (typeof v === 'string' ? v : '')
    // The importer's own lines are counted above, not again here.
    const ownRules = pick(s.formatRules).split('\n').filter(l => !/^(Body text:|Heading:|Title page:)/.test(l.trim())).join('\n')
    texts.push({ where: `${label}'s rules`, text: ownRules })
    texts.push({ where: `${label}'s instructions`, text: pick(s.instructions) })
    texts.push({ where: `${label}'s guidance`, text: pick(s.guidance) })
  }
  texts.push({ where: 'the description', text: description ?? '' })
  for (const { where, text } of texts) {
    if (!text) continue
    for (const m of text.matchAll(KNOWN_FONT_RE)) {
      const at = m.index ?? 0
      const start = Math.max(text.lastIndexOf('.', at), text.lastIndexOf('\n', at)) + 1
      const endDot = text.slice(at).search(/[.\n]/)
      const sentence = text.slice(start, endDot < 0 ? text.length : at + endDot).trim()
      if (NEGATIVE_BEFORE.test(text.slice(start, at))) continue
      if (AMBIGUOUS_FONTS.has(m[1]!.toLowerCase()) && !TYPE_WORDS.test(sentence)) continue
      const quote = sentence.length > 90 ? `${sentence.slice(0, 87)}…` : sentence
      // Body or headings: decided by the part of the sentence the font is in ("Times New Roman for headings and Arial
      // for text" names one of each).
      const local = text.slice(start, endDot < 0 ? text.length : at + endDot)
      const rel = at - start
      const cuts = [...local.matchAll(/[,;]|\band\b|\bbut\b/gi)].map(c => c.index ?? 0)
      const from = Math.max(0, ...cuts.filter(c => c < rel))
      const to = Math.min(local.length, ...cuts.filter(c => c > rel))
      add(HEADING_WORDS.test(local.slice(from, to)) ? 'heading' : 'body', canonicalFont(m[1]!), { origin: 'mention', where, quote })
    }
  }

  for (const k of ['body', 'heading'] as const) out[k].sort((a, b) => ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin] || b.count - a.count)
  return out
}

const FONT_FROM: Record<FontOrigin, { body: string; heading: string }> = {
  word:     { body: "From the Word file's Normal style.", heading: "From the Word file's Heading 1 style." },
  pdf:      { body: 'Matches the uploaded PDF.',           heading: 'Matches the uploaded PDF.' },
  settings: { body: "Matches the template's settings.",    heading: "Matches the template's settings." },
  rules:    { body: "Matches the template's Word styles.", heading: "Matches the template's Word styles." },
  mention:  { body: 'Mentioned in the template.',          heading: 'Mentioned in the template.' },
}

function candidateText(c: FontCandidate, which: 'body' | 'heading'): string {
  const what = which === 'heading' ? ' for headings' : ''
  switch (c.origin) {
    case 'word':     return `The uploaded Word file uses ${c.font}${what}.`
    case 'pdf':      return `The uploaded PDF seems to use ${c.font}${what}. Read from the PDF, so check it.`
    case 'settings': return `This template's settings name ${c.font}${which === 'heading' ? ' for headings' : ' for body text'}.`
    case 'rules':    return `This template's Word styles use ${c.font}${what}.`
    case 'mention':  return `${c.font} is mentioned in ${c.where}${c.count > 1 ? ` (and ${c.count - 1} more place${c.count > 2 ? 's' : ''})` : ''}`
  }
}

const readDismissed = (key: string): string[] => {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const v: unknown = JSON.parse(raw)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [raw]
  } catch { return [] }
}

/**
 * Under a font field: where the chosen font came from when the template names it, otherwise the fonts it names,
 * most trusted first, each with a one-click "Use it" (the admin still saves). "Not now" hides the ones shown, in this
 * browser.
 */
function FontHint({ templateId, which, current, candidates, onUse }: {
  templateId: string
  which: 'body' | 'heading'
  current: string
  candidates: FontCandidate[]
  onUse: (font: string) => void
}) {
  const key = `clinwrite.template-font-hint.${templateId}.${which}`
  const [dismissed, setDismissed] = useState<string[]>(() => readDismissed(key))
  if (candidates.length === 0) return null
  const chosen = candidates.find(c => c.font.toLowerCase() === current.toLowerCase())
  if (chosen) {
    return (
      <p className="mt-1 text-[11px] text-slate-500" data-font-from={chosen.origin}>
        {chosen.origin === 'mention' ? `Mentioned in ${chosen.where}.` : FONT_FROM[chosen.origin][which]}
      </p>
    )
  }
  const shown = candidates.filter(c => !dismissed.includes(c.font)).slice(0, 4)
  if (shown.length === 0) return null
  const [first, ...more] = shown as [FontCandidate, ...FontCandidate[]]
  const dismiss = () => {
    const next = [...new Set([...dismissed, ...shown.map(c => c.font)])]
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* private mode */ }
    setDismissed(next)
  }
  const useBtn = (c: FontCandidate) => (
    <button type="button" onClick={() => onUse(c.font)} className="rounded border border-amber-300 bg-white px-2 py-0.5 font-semibold hover:bg-amber-100"
      style={{ fontFamily: `"${c.font}", sans-serif` }} data-action={`use-font-${which}`} data-font={c.font}>
      {c === first ? 'Use it' : c.font}
    </button>
  )
  return (
    <div className="mt-1.5 flex flex-col gap-1 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-[11px] text-amber-900" data-font-suggestion={which}>
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
        <span className="min-w-0 flex-1">
          {candidateText(first, which)}
          {first.origin === 'mention' && first.quote && <span className="block italic text-amber-800/80">“{first.quote}”</span>}
        </span>
        <span className="flex flex-none gap-1.5">
          {useBtn(first)}
          <button type="button" onClick={dismiss} className="rounded px-1.5 py-0.5 text-amber-800 hover:bg-amber-100" data-action={`dismiss-font-${which}`}>Not now</button>
        </span>
      </div>
      {more.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-amber-800/80">Also named:</span>
          {more.map(c => <span key={c.font} title={c.origin === 'mention' ? `${candidateText(c, which)}${c.quote ? `: “${c.quote}”` : ''}` : candidateText(c, which)}>{useBtn(c)}</span>)}
        </div>
      )}
    </div>
  )
}

/** The spec with its fonts set (an empty name removes that font), everything else unchanged. */
function withFonts(spec: Record<string, unknown> | null | undefined, body: string, heading: string): Record<string, unknown> {
  const base = spec ?? {}
  const format = (base.format && typeof base.format === 'object' ? base.format : {}) as Record<string, unknown>
  const restFormat = { ...format }
  delete restFormat.fonts
  const fonts = { ...(body ? { body } : {}), ...(heading ? { heading } : {}) }
  return { ...base, format: { ...restFormat, ...(Object.keys(fonts).length > 0 ? { fonts } : {}) } }
}

// The × next to a chosen file: removes it so another can be picked (or none). The browser's own file box keeps showing the
// old name unless its value is reset too, so callers clear both.
// A template can be uploaded as a PDF (read by the AI engine) or a Word file (read directly, no AI needed).
const TEMPLATE_FILE_ACCEPT = 'application/pdf,.pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.docx'
const isWordFile = (f: File | null): boolean => !!f && /\.docx$/i.test(f.name)

function ClearFileButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button" onClick={onClick}
      aria-label="Remove the selected file" title="Remove file"
      className="flex h-7 w-7 flex-none items-center justify-center rounded-md border border-slate-300 bg-white text-[16px] leading-none text-slate-600 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
      data-action="clear-pdf"
    >×</button>
  )
}

// helpBelow puts the hint under the input instead of above it. Side-by-side fields use it: hints of different lengths
// wrap onto different numbers of lines, and when they sit above, the inputs end up at different heights.
function Field({ label, help, helpBelow = false, children }: { label: string; help?: string; helpBelow?: boolean; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-[12px] font-semibold text-slate-800">{label}</span>
      {help && !helpBelow && <span className="text-[11px] text-slate-500">{help}</span>}
      {children}
      {help && helpBelow && <span className="text-[11px] text-slate-500">{help}</span>}
    </label>
  )
}

// ---- new --------------------------------------------------------------

// The ten doc types the clinical-writing wizard offers. Keep in sync with
// apps/api/src/modules/clinical-writing/document-templates/catalogue.ts —
// the API's auto-derive map, which fills label / description / framework
// from the type on create. Duplicated here only so the dropdown has human
// labels; the server is the source of truth for the metadata it writes.
const TEMPLATE_DOC_TYPES: { value: string; label: string }[] = [
  { value: 'csr-full',             label: 'CSR (Full)' },
  { value: 'csr-synopsis',         label: 'CSR Synopsis' },
  { value: 'protocol',             label: 'Protocol' },
  { value: 'protocol-amendment',   label: 'Protocol Amendment' },
  { value: 'ib',                   label: 'Investigator Brochure' },
  { value: 'icf',                  label: 'Informed Consent Form' },
  { value: 'safety-narrative',     label: 'Safety Narrative' },
  { value: 'dsur',                 label: 'DSUR' },
  { value: 'end-of-study-summary', label: 'End-of-Study Summary' },
  { value: 'patient-narrative',    label: 'Patient Narrative' },
]

/**
 * Once a template has sections (after parsing), how it fits its document type's AI build plan: sections the plan
 * expects but the template lacks (title page, abbreviations …), sections the plan doesn't place, renamed sections.
 * Warnings only; nothing is blocked.
 */
function PlanCheckWarnings({ templateId, sectionCount }: { templateId: string; sectionCount: number }) {
  const check = useQuery({
    queryKey: ['template-plan-check', templateId, sectionCount],
    queryFn:  () => platformApi.getTemplatePlanCheck(templateId),
    enabled:  sectionCount > 0,
    retry:    false,
  })
  if (!check.data?.plan || check.data.warnings.length === 0) return null
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-[12px] text-amber-900" data-template-plan-warnings>
      <p className="font-semibold">Compared with the AI build plan “{check.data.plan.label}” (policy v{check.data.plan.policyVersion}):</p>
      <ul className="mt-1 list-disc pl-5">
        {check.data.warnings.map(w => <li key={w}>{w}</li>)}
      </ul>
    </div>
  )
}

function NewTemplateForm({
  aiReady, existingTypes, onCreated,
}: {
  aiReady:        boolean
  existingTypes:  string[]
  onCreated:      (templateId: string, parse?: StartedParse) => void
}) {
  // Two modes: parse a PDF to populate sections automatically, or create
  // a bare template with no sections. Only the doc type is asked for —
  // the server fills label / description / framework from the catalogue.
  const [mode,    setMode]    = useState<'parse' | 'bare'>('parse')
  const [docType, setDocType] = useState('')
  const [pdfFile, setPdfFile] = useState<File | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const clearFile = () => { setPdfFile(null); if (fileInputRef.current) fileInputRef.current.value = '' }
  const [error,   setError]   = useState<string | null>(null)

  const existing = useMemo(() => new Set(existingTypes), [existingTypes])
  const availableTypes = useMemo(
    () => TEMPLATE_DOC_TYPES.filter(t => !existing.has(t.value)),
    [existing],
  )
  // If the user picks a type and then that type is created (templates list refreshes),
  // the selection would become stale. Clear it when the chosen type leaves the available list.
  useEffect(() => {
    if (docType && !availableTypes.some(t => t.value === docType)) setDocType('')
  }, [availableTypes, docType])

  const metaReady = docType.length > 0

  const create = useMutation({
    mutationFn: () => platformApi.createDocumentTemplate({
      type:     docType,
      sections: [],
    }),
    onSuccess: (row) => { setError(null); onCreated(row.id) },
    onError:   (err: unknown) => setError(errMessage(err, 'Create failed')),
  })

  const parse = useMutation({
    mutationFn: () => {
      if (!pdfFile) throw new Error('Pick a PDF or Word file first')
      return platformApi.parseTemplateFile(pdfFile, { type: docType })
    },
    onSuccess: (res) => { setError(null); onCreated(res.templateId, { templateId: res.templateId, jobId: res.jobId, fileName: res.fileName }) },
    onError:   (err: unknown) => setError(errMessage(err, 'Parse failed')),
  })

  return (
    <div data-new-template>
      <p className="text-[12px] text-slate-500">
        Pick the document type — the label, description, framework and required source categories come
        from the standard catalogue. Start by uploading a PDF or Word template (sections auto-extracted) or with
        an empty template whose sections you edit by hand.
      </p>

      <div className="mt-3 flex gap-2">
        {(['parse', 'bare'] as const).map(m => (
          <button
            key={m}
            type="button"
            onClick={() => { setMode(m); if (m !== 'parse') clearFile() }}
            className={`rounded-md border px-3 py-1.5 text-[12px] font-semibold ${
              mode === m ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'
            }`}
            data-mode={m}
          >
            {m === 'parse' ? 'Upload + parse PDF / Word' : 'Empty template'}
          </button>
        ))}
      </div>

      {error && <p className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</p>}

      <div className="mt-3">
        {availableTypes.length === 0 ? (
          <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-600" data-state="all-used">
            Every document type in the catalogue already has a template. Retire one to free its type.
          </p>
        ) : (
          <label className="flex flex-col gap-1">
            <span className="text-[12px] font-semibold text-slate-800">Document type</span>
            <select
              value={docType}
              onChange={e => setDocType(e.currentTarget.value)}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-[13px]"
              data-field="new-type"
            >
              <option value="">Select a document type…</option>
              {availableTypes.map(t => (
                <option key={t.value} value={t.value}>{t.label}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      {mode === 'parse' && (
        <div className="mt-3 flex flex-col gap-2 rounded-md border border-slate-200 bg-slate-50 p-3">
          <div className="flex items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept={TEMPLATE_FILE_ACCEPT}
              onChange={e => setPdfFile(e.currentTarget.files?.[0] ?? null)}
              className="min-w-0 flex-1 text-[12px]"
              data-field="new-pdf"
            />
            {pdfFile && !parse.isPending && <ClearFileButton onClick={clearFile} />}
          </div>
          {pdfFile && <p className="text-[11px] text-slate-600">Selected <span className="font-mono">{pdfFile.name}</span> · {(pdfFile.size / (1024 * 1024)).toFixed(2)} MB</p>}
        </div>
      )}

      <div className="mt-3 flex justify-end">
        {mode === 'parse' ? (
          <button
            type="button"
            onClick={() => parse.mutate()}
            disabled={parse.isPending || !metaReady || !pdfFile || (!aiReady && !isWordFile(pdfFile))}
            title={!aiReady && !isWordFile(pdfFile) ? 'AI is not set up — reading a PDF needs an AI engine. A Word file does not.' : undefined}
            className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            data-action="create-parse"
          >
            {parse.isPending ? 'Creating + parsing…' : 'Create + parse'}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => create.mutate()}
            disabled={create.isPending || !metaReady || !aiReady}
            title={!aiReady ? 'AI is not set up — configure an AI engine first.' : undefined}
            className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            data-action="create-bare"
          >
            {create.isPending ? 'Creating…' : 'Create empty template'}
          </button>
        )}
      </div>
    </div>
  )
}

// Module labels used by the module sub-tabs + the unified-template
// read-only preview panel.
const MODULE_LABELS: Readonly<Record<ModuleKey, string>> = {
  A: 'Clinical Writing',
  B: 'Scientific Writing',
  C: 'Medical Writing',
  D: 'Regulatory Writing',
  E: 'Ideation & Publishing',
}
