// Project-level Source Documents screen. One shared surface for the
// project's source-document library — reachable from the sidebar
// whenever the user is inside a project. All five module home screens
// used to carry their own "Source Documents" tab; those were removed
// 2026-12-05 because sources are a per-project asset, not per-module.
// Any module in the project uses the same pool when picking sources.
//
// Stays project-scoped on purpose (no tenant-wide library): WIP
// molecules and example documents from one team shouldn't leak to
// unrelated teams working in other projects.

import { useState } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { projectsApi } from '../../api/projects'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'
import { SlidePanel } from '../../components/ui/SlidePanel'

export function ProjectSourcesPage() {
  const { projectId } = useParams()
  const navigate = useNavigate()
  const [uploadOpen, setUploadOpen] = useState(false)

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  if (!projectId) {
    navigate('/projects', { replace: true })
    return null
  }

  const subtitle = [
    project?.shortTitle ?? '—',
    project?.therapeuticArea ?? '—',
    project?.phase ? `Phase ${project.phase}` : null,
    'Shared across all modules in this project',
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex h-full flex-col" data-screen="project-sources">
      <div className="flex flex-col gap-4 border-b border-slate-200 bg-white px-8 pt-5 pb-[22px]">
        <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
          <div className="flex flex-none flex-col gap-2">
            <div className="flex items-center gap-2.5">
              <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: '#64748B' }} />
              <h1 className="text-2xl font-bold tracking-tight text-slate-900">Source Documents</h1>
            </div>
            <p className="text-sm text-slate-500">{subtitle}</p>
            <div className="flex gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                data-action="upload-source"
                className="rounded-md bg-slate-900 px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-slate-800"
              >
                + Upload source document
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-1 items-start overflow-auto bg-slate-50 px-8 py-6">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <SourceDocumentsTab
            projectId={projectId}
            onUpload={() => setUploadOpen(true)}
          />
        </div>
      </div>

      <SlidePanel
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        title="Upload source document"
        subtitle="Parsed to NL + distilled; available to every module in this project."
        storageKey="panel-width-upload-source-project"
        minWidth={520}
        closeOnOutsideClick
      >
        {uploadOpen && projectId && (
          <UploadDocumentForm
            projectId={projectId}
            onCancel={() => setUploadOpen(false)}
            onSaved={() => setUploadOpen(false)}
          />
        )}
      </SlidePanel>
    </div>
  )
}
