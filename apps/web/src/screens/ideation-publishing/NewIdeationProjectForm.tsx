// New Ideation Project — minimal single-panel form rendered inside a
// slide panel from IdeationPublishingHome. IP's create endpoint only
// accepts sourceType + taTag (title / compound / indication are
// derived server-side), so a multi-step wizard would be ceremony with
// no content. Kept to one panel on purpose.
//
// POST /projects/:projectId/ideation-projects → redirect to the
// new ideation project's dashboard.

import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from 'react-router-dom'
import { ideationPublishingApi } from '../../modules/ideation-publishing/api/ideationPublishing'
import { projectsApi } from '../../api/projects'
import { ApiError } from '../../api/client'

const IP_PRIMARY       = '#D97706'
const IP_PRIMARY_HOVER = '#B45309'

const SOURCE_OPTIONS: Array<{ value: 'master-library' | 'upload'; label: string; description: string }> = [
  {
    value:       'master-library',
    label:       'Master Library',
    description: 'Content cards are generated from approved snippets in the Master Library (claims, safety language, boilerplate). Fast path; stays tenant-consistent.',
  },
  {
    value:       'upload',
    label:       'Upload sources',
    description: 'Content cards are generated from source PDFs you upload to this project. Sources are parsed to NL + distilled first (same pipeline the other modules use).',
  },
]

interface Props {
  onCancel?: () => void
  onCreated?: (ideationProjectId: string) => void
}

export function NewIdeationProjectForm({ onCancel, onCreated }: Props) {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate      = useNavigate()
  const qc            = useQueryClient()

  const [sourceType, setSourceType] = useState<'master-library' | 'upload'>('master-library')
  const [taTag,      setTaTag]      = useState<string>('')
  const [submitError, setSubmitError] = useState<string | null>(null)

  const projectQ = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
    staleTime: 60_000,
  })
  useEffect(() => {
    if (projectQ.data?.therapeuticArea && !taTag) setTaTag(projectQ.data.therapeuticArea)
  }, [projectQ.data, taTag])

  const createMut = useMutation({
    mutationFn: async () => {
      if (!projectId) throw new Error('not_ready')
      return ideationPublishingApi.createProject(projectId, {
        projectId,
        sourceType,
        taTag: taTag.trim(),
        // Server ignores these but the shared type requires them.
        title:      '',
        compound:   '',
        indication: '',
      })
    },
    onSuccess: (created) => {
      qc.invalidateQueries({ queryKey: ['ideation-projects', projectId] })
      if (onCreated) onCreated(created.id)
      else navigate(`/projects/${projectId}/ideation-publishing/projects/${created.id}`)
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

  const canSubmit = sourceType && taTag.trim().length > 0 && !createMut.isPending

  const handleSubmit = () => {
    setSubmitError(null)
    createMut.mutate()
  }

  return (
    <div className="flex h-full flex-col bg-white" data-form="new-ideation-project">
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <p className="mb-5 text-xs text-slate-500">
          An ideation project is a container for content cards (KOL briefs, patient stories, press releases…). Pick where the cards' source material comes from; the project tracks approval flow across its artefacts.
        </p>

        <div className="mb-5">
          <p className="mb-2 text-sm font-medium text-slate-900">Source material</p>
          <div className="flex flex-col gap-2">
            {SOURCE_OPTIONS.map(opt => {
              const active = sourceType === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSourceType(opt.value)}
                  aria-pressed={active}
                  data-source-type={opt.value}
                  className="rounded-md border px-4 py-3 text-left transition-colors"
                  style={{
                    borderColor:    active ? IP_PRIMARY : '#CBD5E1',
                    backgroundColor: active ? '#FFFBEB' : '#FFFFFF',
                  }}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-900">{opt.label}</span>
                    {active && (
                      <span className="rounded-full px-2 py-0.5 text-[10px] font-semibold text-white" style={{ backgroundColor: IP_PRIMARY }}>
                        SELECTED
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-slate-500">{opt.description}</p>
                </button>
              )
            })}
          </div>
        </div>

        <div className="mb-5">
          <label htmlFor="ta-input" className="mb-1 block text-sm font-medium text-slate-900">Therapeutic area</label>
          <input
            id="ta-input"
            type="text"
            value={taTag}
            onChange={e => setTaTag(e.target.value)}
            placeholder="Oncology, Cardiometabolic, …"
            className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
          />
          {projectQ.data?.therapeuticArea && taTag !== projectQ.data.therapeuticArea && (
            <p className="mt-1 text-xs text-slate-500">
              Project TA is <strong>{projectQ.data.therapeuticArea}</strong>.{' '}
              <button type="button" onClick={() => setTaTag(projectQ.data!.therapeuticArea!)} className="font-semibold text-indigo-700 hover:underline">
                Use project TA
              </button>
            </p>
          )}
        </div>

        {submitError && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-900" role="alert">
            {submitError}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50 px-6 py-3">
        <button
          type="button"
          onClick={onCancel}
          disabled={createMut.isPending}
          className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleSubmit}
          disabled={!canSubmit}
          data-action="create-ideation-project"
          className="rounded-md px-4 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          style={{ backgroundColor: IP_PRIMARY, borderColor: IP_PRIMARY_HOVER }}
        >
          {createMut.isPending ? 'Creating…' : 'Create ideation project'}
        </button>
      </div>
    </div>
  )
}
