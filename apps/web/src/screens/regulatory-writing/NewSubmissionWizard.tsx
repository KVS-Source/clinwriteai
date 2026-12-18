// New Regulatory Submission wizard — 4-step slide-panel flow.
// Different step count from SW/MW on purpose: a regulatory submission is
// an eCTD *packaging* project, not an authored deliverable, so there's
// no title/body/AI step. title/compound/indication are derived from the
// linked source CW project at render time (see submissionShape in
// apps/api/src/modules/regulatory-writing/submissions/routes.ts).
//
// Steps:
//   1. Submission type  - IND / NDA-MAA / PSUR-PBRER / RMP-REMS /
//                         HA Response / CER / Orphan drug.
//   2. Regulatory config - target HAs (multi-select) + eCTD version +
//                          validator engine.
//   3. Source + TA      - which Module A (clinical) project this
//                         submission is built from + TA tag.
//   4. Owner            - project team member who owns it (R in RACI).
//
// Submit -> POST /projects/:id/reg-submissions -> redirect to the
// submission dashboard.

import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import type { RegSubmissionType, GatewayTarget } from '@platform/types'
import { regulatoryWritingApi } from '../../modules/regulatory-writing/api/regulatoryWriting'
import { assignableUsersApi, type AssignableUser } from '../../api/raci'
import { projectsApi } from '../../api/projects'
import { ApiError } from '../../api/client'
import { usePolicyDocTypes } from '../../hooks/usePolicyDocTypes'

type Step = 1 | 2 | 3 | 4
const STEP_LABELS: Record<Step, string> = {
  1: 'Submission type',
  2: 'Regulatory config',
  3: 'Source & TA',
  4: 'Owner',
}

const RW_PRIMARY = '#B0200D'

const TYPE_OPTIONS: { value: RegSubmissionType; label: string; description: string }[] = [
  { value: 'ind',          label: 'IND',               description: 'Investigational New Drug application.' },
  { value: 'nda-maa',      label: 'NDA / MAA',         description: 'New Drug Application (FDA) or Marketing Authorisation Application (EMA).' },
  { value: 'psur-pbrer',   label: 'PSUR / PBRER',      description: 'Periodic Safety Update / Benefit-Risk Evaluation Report.' },
  { value: 'rmp-rems',     label: 'RMP / REMS',        description: 'Risk Management Plan (EU) / Risk Evaluation & Mitigation Strategy (US).' },
  { value: 'ha-response',  label: 'HA Response',       description: 'Response to a Health Authority List of Questions.' },
  { value: 'cer',          label: 'CER',               description: 'Clinical Evaluation Report.' },
  { value: 'orphan-drug',  label: 'Orphan Drug Designation', description: 'Orphan Drug Designation application.' },
]

const HA_OPTIONS: { value: GatewayTarget; label: string; description: string }[] = [
  { value: 'fda-esg',  label: 'FDA (ESG)',       description: 'US — FDA Electronic Submissions Gateway.' },
  { value: 'ema-cesp', label: 'EMA (CESP)',      description: 'EU — Common European Submission Portal.' },
  { value: 'cdsco',    label: 'CDSCO',           description: 'India — Central Drugs Standard Control Organization.' },
  { value: 'mhra',     label: 'MHRA',            description: 'UK — Medicines & Healthcare products Regulatory Agency.' },
]

const ECTD_OPTIONS: Array<'3.2.2' | '4.0'> = ['3.2.2', '4.0']
const VALIDATOR_OPTIONS: Array<'extedo' | 'lorenz'> = ['extedo', 'lorenz']

// API body uses underscored submission types; UI uses hyphenated.
function uiToApiType(t: RegSubmissionType): string {
  return t.replace(/-/g, '_')
}

interface WizardProps {
  onClose?: () => void
}

export function NewSubmissionWizard({ onClose }: WizardProps = {}) {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate      = useNavigate()
  const qc            = useQueryClient()

  const [step, setStep] = useState<Step>(1)

  // Policy-required gate (2026-12-07): dropdown disables types without a
  // configured Regulatory policy; API refuses the create for the same reason.
  const { docTypes: policyDocTypes } = usePolicyDocTypes('D')

  // Step 1
  const [submissionType, setSubmissionType] = useState<RegSubmissionType | null>(null)

  // Step 2
  const [targetHAs,       setTargetHAs]       = useState<GatewayTarget[]>(['fda-esg'])
  const [ectdVersion,     setEctdVersion]     = useState<'3.2.2' | '4.0'>('3.2.2')
  const [validatorEngine, setValidatorEngine] = useState<'extedo' | 'lorenz'>('extedo')

  // Step 3
  const [sourceProjectId, setSourceProjectId] = useState<string>('')
  const [taTag,           setTaTag]           = useState<string>('')

  // Step 4
  const [ownerId, setOwnerId] = useState<string>('')

  const [submitError, setSubmitError] = useState<string | null>(null)

  // Scroll body to top on step change.
  const bodyRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (bodyRef.current) bodyRef.current.scrollTop = 0 }, [step])

  // Queries --------------------------------------------------------------

  const projectQ = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
    staleTime: 60_000,
  })

  // All projects the user can see — used for the source project picker.
  const allProjectsQ = useQuery({
    queryKey: ['projects'],
    queryFn:  () => projectsApi.list(),
    staleTime: 60_000,
  })

  const assignableQ = useQuery({
    queryKey: ['assignable-users', projectId],
    queryFn:  () => assignableUsersApi.list(projectId!),
    enabled:  !!projectId,
    staleTime: 60_000,
  })

  // Defaults derived from loaded data
  useEffect(() => {
    if (projectId && !sourceProjectId) setSourceProjectId(projectId)
  }, [projectId, sourceProjectId])
  useEffect(() => {
    if (projectQ.data?.therapeuticArea && !taTag) setTaTag(projectQ.data.therapeuticArea)
  }, [projectQ.data, taTag])

  const nextDisabled = useMemo(() => {
    switch (step) {
      case 1: return !submissionType
      case 2: return targetHAs.length === 0 || !ectdVersion || !validatorEngine
      case 3: return !sourceProjectId || !taTag.trim()
      case 4: return !ownerId
      default: return false
    }
  }, [step, submissionType, targetHAs, ectdVersion, validatorEngine, sourceProjectId, taTag, ownerId])

  const createMut = useMutation({
    mutationFn: async () => {
      if (!projectId || !submissionType) throw new Error('not_ready')
      // The server's createSchema expects the underscore-form type.
      // NOTE: the server's createSchema expects the DB column name
      // `targetHas` (singular), not the client type's `targetHAs`
      // (latent inconsistency in the existing code — kept for now).
      // title / compound / indication are server-derived from the
      // source project; include empty strings to satisfy the client
      // CreateSubmissionBody type.
      const body = {
        projectId,
        sourceModuleAProjectId: sourceProjectId,
        submissionType: uiToApiType(submissionType),
        targetHas: targetHAs,
        ectdVersion,
        taTag: taTag.trim(),
        validatorEngine,
        ownerId,
        title: '',
        compound: '',
        indication: '',
      }
      return regulatoryWritingApi.createSubmission(projectId, body as unknown as Parameters<typeof regulatoryWritingApi.createSubmission>[1])
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['reg-submissions', projectId] })
      navigate(`/projects/${projectId}/regulatory-writing/submissions/${created.id}`)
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

  const toggleHA = (ha: GatewayTarget) => {
    setTargetHAs(cur => cur.includes(ha) ? cur.filter(h => h !== ha) : [...cur, ha])
  }

  // Render --------------------------------------------------------------

  return (
    <div className="flex h-full flex-col bg-white" data-form="new-reg-submission">
      <StepIndicator step={step} />

      <div ref={bodyRef} className="flex-1 overflow-y-auto px-6 py-5" data-step-body={step}>
        {step === 1 && (
          <Step1Type selected={submissionType} onSelect={setSubmissionType} policyDocTypes={policyDocTypes} />
        )}
        {step === 2 && (
          <Step2Config
            targetHAs={targetHAs}
            toggleHA={toggleHA}
            ectdVersion={ectdVersion}
            setEctdVersion={setEctdVersion}
            validatorEngine={validatorEngine}
            setValidatorEngine={setValidatorEngine}
          />
        )}
        {step === 3 && (
          <Step3Source
            sourceProjectId={sourceProjectId}
            setSourceProjectId={setSourceProjectId}
            taTag={taTag}
            setTaTag={setTaTag}
            projects={allProjectsQ.data ?? []}
            projectsLoading={allProjectsQ.isLoading}
            currentProjectId={projectId ?? null}
            projectTA={projectQ.data?.therapeuticArea ?? null}
          />
        )}
        {step === 4 && (
          <Step4Owner
            ownerId={ownerId}
            setOwnerId={setOwnerId}
            candidates={assignableQ.data ?? []}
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
        onNext={() => setStep(s => (s < 4 ? ((s + 1) as Step) : s))}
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
        Step {step} of 4 · <span className="text-slate-900">{STEP_LABELS[step]}</span>
      </p>
      <div className="mt-2 flex gap-1">
        {([1, 2, 3, 4] as Step[]).map(s => (
          <div
            key={s}
            className="h-1 flex-1 rounded-full transition-colors"
            style={{ backgroundColor: s <= step ? RW_PRIMARY : '#E2E8F0' }}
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
      {step < 4 ? (
        <button onClick={onNext} disabled={!canAdvance} data-action="wizard-next" className="rounded-md px-4 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50" style={{ backgroundColor: RW_PRIMARY }}>
          Next
        </button>
      ) : (
        <button onClick={onSubmit} disabled={!canAdvance || submitting} data-action="wizard-submit" className="rounded-md px-4 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50" style={{ backgroundColor: RW_PRIMARY }}>
          {submitting ? 'Creating…' : 'Create submission'}
        </button>
      )}
    </div>
  )
}

// --- Step 1: Submission type --------------------------------------------

function Step1Type({ selected, onSelect, policyDocTypes }: {
  selected: RegSubmissionType | null
  onSelect: (v: RegSubmissionType) => void
  policyDocTypes: Set<string>
}) {
  const noneConfigured = TYPE_OPTIONS.every(t => !policyDocTypes.has(uiToApiType(t.value)))
  return (
    <div>
      <label htmlFor="type-select" className="mb-1 block text-sm font-medium text-slate-900">Submission type</label>
      <p className="mb-3 text-xs text-slate-500">
        Pins the eCTD backbone + which regulatory track the submission takes.
      </p>
      <select
        id="type-select"
        value={selected ?? ''}
        onChange={e => { const v = e.target.value; if (v) onSelect(v as RegSubmissionType) }}
        className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
      >
        <option value="" disabled>Select a submission type…</option>
        {TYPE_OPTIONS.map(t => {
          const hasPolicy = policyDocTypes.has(uiToApiType(t.value))
          return (
            <option key={t.value} value={t.value} disabled={!hasPolicy}>
              {t.label}{hasPolicy ? '' : ' — needs policy'}
            </option>
          )
        })}
      </select>

      {noneConfigured && (
        <div className="mt-3 rounded-md border border-warning-200 bg-warning-50 px-3 py-2 text-xs text-warning-900">
          No Regulatory policies authored yet. A PM must add one in <strong>Master Library → Policies → Regulatory Writing</strong> before any submission can be created here.
        </div>
      )}

      {selected && (
        <p className="mt-3 text-xs text-slate-500">
          {TYPE_OPTIONS.find(t => t.value === selected)?.description}
        </p>
      )}
    </div>
  )
}

// --- Step 2: Target HAs + eCTD + validator ------------------------------

function Step2Config({ targetHAs, toggleHA, ectdVersion, setEctdVersion, validatorEngine, setValidatorEngine }: {
  targetHAs: GatewayTarget[]
  toggleHA: (ha: GatewayTarget) => void
  ectdVersion: '3.2.2' | '4.0'
  setEctdVersion: (v: '3.2.2' | '4.0') => void
  validatorEngine: 'extedo' | 'lorenz'
  setValidatorEngine: (v: 'extedo' | 'lorenz') => void
}) {
  return (
    <div className="flex flex-col gap-5">
      <div>
        <p className="mb-1 text-sm font-medium text-slate-900">Target Health Authorities</p>
        <p className="mb-2 text-xs text-slate-500">Pick one or more. Submission package is validated against each gateway's rules.</p>
        <div className="flex flex-col gap-2">
          {HA_OPTIONS.map(ha => {
            const active = targetHAs.includes(ha.value)
            return (
              <button
                key={ha.value}
                type="button"
                onClick={() => toggleHA(ha.value)}
                aria-pressed={active}
                data-ha={ha.value}
                className="rounded-md border px-3 py-2 text-left transition-colors"
                style={{
                  borderColor:    active ? RW_PRIMARY : '#CBD5E1',
                  backgroundColor: active ? '#FFF5F5' : '#FFFFFF',
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-semibold text-slate-900">{ha.label}</span>
                  {active && <span className="rounded-full px-2 py-0.5 text-[10px] font-semibold text-white" style={{ backgroundColor: RW_PRIMARY }}>SELECTED</span>}
                </div>
                <p className="mt-0.5 text-xs text-slate-500">{ha.description}</p>
              </button>
            )
          })}
        </div>
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium text-slate-900">eCTD version</label>
        <div className="flex gap-2">
          {ECTD_OPTIONS.map(v => (
            <button
              key={v}
              type="button"
              onClick={() => setEctdVersion(v)}
              aria-pressed={ectdVersion === v}
              className="rounded-md border px-3 py-1.5 text-sm font-medium transition-colors"
              style={{
                borderColor:    ectdVersion === v ? RW_PRIMARY : '#CBD5E1',
                backgroundColor: ectdVersion === v ? '#FFF5F5' : '#FFFFFF',
                color:           ectdVersion === v ? '#8A1A0A' : '#334155',
              }}
            >
              {v}
            </button>
          ))}
        </div>
      </div>

      <div>
        <label className="mb-1 block text-sm font-medium text-slate-900">Validator engine</label>
        <p className="mb-2 text-xs text-slate-500">Which vendor's rule set runs the final package validation before gateway transmission.</p>
        <div className="flex gap-2">
          {VALIDATOR_OPTIONS.map(v => (
            <button
              key={v}
              type="button"
              onClick={() => setValidatorEngine(v)}
              aria-pressed={validatorEngine === v}
              className="rounded-md border px-3 py-1.5 text-sm font-medium transition-colors"
              style={{
                borderColor:    validatorEngine === v ? RW_PRIMARY : '#CBD5E1',
                backgroundColor: validatorEngine === v ? '#FFF5F5' : '#FFFFFF',
                color:           validatorEngine === v ? '#8A1A0A' : '#334155',
              }}
            >
              {v.toUpperCase()}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

// --- Step 3: Source + TA ------------------------------------------------

function Step3Source({ sourceProjectId, setSourceProjectId, taTag, setTaTag, projects, projectsLoading, currentProjectId, projectTA }: {
  sourceProjectId: string
  setSourceProjectId: (v: string) => void
  taTag: string
  setTaTag: (v: string) => void
  projects: Array<{ id: string; shortTitle?: string; name: string; therapeuticArea?: string | null }>
  projectsLoading: boolean
  currentProjectId: string | null
  projectTA: string | null
}) {
  return (
    <div className="flex flex-col gap-5">
      <div>
        <label htmlFor="src-select" className="mb-1 block text-sm font-medium text-slate-900">Source Clinical Writing project</label>
        <p className="mb-2 text-xs text-slate-500">
          The Module A project this submission is built from. Title, compound and indication come from here. Defaults to the current project.
        </p>
        {projectsLoading ? (
          <p className="text-sm text-slate-500">Loading projects…</p>
        ) : (
          <select
            id="src-select"
            value={sourceProjectId}
            onChange={e => setSourceProjectId(e.target.value)}
            className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
          >
            {projects.map(p => (
              <option key={p.id} value={p.id}>
                {p.shortTitle ?? p.name}{p.id === currentProjectId ? ' (current)' : ''}
              </option>
            ))}
          </select>
        )}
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
            Current project TA is <strong>{projectTA}</strong>.{' '}
            <button type="button" onClick={() => setTaTag(projectTA)} className="font-semibold text-indigo-700 hover:underline">Use project TA</button>
          </p>
        )}
      </div>
    </div>
  )
}

// --- Step 4: Owner ------------------------------------------------------

function Step4Owner({ ownerId, setOwnerId, candidates }: {
  ownerId: string
  setOwnerId: (v: string) => void
  candidates: AssignableUser[]
}) {
  return (
    <div>
      <label htmlFor="owner-select" className="mb-1 block text-sm font-medium text-slate-900">Submission owner</label>
      <p className="mb-2 text-xs text-slate-500">Responsible for the submission (R in RACI).</p>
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
  )
}
