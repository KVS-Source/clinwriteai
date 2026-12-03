// Publication Policies — associations dashboard for Module B.
//
// Mirror of DocumentTypePolicies scoped to publication doctypes
// (manuscript_full_research, manuscript_review_systematic,
// manuscript_review_narrative, manuscript_case_report, abstract,
// poster, letter, pls). One row per docType with chips for each
// associated asset — AI prompt, BP digest, template, checklist,
// guideline (CONSORT/STROBE/PRISMA/MOOSE/ICMJE). Click a row to
// open a slide panel with details + per-asset management.
//
// Editor surfaces for AI prompts / BP digests / templates land in
// follow-up tabs under Master Library in Phase M-B.1 polish. For now,
// this screen is enough to anchor a doctype policy and see what's wired.

import { MasterLibraryHeading } from '../components/MasterLibraryHeading'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../api/client'
import {
  platformApi,
  type PublicationTypePolicy,
  type PublicationAiPromptRecord,
  type PublicationBestPracticeRecord,
  type PolicyRequirements,
  DEFAULT_POLICY_REQUIREMENTS,
} from '../api/platformApi'
import { useAiReadiness, isAiReady, AiReadinessBanner } from '../ai-readiness'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { PolicyRequirementsToggles } from '../components/PolicyRequirementsToggles'

// Canonical doc-type slugs for the New Policy picker. Flat per the
// subtype decision (2026-11-17). Admins anchor one policy per slug;
// each slug maps to a wizard + template + AI prompt + BP + checklist.
const PUBLICATION_DOC_TYPES: Array<{ value: string; label: string }> = [
  { value: 'manuscript_full_research',       label: 'Manuscript — Full research' },
  { value: 'manuscript_review_systematic',   label: 'Manuscript — Systematic review' },
  { value: 'manuscript_review_narrative',    label: 'Manuscript — Narrative review' },
  { value: 'manuscript_case_report',         label: 'Manuscript — Case report' },
  { value: 'abstract',                       label: 'Congress abstract' },
  { value: 'poster',                         label: 'Congress poster' },
  { value: 'letter',                         label: 'Letter / editorial' },
  { value: 'pls',                            label: 'Plain-language summary' },
]

// Reporting guidelines — the "which checklist does the manuscript need
// to answer to" dimension. Picked once per policy.
const GUIDELINE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'CONSORT',   label: 'CONSORT — Randomised trials' },
  { value: 'STROBE',    label: 'STROBE — Observational studies' },
  { value: 'PRISMA',    label: 'PRISMA — Systematic reviews / meta-analyses' },
  { value: 'MOOSE',     label: 'MOOSE — Observational meta-analyses' },
  { value: 'ICMJE',     label: 'ICMJE recommendations (generic)' },
  { value: 'CARE',      label: 'CARE — Case reports' },
  { value: 'SPIRIT',    label: 'SPIRIT — Trial protocols' },
  { value: 'ARRIVE',    label: 'ARRIVE — Animal studies' },
]

function errMessage(err: unknown, fallback = 'Request failed'): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.message) return body.message
    if (body?.error)   return body.error
    return `${err.status}`
  }
  return err instanceof Error ? err.message : fallback
}

type PolicyEnriched = PublicationTypePolicy & {
  aiPrompt:     PublicationAiPromptRecord | null
  bestPractice: PublicationBestPracticeRecord | null
}

export function PublicationPolicies() {
  const qc = useQueryClient()
  const policiesQ = useQuery({
    queryKey: ['publication-type-policies'],
    queryFn:  () => platformApi.listPublicationTypePolicies(),
  })
  const promptsQ = useQuery({
    queryKey: ['publication-ai-prompts-approved'],
    queryFn:  () => platformApi.listPublicationAiPrompts(),
  })
  const bpQ = useQuery({
    queryKey: ['publication-best-practice-records-approved'],
    queryFn:  () => platformApi.listPublicationBestPracticeRecords(),
  })
  const { data: readiness } = useAiReadiness()
  const aiReady = isAiReady(readiness)

  const enriched: PolicyEnriched[] = useMemo(() => {
    const byPrompt = new Map<string, PublicationAiPromptRecord>()
    for (const p of promptsQ.data?.prompts ?? []) byPrompt.set(p.docType, p)
    const byBp = new Map<string, PublicationBestPracticeRecord>()
    for (const b of bpQ.data?.records ?? []) byBp.set(b.docType, b)
    return (policiesQ.data?.policies ?? []).map(p => ({
      ...p,
      aiPrompt:     byPrompt.get(p.docType) ?? null,
      bestPractice: byBp.get(p.docType)     ?? null,
    }))
  }, [policiesQ.data, promptsQ.data, bpQ.data])

  const [selectedDocType, setSelectedDocType] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)
  const [newOpen,    setNewOpen]    = useState(false)
  const [search,     setSearch]     = useState('')

  useEffect(() => {
    if (selectedDocType && !enriched.find(p => p.docType === selectedDocType)) {
      setSelectedDocType(null)
      setDetailOpen(false)
    }
  }, [enriched, selectedDocType])

  const openDetail = (docType: string) => { setSelectedDocType(docType); setDetailOpen(true) }
  const selected = enriched.find(p => p.docType === selectedDocType) ?? null

  const invalidateAll = () => {
    qc.invalidateQueries({ queryKey: ['publication-type-policies'] })
    qc.invalidateQueries({ queryKey: ['publication-ai-prompts-approved'] })
    qc.invalidateQueries({ queryKey: ['publication-best-practice-records-approved'] })
    qc.invalidateQueries({ queryKey: ['publication-ai-prompt-versions'] })
    qc.invalidateQueries({ queryKey: ['publication-bp-versions'] })
    qc.invalidateQueries({ queryKey: ['publication-type-policy-versions'] })
  }

  const loading = policiesQ.isLoading || promptsQ.isLoading || bpQ.isLoading

  return (
    <div className="flex h-full min-h-0 flex-col gap-4 p-5" data-screen="publication-policies">
      <MasterLibraryHeading>
        <h1 className="text-[20px] font-semibold text-slate-900">Publication Policies</h1>
        <p className="mt-0.5 text-[13px] text-slate-500">
          What each publication type is wired up with — SME prompt, best-practice digest, section
          rules, template, checklist, reporting guideline. The scientific-writing drafter and
          section rewrite use these on every AI call. Edits for each asset happen in its own tab.
        </p>
      </MasterLibraryHeading>

      <AiReadinessBanner
        readiness={readiness}
        context="Approving a publication AI prompt / BP digest or creating a new policy is blocked until an AI engine is configured."
      />

      {loading && <p className="text-[13px] text-slate-500">Loading policies…</p>}
      {policiesQ.error && <p className="text-[13px] text-rose-700">{errMessage(policiesQ.error, 'Could not load policies')}</p>}

      {!loading && !policiesQ.error && (
        <AssociationsTable
          policies={enriched}
          search={search}
          onSearch={setSearch}
          onOpen={openDetail}
          onNew={() => setNewOpen(true)}
        />
      )}

      <SlidePanel
        open={detailOpen && !!selected}
        onClose={() => setDetailOpen(false)}
        title={selected ? `Policy — ${docTypeLabel(selected.docType)}` : 'Policy'}
        subtitle={selected
          ? <span className="font-mono text-[11px]">{selected.docType} · v{selected.version}</span>
          : undefined}
        storageKey="clinwrite.pubPolicies.detail.width"
        defaultWidth={720}
        minWidth={520}
        maxWidth={1100}
        expandable
      >
        {selected && (
          <AssociationsPanel
            key={selected.id}
            policy={selected}
            aiReady={aiReady}
            onChanged={invalidateAll}
          />
        )}
      </SlidePanel>

      <SlidePanel
        open={newOpen}
        onClose={() => setNewOpen(false)}
        title="New publication policy"
        subtitle="Anchor a new publication doc type."
        storageKey="clinwrite.pubPolicies.new.width"
        defaultWidth={520}
        minWidth={420}
        maxWidth={800}
      >
        <CreatePolicyForm
          aiReady={aiReady}
          taken={enriched.map(p => p.docType)}
          onCreated={(docType) => { invalidateAll(); setNewOpen(false); openDetail(docType) }}
          onCancel={() => setNewOpen(false)}
        />
      </SlidePanel>
    </div>
  )
}

function docTypeLabel(slug: string): string {
  return PUBLICATION_DOC_TYPES.find(t => t.value === slug)?.label ?? slug
}

// ---- table --------------------------------------------------------------

function AssociationsTable({
  policies, search, onSearch, onOpen, onNew,
}: {
  policies: PolicyEnriched[]
  search:   string
  onSearch: (q: string) => void
  onOpen:   (docType: string) => void
  onNew:    () => void
}) {
  const q = search.trim().toLowerCase()
  const visible = policies
    .filter(p => !q || p.docType.toLowerCase().includes(q) || docTypeLabel(p.docType).toLowerCase().includes(q))
    .sort((a, b) => a.docType.localeCompare(b.docType))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-pub-policies-table>
      <header className="flex flex-wrap items-center gap-3">
        <p className="font-mono text-[11px] font-semibold uppercase tracking-widest text-slate-500">
          {policies.length} polic{policies.length === 1 ? 'y' : 'ies'}
          {q && visible.length !== policies.length && (
            <span className="ml-2 text-slate-400">· {visible.length} match{visible.length === 1 ? '' : 'es'}</span>
          )}
        </p>
        <div className="relative flex-1 min-w-[220px] max-w-md">
          <input
            type="search"
            value={search}
            onChange={e => onSearch(e.currentTarget.value)}
            placeholder="Search by doc type (e.g. manuscript, abstract, PRISMA)…"
            className="w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] placeholder:text-slate-400"
            data-field="search-pub-policies"
          />
        </div>
        <div className="flex-1" />
        <button
          type="button"
          onClick={onNew}
          className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700"
          data-action="new-pub-policy"
        >
          + New policy
        </button>
      </header>

      {policies.length === 0 && (
        <div className="flex flex-col items-center justify-center gap-2 rounded-md border border-dashed border-slate-300 bg-white p-8 text-center" data-empty>
          <p className="text-[13px] font-semibold text-slate-800">No publication policies yet</p>
          <p className="max-w-md text-[12px] text-slate-500">
            Anchor a publication doc type (manuscript, abstract, poster, review, letter, PLS) so
            authors can create publications of that kind. Templates / AI prompts / BP digests /
            checklists wire up afterwards from their own tabs.
          </p>
          <button
            type="button"
            onClick={onNew}
            className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700"
            data-action="empty-new-pub-policy"
          >
            + New policy
          </button>
        </div>
      )}

      {policies.length > 0 && visible.length === 0 && (
        <p className="rounded-md border border-dashed border-slate-300 bg-white p-4 text-center text-[13px] text-slate-500" data-no-matches>
          No policies match "{search}".
        </p>
      )}

      {visible.length > 0 && (
        <div className="overflow-hidden rounded-md border border-slate-200 bg-white" data-table>
          <table className="w-full text-[13px]">
            <thead className="bg-slate-50 text-left font-mono text-[10px] uppercase tracking-widest text-slate-500">
              <tr>
                <th className="px-3 py-2 font-semibold">Doc type</th>
                <th className="px-3 py-2 font-semibold">AI prompt</th>
                <th className="px-3 py-2 font-semibold">Template</th>
                <th className="px-3 py-2 font-semibold">Checklist</th>
                <th className="px-3 py-2 font-semibold">Guideline</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(p => (
                <tr
                  key={p.id}
                  onClick={() => onOpen(p.docType)}
                  tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter') onOpen(p.docType) }}
                  className="cursor-pointer border-t border-slate-100 hover:bg-blue-50/60"
                  data-row={p.docType}
                >
                  <td className="px-3 py-2 align-top">
                    <div className="flex flex-col">
                      <span className="font-semibold text-slate-900">{docTypeLabel(p.docType)}</span>
                      <span className="font-mono text-[10px] text-slate-500">policy v{p.version}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2 align-top"><ChipAiPrompt row={p.aiPrompt} legacy={p.smePrompt} /></td>
                  <td className="px-3 py-2 align-top"><ChipPin value={p.templateId} missingLabel="none" hint={p.templateId ?? 'No template'} /></td>
                  <td className="px-3 py-2 align-top"><ChipPin value={p.checklistTemplateId} missingLabel="none" hint={p.checklistTemplateId ?? 'No checklist'} /></td>
                  <td className="px-3 py-2 align-top"><ChipGuideline value={p.guidelineKey} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ---- chips --------------------------------------------------------------

type ChipState = 'approved' | 'legacy' | 'auto' | 'pinned' | 'missing'

function Chip({ state, label, hint }: { state: ChipState; label: string; hint?: string }) {
  const palette: Record<ChipState, string> = {
    approved: 'bg-emerald-100 text-emerald-800',
    legacy:   'bg-amber-100 text-amber-800',
    auto:     'bg-sky-100 text-sky-800',
    pinned:   'bg-indigo-100 text-indigo-800',
    missing:  'bg-slate-100 text-slate-500 italic',
  }
  return (
    <span
      className={`inline-flex rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${palette[state]}`}
      title={hint}
      data-chip-state={state}
    >
      {label}
    </span>
  )
}

function ChipAiPrompt({ row, legacy }: { row: PublicationAiPromptRecord | null; legacy: string }) {
  if (row) {
    const rules = (row.sectionRules as Record<string, unknown> | null) ?? {}
    const sections = Object.keys(rules).length
    return <Chip state="approved" label={`v${row.version}`} hint={`Approved · ${row.smePrompt.length} chars · ${sections} section rule groups`} />
  }
  if (legacy && legacy.trim().length > 0) {
    return <Chip state="legacy" label="legacy" hint="Falling back to policy.smePrompt — approve a PublicationAiPromptRecord to migrate." />
  }
  return <Chip state="missing" label="none" hint="No SME prompt." />
}

function ChipBp({ row, legacy }: {
  row:    PublicationBestPracticeRecord | null
  legacy: unknown
}) {
  if (row) {
    const count = row.digest?.principles?.length ?? 0
    return <Chip state="approved" label={`v${row.version} · ${count}p`} hint={`Approved BP digest · ${count} principles`} />
  }
  const legacyDigest = legacy as { principles?: unknown[] } | null
  if (legacyDigest?.principles?.length) {
    return <Chip state="legacy" label={`legacy · ${legacyDigest.principles.length}p`} hint="Falling back to policy.bestPracticeDigest — approve a PublicationBestPracticeRecord to migrate." />
  }
  return <Chip state="missing" label="none" hint="No BP digest. Upload a BP PDF in Phase M-B.3+ to distill principles." />
}

function ChipPin({ value, missingLabel, hint }: { value: string | null; missingLabel: string; hint?: string }) {
  if (value) return <Chip state="pinned" label="pinned" hint={hint} />
  return <Chip state="missing" label={missingLabel} hint={hint} />
}

function ChipGuideline({ value }: { value: string | null }) {
  if (!value) return <Chip state="missing" label="none" hint="No reporting guideline selected." />
  return <Chip state="pinned" label={value} hint={GUIDELINE_OPTIONS.find(g => g.value === value)?.label ?? value} />
}

// ---- side panel ---------------------------------------------------------

function AssociationsPanel({
  policy, aiReady, onChanged,
}: {
  policy:    PolicyEnriched
  aiReady:   boolean
  onChanged: () => void
}) {
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionInfo,  setActionInfo]  = useState<string | null>(null)

  const [templateId,          setTemplateId]          = useState(policy.templateId ?? '')
  const [checklistTemplateId, setChecklistTemplateId] = useState(policy.checklistTemplateId ?? '')
  const [guidelineKey,        setGuidelineKey]        = useState(policy.guidelineKey ?? '')

  const dirty = templateId         !== (policy.templateId ?? '')
            || checklistTemplateId !== (policy.checklistTemplateId ?? '')
            || guidelineKey        !== (policy.guidelineKey ?? '')

  const savePins = useMutation({
    mutationFn: () => platformApi.updatePublicationTypePolicy(policy.docType, {
      templateId:          templateId.trim() || null,
      checklistTemplateId: checklistTemplateId.trim() || null,
      guidelineKey:        guidelineKey || null,
    }),
    onSuccess:  () => { setActionInfo('Pins saved.'); setActionError(null); onChanged() },
    onError:    (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const retire = useMutation({
    mutationFn: (reason: string) => platformApi.retirePublicationTypePolicy(policy.docType, reason),
    onSuccess:  () => { setActionInfo('Policy retired.'); setActionError(null); onChanged() },
    onError:    (err: unknown) => { setActionError(errMessage(err, 'Retire failed')); setActionInfo(null) },
  })

  const saveRequirements = useMutation({
    mutationFn: (next: PolicyRequirements) =>
      platformApi.updatePublicationTypePolicy(policy.docType, { requirements: next }),
    onSuccess: () => { setActionInfo('Requirements saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  // Migration 122 parity — these mirror DocumentTypePolicies' single-field
  // save mutations so each toggle saves independently.
  const saveReferenceStyle = useMutation({
    mutationFn: (referenceStyle: 'numbered' | 'author_year') =>
      platformApi.updatePublicationTypePolicy(policy.docType, { referenceStyle }),
    onSuccess: () => { setActionInfo('Reference style saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const saveCostEstimate = useMutation({
    mutationFn: (costEstimateEnabled: boolean) =>
      platformApi.updatePublicationTypePolicy(policy.docType, { costEstimateEnabled }),
    onSuccess: () => { setActionInfo('Cost estimate setting saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const saveCostLimit = useMutation({
    mutationFn: (costLimitEnabled: boolean) =>
      platformApi.updatePublicationTypePolicy(policy.docType, { costLimitEnabled }),
    onSuccess: () => { setActionInfo('Cost limit setting saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const saveGuidelinePins = useMutation({
    mutationFn: (keys: string[]) =>
      platformApi.updatePublicationTypePolicy(policy.docType, { guidelineKeys: keys }),
    onSuccess: () => { setActionInfo('Reporting guideline pins saved.'); setActionError(null); onChanged() },
    onError:   (err: unknown) => { setActionError(errMessage(err, 'Save failed')); setActionInfo(null) },
  })

  const onRetire = () => {
    const reason = window.prompt('Reason for retiring this policy (goes on the audit trail):', '')
    if (!reason || !reason.trim()) return
    retire.mutate(reason.trim())
  }

  return (
    <div className="flex flex-col gap-4 p-4" data-pub-panel={policy.docType}>
      {actionError && <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{actionError}</p>}
      {actionInfo  && <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800">{actionInfo}</p>}

      <AiPromptSection docType={policy.docType} approved={policy.aiPrompt} legacySme={policy.smePrompt} aiReady={aiReady} onChanged={onChanged} />

      {/* BP removed per product decision — BP is author guidance, not AI steering. */}

      <section className="rounded-md border border-slate-200 bg-slate-50 p-3" data-pins>
        <p className="mb-2 text-[12px] font-semibold text-slate-800">Policy pins</p>
        <p className="mb-3 text-[11px] text-slate-500">
          Template + Checklist IDs point to records authored in their own tabs (Templates,
          Checklists). Guideline is the reporting standard this manuscript type answers to.
        </p>
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Template id</span>
            <input
              type="text"
              value={templateId}
              onChange={e => setTemplateId(e.currentTarget.value)}
              placeholder="publication_templates.id or blank for none"
              className="h-9 rounded-md border border-slate-300 bg-white px-3 text-[13px]"
              data-field="template-id"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Checklist template id</span>
            <input
              type="text"
              value={checklistTemplateId}
              onChange={e => setChecklistTemplateId(e.currentTarget.value)}
              placeholder="publication_checklist_templates.id or blank for none"
              className="h-9 rounded-md border border-slate-300 bg-white px-3 text-[13px]"
              data-field="checklist-template-id"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Reporting guideline</span>
            <select
              value={guidelineKey}
              onChange={e => setGuidelineKey(e.currentTarget.value)}
              className="h-9 rounded-md border border-slate-300 bg-white px-3 text-[13px]"
              data-field="guideline-key"
            >
              <option value="">— none —</option>
              {GUIDELINE_OPTIONS.map(g => (
                <option key={g.value} value={g.value}>{g.label}</option>
              ))}
            </select>
          </label>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => savePins.mutate()}
              disabled={!dirty || savePins.isPending}
              className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              data-action="save-pins"
            >
              {savePins.isPending ? 'Saving…' : 'Save pins'}
            </button>
          </div>
        </div>
      </section>

      <PolicyRequirementsToggles
        value={policy.requirements ?? DEFAULT_POLICY_REQUIREMENTS}
        disabled={saveRequirements.isPending}
        onChange={next => saveRequirements.mutate(next)}
      />

      <GuidelinePinsPicker
        policy={policy}
        onSave={keys => saveGuidelinePins.mutate(keys)}
        saving={saveGuidelinePins.isPending}
      />

      <section className="rounded-md border border-slate-200 bg-white p-3" data-section="reference-style">
        <h3 className="text-[13px] font-semibold text-slate-900">Reference style</h3>
        <p className="mt-1 text-[12px] text-slate-500">
          How the AI drafter&rsquo;s references are cited when the References section is built. Only references found in the evidence sources are listed.
        </p>
        <div className="mt-2 flex gap-4 text-[12px] text-slate-800" role="radiogroup" aria-label="Reference style">
          {([['numbered', 'Numbered: [1], listed in order of first use'], ['author_year', 'Author-year: (Smith 2021), listed alphabetically']] as const).map(([value, label]) => (
            <label key={value} className="flex items-center gap-1.5">
              <input
                type="radio"
                name={`pub-reference-style-${policy.docType}`}
                checked={(policy.referenceStyle ?? 'numbered') === value}
                disabled={saveReferenceStyle.isPending}
                onChange={() => saveReferenceStyle.mutate(value)}
                data-reference-style={value}
              />
              {label}
            </label>
          ))}
        </div>
      </section>

      <section className="rounded-md border border-slate-200 bg-white p-3" data-section="cost-estimate">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={policy.costEstimateEnabled ?? false}
            disabled={saveCostEstimate.isPending}
            onChange={e => saveCostEstimate.mutate(e.currentTarget.checked)}
            data-field="cost-estimate-enabled"
          />
          <span>
            <span className="block text-[13px] font-semibold text-slate-900">Show the estimated AI cost in the New Publication wizard</span>
            <span className="block text-[12px] text-slate-500">
              When authors create a publication of this type, surface the estimated drafting cost on the review step. Off by default.
            </span>
          </span>
        </label>
      </section>

      <section className="rounded-md border border-slate-200 bg-white p-3" data-section="cost-limit">
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={policy.costLimitEnabled ?? false}
            disabled={saveCostLimit.isPending}
            onChange={e => saveCostLimit.mutate(e.currentTarget.checked)}
            data-field="cost-limit-enabled"
          />
          <span>
            <span className="block text-[13px] font-semibold text-slate-900">Allow an AI cost limit at New Publication</span>
            <span className="block text-[12px] text-slate-500">
              When creating a publication, the project manager may set a hard cost limit. A draft that reaches the limit pauses
              and the project managers are notified; a PM raises the limit in AI Debug and continues the draft. Off by default.
            </span>
          </span>
        </label>
      </section>

      <PubBuildPlanCard plan={policy.buildPlan ?? null} source={policy.buildPlanSource ?? null} />

      <PubExtractSectionRulesCard docType={policy.docType} smePrompt={policy.smePrompt} aiReady={aiReady} />

      <PubPolicyVersionsPanel docType={policy.docType} currentVersion={policy.version} />

      <footer className="mt-2 flex items-center justify-between border-t border-slate-200 pt-3">
        <p className="font-mono text-[10px] text-slate-400">
          Policy created {new Date(policy.createdAt).toLocaleDateString()} · last updated {new Date(policy.updatedAt).toLocaleDateString()} by {policy.updatedBy}
        </p>
        <button
          type="button"
          onClick={onRetire}
          disabled={retire.isPending}
          className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
          data-action="retire-pub-policy"
        >
          {retire.isPending ? 'Retiring…' : 'Retire policy'}
        </button>
      </footer>

      {!aiReady && (
        <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-[11px] text-amber-900">
          AI isn't configured — approving a draft / running the distiller will 503 until an engine
          is set up in /admin.
        </p>
      )}
    </div>
  )
}

// ---- new-policy form ----------------------------------------------------

function CreatePolicyForm({
  aiReady, taken, onCreated, onCancel,
}: {
  aiReady:   boolean
  taken:     string[]
  onCreated: (docType: string) => void
  onCancel?: () => void
}) {
  const [docType, setDocType]         = useState('')
  const [smePrompt, setSmePrompt]     = useState('')
  const [guidelineKey, setGuidelineKey] = useState('')
  const [error, setError]             = useState<string | null>(null)
  const duplicate = taken.includes(docType)

  const create = useMutation({
    mutationFn: () => platformApi.createPublicationTypePolicy({
      docType,
      smePrompt: smePrompt.trim() || `SME prompt for ${docTypeLabel(docType)} — configure in AI Prompts.`,
      guidelineKey: guidelineKey || null,
    }),
    onSuccess: (row) => { setError(null); onCreated(row.docType) },
    onError:   (err: unknown) => setError(errMessage(err, 'Create failed')),
  })

  const availableTypes = PUBLICATION_DOC_TYPES.filter(t => !taken.includes(t.value))

  return (
    <div className="flex h-full flex-col gap-3 p-4" data-new-pub-policy>
      <p className="text-[12px] text-slate-500">
        Anchor a publication doc type so authors can create works of that kind. After creation,
        wire up the AI prompt, BP digest, template, and checklist from their own tabs.
      </p>
      {error && <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</p>}
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Doc type</span>
        <select
          value={docType}
          onChange={e => setDocType(e.currentTarget.value)}
          className={`h-9 rounded-md border border-slate-300 bg-white px-3 text-[13px] ${docType ? 'text-slate-900' : 'text-slate-400'}`}
          data-field="create-pub-doc-type"
        >
          <option value="" disabled>Select a doc type</option>
          {availableTypes.map(t => (
            <option key={t.value} value={t.value}>{t.label}</option>
          ))}
        </select>
        {duplicate && (
          <p className="text-[11px] font-semibold text-rose-700" role="alert">A policy for this doc type already exists.</p>
        )}
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Reporting guideline (optional)</span>
        <select
          value={guidelineKey}
          onChange={e => setGuidelineKey(e.currentTarget.value)}
          className="h-9 rounded-md border border-slate-300 bg-white px-3 text-[13px]"
          data-field="create-guideline-key"
        >
          <option value="">— none —</option>
          {GUIDELINE_OPTIONS.map(g => (
            <option key={g.value} value={g.value}>{g.label}</option>
          ))}
        </select>
      </label>
      <label className="flex flex-col gap-1">
        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">Starter SME prompt (optional)</span>
        <textarea
          value={smePrompt}
          onChange={e => setSmePrompt(e.currentTarget.value)}
          rows={8}
          placeholder="Leave blank to ship a placeholder — you'll author the real prompt in Publication AI Prompts."
          className="resize-y rounded-md border border-slate-300 px-3 py-2 font-mono text-[12px] leading-relaxed"
          data-field="create-pub-sme-prompt"
        />
      </label>
      <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            disabled={create.isPending}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            data-action="pub-create-cancel"
          >
            Cancel
          </button>
        )}
        <button
          type="button"
          onClick={() => create.mutate()}
          disabled={create.isPending || !docType || duplicate || !aiReady}
          title={!aiReady ? 'AI is not set up — configure an AI engine first.' : undefined}
          className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          data-action="pub-create-policy"
        >
          {create.isPending ? 'Creating…' : 'Create policy'}
        </button>
      </div>
    </div>
  )
}

// ---- AI prompt section (inline draft/approve) --------------------------

function AiPromptSection({
  docType, approved, legacySme, aiReady, onChanged,
}: {
  docType:   string
  approved:  PublicationAiPromptRecord | null
  legacySme: string | null | undefined
  aiReady:   boolean
  onChanged: () => void
}) {
  const qc = useQueryClient()
  const versionsQ = useQuery({
    queryKey: ['publication-ai-prompt-versions', docType],
    queryFn:  () => platformApi.listPublicationAiPromptVersions(docType),
  })
  const versions = versionsQ.data?.versions ?? []
  const draft = versions.find(v => v.status === 'draft') ?? null

  const [promptText, setPromptText] = useState('')
  const [editing, setEditing] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [localInfo,  setLocalInfo]  = useState<string | null>(null)

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['publication-ai-prompt-versions', docType] })
    qc.invalidateQueries({ queryKey: ['publication-ai-prompts-approved'] })
    onChanged()
  }

  const startDraft = useMutation({
    mutationFn: () => platformApi.createPublicationAiPromptDraft({
      docType,
      smePrompt: promptText.trim() || (approved?.smePrompt ?? legacySme ?? ''),
    }),
    onSuccess: () => { setEditing(false); setLocalInfo('Draft created. Review + Approve below to make it live.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Draft create failed')); setLocalInfo(null) },
  })

  const saveDraft = useMutation({
    mutationFn: () => platformApi.updatePublicationAiPromptDraft(draft!.id, { smePrompt: promptText }),
    onSuccess: () => { setEditing(false); setLocalInfo('Draft saved.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Save failed')); setLocalInfo(null) },
  })

  const approve = useMutation({
    mutationFn: () => platformApi.approvePublicationAiPrompt(draft!.id),
    onSuccess: () => { setLocalInfo('Draft approved — AI starts using this prompt for new publications.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Approve failed')); setLocalInfo(null) },
  })

  const discard = useMutation({
    mutationFn: () => platformApi.retirePublicationAiPrompt(draft!.id, 'Draft discarded by admin'),
    onSuccess: () => { setLocalInfo('Draft discarded. The approved version is unaffected.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Discard failed')); setLocalInfo(null) },
  })

  const state: ChipState = approved ? 'approved' : (legacySme?.trim() ? 'legacy' : 'missing')
  const summary = approved
    ? `Approved v${approved.version} · ${approved.smePrompt.length.toLocaleString()} chars`
    : legacySme?.trim()
      ? `Legacy prompt in use · ${legacySme.length.toLocaleString()} chars`
      : 'No prompt yet'

  const palette: Record<ChipState, string> = {
    approved: 'border-emerald-200 bg-emerald-50/40',
    legacy:   'border-amber-200 bg-amber-50/40',
    auto:     'border-sky-200 bg-sky-50/40',
    pinned:   'border-indigo-200 bg-indigo-50/40',
    missing:  'border-slate-200 bg-white',
  }

  return (
    <section className={`rounded-md border ${palette[state]} p-3`} data-assoc="AI prompt">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-600">AI prompt</p>
          <Chip state={state} label={state} />
        </div>
      </header>
      <p className="mt-1 text-[12px] text-slate-700">{summary}</p>

      {approved && (
        <details className="mt-2">
          <summary className="cursor-pointer text-[11px] font-semibold text-slate-700">Show approved SME prompt</summary>
          <pre className="mt-1 max-h-40 overflow-auto rounded border border-slate-200 bg-white p-2 font-mono text-[11px] leading-relaxed text-slate-800">{approved.smePrompt}</pre>
        </details>
      )}

      {draft && !editing && (
        <div className="mt-2 flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 p-2" data-draft={draft.id}>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[10px] font-semibold uppercase text-amber-900">Pending draft v{draft.version}</span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => { setPromptText(draft.smePrompt); setEditing(true) }}
                className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
                data-action="edit-pub-ai-prompt-draft"
              >Edit</button>
              <button
                type="button"
                onClick={() => { if (confirm('Discard draft?')) discard.mutate() }}
                disabled={discard.isPending}
                className="rounded-md border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                data-action="discard-pub-ai-prompt-draft"
              >{discard.isPending ? 'Discarding…' : 'Discard'}</button>
              <button
                type="button"
                onClick={() => approve.mutate()}
                disabled={approve.isPending || !aiReady}
                title={!aiReady ? 'AI is not set up.' : undefined}
                className="rounded-md border border-emerald-600 bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                data-action="approve-pub-ai-prompt-draft"
              >{approve.isPending ? 'Approving…' : (approved ? `Approve (retires v${approved.version})` : 'Approve')}</button>
            </div>
          </div>
          <pre className="max-h-40 overflow-auto rounded border border-amber-200 bg-white p-2 font-mono text-[11px] text-slate-800">{draft.smePrompt}</pre>
        </div>
      )}

      {editing && (
        <div className="mt-2 flex flex-col gap-2 rounded-md border border-blue-200 bg-blue-50/40 p-2" data-editing>
          <textarea
            value={promptText}
            onChange={e => setPromptText(e.currentTarget.value)}
            rows={10}
            className="w-full resize-y rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-[12px] leading-relaxed"
            data-field="pub-ai-prompt-editor"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="rounded-md border border-slate-300 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
            >Cancel</button>
            <button
              type="button"
              onClick={() => draft ? saveDraft.mutate() : startDraft.mutate()}
              disabled={saveDraft.isPending || startDraft.isPending || !aiReady || !promptText.trim()}
              title={!aiReady ? 'AI is not set up.' : undefined}
              className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              data-action="save-pub-ai-prompt-draft"
            >{saveDraft.isPending || startDraft.isPending ? 'Saving…' : (draft ? 'Save draft' : 'Create draft')}</button>
          </div>
        </div>
      )}

      {!draft && !editing && (
        <div className="mt-2 flex justify-end">
          <button
            type="button"
            onClick={() => { setPromptText(approved?.smePrompt ?? legacySme ?? ''); setEditing(true) }}
            disabled={!aiReady}
            title={!aiReady ? 'AI is not set up.' : undefined}
            className="rounded-md border border-blue-600 bg-white px-2 py-0.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
            data-action="start-pub-ai-prompt-draft"
          >{approved ? 'Start new version' : 'Author prompt'}</button>
        </div>
      )}

      {localInfo  && <p className="mt-2 text-[11px] text-emerald-700">{localInfo}</p>}
      {localError && <p className="mt-2 text-[11px] text-rose-700">{localError}</p>}
    </section>
  )
}

// ---- BP section (upload + draft approve) --------------------------------

function BpSection({
  docType, approved, legacyDigest, aiReady, onChanged,
}: {
  docType:      string
  approved:     PublicationBestPracticeRecord | null
  legacyDigest: { principles?: unknown[] } | null
  aiReady:      boolean
  onChanged:    () => void
}) {
  const qc = useQueryClient()
  const versionsQ = useQuery({
    queryKey: ['publication-bp-versions', docType],
    queryFn:  () => platformApi.listPublicationBestPracticeVersions(docType),
    refetchInterval: 5_000,   // worker is async
  })
  const draft = versionsQ.data?.versions.find(v => v.status === 'draft') ?? null

  const [previewOpen, setPreviewOpen] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [localInfo,  setLocalInfo]  = useState<string | null>(null)

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ['publication-bp-versions', docType] })
    qc.invalidateQueries({ queryKey: ['publication-best-practice-records-approved'] })
    onChanged()
  }
  // BP distillation retired (M-F.1) — BP is author guidance now.

  const approve = useMutation({
    mutationFn: () => platformApi.approvePublicationBestPractice(draft!.id),
    onSuccess: () => { setLocalInfo('Draft approved — AI starts using this digest.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Approve failed')); setLocalInfo(null) },
  })

  const discard = useMutation({
    mutationFn: () => platformApi.retirePublicationBestPractice(draft!.id, 'Draft discarded by admin'),
    onSuccess: () => { setLocalInfo('Draft discarded. The approved version is unaffected.'); setLocalError(null); invalidate() },
    onError:   (err: unknown) => { setLocalError(errMessage(err, 'Discard failed')); setLocalInfo(null) },
  })

  const state: ChipState = approved ? 'approved' : (legacyDigest?.principles?.length ? 'legacy' : 'missing')
  const summary = approved
    ? `Approved v${approved.version} · ${approved.digest?.principles?.length ?? 0} principles`
    : legacyDigest?.principles?.length
      ? `Legacy digest in use · ${legacyDigest.principles.length} principles`
      : 'No digest yet'

  const palette: Record<ChipState, string> = {
    approved: 'border-emerald-200 bg-emerald-50/40',
    legacy:   'border-amber-200 bg-amber-50/40',
    auto:     'border-sky-200 bg-sky-50/40',
    pinned:   'border-indigo-200 bg-indigo-50/40',
    missing:  'border-slate-200 bg-white',
  }

  return (
    <section className={`rounded-md border ${palette[state]} p-3`} data-assoc="Best-practice digest">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-600">Best-practice digest</p>
          <Chip state={state} label={state} />
        </div>
      </header>
      <p className="mt-1 text-[12px] text-slate-700">{summary}</p>

      <div className="mt-2 flex flex-col gap-1 rounded-md border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-600" data-bp-upload="retired">
        <p className="font-medium text-slate-700">BP distillation retired</p>
        <p>BP is author guidance now, not AI steering. Formatting hints flow through Master Library &rarr; Section Templates instead. Existing approved digests stay available for authors who still rely on them.</p>
      </div>

      {draft && (
        <div className="mt-2 flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50 p-2" data-bp-draft={draft.id}>
          <div className="flex items-center justify-between">
            <span className="font-mono text-[10px] font-semibold uppercase text-amber-900">
              Pending draft v{draft.version} · {draft.digest?.principles?.length ?? 0} principles
              {draft.distilledAt ? ` · parsed ${new Date(draft.distilledAt).toLocaleString()}` : ''}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setPreviewOpen(v => !v)}
                className="rounded-md border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50"
              >{previewOpen ? 'Hide' : 'Preview'}</button>
              <button
                type="button"
                onClick={() => { if (confirm(`Discard draft v${draft.version}?`)) discard.mutate() }}
                disabled={discard.isPending}
                className="rounded-md border border-rose-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                data-action="discard-pub-bp-draft"
              >{discard.isPending ? 'Discarding…' : 'Discard'}</button>
              <button
                type="button"
                onClick={() => approve.mutate()}
                disabled={approve.isPending || !aiReady}
                title={!aiReady ? 'AI is not set up.' : undefined}
                className="rounded-md border border-emerald-600 bg-emerald-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                data-action="approve-pub-bp-draft"
              >{approve.isPending ? 'Approving…' : (approved ? `Approve (retires v${approved.version})` : 'Approve')}</button>
            </div>
          </div>
          {previewOpen && (
            <pre className="max-h-56 overflow-auto rounded border border-amber-200 bg-white p-2 font-mono text-[11px] text-slate-800">
              {JSON.stringify(draft.digest, null, 2)}
            </pre>
          )}
        </div>
      )}

      {localInfo  && <p className="mt-2 text-[11px] text-emerald-700">{localInfo}</p>}
      {localError && <p className="mt-2 text-[11px] text-rose-700">{localError}</p>}
    </section>
  )
}

// BP removed from the admin UI — functions retained as read-only legacy for a potential future re-introduction.
void ChipBp; void BpSection;

// ---- migration 122 parity helpers --------------------------------------

/** Multi-value reporting-guideline picker — EQUATOR / ICMJE slugs from
 *  the static catalogue (no API fetch; the list is stable per product).
 *  Empty picked array → resolver falls back to the legacy single
 *  `guidelineKey`, so saving an empty pin here is a valid "no additional
 *  guidelines" signal. */
function GuidelinePinsPicker({
  policy, onSave, saving,
}: {
  policy: PolicyEnriched
  onSave: (keys: string[]) => void
  saving: boolean
}) {
  const current = useMemo(
    () => (policy.guidelineKeys && policy.guidelineKeys.length > 0
            ? policy.guidelineKeys
            : (policy.guidelineKey ? [policy.guidelineKey] : [])),
    [policy.guidelineKeys, policy.guidelineKey],
  )
  const [picked, setPicked] = useState<string[]>(current)
  useEffect(() => { setPicked(current) }, [current])

  const toggle = (key: string, checked: boolean) => {
    setPicked(prev => checked
      ? (prev.includes(key) ? prev : [...prev, key])
      : prev.filter(k => k !== key))
  }

  const dirty = picked.length !== current.length
             || picked.some((k, i) => k !== current[i])

  return (
    <section className="rounded-md border border-slate-200 bg-white p-3" data-section="guideline-pins">
      <h3 className="text-[13px] font-semibold text-slate-900">Reporting guideline pins</h3>
      <p className="mt-1 text-[12px] text-slate-500">
        Which EQUATOR / ICMJE checklists the AI drafter answers to. Pin more than one when a
        manuscript sits across two (e.g.&nbsp;CONSORT + ICMJE for an RCT). Empty → the drafter
        falls back to the single Reporting guideline above.
      </p>
      <div className="mt-2 grid grid-cols-1 gap-1 text-[12px] text-slate-800 sm:grid-cols-2">
        {GUIDELINE_OPTIONS.map(g => (
          <label key={g.value} className="flex items-start gap-1.5">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={picked.includes(g.value)}
              onChange={e => toggle(g.value, e.currentTarget.checked)}
              data-guideline-key={g.value}
            />
            <span>{g.label}</span>
          </label>
        ))}
      </div>
      <div className="mt-2 flex justify-end">
        <button
          type="button"
          onClick={() => onSave(picked)}
          disabled={!dirty || saving}
          className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          data-action="save-guideline-pins"
        >
          {saving ? 'Saving…' : 'Save pins'}
        </button>
      </div>
    </section>
  )
}

/** Read-only build-plan card. The plan arrives through a signed policy
 *  package (Admin → Licensing); there is no in-app editor. */
function PubBuildPlanCard({ plan, source }: { plan: unknown; source: unknown }) {
  const src = source && typeof source === 'object'
    ? source as { packageId?: string; packageVersion?: number; importedAt?: string }
    : null
  return (
    <section className="rounded-md border border-slate-200 bg-white p-3" data-section="build-plan">
      <h3 className="text-[13px] font-semibold text-slate-900">AI build plan</h3>
      {!plan ? (
        <p className="mt-1 text-[12px] text-slate-500">
          No build plan: the AI drafts every section in the template&rsquo;s order. A plan arrives in a
          policy package from GenBioCa.
        </p>
      ) : (
        <>
          <p className="mt-1 text-[12px] text-slate-600">
            Build plan pinned{src?.packageId ? ` from package ${src.packageId}${src.packageVersion ? ` v${src.packageVersion}` : ''}` : ''}
            {src?.importedAt ? ` · imported ${new Date(src.importedAt).toLocaleDateString()}` : ''}. Read-only.
          </p>
          <pre className="mt-2 max-h-60 overflow-auto rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-800">
            {JSON.stringify(plan, null, 2)}
          </pre>
        </>
      )}
    </section>
  )
}

/** Non-destructive AI extract — hands the SME prompt to Claude and
 *  previews the parsed cross-cutting + per-section rules. The admin
 *  copy-pastes into the editors in each own tab; nothing auto-writes. */
function PubExtractSectionRulesCard({
  docType, smePrompt, aiReady,
}: {
  docType:   string
  smePrompt: string
  aiReady:   boolean
}) {
  const [parsed, setParsed] = useState<{
    crossCuttingRules: Array<{ severity: 'must' | 'should' | 'nice'; text: string }>
    sectionRules:      Record<string, Array<{ severity: 'must' | 'should' | 'nice'; text: string }>>
    summary:           string
  } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const extract = useMutation({
    mutationFn: () => platformApi.extractPublicationSectionRules(docType),
    onSuccess: (res) => {
      setError(null)
      const ruleTotal  = res.ruleCount
      const crossTotal = res.crossCuttingCount
      setParsed({
        crossCuttingRules: res.crossCuttingRules,
        sectionRules:      res.sectionRules,
        summary: (ruleTotal === 0 && crossTotal === 0)
          ? 'AI found no actionable rules — both buckets are empty.'
          : `AI parsed ${crossTotal} general + ${ruleTotal} per-section rule${ruleTotal === 1 ? '' : 's'} across ${res.sectionCount} section${res.sectionCount === 1 ? '' : 's'}.`,
      })
    },
    onError: (err: unknown) => { setError(errMessage(err, 'Extract failed')); setParsed(null) },
  })

  const disabled = extract.isPending || !aiReady || !smePrompt.trim()
  const disabledReason = !aiReady
    ? 'AI is not set up — configure an AI engine first.'
    : !smePrompt.trim()
      ? 'This policy has no SME prompt yet — save one first.'
      : undefined

  return (
    <section className="rounded-md border border-slate-200 bg-white p-3" data-section="extract-section-rules">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[13px] font-semibold text-slate-900">Extract section rules from SME prompt</h3>
          <p className="mt-1 text-[12px] text-slate-500">
            Hand the current SME prompt to Claude and get back the per-section + cross-cutting rules it
            can infer. Nothing is written — paste the parts you want into the AI Prompt + Section Rules
            editors.
          </p>
        </div>
        <button
          type="button"
          onClick={() => extract.mutate()}
          disabled={disabled}
          title={disabledReason}
          className="rounded-md border border-blue-600 bg-blue-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          data-action="pub-extract-section-rules"
        >
          {extract.isPending ? 'Extracting…' : 'Extract'}
        </button>
      </div>

      {error && <p className="mt-2 text-[11px] text-rose-700">{error}</p>}

      {parsed && (
        <div className="mt-3 flex flex-col gap-2">
          <p className="text-[11px] text-slate-600">{parsed.summary}</p>
          {parsed.crossCuttingRules.length > 0 && (
            <details className="rounded border border-slate-200 bg-slate-50 p-2 text-[11px]" open>
              <summary className="cursor-pointer font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-600">
                Cross-cutting ({parsed.crossCuttingRules.length})
              </summary>
              <ul className="mt-1 flex flex-col gap-0.5 text-slate-800">
                {parsed.crossCuttingRules.map((r, i) => (
                  <li key={i}><span className="font-mono text-[10px] text-slate-500">[{r.severity.toUpperCase()}]</span> {r.text}</li>
                ))}
              </ul>
            </details>
          )}
          {Object.keys(parsed.sectionRules).length > 0 && (
            <details className="rounded border border-slate-200 bg-slate-50 p-2 text-[11px]" open>
              <summary className="cursor-pointer font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-600">
                Per-section ({Object.keys(parsed.sectionRules).length})
              </summary>
              <pre className="mt-1 max-h-72 overflow-auto rounded border border-slate-200 bg-white p-2 font-mono text-[11px] text-slate-800">
                {JSON.stringify(parsed.sectionRules, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
    </section>
  )
}

/** Version-history panel — lists every version of the policy for this
 *  docType with its effective / retired dates + supersededBy pointer.
 *  Read-only; the Bump action is intentionally out of scope here (admins
 *  bump by editing + hitting Save in the main panel). */
function PubPolicyVersionsPanel({
  docType, currentVersion,
}: {
  docType:        string
  currentVersion: number
}) {
  const versionsQ = useQuery({
    queryKey: ['publication-type-policy-versions', docType],
    queryFn:  () => platformApi.listPublicationTypePolicyVersions(docType),
  })
  const versions = versionsQ.data?.versions ?? []

  return (
    <section className="rounded-md border border-slate-200 bg-white p-3" data-section="policy-versions">
      <h3 className="text-[13px] font-semibold text-slate-900">Version history</h3>
      <p className="mt-1 text-[12px] text-slate-500">
        Every version of this policy — the current version (v{currentVersion}) sits on top. Older
        versions are kept for audit replay: when a publication was signed, the rules in effect at that
        version are what the auditor sees.
      </p>
      {versionsQ.isLoading && <p className="mt-2 text-[11px] text-slate-500">Loading…</p>}
      {versionsQ.error && <p className="mt-2 text-[11px] text-rose-700">{errMessage(versionsQ.error, 'Could not load versions')}</p>}
      {!versionsQ.isLoading && versions.length === 0 && (
        <p className="mt-2 text-[11px] text-slate-500">No version history yet.</p>
      )}
      {versions.length > 0 && (
        <ol className="mt-2 flex flex-col gap-1.5 text-[12px]">
          {versions.map(v => (
            <li
              key={v.id}
              className={`rounded border p-2 ${v.isCurrent ? 'border-emerald-300 bg-emerald-50' : 'border-slate-200 bg-slate-50'}`}
              data-policy-version={v.version}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-[11px] font-semibold text-slate-900">v{v.version}</span>
                {v.isCurrent && <span className="rounded-full bg-emerald-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-widest text-emerald-900">current</span>}
                {v.retiredAt && <span className="rounded-full bg-slate-200 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-widest text-slate-700">retired</span>}
                <span className="font-mono text-[10px] text-slate-500">
                  effective {new Date(v.effectiveDate).toLocaleDateString()} · by {v.updatedBy}
                </span>
              </div>
              {(v.retireReason || v.supersededBy) && (
                <p className="mt-1 text-[11px] text-slate-600">
                  {v.retireReason && <>Retired: {v.retireReason}</>}
                  {v.retireReason && v.supersededBy && ' · '}
                  {v.supersededBy && <>Superseded by <span className="font-mono text-[10px]">{v.supersededBy}</span></>}
                </p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
