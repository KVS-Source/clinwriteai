// New Document wizard — rendered inside a right-edge SlidePanel from
// ClinicalWritingHome. API ready at POST /projects/:id/documents
// (apps/api/src/modules/clinical-writing/documents/routes.ts).
//
// Three-step flow:
//   1. Document type        — dropdown; drives the section template + the
//                             typical sources shown in step 1
//   2. Source documents     — mandatory ≥ 1; the whole library, filtered by
//                             search, document type and evidence / example
//   3. Details              — title, assignee, target date, description.
//                             "Create document" at the end.
//
// M2 (this file): the type dropdown + its typical source categories now
// come from GET /document-templates (DocumentTemplate DB rows seeded
// per migration 53). The hardcoded DOC_TYPES_FALLBACK is retained ONLY
// as a graceful degradation when the API call is in flight or fails, so
// the wizard still renders without a stall; no category is suggested then.
//
// M3+ will add a 4th step for AI drafting opt-in.

import { PastDateError } from '../../components/ui/PastDateError'
import { isPastDate, localToday } from '../../utils/formatDate'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { CreateDocumentBody, DocumentType } from '@platform/types'
import { documentsApi, type DocumentTemplate } from '../../api'
import type { CostEstimate, SourceDocument, SourceRole } from '../../api/documents'
import { ApiError } from '../../api/client'
import { describeApiError } from '../../api/error-handling'
import { assignableUsersApi } from '../../api/raci'
import { AssigneeCombobox, type AssigneeOption } from '../../components/raci/AssigneeCombobox'
import { platformApi, type DocumentTypePolicy } from '../../platform/api/platformApi'
import { useAiReadiness, isAiReady, AiReadinessBanner } from '../../platform/ai-readiness'
import { usePolicyDocTypes } from '../../hooks/usePolicyDocTypes'
import { useSourceCategories } from './useSourceCategories'
import { latestSources } from './latest-sources'

// Fallback used only when /document-templates hasn't responded yet or
// errors out. Keep in sync with apps/api/prisma/seeds/document-templates.ts
// so dev-with-mocks + offline builds still show the right 10 types.
const DOC_TYPES_FALLBACK: { value: DocumentType; label: string; description: string }[] = [
  { value: 'csr-full',             label: 'CSR (Full)',             description: 'Full Clinical Study Report — ICH E3 structure.' },
  { value: 'csr-synopsis',         label: 'CSR Synopsis',           description: 'Study report synopsis for regulatory submission.' },
  { value: 'protocol',             label: 'Protocol',               description: 'Study protocol — ICH E6(R3) GCP compliance.' },
  { value: 'protocol-amendment',   label: 'Protocol Amendment',     description: 'Amendment to an in-progress protocol.' },
  { value: 'ib',                   label: 'Investigator Brochure',  description: 'Investigator Brochure (IB).' },
  { value: 'icf',                  label: 'Informed Consent Form',  description: 'ICF — 21 CFR Part 50 + IRB review.' },
  { value: 'safety-narrative',     label: 'Safety Narrative',       description: 'Individual safety narrative.' },
  { value: 'dsur',                 label: 'DSUR',                   description: 'Development Safety Update Report — ICH E2F.' },
  { value: 'end-of-study-summary', label: 'End-of-Study Summary',   description: 'EU CTR Article 37 summary.' },
  { value: 'patient-narrative',    label: 'Patient Narrative',      description: 'Patient-level clinical narrative.' },
]

interface Props {
  projectId: string
  // Optional id of an existing document to prefill the form from
  // (duplicate flow). Only type + title + assignee are copied.
  duplicateSourceId?: string | null
  // Source documents (uploads) to preselect — "Create document from this source".
  initialSourceIds?: string[]
  // The project's therapeutic area — every document inherits it (FR-A-002)
  projectTherapeuticArea?: string | null
  // The project's short title — used in the Title field's example text
  projectShortTitle?: string | null
  onCreated?: (documentId: string) => void
  onCancel?:  () => void
}

type Step = 1 | 2 | 3 | 4
/** Step → i18n key under page.new_document.step_label_*. The actual
 *  translated label is resolved via `t()` at render time. */
const STEP_LABEL_KEYS: Record<Step, string> = {
  1: 'page.new_document.step_label_1',
  2: 'page.new_document.step_label_2',
  3: 'page.new_document.step_label_3',
  4: 'page.new_document.step_label_4',
}

export function NewDocumentForm({
  projectId,
  duplicateSourceId,
  initialSourceIds,
  projectTherapeuticArea,
  projectShortTitle,
  onCreated,
  onCancel,
}: Props) {
  const { t } = useTranslation()
  const { options: sourceCategories, label: sourceCategoryLabel } = useSourceCategories()
  const qc = useQueryClient()

  const [step,                 setStep]                 = useState<Step>(1)
  const [type,                 setType]                 = useState<DocumentType>('csr-full')
  const [title,                setTitle]                = useState('')
  const [assigneeId,           setAssigneeId]           = useState('')
  const [targetCompletionDate, setTargetCompletionDate] = useState('')
  const [description,          setDescription]          = useState('')
  const [sourceIds,            setSourceIds]            = useState<string[]>(initialSourceIds ?? [])
  // Step 2 filter bar: search, document type (source category) and evidence / example.
  const [categoryFilter,       setCategoryFilter]       = useState<string>('all')
  const [roleFilter,           setRoleFilter]           = useState<'all' | SourceRole>('all')
  const [sourceSearch,         setSourceSearch]         = useState('')
  // Step 2 — pick from this project's uploads or from the tenant's Master Library.
  // "Master Library" shows approved whole-document entries tagged with a docType the
  // drafter accepts as a source (Protocol, Protocol Amendment, SAP, IB, SmPC) and matching
  // the project's TA. Picking one creates a shadow DocumentUpload (addSourcesFromMasterLibrary)
  // that reuses the Master Library blob; it then appears on the "This project" tab as a
  // normal source, with a "Master Library" origin label.
  const [sourceTab,            setSourceTab]            = useState<'project' | 'master-library'>('project')
  // Optional AI cost limit, in the install's currency (only when the policy shows the cost estimate).
  const [costLimit,            setCostLimit]            = useState('')
  // Step 4 — every new document is drafted by AI from its sources (CW-056: there is
  // no "Create blank"; step 2 already requires at least one source).
  // Author's free-text prompt to the AI drafter. Max 2000 chars enforced
  // at the API edge; UI shows a live char counter + warns at 1900.
  const [aiInstructions,       setAiInstructions]       = useState<string>('')

  // Document templates — DB-backed section skeleton + source-category
  // rules per type. Drives both the step-1 dropdown and the step-2
  // category filter so adding a new deliverable type is a seed-row
  // change, not a code change.
  const { data: dbTemplates = [] } = useQuery<DocumentTemplate[]>({
    queryKey: ['document-templates'],
    queryFn:  () => documentsApi.listTemplates(),
    staleTime: 5 * 60_000,
    retry: false,
  })

  // Dropdown options: prefer DB-fetched templates; fall back to the
  // hardcoded list while the fetch is in flight or if it 403/errors.
  const docTypeOptions = useMemo(() => {
    if (dbTemplates.length > 0) {
      return dbTemplates.map(t => ({ value: t.type as DocumentType, label: t.label, description: t.description }))
    }
    return DOC_TYPES_FALLBACK
  }, [dbTemplates])

  // The form starts on 'csr-full', which may not be among the templates this install has (today: Protocol only).
  // A dropdown whose value is not an option shows its first option while the form still holds the old type, so the
  // policy checks below ran for the wrong document type. Move to the first available type instead.
  useEffect(() => {
    if (dbTemplates.length === 0 || docTypeOptions.some(o => o.value === type)) return
    setType(docTypeOptions[0]!.value)
    setCategoryFilter('all'); setRoleFilter('all'); setSourceSearch('')
  }, [dbTemplates.length, docTypeOptions, type])

  // Saved source documents in this project's library (evidence the document is written from).
  // AI drafter only ingests PDFs today — the worker skips non-PDF uploads
  // ([ai-initial-draft.ts:403](apps/worker/src/jobs/ai-initial-draft.ts)),
  // so the picker filters at the UI layer to stop authors from anchoring
  // a document against a Word / PPT source that will silently drop and
  // leave every section as [TBD: ...].
  const { data: sourcePage } = useQuery({
    queryKey: ['source-documents', projectId, 'picker'],
    queryFn:  () => documentsApi.listSources(projectId, { state: 'saved', sort: 'title', dir: 'asc', pageSize: 100 }),
  })
  const allSources = sourcePage?.items ?? []
  const readable = useMemo(() => allSources.filter(aiCanRead), [allSources])
  const hiddenNonPdfCount = allSources.length - readable.length
  // What each source is for: evidence (this study's facts) or example (structure and wording only).
  // Set only when the file is uploaded; older uploads without one fall back to a guess from the file.
  const roleOfSource = (s: SourceDocument | undefined): SourceRole => s?.check?.sourceRole ?? (s?.check?.looksLikeExample ? 'example' : 'evidence')
  const roleOf = (id: string): SourceRole => roleOfSource(sources.find(s => s.id === id))
  // Only the latest version of each document is offered; older versions and repeat uploads stay in Source Documents.
  const sources = useMemo(() => latestSources(readable, roleOfSource, initialSourceIds), [readable, initialSourceIds])
  const olderCount = readable.length - sources.length

  const toggleSource = (id: string) =>
    setSourceIds(cur => (cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id]))

  // Master Library whole-document picks: every approved doc the tenant has in Master
  // Documents that matches the project's TA AND has a docType the CSR drafter can
  // ground on (protocol, protocol amendment, SAP, IB, SmPC). The server-side filter
  // keeps the list short; the wizard surfaces them in the second tab of step 2.
  const MASTER_DOC_TYPES_FOR_CSR = ['Protocol', 'Protocol Amendment', 'SAP', 'RAP', 'IB', "Investigator's Brochure", 'SmPC']
  const { data: masterLibraryPage } = useQuery({
    queryKey: ['master-library', 'new-document', projectTherapeuticArea],
    queryFn:  () => platformApi.listLibraryPage({
      module:   ['A'],
      itemType: ['document'],
      docType:  MASTER_DOC_TYPES_FOR_CSR,
      ta:       projectTherapeuticArea ? [projectTherapeuticArea] : undefined,
      sort:     'name-asc',
      limit:    50,
    }),
    enabled: sourceTab === 'master-library' && !!projectTherapeuticArea,
    staleTime: 60_000,
  })
  const masterLibraryItems = masterLibraryPage?.items ?? []
  // Master Library picks are added by a server round-trip (they create a shadow DocumentUpload row);
  // once added, they appear in the "This project" tab's list with a "Master Library" origin label.
  // We debounce multi-pick adds so a quick batch click only hits the server once.
  const addFromMasterMutation = useMutation({
    mutationFn: (ids: string[]) => documentsApi.addSourcesFromMasterLibrary(projectId, ids),
    onSuccess: async (res) => {
      // Preselect the newly-shadowed uploads so they're picked when the user moves to step 3.
      const createdIds = [...res.created.map(c => c.id), ...res.skipped.filter(s => s.existingUploadId).map(s => s.existingUploadId!)]
      setSourceIds(cur => [...new Set([...cur, ...createdIds])])
      await qc.invalidateQueries({ queryKey: ['source-documents', projectId, 'picker'] })
      setSourceTab('project')
    },
  })
  const addFromMaster = (masterLibraryItemIds: string[]) => addFromMasterMutation.mutate(masterLibraryItemIds)

  // Categories recommended for the chosen document type, from its DocumentTemplate row (the only list of them).
  // null (not loaded yet, or the type lists none): every source is shown and none is suggested.
  const recommendedCategories = useMemo<readonly string[] | null>(() => {
    const wanted = dbTemplates.find(t => t.type === type)?.requiredSourceCategories ?? []
    return wanted.length > 0 ? wanted : null
  }, [dbTemplates, type])
  const recommendedSet = useMemo(() => new Set(recommendedCategories ?? []), [recommendedCategories])

  const term = sourceSearch.trim().toLowerCase()
  // Every source in the library is listed; those suggested for the chosen document type come first.
  const isSuggested = (s: SourceDocument) => recommendedSet.has(s.category)
  const filteredSources = sources.filter(s =>
    (categoryFilter === 'all' || s.category === categoryFilter)
    && (roleFilter === 'all' || roleOf(s.id) === roleFilter)
    && (!term || `${s.title} ${s.fileName}`.toLowerCase().includes(term)))
    .sort((a, b) => Number(isSuggested(b)) - Number(isSuggested(a)))
  // The picked source type has no file in this project's library at all, as opposed to none passing the other filters.
  const categoryHasNoUploads = categoryFilter !== 'all' && !allSources.some(s => s.category === categoryFilter)
  // "Select all" acts on the rows on screen only; picks hidden by a filter stay picked.
  const visibleSelectedCount = filteredSources.filter(s => sourceIds.includes(s.id)).length
  const allVisibleSelected = filteredSources.length > 0 && visibleSelectedCount === filteredSources.length
  const toggleAllVisible = () => {
    const visible = filteredSources.map(s => s.id)
    setSourceIds(cur => (allVisibleSelected ? cur.filter(id => !visible.includes(id)) : [...new Set([...cur, ...visible])]))
  }

  // Sources selected outside the recommended set stay selected and listed —
  // flag the count so the user can act.
  const outOfScopeSelectedCount = useMemo(() => {
    if (!recommendedCategories) return 0
    return sourceIds.filter(id => {
      const src = sources.find(s => s.id === id)
      return src && !recommendedSet.has(src.category)
    }).length
  }, [sourceIds, sources, recommendedCategories, recommendedSet])

  // Assignees come from the project's candidates, which any signed-in user can read.
  const { data: members = [] } = useQuery({
    queryKey: ['assignable-users', projectId],
    queryFn:  () => assignableUsersApi.listForAssignee(projectId),
    retry: false,
  })

  // DocumentTypePolicy for the chosen type — drives the "AI will use"
  // preview so the author sees up front which SME prompt + BP digest +
  // section rules AI will have on every call. Server normalises the
  // docType to underscored canonical form for lookup, so do the same
  // client-side. Missing policy → `null` → the card renders a "no
  // policy authored yet" hint instead of an error state.
  const policyDocType = useMemo(() => type.replace(/-/g, '_'), [type])
  // A failed load is shown (PolicyLoadError), never treated as "no policy": that hid the cost limit and other settings.
  const { data: policy = null, isLoading: policyLoading, isError: policyFailed, error: policyError, refetch: refetchPolicy, isFetching: policyFetching } = useQuery({
    queryKey: ['document-type-policy', policyDocType],
    queryFn:  () => platformApi.getDocumentTypePolicy(policyDocType),
    // Fetched fresh each time the wizard opens: a policy setting changed a moment ago (cost limit, required inputs)
    // must show here at once.
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
  })

  // AI readiness — when off, the Draft-with-AI opt-in is disabled, the
  // create call sends aiDraft=false (blank document), and a banner tells
  // the author why they're authoring by hand this time.
  const { data: aiReadiness } = useAiReadiness()
  const aiReady = isAiReady(aiReadiness)

  // Doc types that have an authored CW policy. Types without one are disabled
  // in the dropdown (API refuses the create too — require-policy.ts).
  const { docTypes: policyDocTypes } = usePolicyDocTypes('A')

  // Batch-mode availability (migration 130, 2026-12-08). IT admin controls
  // whether the "use batch mode" checkbox appears on step 4; default true.
  // Fetched once per wizard open; the checkbox hides the whole block when
  // false so the PM never sees an option they can't use.
  const { data: platformSettings } = useQuery({
    queryKey: ['platform-settings'],
    queryFn:  () => platformApi.getPlatformSettings(),
    staleTime: 60_000,
    retry: false,
  })
  const batchAvailable = platformSettings?.aiExecution?.batchAvailable !== false
  const [useBatchValidation, setUseBatchValidation] = useState(false)

  const { data: sourceDoc } = useQuery({
    queryKey: ['document', duplicateSourceId],
    queryFn:  () => documentsApi.get(duplicateSourceId!),
    enabled:  !!duplicateSourceId,
  })
  useEffect(() => {
    if (!sourceDoc) return
    setType(sourceDoc.type as DocumentType)
    setTitle(`${sourceDoc.title} (copy)`)
    setAssigneeId(sourceDoc.assigneeId)
  }, [sourceDoc])

  // Migration 48 moved writers to role 'contributor' + the 'can-author' capability and admins to
  // 'tenant-admin'; the legacy role names are still accepted for rows not yet rewritten. An API whose
  // Prisma client predates the capabilities column returns no `capabilities`, so a contributor
  // without the field still counts as a writer.
  const assigneeOptions = useMemo((): AssigneeOption[] => {
    // People who can hold R: those with the can-author capability. A member with no capabilities recorded at
    // all is still listed, as "not eligible", so the PM sees why they can't be picked (CW-081); someone with
    // other capabilities but not can-author (a reviewer, an approver) isn't a candidate and is left out.
    return members
      .filter(m => m.capabilities.length === 0 || m.capabilities.includes('can-author'))
      .map(m => ({
        id: m.id, name: m.name, email: m.email, role: m.projectRole,
        ...(m.capabilities.length === 0 && { ineligibleReason: t('page.new_document.assignee_no_capability') }),
      }))
  }, [members])

  // Step 4: can the chosen sources be drafted from (API source-check.ts). Create waits for it; the API runs it again.
  const sourcesWithRoles = sourceIds.map(uploadId => ({ uploadId, role: roleOf(uploadId) }))
  const sourceCheck = useQuery({
    queryKey: ['source-check', projectId, type, sourcesWithRoles],
    queryFn:  () => documentsApi.sourceCheck(projectId, { type, sources: sourcesWithRoles }),
    enabled:  step === 4 && sourceIds.length > 0,
    staleTime: 30_000,
    retry: false,
  })
  const sourceCheckBlocks = !!sourceCheck.data && !sourceCheck.data.ok

  // The AI cost limit (and its estimate): a type with a policy follows its "Allow an AI cost limit" setting; a type with
  // no policy always offers it (same rule as the API's costLimitAllowed). Not while the policy is loading or failed.
  const costLimitOn = !policyLoading && !policyFailed && (policy ? !!policy.costLimitEnabled : true)

  // Step 4: the AI drafting cost estimate, when the cost limit is offered.
  const costEstimate = useQuery({
    queryKey: ['cost-estimate', projectId, type, sourcesWithRoles],
    queryFn:  () => documentsApi.costEstimate(projectId, { type, sources: sourcesWithRoles }),
    enabled:  step === 4 && costLimitOn,
    staleTime: 60_000,
    retry: false,
  })
  const costLimitAmount = Number(costLimit)
  const costLimitValid = costLimit.trim() === '' || (Number.isFinite(costLimitAmount) && costLimitAmount > 0)

  // Source distillation preflight (migration 114, X-9). When FEATURE_SOURCE_DISTILLATION
  // is on server-side, this lists every example source on the project whose distillation
  // is not yet approved. We surface the list as a step-4 warning so the author sees it
  // before Create fires; the submit button text is adjusted ("Create anyway…") to make
  // the one-way-door cost explicit. Feature off → 503, swallowed → empty held → no banner.
  const distillationPreflight = useQuery({
    queryKey: ['source-distillation-preflight', projectId],
    queryFn:  () => platformApi.sourceDistillationPreflight(projectId),
    enabled:  step === 4 && aiReady,
    staleTime: 30_000,
    retry:    false,
  })
  const preflightHeld = distillationPreflight.data?.held ?? []
  const preflightBlocking = aiReady && preflightHeld.length > 0

  const create = useMutation({
    mutationFn: () => {
      const body: CreateDocumentBody = {
        type,
        title,
        assigneeId,
        targetCompletionDate: targetCompletionDate ? new Date(targetCompletionDate).toISOString() : undefined,
        description: description || undefined,
        sourceUploadIds: sourceIds.length ? sourceIds : undefined,
        sourceRoles: sourceIds.length ? Object.fromEntries(sourcesWithRoles.map(s => [s.uploadId, s.role])) : undefined,
        aiCostLimit: costLimitOn && costLimit.trim() !== '' && costLimitValid ? { amount: costLimitAmount } : undefined,
        // AI drafting runs when the platform has an AI engine configured;
        // otherwise create a blank document (the author drafts by hand).
        // The API also refuses aiDraft=true when AI is off, so this flag
        // just keeps the wizard and backend in agreement.
        aiDraft: aiReady,
        // Author's prompt to the AI drafter. Empty string → undefined so the
        // API treats it as "no directive" rather than "clear directive".
        // Only sent when AI is on — otherwise the directive would be stored
        // against a draft that never runs through AI.
        smePrompt: aiInstructions.trim().length > 0 ? aiInstructions.trim() : undefined,
        // Batch mode (migration 130). Only sent when the admin allows it AND the
        // PM opted in — otherwise omit so the server uses the sync queue.
        useBatchValidation: batchAvailable && useBatchValidation ? true : undefined,
      }
      return documentsApi.create(projectId, body)
    },
    onSuccess: (doc) => {
      qc.invalidateQueries({ queryKey: ['documents', projectId] })
      if (sourceIds.length) qc.invalidateQueries({ queryKey: ['source-documents', projectId] })
      onCreated?.((doc as { id: string }).id)
    },
  })

  // Per-step validation. Step 1 is always valid (type has a default).
  // Step 2 requires sources when the resolved policy says so. Step 3
  // requires title + assignee. Step 4 (AI instructions) requires a
  // non-empty value when the policy says Purpose is mandatory for this
  // doc type (migration 100). The final Create button only unlocks when
  // every required step passes; defaults are permissive so pre-migration
  // doc types still work.
  const requirements = policy?.requirements ?? { requireSources: true, requireTemplate: true, requirePurpose: true }
  const canAdvanceFromStep1 = true
  const canAdvanceFromStep2 = !requirements.requireSources || sourceIds.length > 0
  // Must be someone on the list: a duplicated document can carry over an assignee who no longer qualifies.
  const canAdvanceFromStep3 = title.trim().length > 0 && assigneeOptions.some(o => o.id === assigneeId) && !isPastDate(targetCompletionDate)
  const canAdvanceFromStep4 = !requirements.requirePurpose || !aiReady || aiInstructions.trim().length > 0
  const canSubmit           = canAdvanceFromStep3 && canAdvanceFromStep2 && canAdvanceFromStep4 && !create.isPending
                            && !(sourceIds.length > 0 && (sourceCheck.isFetching || sourceCheckBlocks))
                            && costLimitValid

  const next = () => {
    if (step === 1 && canAdvanceFromStep1) setStep(2)
    else if (step === 2 && canAdvanceFromStep2) setStep(3)
    else if (step === 3 && canAdvanceFromStep3) setStep(4)
  }
  const back = () => {
    if (step === 4) setStep(3)
    else if (step === 3) setStep(2)
    else if (step === 2) setStep(1)
  }

  const selectedTypeMeta = useMemo(() => docTypeOptions.find(t => t.value === type), [docTypeOptions, type])

  const errorMsg = create.isError
    ? create.error instanceof ApiError
      ? create.error.status === 503
        ? 'Clinical Writing is not enabled on this deployment.'
        : create.error.status === 403
          ? 'You do not have write access to this project.'
          : create.error.status === 422
            ? (create.error.body as { error?: string; message?: string } | null)?.error === 'source_check_failed'
              ? (create.error.body as { message: string }).message
              : 'A selected source document is no longer usable. Deselect it and try again.'
            : `Could not create document (HTTP ${create.error.status}).`
      : 'Could not create document — see console for details.'
    : null

  return (
    <form
      onSubmit={e => {
        e.preventDefault()
        if (!canSubmit || step !== 4) return
        create.mutate()
      }}
      className="flex h-full flex-col"
      data-form="new-document"
      data-step={step}
    >
      {!aiReady && (
        <div className="flex-none border-b border-amber-200 bg-amber-50 px-5 py-2.5">
          <AiReadinessBanner
            readiness={aiReadiness}
            context="This document will be created, but drafting will be blocked until AI is set up. The editor will open AI Debug with a Continue button once the key is pasted."
          />
        </div>
      )}

      {/* Progress indicator */}
      <div className="flex-none border-b border-slate-200 bg-white px-5 py-3">
        <div className="flex items-center gap-2">
          {[1, 2, 3, 4].map(n => {
            const s = n as Step
            const isActive = step === s
            const isDone   = step > s
            return (
              <div key={n} className="flex flex-1 items-center gap-2">
                <span
                  className={`flex h-6 w-6 flex-none items-center justify-center rounded-full text-[11px] font-semibold ${
                    isDone  ? 'bg-blue-600 text-white'
                    : isActive ? 'bg-blue-100 text-blue-700 ring-2 ring-blue-500'
                    : 'bg-slate-200 text-slate-500'
                  }`}
                >{isDone ? '✓' : n}</span>
                <span className={`truncate text-[12px] ${isActive ? 'font-semibold text-slate-900' : 'text-slate-500'}`}>
                  {t(STEP_LABEL_KEYS[s])}
                </span>
                {n < 4 && <span className={`h-px flex-1 ${step > s ? 'bg-blue-600' : 'bg-slate-200'}`} />}
              </div>
            )
          })}
        </div>
      </div>

      {/* Step body */}
      <div className="flex flex-1 flex-col overflow-y-auto p-5">
        {step === 1 && (
          <section className="flex flex-col gap-4" data-step-body="type">
            <div>
              <h3 className="text-[14px] font-semibold text-slate-900">{t('page.new_document.step1_title')}</h3>
              <p className="mt-0.5 text-[12px] text-slate-500">
                {t('page.new_document.step1_hint')}
              </p>
            </div>
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.new_document.document_type_label')}</span>
              <select
                value={type}
                onChange={e => { setType(e.currentTarget.value as DocumentType); setCategoryFilter('all'); setRoleFilter('all'); setSourceSearch('') }}
                className="h-10 rounded-md border border-slate-300 px-3 text-[13px]"
                data-field="type"
              >
                {docTypeOptions.map(opt => {
                  const docTypeKey = opt.value.replace(/-/g, '_').toLowerCase()
                  const hasPolicy  = policyDocTypes.has(docTypeKey)
                  return (
                    <option key={opt.value} value={opt.value} disabled={!hasPolicy}>
                      {opt.label}{hasPolicy ? '' : ' — needs policy'}
                    </option>
                  )
                })}
              </select>
              {!policyDocTypes.has(type.replace(/-/g, '_').toLowerCase()) && (
                <p className="text-[11px] font-medium text-amber-700" data-policy-required>
                  No policy authored for this type. A PM must add one in{' '}
                  <a href="/master-library/policies/clinical" className="underline">Master Library → Policies → Clinical Writing</a>{' '}
                  before this document can be created.
                </p>
              )}
            </label>
            {selectedTypeMeta && (
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
                <p className="text-[12px] text-slate-700">{selectedTypeMeta.description}</p>
                {recommendedCategories && (
                  <p className="mt-2 text-[11px] text-slate-500">
                    <span className="font-semibold">{t('page.new_document.typical_sources_label')}</span>{' '}
                    {recommendedCategories.map(c => sourceCategoryLabel(c)).join(' · ')}
                  </p>
                )}
              </div>
            )}

            {/* AI rule-set preview — surfaces the DocumentTypePolicy the
                drafter + /ai-suggest calls will see for this doc type:
                SME prompt (always present when a policy exists), BP
                principle count, section-rule count, ICH framework. Pure
                preview; read-only. Admin edits land on the policy
                editor screen. */}
            {policyFailed ? (
              <PolicyLoadError error={policyError} retrying={policyFetching} onRetry={() => void refetchPolicy()} docTypeLabel={selectedTypeMeta?.label ?? type} />
            ) : (
              <PolicyPreviewCard
                policy={policy}
                loading={policyLoading}
                docTypeLabel={selectedTypeMeta?.label ?? type}
              />
            )}
          </section>
        )}

        {step === 2 && (
          <section className="flex min-h-0 flex-1 flex-col gap-3" data-step-body="sources">
            <div>
              <h3 className="text-[14px] font-semibold text-slate-900">{t('page.new_document.step2_title')}</h3>
              <p className="mt-0.5 text-[12px] text-slate-500">
                {t('page.new_document.step2_hint')}
              </p>
            </div>

            {/* Tab switcher — project uploads vs Master Library. "This project" is the historical path (files
                uploaded directly). "Master Library" lists approved docs the tenant already has in Master Documents,
                filtered to the project's TA + docTypes the CSR drafter accepts. Picking a Master Library doc
                shadows it into the project (addSourcesFromMasterLibrary) and auto-selects it. */}
            <div className="flex gap-1 border-b border-slate-200" role="tablist" data-source-tabs>
              <button
                type="button"
                role="tab"
                aria-selected={sourceTab === 'project'}
                onClick={() => setSourceTab('project')}
                className={`-mb-px border-b-2 px-3 py-1.5 text-[12px] font-semibold ${sourceTab === 'project' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
                data-tab="project"
              >
                {t('page.new_document.source_tab_project', { defaultValue: 'This project' })}
                <span className="ml-1.5 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-slate-600">{sources.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sourceTab === 'master-library'}
                onClick={() => setSourceTab('master-library')}
                className={`-mb-px border-b-2 px-3 py-1.5 text-[12px] font-semibold ${sourceTab === 'master-library' ? 'border-blue-600 text-blue-700' : 'border-transparent text-slate-500 hover:text-slate-700'}`}
                data-tab="master-library"
              >
                {t('page.new_document.source_tab_master_library', { defaultValue: 'Master Library' })}
                <span className="ml-1.5 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-slate-600">{masterLibraryItems.length}</span>
              </button>
            </div>

            {sourceTab === 'master-library' && (
              <div className="flex min-h-[200px] flex-1 flex-col gap-2" data-master-library-list>
                <p className="text-[11px] text-slate-500">
                  {t('page.new_document.master_library_hint', { defaultValue: 'Approved documents available tenant-wide for this therapeutic area. Picking one adds it as a source without re-uploading; the shadow upload tracks the Master Library version chain automatically.' })}
                </p>
                {masterLibraryItems.length === 0 ? (
                  <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 p-5 text-center text-[12px] text-slate-600">
                    {t('page.new_document.master_library_empty', { defaultValue: 'No Master Library documents available for this therapeutic area yet.' })}
                  </div>
                ) : (
                  <div className="flex flex-1 flex-col gap-1.5 overflow-y-auto">
                    {masterLibraryItems.map(item => {
                      const alreadyShadowed = allSources.some(s => s.title === item.name && s.origin === 'Master Library')
                      return (
                        <label key={item.id} className="flex items-center gap-3 rounded-md border border-slate-200 bg-white px-3 py-2 hover:bg-slate-50">
                          <input
                            type="checkbox"
                            disabled={alreadyShadowed || addFromMasterMutation.isPending}
                            onChange={e => { if (e.currentTarget.checked) addFromMaster([item.id]) }}
                            data-master-item-id={item.id}
                          />
                          <div className="flex-1 min-w-0">
                            <div className="truncate text-[13px] font-semibold text-slate-900">{item.name}</div>
                            <div className="mt-0.5 flex gap-2 text-[11px] text-slate-500">
                              <span>{item.docType}</span>
                              <span>·</span>
                              <span>{item.ta.join(', ')}</span>
                              <span>·</span>
                              <span>v{item.version}</span>
                              {alreadyShadowed && (
                                <>
                                  <span>·</span>
                                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-700">{t('page.new_document.master_library_added', { defaultValue: 'Added' })}</span>
                                </>
                              )}
                            </div>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                )}
                {addFromMasterMutation.isError && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-800">
                    {t('page.new_document.master_library_add_failed', { defaultValue: 'Adding from Master Library failed. Try again or upload the file directly.' })}
                  </div>
                )}
              </div>
            )}

            {sourceTab === 'project' && hiddenNonPdfCount > 0 && (
              <div
                className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800"
                data-banner="non-pdf-hidden"
              >
                {t('page.new_document.hidden_unreadable', { count: hiddenNonPdfCount })}
              </div>
            )}

            {sourceTab === 'project' && sources.length > 0 && (
              <div className="flex flex-col gap-2">
                {/* Always one row. Each dropdown is sized to show its own label in full ("Source type", "Source Role");
                    the search takes the rest, so it is the one that grows or shrinks as the panel is dragged. */}
                <div className="flex gap-2" data-source-filters>
                  <input
                    type="search"
                    value={sourceSearch}
                    onChange={e => setSourceSearch(e.currentTarget.value)}
                    // Enter must not submit the wizard form.
                    onKeyDown={e => { if (e.key === 'Enter') e.preventDefault() }}
                    placeholder={t('page.new_document.source_search_placeholder')}
                    aria-label={t('page.new_document.source_search_placeholder')}
                    maxLength={200}
                    // The browser must not fill in an earlier entry (a document title), which would hide every source.
                    autoComplete="off"
                    className="h-8 min-w-0 flex-1 truncate rounded-md border border-slate-300 px-3 text-[12px]"
                    data-field="source-search"
                  />
                  <select
                    value={categoryFilter}
                    onChange={e => setCategoryFilter(e.currentTarget.value)}
                    aria-label={t('page.new_document.document_type_filter')}
                    className="h-8 w-44 flex-none truncate rounded-md border border-slate-300 bg-white px-2 text-[12px]"
                    data-field="source-category"
                  >
                    <option value="all">{t('page.new_document.document_type_filter')}</option>
                    {/* Every source type the upload form offers, whether or not this project has a file of it. */}
                    {sourceCategories.map(c => <option key={c.key} value={c.key}>{sourceCategoryLabel(c.key)}</option>)}
                  </select>
                  <select
                    value={roleFilter}
                    onChange={e => setRoleFilter(e.currentTarget.value as 'all' | SourceRole)}
                    aria-label={t('page.new_document.categories_filter')}
                    className="h-8 w-32 flex-none truncate rounded-md border border-slate-300 bg-white px-2 text-[12px]"
                    data-field="source-role-filter"
                  >
                    <option value="all">{t('page.new_document.categories_filter')}</option>
                    <option value="evidence">{t('page.new_document.role_evidence')}</option>
                    <option value="example">{t('page.new_document.role_example')}</option>
                  </select>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600">
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-2 pl-[11px]">
                      <input
                        type="checkbox"
                        ref={el => { if (el) el.indeterminate = visibleSelectedCount > 0 && !allVisibleSelected }}
                        checked={allVisibleSelected}
                        disabled={filteredSources.length === 0}
                        onChange={toggleAllVisible}
                        data-action="select-all-sources"
                      />
                      <span className="font-semibold text-slate-700">{t('page.new_document.select_all')}</span>
                    </label>
                    <span data-selected-count>{t('page.new_document.selected_count', { count: sourceIds.length })}</span>
                  </div>
                  <span aria-live="polite" data-showing-count>
                    {t('page.new_document.showing_count', { shown: filteredSources.length, total: sources.length })}
                  </span>
                </div>
              </div>
            )}

            {sourceTab === 'project' && olderCount > 0 && (
              <p className="text-[11px] text-slate-500" data-older-sources-hidden>
                {t('page.new_document.older_sources_hidden', { count: olderCount })}
              </p>
            )}

            {sourceTab === 'project' && sources.length > 0 && recommendedCategories && (
              <div
                className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800"
                data-banner="suggested-sources"
              >
                {t('page.new_document.suggested_sources', {
                  type: selectedTypeMeta?.label ?? type,
                  categories: recommendedCategories.map(c => sourceCategoryLabel(c)).join(', '),
                })}
              </div>
            )}

            {sourceTab === 'project' && (filteredSources.length === 0 ? (
              <div className="rounded-md border border-dashed border-slate-300 bg-slate-50 p-5 text-center">
                <p className="text-[12px] text-slate-600">
                  {sources.length === 0
                    ? t('page.new_document.no_sources_library')
                    : categoryHasNoUploads
                      ? t('page.new_document.no_documents_uploaded')
                    : t('page.new_document.no_sources_match')}
                </p>
                {sources.length > 0 && (term || categoryFilter !== 'all' || roleFilter !== 'all') && (
                  <button
                    type="button"
                    onClick={() => { setSourceSearch(''); setCategoryFilter('all'); setRoleFilter('all') }}
                    className="mt-2 text-[12px] font-semibold text-blue-600 hover:underline"
                    data-action="clear-source-filters"
                  >
                    {t('page.new_document.clear_filters')}
                  </button>
                )}
              </div>
            ) : (
              <div className="flex min-h-[160px] flex-1 flex-col gap-1.5 overflow-y-auto" data-source-list>
                {filteredSources.map(src => (
                  <SourcePickRow
                    key={src.id}
                    src={src}
                    selected={sourceIds.includes(src.id)}
                    role={roleOf(src.id)}
                    onToggle={() => toggleSource(src.id)}
                  />
                ))}
              </div>
            ))}

            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-rose-600">
                {sources.length > 0 && sourceIds.length === 0 && t('page.new_document.select_one_source_hint')}
              </span>
              {outOfScopeSelectedCount > 0 && (
                <span className="text-amber-600">
                  {t('page.new_document.out_of_scope_count', { count: outOfScopeSelectedCount })}
                </span>
              )}
            </div>
          </section>
        )}

        {step === 3 && (
          <section className="flex flex-col gap-4" data-step-body="details">
            <div>
              <h3 className="text-[14px] font-semibold text-slate-900">{t('page.new_document.step3_title')}</h3>
              <p className="mt-0.5 text-[12px] text-slate-500">
                {t('page.new_document.step3_summary', { type: selectedTypeMeta?.label ?? '', count: sourceIds.length })}
              </p>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.new_document.title_label')}</span>
              <input value={title} onChange={e => setTitle(e.currentTarget.value)} required
                placeholder={projectShortTitle ? t('page.new_document.title_placeholder_with_project', { project: projectShortTitle }) : t('page.new_document.title_placeholder_fallback')}
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px]" />
            </label>

            {/* FR-A-002 / AC-A-007: mandatory, inherited from the project, fixed after creation (Admin-only change) */}
            <div className="flex flex-col gap-1" data-field="therapeutic-area">
              <span className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                {t('page.new_document.ta_label')}
                <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-blue-700" data-ta-inherited>{t('page.new_document.ta_inherited_badge')}</span>
              </span>
              <div className="flex h-9 items-center rounded-md border border-slate-200 bg-slate-100 px-3 text-[13px] text-slate-700" aria-readonly="true">
                {projectTherapeuticArea || t('page.new_document.ta_loading')}
              </div>
              <span className="text-[11px] text-slate-500">{t('page.new_document.ta_hint')}</span>
            </div>

            <div className="flex flex-col gap-1">
              <AssigneeCombobox
                label={t('page.new_document.assignee_label')}
                placeholder={t('page.new_document.assignee_placeholder')}
                options={assigneeOptions}
                value={assigneeId}
                onChange={setAssigneeId}
              />
              <span className="text-[11px] text-slate-500">{t('page.new_document.assignee_hint')}</span>
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.new_document.target_date_label')}</span>
              <input type="date" value={targetCompletionDate} min={localToday()} onChange={e => setTargetCompletionDate(e.currentTarget.value)}
                className="h-9 rounded-md border border-slate-300 px-3 text-[13px]" data-field="target-date" />
              <PastDateError value={targetCompletionDate} />
            </label>

            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{t('page.new_document.description_label')}</span>
              <textarea value={description} onChange={e => setDescription(e.currentTarget.value)} rows={3}
                className="rounded-md border border-slate-300 px-3 py-2 text-[13px]" />
            </label>

            {errorMsg && (
              <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700" role="alert">
                {errorMsg}
              </div>
            )}
          </section>
        )}

        {step === 4 && (
          <section className="flex flex-col gap-4" data-step-body="ai-drafting">
            <div>
              <h3 className="text-[14px] font-semibold text-slate-900">{t('page.new_document.step4_title')}</h3>
              <p className="mt-0.5 text-[12px] text-slate-500">
                {t('page.new_document.step4_hint', { count: sourceIds.length })}
              </p>
            </div>

            {/* AI drafting is the only path (CW-056), so this is information, not a choice. */}
            <div className="rounded-md border border-blue-500 bg-blue-50 p-3" data-ai-draft-info>
              <p className="text-[13px] font-semibold text-slate-900">{t('page.new_document.ai_on_title')}</p>
              <p className="mt-1 text-[12px] text-slate-600">
                {t('page.new_document.ai_on_description')}
              </p>
            </div>

            {/* Batch-mode opt-in (migration 130, 2026-12-08). Only shown when
                the IT admin has left batchAvailable=true (default). The PM
                chooses per-document — batch is ~50% cheaper via Anthropic's
                Message Batches API but delivered within 24h (vs. seconds for
                the sync validator), so it's an active decision the author
                makes with knowledge of their SLA. */}
            {aiReady && batchAvailable && (
              <label className="flex gap-3 rounded-md border border-slate-200 bg-white p-3" data-batch-mode>
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={useBatchValidation}
                  onChange={e => setUseBatchValidation(e.currentTarget.checked)}
                  data-batch-mode-input
                />
                <div>
                  <p className="text-[13px] font-semibold text-slate-900">Use batch mode for AI validation (~50% cheaper)</p>
                  <p className="mt-1 text-[12px] text-slate-600">
                    Each validation iteration goes through Anthropic's Message Batches API. Results typically arrive within minutes, but can take up to 24 hours when Anthropic is busy. Leave unchecked for near-instant turnaround at full price. The initial draft always runs in real time; only the validation passes change.
                  </p>
                </div>
              </label>
            )}

            {/* Source-distillation preflight (migration 114, X-9). When one or more
                example sources on this project are awaiting Author review (or have
                never been distilled), the drafter will still run — but it will treat
                those sources as plain PDFs and the result may bleed facts across
                sections. There is no way to attach sources to this document after
                drafting today, so the author should decide now: wait for approval,
                or proceed knowing the quality cost. */}
            {preflightBlocking && (
              <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-[12px] text-slate-800" data-distillation-preflight="held">
                <p className="font-semibold text-amber-900">
                  {preflightHeld.length} example source{preflightHeld.length === 1 ? '' : 's'} on this project {preflightHeld.length === 1 ? 'is' : 'are'} not yet approved for AI drafting:
                </p>
                <ul className="mt-2 ml-4 list-disc">
                  {preflightHeld.map(h => (
                    <li key={h.id ?? h.originalFileName}>
                      <span className="font-mono text-[11px]">{h.originalFileName}</span>
                      {' — '}
                      <span className="rounded bg-amber-200 px-1 text-[10px] font-semibold uppercase tracking-widest text-amber-900">{h.status}</span>
                    </li>
                  ))}
                </ul>
                <p className="mt-2">
                  You can proceed anyway, but the drafter will skip these sources — expect gaps or style drift. There is currently no way to re-draft with newly-approved sources on this document (you would need to start a new one). Visit <a className="font-semibold text-amber-900 underline" href="/master-library/distillations" target="_blank" rel="noreferrer">Master Library → Distillations</a> to review them first.
                </p>
              </div>
            )}

            {/* Author's prompt to the AI drafter — optional by default,
                but policy.requirements.requirePurpose makes it a gate
                on the Create button. The field itself renders the same;
                the policy hint next to the label tells the author why. */}
            <AiInstructionsField
              value={aiInstructions}
              onChange={setAiInstructions}
              required={requirements.requirePurpose}
              t={t}
            />

            {policyFailed && (
              <PolicyLoadError error={policyError} retrying={policyFetching} onRetry={() => void refetchPolicy()} docTypeLabel={selectedTypeMeta?.label ?? type} />
            )}

            {/* One policy setting: with the cost limit allowed, the estimate and the limit field are shown together. */}
            {costLimitOn && (
              <CostEstimateCard
                showEstimate
                showLimit
                loading={costEstimate.isFetching}
                failed={costEstimate.isError}
                estimate={costEstimate.data}
                limit={costLimit}
                limitValid={costLimitValid}
                onLimit={setCostLimit}
              />
            )}

            {sourceIds.length > 0 && (
              <SourceCheckPanel loading={sourceCheck.isFetching} failed={sourceCheck.isError} result={sourceCheck.data} />
            )}

            {errorMsg && (
              <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700" role="alert">
                {errorMsg}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Footer — step-aware button row */}
      <div className="flex flex-none items-center justify-between gap-2 border-t border-slate-200 bg-white px-5 py-3">
        <button type="button" onClick={onCancel}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-[13px] font-semibold text-slate-700 hover:bg-slate-50">
          {t('button.cancel')}
        </button>
        <div className="flex items-center gap-2">
          {step > 1 && (
            <button type="button" onClick={back}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-[13px] font-semibold text-slate-700 hover:bg-slate-50"
              data-action="wizard-back"
            >
              {t('button.back')}
            </button>
          )}
          {/* Distinct keys: without them React reuses one <button> for Next and
              Create, flipping it to type="submit" while the Next click is still
              being handled — the browser then submits the form and the
              document is created without the user ever seeing step 4. */}
          {step < 4 ? (
            <button
              key="wizard-next"
              type="button"
              onClick={e => { e.preventDefault(); next() }}
              disabled={
                (step === 2 && !canAdvanceFromStep2) ||
                (step === 3 && !canAdvanceFromStep3)
              }
              className="rounded-md bg-blue-600 px-4 py-2 text-[13px] font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
              data-action="wizard-next"
            >
              {t('button.next')}
            </button>
          ) : (
            <button
              key="wizard-create"
              type="submit"
              disabled={!canSubmit}
              data-distillation-held={preflightBlocking || undefined}
              className={`rounded-md px-4 py-2 text-[13px] font-semibold text-white disabled:cursor-not-allowed disabled:bg-slate-300 ${preflightBlocking ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'}`}
              title={preflightBlocking ? `Proceeding will skip ${preflightHeld.length} unapproved example source${preflightHeld.length === 1 ? '' : 's'} during drafting.` : undefined}
            >
              {create.isPending
                ? t('page.new_document.creating')
                : preflightBlocking
                  ? `Create anyway — skip ${preflightHeld.length} held example${preflightHeld.length === 1 ? '' : 's'}`
                  : t('page.new_document.create_with_ai')}
            </button>
          )}
        </div>
      </div>
    </form>
  )
}

// Best Practices card — collapsible list of applicable best-practice items
// for the chosen document type. Starts collapsed when there are >2 items so
// the step doesn't scroll the user past the Next button. "Review due" items
// expand on first open regardless, since those are the ones that most want
// the writer's attention.
/** The AI drafter reads PDF, Word (.docx) and plain-text files; the rest can't be drafted from. */
function aiCanRead(src: SourceDocument): boolean {
  if (src.check?.usable === false) return false
  const ext = src.fileName.split('.').pop()?.toLowerCase() ?? ''
  const type = (src.contentType ?? '').toLowerCase()
  return type === 'application/pdf' || ['pdf', 'docx', 'txt', 'csv', 'md'].includes(ext) || type.startsWith('text/')
}

/** One source in step 2: pick it. Its Source Role (evidence / example) is shown read-only — it is set at upload. */
function SourcePickRow({ src, selected, role, onToggle }: {
  src: SourceDocument
  selected: boolean
  role: SourceRole
  onToggle: () => void
}) {
  const { t } = useTranslation()
  const { label: sourceCategoryLabel } = useSourceCategories()
  return (
    <div
      className={`rounded-md border p-2.5 ${selected ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white hover:border-slate-300'}`}
      data-source-row={src.id}
    >
      <label className="flex cursor-pointer items-start gap-2">
        <input type="checkbox" className="mt-0.5" checked={selected} onChange={onToggle} data-source-id={src.id} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-slate-900">{src.title}</span>
            {/* Its Source Role — set when the file was uploaded, not changeable here. */}
            <span
              className={`flex-none rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                role === 'evidence' ? 'border-blue-200 bg-blue-50 text-blue-700' : 'border-amber-200 bg-amber-50 text-amber-700'
              }`}
              title={t(`page.new_document.role_${role}_hint`)}
              data-source-role-badge={role}
            >
              {t(`page.new_document.role_${role}`)}
            </span>
          </span>
          <span className="block truncate text-[11px] text-slate-500">
            {sourceCategoryLabel(src.category)} · {src.fileName}
          </span>
          {src.check?.looksLikeExample && !src.check.sourceRole && (
            <span className="mt-0.5 block text-[11px] text-amber-700" data-looks-like-example>
              {t('page.new_document.looks_like_example', { reason: src.check.exampleReason ?? '' }).trim()}
            </span>
          )}
        </span>
      </label>
    </div>
  )
}

/** Step 4: the AI drafting cost estimate and the optional cost limit (policy: cost estimate on). */
function CostEstimateCard({ showEstimate, showLimit, loading, failed, estimate, limit, limitValid, onLimit }: {
  showEstimate: boolean
  showLimit: boolean
  loading: boolean
  failed: boolean
  estimate: CostEstimate | undefined
  limit: string
  limitValid: boolean
  onLimit: (v: string) => void
}) {
  const { t } = useTranslation()
  const ready = estimate && estimate.enabled && estimate.available ? estimate : null
  const currency = ready?.currency ?? ''
  const money = (n: number) => `${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 p-3 text-[12px]" data-cost-estimate>
      {showEstimate && <p className="font-semibold text-slate-900">{t('page.new_document.cost_title')}</p>}
      {showEstimate && loading && <p className="mt-1 text-slate-500">{t('page.new_document.cost_loading')}</p>}
      {showEstimate && !loading && (failed || !ready) && <p className="mt-1 text-slate-500" data-cost-estimate-state="unavailable">{t('page.new_document.cost_unavailable')}</p>}
      {showEstimate && !loading && ready && (
        <>
          <p className="mt-1 text-[14px] font-semibold text-slate-900" data-cost-estimate-range>
            {money(ready.low)} – {money(ready.high)}
          </p>
          <p className="mt-0.5 text-slate-600">
            {t('page.new_document.cost_basis', { sections: ready.basis.sections, minLow: ready.minutesLow, minHigh: ready.minutesHigh })}
          </p>
          {ready.rateMissing && <p className="mt-1 text-amber-700">{t('page.new_document.cost_rate_missing')}</p>}
        </>
      )}
      {showLimit && (
      <label className={`${showEstimate ? 'mt-3' : ''} block`} data-field="cost-limit">
        <span className="block font-medium text-slate-700">{t('page.new_document.cost_limit_label', { currency: currency || '' }).trim()}</span>
        <input
          type="number"
          min="0"
          step="any"
          value={limit}
          onChange={e => onLimit(e.currentTarget.value)}
          placeholder={ready ? String(Math.ceil(ready.high)) : ''}
          className={`mt-1 w-40 rounded-md border px-3 py-1.5 text-[13px] ${limitValid ? 'border-slate-300' : 'border-rose-400'}`}
        />
        <span className="mt-1 block text-[11px] text-slate-500">{t('page.new_document.cost_limit_hint')}</span>
      </label>
      )}
    </div>
  )
}

/** Step 4: what the source check found. Problems that block Create come first. */
function SourceCheckPanel({ loading, failed, result }: {
  loading: boolean
  failed: boolean
  result: { ok: boolean; issues: Array<{ code: string; severity: 'block' | 'warn'; message: string }> } | undefined
}) {
  const { t } = useTranslation()
  if (loading) return <p className="text-[12px] text-slate-500" data-source-check="loading">{t('page.new_document.source_check_loading')}</p>
  if (failed || !result) return <p className="text-[12px] text-slate-500" data-source-check="unavailable">{t('page.new_document.source_check_unavailable')}</p>
  const issues = [...result.issues].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'block' ? -1 : 1))
  if (issues.length === 0) {
    return (
      <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800" data-source-check="ok">
        {t('page.new_document.source_check_ok')}
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-1.5" data-source-check={result.ok ? 'warnings' : 'blocked'}>
      <p className="text-[12px] font-semibold text-slate-900">
        {result.ok ? t('page.new_document.source_check_warnings') : t('page.new_document.source_check_blocked')}
      </p>
      <ul className="flex flex-col gap-1.5">
        {issues.map((i, n) => (
          <li
            key={`${i.code}-${n}`}
            data-source-issue={i.code}
            data-severity={i.severity}
            className={`rounded-md border px-3 py-2 text-[12px] ${i.severity === 'block' ? 'border-rose-200 bg-rose-50 text-rose-800' : 'border-amber-200 bg-amber-50 text-amber-800'}`}
          >
            {i.message}
          </li>
        ))}
      </ul>
    </div>
  )
}

// Instructions for the AI drafter — appears below the "Draft with AI"
// opt-in in the NewDocument wizard. Free-text with inline helper +
// clickable example chips that prepend to the current value. 2000-char
// cap enforced server-side; the UI shows a live counter + warns at 1900.
const AI_INSTRUCTIONS_MAX = 2000
const AI_INSTRUCTIONS_WARN_AT = 1900
/** Example-chip keys — each resolves to a translated phrase via t(). The
 *  stable code identifies the chip for data-attribute telemetry; the
 *  rendered text is per-language. */
const AI_INSTRUCTIONS_EXAMPLE_KEYS = [
  'draft_japanese',
  'plain_english',
  'include_tables',
  'mhra_style',
] as const

function AiInstructionsField({ value, onChange, required = false, t }: { value: string; onChange: (v: string) => void; required?: boolean; t: TFunction }) {
  const remaining = AI_INSTRUCTIONS_MAX - value.length
  const counterTone =
    value.length > AI_INSTRUCTIONS_MAX ? 'text-rose-600' :
    value.length > AI_INSTRUCTIONS_WARN_AT ? 'text-amber-700' : 'text-slate-400'

  const prependExample = (example: string) => {
    if (value.trim().length === 0) {
      onChange(example)
      return
    }
    // Prepend as its own line so the author can keep adding directives.
    const next = `${example}\n${value}`
    onChange(next.slice(0, AI_INSTRUCTIONS_MAX))
  }

  return (
    <div
      className="flex flex-col gap-2 rounded-md border border-slate-200 bg-white p-3"
      data-ai-instructions
    >
      <div className="flex items-baseline justify-between">
        <label htmlFor="ai-instructions" className="text-[12px] font-semibold text-slate-800">
          {t('page.new_document.ai_instructions_label')}
          {required
            ? <span className="ml-2 font-semibold text-rose-600" aria-label="required">*</span>
            : <span className="ml-2 font-normal text-slate-500">{t('page.new_document.ai_instructions_optional')}</span>
          }
        </label>
        <span className={`font-mono text-[10px] ${counterTone}`} data-ai-instructions-counter>
          {t('page.new_document.ai_instructions_remaining', { count: remaining })}
        </span>
      </div>
      {required && value.trim().length === 0 && (
        <p className="text-[11px] font-semibold text-rose-700" role="alert">
          Required by policy — this doc type expects a purpose before AI drafting can start.
        </p>
      )}
      <p className="text-[12px] text-slate-600">
        {t('page.new_document.ai_instructions_help')}
      </p>
      <textarea
        id="ai-instructions"
        value={value}
        onChange={e => onChange(e.currentTarget.value.slice(0, AI_INSTRUCTIONS_MAX))}
        rows={3}
        maxLength={AI_INSTRUCTIONS_MAX}
        placeholder={t('page.new_document.ai_instructions_placeholder')}
        className="w-full resize-y rounded-md border border-slate-200 bg-white px-3 py-2 text-[13px] text-slate-900 outline-none placeholder:text-slate-400 focus:border-blue-500 focus:ring-1 focus:ring-blue-100"
        data-ai-instructions-input
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-[10px] text-slate-400 uppercase tracking-wider">{t('page.new_document.examples_label')}</span>
        {AI_INSTRUCTIONS_EXAMPLE_KEYS.map(code => {
          const label = t(`page.new_document.ai_instructions_example_${code}`)
          return (
            <button
              key={code}
              type="button"
              onClick={() => prependExample(label)}
              className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700"
              data-ai-instructions-example={code}
            >
              + {label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

// The document type's policy could not be loaded. Shown instead of quietly using the defaults, which hid the
// cost limit and showed "no policy" for a type that has one. Retry loads it again.
function PolicyLoadError({ error, retrying, onRetry, docTypeLabel }: {
  error: unknown
  retrying: boolean
  onRetry: () => void
  docTypeLabel: string
}) {
  const { t } = useTranslation()
  return (
    <div role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-[12px] text-red-800" data-policy-load-error>
      <p className="font-semibold">{t('page.new_document.policy_load_failed', { type: docTypeLabel })}</p>
      <p className="mt-1">{t('page.new_document.policy_load_failed_hint')}</p>
      <p className="mt-1 font-mono text-[11px] text-red-700" data-policy-load-error-detail>{describeApiError(error).message}</p>
      <button type="button" onClick={onRetry} disabled={retrying} data-action="retry-policy"
        className="mt-2 h-7 rounded-md border border-red-300 bg-white px-3 text-[12px] font-semibold text-red-800 hover:bg-red-100 disabled:opacity-50">
        {t('button.retry')}
      </button>
    </div>
  )
}

// DocumentTypePolicy preview — surfaces the rule-set the AI drafter +
// section rewrites will see for the chosen doc type. Read-only; admins
// edit the policy on its own screen. "No policy yet" is a valid state
// (the create call still succeeds — AI just falls back to the built-in
// behaviour) so the empty case is a neutral hint, not a warning.
function PolicyPreviewCard({
  policy,
  loading,
  docTypeLabel,
}: {
  policy:       DocumentTypePolicy | null
  loading:      boolean
  docTypeLabel: string
}) {
  if (loading) {
    return (
      <div className="rounded-md border border-dashed border-slate-200 bg-white p-3">
        <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
          AI rule-set
        </p>
        <p className="mt-1 text-[12px] text-slate-500">Loading policy…</p>
      </div>
    )
  }
  if (!policy) {
    return (
      <div className="rounded-md border border-dashed border-slate-200 bg-white p-3">
        <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">
          AI rule-set
        </p>
        <p className="mt-1 text-[12px] text-slate-500">
          No policy authored for <span className="font-semibold">{docTypeLabel}</span> yet — AI will use the built-in defaults.
        </p>
      </div>
    )
  }
  const principleCount = policy.bestPracticeDigest?.principles.length ?? 0
  const sectionRuleCount = policy.sectionRules
    ? Object.keys(policy.sectionRules).length
    : 0
  const smePromptLen = policy.body.length
  return (
    <div className="rounded-md border border-slate-200 bg-blue-50/40 p-3" data-policy-preview>
      <div className="flex items-baseline justify-between">
        <p className="font-mono text-[10px] font-semibold uppercase tracking-widest text-blue-700">
          AI rule-set
        </p>
        <span className="font-mono text-[10px] text-blue-700">v{policy.version}</span>
      </div>
      <p className="mt-1 text-[12px] text-slate-700">
        AI will use the <span className="font-semibold">{docTypeLabel}</span> policy on every draft + rewrite.
      </p>
      <ul className="mt-2 flex flex-wrap gap-1.5 text-[11px]">
        <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
          SME prompt {smePromptLen.toLocaleString()} chars
        </li>
        <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
          BP digest {principleCount === 0 ? 'none yet' : `${principleCount} principle${principleCount === 1 ? '' : 's'}`}
        </li>
        <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
          Section rules {sectionRuleCount === 0 ? 'none' : sectionRuleCount}
        </li>
        {policy.ichFramework && (
          <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
            ICH {policy.ichFramework}
          </li>
        )}
        {policy.templateId && (
          <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
            Template pinned
          </li>
        )}
        {policy.checklistTemplateId && (
          <li className="rounded-full bg-white px-2 py-0.5 text-slate-700 ring-1 ring-slate-200">
            Checklist pinned
          </li>
        )}
      </ul>
    </div>
  )
}
