// New Publication wizard — 5-step flow (2026-12-04).
//
// Mirrors the Clinical Writing "New Document" wizard but with the sources
// step reading from a unified distilled pool (Project Source Uploads +
// Master Library). The author never attaches a raw PDF; every source goes
// through the Phase 1 distillation pipeline first so the drafter consumes
// compact "STYLE REFERENCE ONLY" text blocks (facts stripped).
//
// Steps:
//   1. Type       — DB-driven cards from GET /publications/type-cards
//                   (PublicationTypePolicy current rows). Shows guideline
//                   + template readiness.
//   2. Sources    — picks from GET /projects/:id/publications/source-pool
//                   (unified distilled pool, tagged by origin). Submit
//                   blocks if any selection is non-approved.
//   3. Authors    — corresponding author + optional co-authors (R/A/C/I);
//                   ICMJE 4-criteria rows are seeded server-side on create.
//   4. Details    — title, journal, target submission date, key message.
//   5. AI         — free-text author directives + cost estimate (shown
//                   when the policy's cost-limit requirement is on).
//
// Submit → POST /projects/:id/publications → redirect to editor.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { publicationsApi } from '../../api'
import { ApiError } from '../../api/client'
import { assignableUsersApi, type AssignableUser } from '../../api/raci'
import { isPastDate, localToday } from '../../utils/formatDate'
import { PastDateError } from '../../components/ui/PastDateError'

type Step = 1 | 2 | 3 | 4 | 5
const STEP_LABELS: Record<Step, string> = {
  1: 'Publication type',
  2: 'Sources',
  3: 'Authors',
  4: 'Details',
  5: 'AI instructions',
}

type Raci = 'R' | 'A' | 'C' | 'I'
interface AuthorDraft {
  userId: string
  name:   string
  raci:   Raci
}

interface WizardProps {
  onClose?: () => void
}

export function NewPublicationWizard({ onClose }: WizardProps = {}) {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate      = useNavigate()
  const qc            = useQueryClient()

  // Wizard state -------------------------------------------------------------
  const [step, setStep] = useState<Step>(1)

  // Step 1 — type + optional guideline override (deferred #2, 2026-12-04).
  // Defaults to the type-card's pinned guidelineKey; user can override
  // before Submit. Server audits the override in publication_created.
  const [selectedDocType, setSelectedDocType] = useState<string | null>(null)
  const [guidelineOverride, setGuidelineOverride] = useState<string | null>(null)

  // Step 2 — sources
  const [selectedDistillationIds, setSelectedDistillationIds] = useState<string[]>([])

  // Step 3 — authors (corresponding + co)
  const [authors, setAuthors] = useState<AuthorDraft[]>([])

  // Step 4 — details
  const [title, setTitle]                 = useState('')
  const [journal, setJournal]             = useState('')
  const [targetSubmissionDate, setTargetSubmissionDate] = useState('')
  const [keyMessage, setKeyMessage]       = useState('')

  // Step 5 — AI
  const [aiDraft, setAiDraft]             = useState(true)
  const [aiInstructions, setAiInstructions] = useState('')
  // Deferred #3 (2026-12-04): per-publication override of
  // FEATURE_BATCH_VALIDATION. null = defer to the env flag.
  const [useBatchValidation, setUseBatchValidation] = useState<boolean | null>(null)

  // Error surfacing (per-step)
  const [submitError, setSubmitError] = useState<string | null>(null)

  // Queries ------------------------------------------------------------------

  const typeCardsQ = useQuery({
    queryKey: ['publication-type-cards'],
    queryFn:  () => publicationsApi.getTypeCards(),
    staleTime: 60_000,
  })
  const selectedCard = useMemo(
    () => typeCardsQ.data?.find(c => c.docType === selectedDocType) ?? null,
    [typeCardsQ.data, selectedDocType],
  )

  // Split a flat docType slug into (type, subtype) for the POST body.
  const docTypeParts = useMemo(() => {
    if (!selectedDocType) return { type: '', subtype: undefined as string | undefined }
    const idx = selectedDocType.indexOf('_')
    if (idx < 0) return { type: selectedDocType, subtype: undefined }
    return { type: selectedDocType.slice(0, idx), subtype: selectedDocType.slice(idx + 1) }
  }, [selectedDocType])

  const sourcePoolQ = useQuery({
    queryKey: ['publication-source-pool', projectId],
    queryFn:  () => publicationsApi.getSourcePool(projectId!),
    enabled:  !!projectId && step >= 2,
    staleTime: 30_000,
  })

  const templateCheckQ = useQuery({
    queryKey: ['publication-template-check', projectId, selectedDocType],
    queryFn:  () => publicationsApi.templateCheck(projectId!, { type: docTypeParts.type, subtype: docTypeParts.subtype }),
    enabled:  !!projectId && !!selectedDocType && step >= 1,
    staleTime: 10_000,
  })

  const costEstimateQ = useQuery({
    queryKey: ['publication-cost-estimate', projectId, selectedDocType, selectedDistillationIds.join(',')],
    queryFn:  () => publicationsApi.costEstimate(projectId!, { type: docTypeParts.type, subtype: docTypeParts.subtype, distillationIds: selectedDistillationIds }),
    enabled:  !!projectId && !!selectedDocType && step >= 5,
    staleTime: 10_000,
  })

  const assignableQ = useQuery({
    queryKey: ['assignable-users', projectId],
    queryFn:  () => assignableUsersApi.listForAssignee(projectId!),
    enabled:  !!projectId,
  })

  // Journal profiles — DB-seeded list of known journals + per-journal
  // format rules the drafter weaves into its system prompt. Fetched once
  // and cached; the wizard uses it for the datalist autocomplete + the
  // preview card beneath the journal field.
  const journalsQ = useQuery({
    queryKey: ['publication-journal-profiles'],
    queryFn:  () => publicationsApi.getJournalProfiles(),
    staleTime: 5 * 60_000,
  })
  const matchedJournalProfile = useMemo(() => {
    if (!journal.trim() || !journalsQ.data) return null
    const q = journal.trim().toLowerCase()
    return journalsQ.data.find(p => p.name.toLowerCase() === q) ?? null
  }, [journal, journalsQ.data])

  // Seed the current user as the first author on first open. Keep stable
  // if the user navigates between steps so their picks persist.
  useEffect(() => {
    if (authors.length > 0) return
    const first = assignableQ.data?.[0]
    if (!first) return
    setAuthors([{ userId: first.id, name: first.name ?? first.email ?? 'me', raci: 'R' }])
  }, [assignableQ.data, authors.length])

  // Reset the guideline override when the user picks a different type.
  // Prevents a stale override from leaking across type selections.
  useEffect(() => { setGuidelineOverride(null) }, [selectedDocType])

  // Effective guideline sent on submit — user override wins over the
  // card's pinned key, with a safe final fallback to CONSORT.
  const effectiveGuideline = guidelineOverride ?? selectedCard?.guidelineKey ?? 'CONSORT'

  // GPP-2022 compliance preview — recomputed from wizard state on every
  // render so Step 5 shows an up-to-date ceiling score.
  const gppPreview = useMemo(() => computeGppPreview({
    authors,
    sourceCount: selectedDistillationIds.length,
    keyMessage,
    targetSubmissionDate,
    guideline: effectiveGuideline,
  }), [authors, selectedDistillationIds.length, keyMessage, targetSubmissionDate, effectiveGuideline])

  // Gating -------------------------------------------------------------------

  const step1Ready = !!selectedDocType && templateCheckQ.data?.ok !== false
  // Sources are OPTIONAL (2026-12-02) — authors can start a publication
  // without attached sources and add them later. Still enforce the quality
  // rule for anything that IS selected: every selected source must be
  // 'approved' (non-approved can't go through the drafter yet).
  const step2Ready = selectedDistillationIds.every(id => sourcePoolQ.data?.find(s => s.distillationId === id)?.status === 'approved')
  const step3Ready = authors.length > 0 && authors.some(a => a.raci === 'R')
  const step4Ready = title.trim().length > 0 && (!targetSubmissionDate || !isPastDate(targetSubmissionDate))
  const step5Ready = aiInstructions.length <= 2000

  // Disable Next while async preflight hasn't resolved yet — avoids the
  // visual flash where the user clicks Next, the request lands, and the
  // button becomes retroactively disabled because the check failed.
  const nextDisabled = (
    step === 1 ? (!step1Ready || templateCheckQ.isPending || typeCardsQ.isLoading) :
    step === 2 ? (!step2Ready || sourcePoolQ.isLoading) :
    step === 3 ? !step3Ready :
    step === 4 ? !step4Ready :
                 !step5Ready
  )

  // Submit -------------------------------------------------------------------

  const createMut = useMutation({
    mutationFn: async () => {
      if (!projectId || !selectedCard) throw new Error('not_ready')
      const responsible = authors.find(a => a.raci === 'R') ?? authors[0]!
      const body = {
        projectId,
        type:      docTypeParts.type,
        ...(docTypeParts.subtype ? { subtype: docTypeParts.subtype } : {}),
        title:     title.trim(),
        guideline: effectiveGuideline,
        ...(journal.trim() ? { journal: journal.trim() } : {}),
        ...(targetSubmissionDate ? { targetSubmissionDate: new Date(targetSubmissionDate).toISOString() } : {}),
        ...(keyMessage.trim() ? { keyMessage: keyMessage.trim() } : {}),
        baaStatus: 'not_applicable',
        sourceDistillationIds: selectedDistillationIds,
        ...(aiInstructions.trim() ? { smePrompt: aiInstructions.trim() } : {}),
        aiDraft,
        ...(useBatchValidation !== null ? { useBatchValidation } : {}),
        teamRoles: authors.map(a => ({ userId: a.userId, raci: a.raci })),
        ownerId:   responsible.userId,
      }
      // publicationsApi.create expects a stricter CreatePublicationBody —
      // the backend accepts the wider wizard shape so we cast at the edge.
      return publicationsApi.create(projectId, body as unknown as Parameters<typeof publicationsApi.create>[1])
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['publications', projectId] })
      qc.invalidateQueries({ queryKey: ['publications-portfolio', projectId] })
      navigate(`/projects/${projectId}/scientific-writing/publications/${created.id}`)
      onClose?.()
    },
    onError: (err) => {
      if (err instanceof ApiError) {
        const body = err.body as { message?: string; error?: string } | null
        setSubmitError(body?.message ?? body?.error ?? err.message)
      } else {
        setSubmitError(err instanceof Error ? err.message : 'unknown_error')
      }
    },
  })

  const handleSubmit = () => {
    setSubmitError(null)
    createMut.mutate()
  }

  // Render -------------------------------------------------------------------

  // Scroll the step body back to top whenever the step changes so the
  // user always starts reading from the top (the slide panel itself does
  // not reset scroll position between steps).
  const stepBodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (stepBodyRef.current) stepBodyRef.current.scrollTop = 0
  }, [step])

  return (
    <div className="flex h-full flex-col bg-white" data-form="new-publication">
      <StepIndicator step={step} />

      <div ref={stepBodyRef} className="flex-1 overflow-y-auto px-6 py-5" data-step-body={step}>
        {step === 1 && <Step1Type cards={typeCardsQ.data ?? []} loading={typeCardsQ.isLoading} error={typeCardsQ.isError} selected={selectedDocType} onSelect={setSelectedDocType} templateCheck={templateCheckQ.data} templateChecking={templateCheckQ.isPending && !!selectedDocType} pinnedGuideline={selectedCard?.guidelineKey ?? null} guidelineOverride={guidelineOverride} setGuidelineOverride={setGuidelineOverride} />}
        {step === 2 && <Step2Sources pool={sourcePoolQ.data ?? []} loading={sourcePoolQ.isLoading} error={sourcePoolQ.isError} selected={selectedDistillationIds} onToggle={id => setSelectedDistillationIds(cur => cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id])} />}
        {step === 3 && <Step3Authors authors={authors} setAuthors={setAuthors} candidates={assignableQ.data ?? []} />}
        {step === 4 && <Step4Details title={title} setTitle={setTitle} journal={journal} setJournal={setJournal} targetSubmissionDate={targetSubmissionDate} setTargetSubmissionDate={setTargetSubmissionDate} keyMessage={keyMessage} setKeyMessage={setKeyMessage} journalProfiles={journalsQ.data ?? []} matchedProfile={matchedJournalProfile} />}
        {step === 5 && <Step5Ai aiDraft={aiDraft} setAiDraft={setAiDraft} aiInstructions={aiInstructions} setAiInstructions={setAiInstructions} costEstimate={costEstimateQ.data} card={selectedCard} useBatchValidation={useBatchValidation} setUseBatchValidation={setUseBatchValidation} gppPreview={gppPreview} />}

        {submitError && (
          <div className="mt-6 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900" role="alert" data-error="submit">
            {submitError}
          </div>
        )}
      </div>

      <FooterNav
        step={step}
        canAdvance={!nextDisabled}
        submitting={createMut.isPending}
        onBack={() => setStep(s => (s > 1 ? ((s - 1) as Step) : s))}
        onNext={() => setStep(s => (s < 5 ? ((s + 1) as Step) : s))}
        onSubmit={handleSubmit}
      />
    </div>
  )
}

// --- Header / progress / footer -----------------------------------------------

// Compact step indicator + progress bar. Replaces the old WizardHeader
// (which duplicated the SlidePanel's own title + close button) with just
// the "Step X of 5 — <label>" line and the five-pill progress bar.
function StepIndicator({ step }: { step: Step }) {
  return (
    <div className="border-b border-slate-200 bg-slate-50 px-6 py-3">
      <p className="text-[12px] font-medium text-slate-600">
        Step {step} of 5 · <span className="text-slate-900">{STEP_LABELS[step]}</span>
      </p>
      <div className="mt-2 flex gap-1">
        {([1, 2, 3, 4, 5] as Step[]).map(s => (
          <div
            key={s}
            className={`h-1 flex-1 rounded-full transition-colors ${s <= step ? 'bg-indigo-600' : 'bg-slate-200'}`}
          />
        ))}
      </div>
    </div>
  )
}

function FooterNav({
  step, canAdvance, submitting, onBack, onNext, onSubmit,
}: {
  step: Step; canAdvance: boolean; submitting: boolean
  onBack: () => void; onNext: () => void; onSubmit: () => void
}) {
  return (
    <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-3">
      <button onClick={onBack} disabled={step === 1 || submitting} data-action="wizard-back" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
        Back
      </button>
      {step < 5 ? (
        <button onClick={onNext} disabled={!canAdvance} data-action="wizard-next" className="rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50">
          Next
        </button>
      ) : (
        <button onClick={onSubmit} disabled={!canAdvance || submitting} data-action="wizard-submit" className="rounded-md bg-indigo-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50">
          {submitting ? 'Creating…' : 'Create publication'}
        </button>
      )}
    </div>
  )
}

// --- Step 1: Type ------------------------------------------------------------

// GPP-2022 preview (deferred #4, 2026-12-04). Pure client-side scorer
// over the 8 Good Publication Practice pillars the server's
// gpp/builder.ts computes post-submit. Pre-submit we know what the
// wizard has gathered; `pending` pillars (debarment check, BAA for
// case reports) flip to `pass` once the server runs them. Predicted
// score = (pass + pending) / 8 so the author sees the ceiling.
export interface GppPreviewPillar {
  key:   string
  label: string
  state: 'pass' | 'fail' | 'pending'
  hint:  string
}
export interface GppPreview {
  pillars:   GppPreviewPillar[]
  passCount: number
  pendingCount: number
  failCount: number
  predictedPct: number
}
export function computeGppPreview(args: {
  authors: AuthorDraft[]
  sourceCount: number
  keyMessage: string
  targetSubmissionDate: string
  guideline: string | null
}): GppPreview {
  const hasResponsible = args.authors.some(a => a.raci === 'R')
  const writerPresent = args.authors.length > 0
  const pillars: GppPreviewPillar[] = [
    { key: 'authorship_icmje',             label: 'ICMJE authorship',
      state: hasResponsible ? 'pending' : 'fail',
      hint:  hasResponsible ? 'Authors confirm ICMJE criteria after create' : 'Add at least one corresponding author' },
    { key: 'writing_assistance_disclosed', label: 'Writing-assistance disclosure',
      state: writerPresent ? 'pass' : 'fail',
      hint:  writerPresent ? 'Medical writer role present' : 'Add a medical writer / publication lead' },
    { key: 'trial_registration',           label: 'Trial registration / source linked',
      state: args.sourceCount > 0 ? 'pass' : 'fail',
      hint:  args.sourceCount > 0 ? `${args.sourceCount} distilled source(s) attached` : 'Attach at least one source' },
    { key: 'data_sharing_statement',       label: 'Data-sharing statement',
      state: args.keyMessage.trim() ? 'pass' : 'pending',
      hint:  args.keyMessage.trim() ? 'Key message captured' : 'Add a key message in Details, or draft a data-sharing statement after create' },
    { key: 'coi_disclosure',               label: 'COI / debarment check',
      state: 'pending',
      hint:  'Debarment check runs after create (authors tab)' },
    { key: 'timely_publication',           label: 'Timely-publication target',
      state: args.targetSubmissionDate ? 'pass' : 'pending',
      hint:  args.targetSubmissionDate ? 'Target submission date set' : 'Add a target submission date in Details' },
    { key: 'reporting_guideline',          label: 'Reporting guideline',
      state: args.guideline ? 'pass' : 'fail',
      hint:  args.guideline ? `Attached: ${args.guideline}` : 'Pick a reporting guideline in Step 1' },
    { key: 'baa_in_place',                 label: 'BAA in place',
      state: 'pass',
      hint:  'Case-report subtypes require explicit BAA (not applicable here)' },
  ]
  const passCount    = pillars.filter(p => p.state === 'pass').length
  const pendingCount = pillars.filter(p => p.state === 'pending').length
  const failCount    = pillars.filter(p => p.state === 'fail').length
  const predictedPct = Math.round(((passCount + pendingCount) / pillars.length) * 100)
  return { pillars, passCount, pendingCount, failCount, predictedPct }
}

// Common EQUATOR / ICMJE guidelines offered in the override dropdown.
// Admins can still pin any value in PublicationTypePolicy.guidelineKey;
// this list is just the UI's "well-known" options. The server accepts
// any non-empty string in Publication.guideline.
const KNOWN_GUIDELINES = ['CONSORT', 'STROBE', 'PRISMA', 'MOOSE', 'CARE', 'SPIRIT', 'ARRIVE', 'ICMJE'] as const

function Step1Type({
  cards, loading, error, selected, onSelect, templateCheck, templateChecking,
  pinnedGuideline, guidelineOverride, setGuidelineOverride,
}: {
  cards: Array<{ docType: string; label: string; guidelineKey: string | null; guidelineKeys: string[]; templateId: string | null; policyVersion: number; policyId: string; costLimitEnabled: boolean; costEstimateEnabled: boolean; referenceStyle: string; requiresSubtype: boolean }>
  loading:  boolean
  error:    boolean
  selected: string | null
  onSelect: (v: string) => void
  templateCheck: Awaited<ReturnType<typeof publicationsApi.templateCheck>> | undefined
  templateChecking: boolean
  pinnedGuideline:   string | null
  guidelineOverride: string | null
  setGuidelineOverride: (v: string | null) => void
}) {
  if (loading) return <p className="text-sm text-slate-500" data-loading="type-cards">Loading publication types…</p>
  if (error) {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900" role="alert">
        Couldn't load the publication types. Reload the page and try again, or ask an admin to check the Publication Type Policy settings.
      </div>
    )
  }
  const selectedCard = cards.find(c => c.docType === selected) ?? null
  return (
    <div>
      <label htmlFor="pub-type-select" className="mb-1 block text-sm font-medium text-slate-900">
        Publication type
      </label>
      <p className="mb-3 text-xs text-slate-500">
        The type pins the reporting guideline (CONSORT / STROBE / …) and the section template the drafter uses.
      </p>
      <select
        id="pub-type-select"
        value={selected ?? ''}
        onChange={e => { const v = e.target.value; if (v) onSelect(v) }}
        disabled={cards.length === 0}
        data-doctype-select
        className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-muted-400"
      >
        <option value="" disabled>{cards.length === 0 ? 'No publication types configured' : 'Select a publication type…'}</option>
        {cards.map(c => (
          <option key={c.docType} value={c.docType} data-doctype={c.docType}>
            {c.label}
          </option>
        ))}
      </select>

      {cards.length === 0 && (
        <div className="mt-3 rounded-md border border-warning-200 bg-warning-50 px-3 py-2 text-xs text-warning-900" data-empty="type-cards">
          No publication types are configured yet. An admin needs to add at least one Publication Type Policy via <strong>Master Library → Policies → Scientific Writing</strong> before you can create a publication here.
        </div>
      )}

      {selectedCard && (
        <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700" data-type-summary>
          <div><strong>Guideline:</strong> {selectedCard.guidelineKey ?? '— (none pinned)'}</div>
          <div className="mt-1"><strong>Template:</strong> {selectedCard.templateId ? 'parsed' : 'not yet parsed'}</div>
          <div className="mt-1"><strong>Policy version:</strong> v{selectedCard.policyVersion}</div>
        </div>
      )}

      {selected && templateChecking && (
        <div className="mt-4 text-xs text-slate-500" data-loading="template-check">Checking template readiness…</div>
      )}

      {selected && !templateChecking && templateCheck?.ok === false && (
        <div className="mt-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900" role="alert" data-error="template-check">
          <strong>Template not ready.</strong>{' '}
          {('message' in templateCheck && templateCheck.message)
            || ('reason' in templateCheck ? templateCheck.reason : 'The formatting template for this publication type has not been parsed yet. Ask an admin to upload and parse the template.')}
        </div>
      )}

      {selected && (
        <div className="mt-6 rounded-md border border-slate-200 bg-white px-4 py-3" data-field="guideline-override">
          <label className="text-xs font-medium text-slate-700" htmlFor="pub-guideline">Reporting guideline</label>
          <div className="mt-1 flex items-center gap-2">
            <select
              id="pub-guideline" name="guideline"
              value={guidelineOverride ?? pinnedGuideline ?? ''}
              onChange={e => {
                const v = e.target.value || null
                setGuidelineOverride(v === pinnedGuideline ? null : v)
              }}
              className="flex-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
            >
              {(!pinnedGuideline || !KNOWN_GUIDELINES.includes(pinnedGuideline as typeof KNOWN_GUIDELINES[number])) && pinnedGuideline && (
                <option value={pinnedGuideline}>{pinnedGuideline} (pinned)</option>
              )}
              {KNOWN_GUIDELINES.map(g => (
                <option key={g} value={g}>{g}{g === pinnedGuideline ? ' (pinned)' : ''}</option>
              ))}
            </select>
            {guidelineOverride && (
              <button
                type="button"
                onClick={() => setGuidelineOverride(null)}
                className="text-xs text-indigo-700 hover:underline"
                data-action="reset-guideline"
              >
                Reset to pinned
              </button>
            )}
          </div>
          <p className="mt-1 text-xs text-slate-500">
            {pinnedGuideline
              ? guidelineOverride && guidelineOverride !== pinnedGuideline
                ? <>Overriding the policy-pinned <strong>{pinnedGuideline}</strong>. The override is audited on create.</>
                : <>Pinned by the publication type policy. Change here only if your study warrants a different checklist.</>
              : 'No guideline pinned for this type — pick one that matches your study design.'}
          </p>
        </div>
      )}
    </div>
  )
}

// --- Step 2: Sources ---------------------------------------------------------

function Step2Sources({
  pool, loading, error, selected, onToggle,
}: {
  pool: Array<{ distillationId: string; status: string; origin: 'upload' | 'library'; title: string | null; originalFileName: string; pageCount: number | null }>
  loading:  boolean
  error:    boolean
  selected: string[]
  onToggle: (id: string) => void
}) {
  if (loading) return <p className="text-sm text-slate-500" data-loading="source-pool">Loading distilled sources…</p>
  if (error) {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900" role="alert">
        Couldn't load the distilled source pool. Reload the page and try again.
      </div>
    )
  }
  if (pool.length === 0) {
    return (
      <div className="rounded-md border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700" data-empty="source-pool">
        No distilled sources are available for this project yet. Upload PDFs to the project (Clinical Writing) or Master Library and wait for the distillation pipeline to approve them.
      </div>
    )
  }
  const selectedCount = pool.filter(p => selected.includes(p.distillationId)).length
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-slate-900">
        Attach distilled sources <span className="ml-1 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-500">optional</span>
      </h3>
      <p className="mb-4 text-sm text-slate-500">
        Every source goes through the distillation pipeline before the drafter sees it (facts stripped — style reference only).
        Pick one or more <strong>approved</strong> sources now, or skip this step and attach them later. Only approved sources are selectable.
      </p>
      <div className="mb-2 text-xs text-slate-500" data-count="selected-sources">{selectedCount} of {pool.length} selected</div>
      <ul className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white" role="list">
        {pool.map(s => (
          <li key={s.distillationId} className="flex items-start gap-3 px-4 py-3" data-source-id={s.distillationId}>
            <input
              type="checkbox"
              checked={selected.includes(s.distillationId)}
              onChange={() => onToggle(s.distillationId)}
              disabled={s.status !== 'approved'}
              aria-label={`Select ${s.title ?? s.originalFileName}`}
              className="mt-1 h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 disabled:opacity-40"
            />
            <div className="flex-1 min-w-0">
              <div className="truncate text-sm font-medium text-slate-900">{s.title ?? s.originalFileName}</div>
              <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-500">
                <span className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${s.origin === 'library' ? 'bg-sky-100 text-sky-700' : 'bg-slate-100 text-slate-700'}`}>
                  {s.origin === 'library' ? 'Master Library' : 'Project source'}
                </span>
                <StatusBadge status={s.status} />
                {s.pageCount != null && <span>{s.pageCount} pages</span>}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

function StatusBadge({ status }: { status: string }) {
  const cls = status === 'approved' ? 'bg-emerald-100 text-emerald-700'
    : status === 'awaiting_review' ? 'bg-amber-100 text-amber-800'
    : 'bg-slate-100 text-slate-600'
  const label = status === 'approved' ? 'Approved' : status === 'awaiting_review' ? 'Pending review' : status
  return <span className={`inline-flex rounded px-1.5 py-0.5 text-[10px] font-medium uppercase ${cls}`}>{label}</span>
}

// --- Step 3: Authors ---------------------------------------------------------

function Step3Authors({
  authors, setAuthors, candidates,
}: {
  authors: AuthorDraft[]
  setAuthors: (next: AuthorDraft[]) => void
  candidates: AssignableUser[]
}) {
  const updateRaci = (userId: string, raci: Raci) => {
    setAuthors(authors.map(a => a.userId === userId ? { ...a, raci } : a))
  }
  const remove = (userId: string) => setAuthors(authors.filter(a => a.userId !== userId))
  const add = (userId: string, name: string) => {
    if (authors.some(a => a.userId === userId)) return
    setAuthors([...authors, { userId, name, raci: 'C' }])
  }

  const unused = candidates.filter(c => !authors.some(a => a.userId === c.id))

  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-slate-900">Authors</h3>
      <p className="mb-4 text-sm text-slate-500">
        Pick the corresponding author (R) and co-authors. ICMJE 4-criteria rows are seeded for every author automatically; authors can confirm their criteria later in the editor.
      </p>

      <ul className="space-y-2">
        {authors.map(a => (
          <li key={a.userId} className="flex items-center gap-3 rounded-md border border-slate-200 bg-white px-3 py-2">
            <div className="flex-1 min-w-0">
              <div className="truncate text-sm font-medium text-slate-900">{a.name}</div>
              <div className="text-xs text-slate-500">{a.raci === 'R' ? 'Corresponding author' : a.raci === 'A' ? 'Accountable' : a.raci === 'C' ? 'Co-author' : 'Informed'}</div>
            </div>
            <select value={a.raci} onChange={e => updateRaci(a.userId, e.target.value as Raci)} className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm">
              <option value="R">R — Corresponding</option>
              <option value="A">A — Accountable</option>
              <option value="C">C — Co-author</option>
              <option value="I">I — Informed</option>
            </select>
            <button onClick={() => remove(a.userId)} className="text-sm text-red-700 hover:underline">Remove</button>
          </li>
        ))}
      </ul>

      {unused.length > 0 && (
        <div className="mt-4">
          <label className="text-xs font-medium text-slate-700">Add author</label>
          <select
            value=""
            onChange={e => {
              const u = unused.find(x => x.id === e.target.value)
              if (u) add(u.id, u.name ?? u.email ?? u.id)
            }}
            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
          >
            <option value="">Pick a project member…</option>
            {unused.map(u => (
              <option key={u.id} value={u.id}>{u.name ?? u.email ?? u.id}</option>
            ))}
          </select>
        </div>
      )}
    </div>
  )
}

// --- Step 4: Details ---------------------------------------------------------

function Step4Details({
  title, setTitle, journal, setJournal, targetSubmissionDate, setTargetSubmissionDate, keyMessage, setKeyMessage,
  journalProfiles, matchedProfile,
}: {
  title: string; setTitle: (v: string) => void
  journal: string; setJournal: (v: string) => void
  targetSubmissionDate: string; setTargetSubmissionDate: (v: string) => void
  keyMessage: string; setKeyMessage: (v: string) => void
  journalProfiles: Array<{ id: string; name: string; formatRules: string; wordCountCaps: { abstract?: number; manuscript?: number; discussion?: number } | null; submissionNotes: string | null }>
  matchedProfile: { id: string; name: string; formatRules: string; wordCountCaps: { abstract?: number; manuscript?: number; discussion?: number } | null; submissionNotes: string | null } | null
}) {
  const past = targetSubmissionDate && isPastDate(targetSubmissionDate)
  return (
    <div className="space-y-4">
      <div>
        <label className="text-xs font-medium text-slate-700" htmlFor="pub-title">Title <span className="text-red-600">*</span></label>
        <input id="pub-title" name="title" type="text" value={title} onChange={e => setTitle(e.target.value)} maxLength={300}
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:ring-indigo-500" />
      </div>
      <div>
        <label className="text-xs font-medium text-slate-700" htmlFor="pub-journal">Target journal</label>
        <input id="pub-journal" name="journal" type="text" value={journal} onChange={e => setJournal(e.target.value)} placeholder="e.g. New England Journal of Medicine"
          list="pub-journal-options"
          autoComplete="off"
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:ring-indigo-500" />
        <datalist id="pub-journal-options">
          {journalProfiles.map(p => <option key={p.id} value={p.name} />)}
        </datalist>
        {matchedProfile && (
          <div className="mt-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900" data-journal-profile={matchedProfile.id}>
            <div className="font-semibold">House style for {matchedProfile.name}</div>
            <div className="mt-1 whitespace-pre-line">{matchedProfile.formatRules}</div>
            {matchedProfile.wordCountCaps && (
              <div className="mt-1">
                Word caps:
                {matchedProfile.wordCountCaps.abstract   && <> abstract ≤ {matchedProfile.wordCountCaps.abstract},</>}
                {matchedProfile.wordCountCaps.manuscript && <> manuscript ≤ {matchedProfile.wordCountCaps.manuscript},</>}
                {matchedProfile.wordCountCaps.discussion && <> discussion ≤ {matchedProfile.wordCountCaps.discussion}.</>}
              </div>
            )}
            {matchedProfile.submissionNotes && (
              <div className="mt-1 italic">{matchedProfile.submissionNotes}</div>
            )}
          </div>
        )}
      </div>
      <div>
        <label className="text-xs font-medium text-slate-700" htmlFor="pub-target-date">Target submission date</label>
        <input id="pub-target-date" name="targetSubmissionDate" type="date" value={targetSubmissionDate} min={localToday()} onChange={e => setTargetSubmissionDate(e.target.value)}
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:ring-indigo-500" />
        {past && <PastDateError value={targetSubmissionDate} />}
      </div>
      <div>
        <label className="text-xs font-medium text-slate-700" htmlFor="pub-key-message">Key message (optional)</label>
        <textarea id="pub-key-message" name="keyMessage" value={keyMessage} onChange={e => setKeyMessage(e.target.value)} rows={3} maxLength={500}
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:ring-indigo-500"
          placeholder="A one-line editorial hook the drafter should weave into the Discussion."
        />
      </div>
    </div>
  )
}

// --- Step 5: AI instructions -------------------------------------------------

function Step5Ai({
  aiDraft, setAiDraft, aiInstructions, setAiInstructions, costEstimate, card,
  useBatchValidation, setUseBatchValidation, gppPreview,
}: {
  aiDraft: boolean; setAiDraft: (v: boolean) => void
  aiInstructions: string; setAiInstructions: (v: string) => void
  costEstimate: Awaited<ReturnType<typeof publicationsApi.costEstimate>> | undefined
  card: { costLimitEnabled: boolean; costEstimateEnabled: boolean } | null
  useBatchValidation: boolean | null
  setUseBatchValidation: (v: boolean | null) => void
  gppPreview: GppPreview
}) {
  const over = aiInstructions.length > 1900
  const batchLabel = useBatchValidation === null ? 'default' : useBatchValidation ? 'on' : 'off'
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <input id="aiDraft" type="checkbox" checked={aiDraft} onChange={e => setAiDraft(e.target.checked)}
          className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500" />
        <label htmlFor="aiDraft" className="text-sm text-slate-700">Draft every section with AI on create</label>
      </div>

      <div>
        <label className="text-xs font-medium text-slate-700">AI instructions (optional)</label>
        <textarea value={aiInstructions} onChange={e => setAiInstructions(e.target.value)} rows={6} maxLength={2000}
          disabled={!aiDraft}
          placeholder="e.g. Use British English, keep abstract under 250 words, cite CONSORT 2010 for the Methods section."
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm focus:border-indigo-500 focus:ring-indigo-500 disabled:bg-slate-50 disabled:text-muted-400" />
        <div className={`mt-1 text-xs ${over ? 'text-amber-700' : 'text-slate-500'}`}>
          {aiInstructions.length} / 2000 characters
        </div>
      </div>

      {/* Deferred #3 (2026-12-04) — per-publication batch-validation override. */}
      <div className="rounded-md border border-slate-200 bg-white px-4 py-3" data-field="batch-validation">
        <label className="text-xs font-medium text-slate-700" htmlFor="pub-batch-validation">Validator pass mode</label>
        <select
          id="pub-batch-validation" name="useBatchValidation"
          value={useBatchValidation === null ? '' : useBatchValidation ? 'true' : 'false'}
          onChange={e => setUseBatchValidation(e.target.value === '' ? null : e.target.value === 'true')}
          disabled={!aiDraft}
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-sm disabled:bg-slate-50 disabled:text-muted-400"
        >
          <option value="">Use deployment default</option>
          <option value="true">Batch API — ~50% off, polls up to 30 min</option>
          <option value="false">Synchronous — faster, full price</option>
        </select>
        <p className="mt-1 text-xs text-slate-500" data-value={batchLabel}>
          {useBatchValidation === null
            ? 'The validator pass follows the deployment-wide FEATURE_BATCH_VALIDATION flag.'
            : useBatchValidation
              ? 'Validator submits via the Anthropic Batch API. Holds a worker slot while polling; use when cost matters more than wall-clock time.'
              : 'Validator runs synchronously. Faster chain end-to-end; full input/output pricing.'}
        </p>
      </div>

      {card?.costEstimateEnabled && costEstimate?.enabled && (
        <CostEstimateCard estimate={costEstimate} />
      )}

      <GppPreviewCard preview={gppPreview} />
    </div>
  )
}

function GppPreviewCard({ preview }: { preview: GppPreview }) {
  const tone = preview.predictedPct >= 75 ? 'emerald' : preview.predictedPct >= 50 ? 'amber' : 'red'
  const toneClass = tone === 'emerald' ? 'border-emerald-200 bg-emerald-50' : tone === 'amber' ? 'border-amber-200 bg-amber-50' : 'border-red-200 bg-red-50'
  const dotFor = (state: GppPreviewPillar['state']) =>
    state === 'pass'    ? 'bg-emerald-500'
    : state === 'pending' ? 'bg-amber-500'
    :                     'bg-red-500'
  return (
    <div className={`rounded-md border px-4 py-3 ${toneClass}`} data-card="gpp-preview">
      <div className="flex items-baseline justify-between">
        <div className="text-sm font-semibold text-slate-900">GPP-2022 compliance preview</div>
        <div className="text-xs text-slate-700" data-value="gpp-pct">{preview.predictedPct}% predicted</div>
      </div>
      <p className="mt-1 text-xs text-slate-600">
        {preview.passCount} passing · {preview.pendingCount} pending · {preview.failCount} missing. Server builds the authoritative report after publication is created.
      </p>
      <ul className="mt-2 space-y-1">
        {preview.pillars.map(p => (
          <li key={p.key} className="flex items-center gap-2 text-xs" data-pillar={p.key} data-state={p.state}>
            <span className={`inline-block h-2 w-2 rounded-full ${dotFor(p.state)}`} aria-hidden="true" />
            <span className="font-medium text-slate-800">{p.label}</span>
            <span className="text-slate-500">— {p.hint}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function CostEstimateCard({ estimate }: { estimate: Awaited<ReturnType<typeof publicationsApi.costEstimate>> }) {
  if (!('enabled' in estimate) || !estimate.enabled) return null
  if (!('available' in estimate) || !estimate.available) {
    return (
      <div className="rounded-md border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
        Cost estimate unavailable — the publication type template isn't parsed yet.
      </div>
    )
  }
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-700">
      <div className="font-medium text-slate-900">Estimated AI draft cost</div>
      <div className="mt-1">
        ${estimate.lowUsd.toFixed(2)} – ${estimate.highUsd.toFixed(2)} USD
        <span className="ml-2 text-xs text-slate-500">({estimate.sectionCount} sections · {estimate.sourcePages} source pages)</span>
      </div>
      <div className="mt-1 text-xs text-slate-500">
        Low = cache_read hits on every section after the first; high = worst-case cache_write every call.
      </div>
    </div>
  )
}
