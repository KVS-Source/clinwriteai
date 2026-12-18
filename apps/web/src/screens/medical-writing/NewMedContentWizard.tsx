// New Medical-Content wizard — 5-step slide-panel flow matching the
// Scientific Writing wizard shape. Replaces the single-page
// NewMedContent form the demo carried.
//
// Steps:
//   1. Type       — DB-driven from MedContentTypePolicy current rows
//                   with hardcoded 7-type fallback when no policy exists.
//   2. Track      — compliance track (MLR promotional / non-promotional /
//                   CME / Advisory). Auto-defaulted from the policy.
//   3. Sources    — picks from /projects/:id/publications/source-pool
//                   (unified distilled pool, shared with SW wizard).
//                   Submit blocks on non-approved selections.
//   4. Owner +
//      audience   — owner (project team member) + target audience chips
//                   + channels.
//   5. Details +
//      AI         — title, TA (defaults to project), AI directives,
//                   optional expiry note.
//
// Submit → POST /projects/:id/med-content → redirect to editor.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import type { MedContentType, ComplianceTrack } from '@platform/types'
import { medContentApi } from '../../modules/medical-writing/api/medContent'
import { publicationsApi } from '../../api'
import { assignableUsersApi, type AssignableUser } from '../../api/raci'
import { platformApi } from '../../platform/api/platformApi'
import { projectsApi } from '../../api/projects'
import { ApiError } from '../../api/client'

type Step = 1 | 2 | 3 | 4 | 5
const STEP_LABELS: Record<Step, string> = {
  1: 'Content type',
  2: 'Compliance track',
  3: 'Sources',
  4: 'Owner & audience',
  5: 'Details & AI',
}

const MW_PRIMARY       = '#7C3AED'

// UI → API type maps. UI uses hyphenated; API/DB use underscored.
const UI_TYPES: { value: MedContentType; label: string; description: string }[] = [
  { value: 'hcp-slide-deck',   label: 'HCP Slide Deck',              description: 'Scientific / promotional deck for HCPs — MLR gated.' },
  { value: 'mi-letter',        label: 'Medical Information Letter',  description: 'Response to an unsolicited HCP MI query.' },
  { value: 'pil',              label: 'Patient Information Leaflet', description: 'Patient-facing — FK Grade ≤ 8 enforced.' },
  { value: 'cme-module',       label: 'CME Module',                  description: 'ACCME / EACCME-compliant education module.' },
  { value: 'disease-dossier',  label: 'Disease / Drug Dossier',      description: 'Comprehensive dossier for formulary or KOL.' },
  { value: 'eu-ctr-pls',       label: 'EU CTR Plain Language Summary', description: 'EU CTR Art 37 PLS — patient-facing.' },
  { value: 'advisory-report',  label: 'Advisory Board Report',       description: 'Captured KOL ad-board insights + outputs.' },
]

const TRACK_OPTIONS: { value: ComplianceTrack | string; label: string; description: string }[] = [
  { value: 'promotional',     label: 'MLR — Promotional',       description: 'Default. HCP-facing promotional content. Full MLR.' },
  { value: 'non_promotional', label: 'MLR — Non-promotional',   description: 'Scientific exchange, MI responses.' },
  { value: 'cme',             label: 'ACCME / CME',             description: 'Independent CME — ACCME fair-balance rules apply.' },
  { value: 'advisory',        label: 'Advisory',                description: 'KOL advisory boards — AI insights capture.' },
]

const AUDIENCE_CHIPS = ['HCP', 'Patient', 'Payer', 'Caregiver'] as const
const CHANNEL_CHIPS  = ['Email', 'HCP portal', 'Congress', 'Website', 'Print'] as const

function docTypeToUiType(docType: string): MedContentType | null {
  const hyphenated = docType.replace(/_/g, '-') as MedContentType
  return UI_TYPES.some(t => t.value === hyphenated) ? hyphenated : null
}

interface WizardProps {
  onClose?: () => void
}

export function NewMedContentWizard({ onClose }: WizardProps = {}) {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate      = useNavigate()
  const qc            = useQueryClient()

  const [step, setStep] = useState<Step>(1)

  // Step 1 — content type + the picked MedContentTypePolicy (if any).
  const [selectedType, setSelectedType] = useState<MedContentType | null>(null)

  // Step 2 — compliance track.
  const [track, setTrack] = useState<string>('promotional')

  // Step 3 — source distillation picks.
  const [selectedDistillationIds, setSelectedDistillationIds] = useState<string[]>([])

  // Step 4 — owner + audience + channels.
  const [ownerId,   setOwnerId]   = useState<string>('')
  const [audience,  setAudience]  = useState<string[]>([])
  const [channels,  setChannels]  = useState<string[]>([])

  // Step 5 — title + TA + AI.
  const [title,          setTitle]          = useState('')
  const [taTag,          setTaTag]          = useState('')
  const [aiInstructions, setAiInstructions] = useState('')

  const [submitError, setSubmitError] = useState<string | null>(null)

  // Scroll back to top on step change.
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [step])

  // Queries ---------------------------------------------------------------

  const policiesQ = useQuery({
    queryKey: ['med-content-type-policies'],
    queryFn:  () => platformApi.listMedContentTypePolicies(),
    staleTime: 60_000,
  })
  const policies = policiesQ.data?.policies ?? []

  const sourcePoolQ = useQuery({
    queryKey: ['source-pool', projectId],
    queryFn:  () => publicationsApi.getSourcePool(projectId!),
    enabled:  !!projectId,
    staleTime: 30_000,
  })

  const assignableQ = useQuery({
    queryKey: ['assignable-users', projectId],
    queryFn:  () => assignableUsersApi.list(projectId!),
    enabled:  !!projectId,
    staleTime: 60_000,
  })

  const projectQ = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
    staleTime: 60_000,
  })

  // Default TA to project's TA once it loads.
  useEffect(() => {
    if (projectQ.data?.therapeuticArea && !taTag) {
      setTaTag(projectQ.data.therapeuticArea)
    }
  }, [projectQ.data, taTag])

  // When the user picks a type that corresponds to a MedContentTypePolicy,
  // preset the compliance track from the policy.
  useEffect(() => {
    if (!selectedType) return
    const policyDocType = selectedType.replace(/-/g, '_')
    const match = policies.find(p => p.docType === policyDocType && p.isCurrent)
    if (match?.complianceTrack) setTrack(match.complianceTrack)
  }, [selectedType, policies])

  // Derived ---------------------------------------------------------------

  const selectedCard = useMemo(() => {
    if (!selectedType) return null
    const policyDocType = selectedType.replace(/-/g, '_')
    return policies.find(p => p.docType === policyDocType && p.isCurrent) ?? null
  }, [selectedType, policies])

  const configuredTypes = useMemo(() => {
    const out: MedContentType[] = []
    for (const p of policies.filter(x => x.isCurrent)) {
      const t = docTypeToUiType(p.docType)
      if (t && !out.includes(t)) out.push(t)
    }
    return out
  }, [policies])

  // Policy-required gate (2026-12-07): only types with a configured policy are
  // creatable. No fallback to the full UI_TYPES list — the API refuses the
  // create anyway (require-policy.ts). When no policies exist the dropdown is
  // empty and the warning banner tells the PM to author one.
  const availableTypes = useMemo(() => {
    return UI_TYPES.filter(t => configuredTypes.includes(t.value))
  }, [configuredTypes])

  const nextDisabled = useMemo(() => {
    switch (step) {
      case 1: return !selectedType
      case 2: return !track
      case 3: {
        if (selectedDistillationIds.length === 0) return true
        const pool = sourcePoolQ.data ?? []
        const picks = pool.filter(p => selectedDistillationIds.includes(p.distillationId))
        return picks.some(p => p.status !== 'approved')
      }
      case 4: return !ownerId || audience.length === 0
      case 5: return !title.trim() || !taTag.trim()
      default: return false
    }
  }, [step, selectedType, track, selectedDistillationIds, sourcePoolQ.data, ownerId, audience, title, taTag])

  // Mutation --------------------------------------------------------------

  const createMut = useMutation({
    mutationFn: async () => {
      if (!projectId || !selectedType) throw new Error('not_ready')
      const body = {
        type:                  selectedType,
        title:                 title.trim(),
        complianceTrack:       track as ComplianceTrack,
        taTag:                 taTag.trim(),
        channels,
        targetAudience:        audience,
        ownerId:               ownerId || undefined,
        sourceDistillationIds: selectedDistillationIds,
      }
      return medContentApi.create(projectId, body as Parameters<typeof medContentApi.create>[1])
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['medContent', projectId] })
      navigate(`/projects/${projectId}/medical-writing/content/${created.id}`)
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

  // Toggle helpers --------------------------------------------------------

  const toggleId = (list: string[], id: string): string[] =>
    list.includes(id) ? list.filter(x => x !== id) : [...list, id]

  // Render ---------------------------------------------------------------

  return (
    <div className="flex h-full flex-col bg-white" data-form="new-med-content">
      <StepIndicator step={step} />

      <div ref={bodyRef} className="flex-1 overflow-y-auto px-6 py-5" data-step-body={step}>
        {step === 1 && (
          <Step1Type
            available={availableTypes}
            selected={selectedType}
            onSelect={setSelectedType}
            card={selectedCard}
            noPoliciesConfigured={policies.length === 0}
          />
        )}
        {step === 2 && (
          <Step2Track
            value={track}
            onChange={setTrack}
            pinnedFromPolicy={selectedCard?.complianceTrack ?? null}
          />
        )}
        {step === 3 && (
          <Step3Sources
            pool={sourcePoolQ.data ?? []}
            loading={sourcePoolQ.isLoading}
            error={sourcePoolQ.isError}
            selected={selectedDistillationIds}
            onToggle={id => setSelectedDistillationIds(cur => toggleId(cur, id))}
          />
        )}
        {step === 4 && (
          <Step4OwnerAudience
            ownerId={ownerId}
            setOwnerId={setOwnerId}
            audience={audience}
            setAudience={setAudience}
            channels={channels}
            setChannels={setChannels}
            candidates={assignableQ.data ?? []}
          />
        )}
        {step === 5 && (
          <Step5Details
            title={title}
            setTitle={setTitle}
            taTag={taTag}
            setTaTag={setTaTag}
            projectTA={projectQ.data?.therapeuticArea ?? null}
            aiInstructions={aiInstructions}
            setAiInstructions={setAiInstructions}
          />
        )}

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

// --- Header ------------------------------------------------------------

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
            className="h-1 flex-1 rounded-full transition-colors"
            style={{ backgroundColor: s <= step ? MW_PRIMARY : '#E2E8F0' }}
          />
        ))}
      </div>
    </div>
  )
}

function FooterNav({ step, canAdvance, submitting, onBack, onNext, onSubmit }: {
  step: Step; canAdvance: boolean; submitting: boolean
  onBack: () => void; onNext: () => void; onSubmit: () => void
}) {
  return (
    <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-3">
      <button onClick={onBack} disabled={step === 1 || submitting} data-action="wizard-back" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
        Back
      </button>
      {step < 5 ? (
        <button onClick={onNext} disabled={!canAdvance} data-action="wizard-next" className="rounded-md px-4 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50" style={{ backgroundColor: MW_PRIMARY }}>
          Next
        </button>
      ) : (
        <button onClick={onSubmit} disabled={!canAdvance || submitting} data-action="wizard-submit" className="rounded-md px-4 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50" style={{ backgroundColor: MW_PRIMARY }}>
          {submitting ? 'Creating…' : 'Create content item'}
        </button>
      )}
    </div>
  )
}

// --- Step 1: Type ------------------------------------------------------

function Step1Type({ available, selected, onSelect, card, noPoliciesConfigured }: {
  available: typeof UI_TYPES
  selected: MedContentType | null
  onSelect: (v: MedContentType) => void
  card: ReturnType<typeof useMemo<null | { id: string; docType: string; version: number; complianceTrack: string | null; templateId: string | null }>> | null
  noPoliciesConfigured: boolean
}) {
  return (
    <div>
      <label htmlFor="med-type-select" className="mb-1 block text-sm font-medium text-slate-900">Content type</label>
      <p className="mb-3 text-xs text-slate-500">
        The type pins the Medical Content Policy. Patient-facing types enforce FK-grade gating; CME types take the ACCME track.
      </p>
      <select
        id="med-type-select"
        value={selected ?? ''}
        onChange={e => { const v = e.target.value; if (v) onSelect(v as MedContentType) }}
        disabled={available.length === 0}
        data-type-select
        className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-muted-400"
      >
        <option value="" disabled>Select a content type…</option>
        {available.map(t => (
          <option key={t.value} value={t.value}>{t.label}</option>
        ))}
      </select>

      {noPoliciesConfigured && (
        <div className="mt-3 rounded-md border border-warning-200 bg-warning-50 px-3 py-2 text-xs text-warning-900">
          No Medical Content Policies authored yet. A PM must add one in <strong>Master Library → Policies → Medical Writing</strong> before any content item can be created here.
        </div>
      )}

      {selected && (
        <p className="mt-3 text-xs text-slate-500">
          {UI_TYPES.find(t => t.value === selected)?.description}
        </p>
      )}

      {selected && card && (
        <div className="mt-4 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
          <div><strong>Policy version:</strong> v{card.version}</div>
          <div className="mt-1"><strong>Template:</strong> {card.templateId ? 'pinned' : 'not pinned'}</div>
          {card.complianceTrack && (
            <div className="mt-1"><strong>Default compliance track:</strong> {card.complianceTrack}</div>
          )}
        </div>
      )}
    </div>
  )
}

// --- Step 2: Track -----------------------------------------------------

function Step2Track({ value, onChange, pinnedFromPolicy }: {
  value: string
  onChange: (v: string) => void
  pinnedFromPolicy: string | null
}) {
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-slate-900">Compliance track</h3>
      <p className="mb-4 text-sm text-slate-500">
        Determines the review workflow (MLR vs ACCME) and which rules the drafter + validator apply.
      </p>
      <div className="flex flex-col gap-2">
        {TRACK_OPTIONS.map(opt => {
          const isPinned = pinnedFromPolicy === opt.value
          const isActive = value === opt.value
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => onChange(opt.value)}
              aria-pressed={isActive}
              data-track={opt.value}
              className="w-full rounded-md border px-4 py-3 text-left transition-colors"
              style={{
                borderColor:    isActive ? MW_PRIMARY : '#CBD5E1',
                backgroundColor: isActive ? '#F5F3FF' : '#FFFFFF',
              }}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-900">{opt.label}</span>
                {isPinned && (
                  <span className="rounded-full bg-slate-900 px-2 py-0.5 text-[10px] font-semibold text-white">PINNED</span>
                )}
              </div>
              <p className="mt-0.5 text-xs text-slate-500">{opt.description}</p>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// --- Step 3: Sources ---------------------------------------------------

function Step3Sources({ pool, loading, error, selected, onToggle }: {
  pool: Array<{ distillationId: string; status: string; origin: 'upload' | 'library'; title: string | null; originalFileName: string; pageCount: number | null }>
  loading: boolean
  error:   boolean
  selected: string[]
  onToggle: (id: string) => void
}) {
  if (loading) return <p className="text-sm text-slate-500">Loading source pool…</p>
  if (error)   return <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">Couldn't load the source pool. Reload and try again.</div>
  if (pool.length === 0) {
    return (
      <div className="rounded-md border border-warning-200 bg-warning-50 px-4 py-3 text-sm text-warning-900">
        No distilled sources yet. Upload one via <strong>Source Documents</strong> (sidebar) and the New Content Item wizard will see it once distillation finishes.
      </div>
    )
  }
  return (
    <div>
      <h3 className="mb-2 text-sm font-medium text-slate-900">Sources for the AI drafter</h3>
      <p className="mb-4 text-sm text-slate-500">
        Pick one or more approved distilled sources from this project's library. Non-approved rows (awaiting review / distilling) block submission until the Author signs off.
      </p>
      <div className="flex flex-col gap-2">
        {pool.map(src => {
          const isActive = selected.includes(src.distillationId)
          const isApproved = src.status === 'approved'
          return (
            <button
              key={src.distillationId}
              type="button"
              onClick={() => onToggle(src.distillationId)}
              aria-pressed={isActive}
              data-source-id={src.distillationId}
              className="rounded-md border px-3 py-2 text-left transition-colors"
              style={{
                borderColor:    isActive ? MW_PRIMARY : '#CBD5E1',
                backgroundColor: isActive ? '#F5F3FF' : '#FFFFFF',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-semibold text-slate-900">
                    {src.title || src.originalFileName}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-500">
                    {src.origin === 'upload' ? 'Project upload' : 'Master Library'}
                    {src.pageCount ? ` · ${src.pageCount} pages` : ''}
                  </div>
                </div>
                <span
                  className="ml-3 flex-none rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{
                    backgroundColor: isApproved ? '#F0FDF4' : '#FFFBEB',
                    color:            isApproved ? '#15803D' : '#B45309',
                  }}
                >
                  {src.status.replace(/-/g, ' ')}
                </span>
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// --- Step 4: Owner + audience + channels -------------------------------

function Step4OwnerAudience({ ownerId, setOwnerId, audience, setAudience, channels, setChannels, candidates }: {
  ownerId: string
  setOwnerId: (v: string) => void
  audience: string[]
  setAudience: (v: string[]) => void
  channels: string[]
  setChannels: (v: string[]) => void
  candidates: AssignableUser[]
}) {
  const toggle = (arr: string[], item: string): string[] =>
    arr.includes(item) ? arr.filter(x => x !== item) : [...arr, item]
  return (
    <div className="flex flex-col gap-5">
      <div>
        <label htmlFor="owner-select" className="mb-1 block text-sm font-medium text-slate-900">Owner</label>
        <p className="mb-2 text-xs text-slate-500">Who is responsible for the content item (R in RACI terms).</p>
        <select
          id="owner-select"
          value={ownerId}
          onChange={e => setOwnerId(e.target.value)}
          className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        >
          <option value="" disabled>Select an owner…</option>
          {candidates.map(c => (
            <option key={c.id} value={c.id}>{c.name}{c.projectRole ? ` · ${c.projectRole}` : ''}</option>
          ))}
        </select>
      </div>

      <div>
        <p className="mb-1 text-sm font-medium text-slate-900">Target audience</p>
        <p className="mb-2 text-xs text-slate-500">Pick one or more.</p>
        <div className="flex flex-wrap gap-2">
          {AUDIENCE_CHIPS.map(a => {
            const active = audience.includes(a)
            return (
              <button
                key={a}
                type="button"
                onClick={() => setAudience(toggle(audience, a))}
                aria-pressed={active}
                data-audience={a}
                className="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                style={{
                  borderColor:    active ? MW_PRIMARY : '#CBD5E1',
                  backgroundColor: active ? '#F5F3FF' : '#FFFFFF',
                  color:           active ? '#5B21B6' : '#334155',
                }}
              >
                {a}
              </button>
            )
          })}
        </div>
      </div>

      <div>
        <p className="mb-1 text-sm font-medium text-slate-900">Channels</p>
        <p className="mb-2 text-xs text-slate-500">Where will this content be distributed? Optional.</p>
        <div className="flex flex-wrap gap-2">
          {CHANNEL_CHIPS.map(c => {
            const active = channels.includes(c)
            return (
              <button
                key={c}
                type="button"
                onClick={() => setChannels(toggle(channels, c))}
                aria-pressed={active}
                data-channel={c}
                className="rounded-full border px-3 py-1 text-xs font-medium transition-colors"
                style={{
                  borderColor:    active ? MW_PRIMARY : '#CBD5E1',
                  backgroundColor: active ? '#F5F3FF' : '#FFFFFF',
                  color:           active ? '#5B21B6' : '#334155',
                }}
              >
                {c}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// --- Step 5: Details + AI ----------------------------------------------

function Step5Details({ title, setTitle, taTag, setTaTag, projectTA, aiInstructions, setAiInstructions }: {
  title: string
  setTitle: (v: string) => void
  taTag: string
  setTaTag: (v: string) => void
  projectTA: string | null
  aiInstructions: string
  setAiInstructions: (v: string) => void
}) {
  return (
    <div className="flex flex-col gap-4">
      <div>
        <label htmlFor="title-input" className="mb-1 block text-sm font-medium text-slate-900">Title</label>
        <input
          id="title-input"
          type="text"
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder="e.g. Ibuprofen HCP slide deck — Pain Management Congress 2027"
          className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        />
      </div>
      <div>
        <label htmlFor="ta-input" className="mb-1 block text-sm font-medium text-slate-900">Therapeutic area</label>
        <input
          id="ta-input"
          type="text"
          value={taTag}
          onChange={e => setTaTag(e.target.value)}
          className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        />
        {projectTA && taTag !== projectTA && (
          <p className="mt-1 text-xs text-slate-500">
            Project TA is <strong>{projectTA}</strong>.{' '}
            <button type="button" onClick={() => setTaTag(projectTA)} className="font-semibold text-indigo-700 hover:underline">
              Use project TA
            </button>
          </p>
        )}
      </div>
      <div>
        <label htmlFor="ai-input" className="mb-1 block text-sm font-medium text-slate-900">AI instructions <span className="font-normal text-slate-400">(optional)</span></label>
        <p className="mb-2 text-xs text-slate-500">
          Free-text directives the drafter picks up on every section call for this item (tone, structural hints, specific claims to foreground).
        </p>
        <textarea
          id="ai-input"
          value={aiInstructions}
          onChange={e => setAiInstructions(e.target.value)}
          rows={5}
          placeholder="e.g. Keep sentences short for busy HCPs. Lead the Efficacy section with the Phase III primary endpoint."
          className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        />
      </div>
    </div>
  )
}
