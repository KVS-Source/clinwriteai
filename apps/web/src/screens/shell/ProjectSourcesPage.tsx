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
import { useTranslation } from 'react-i18next'
import { useParams, useNavigate } from 'react-router-dom'
import { SourceDocumentsTab } from '../clinical-writing/SourceDocumentsTab'
import { UploadDocumentForm } from '../clinical-writing/UploadDocument'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { useSourceAccess } from '../../hooks/useSourceAccess'

export function ProjectSourcesPage() {
  const { projectId } = useParams()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const [uploadOpen, setUploadOpen] = useState(false)
  // Uploading is for the project's PMs and authors only (the API refuses anyone else).
  const canUpload = useSourceAccess(projectId)?.canUpload === true

  if (!projectId) {
    navigate('/projects', { replace: true })
    return null
  }

  return (
    <div className="flex h-full flex-col" data-screen="project-sources">
      <div className="flex flex-col gap-2 border-b border-slate-200 bg-white px-8 pt-5 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3">
          <div className="flex items-center gap-2.5">
            <span className="h-2 w-2 flex-none rounded-full" style={{ backgroundColor: '#64748B' }} />
            <h1 className="text-2xl font-bold tracking-tight text-slate-900">Source Documents</h1>
          </div>
          {canUpload && (
          <button
            type="button"
            onClick={() => setUploadOpen(true)}
            data-action="upload-source"
            className="whitespace-nowrap rounded-md bg-slate-900 px-3.5 py-2.5 text-[13px] font-semibold text-white transition-colors hover:bg-slate-800"
          >
            + Upload source document
          </button>
          )}
        </div>
        <p className="max-w-[720px] text-[13px] text-slate-500">
          {t('page.source_documents_tab.description')}
          <span className="text-slate-400">{t('page.source_documents_tab.description_extra')}</span>
          {' '}{t('page.source_documents_tab.shared_across')}
        </p>
      </div>

      <div className="flex flex-1 items-start overflow-auto bg-slate-50 px-8 py-6">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <SourceDocumentsTab
            projectId={projectId}
            onUpload={canUpload ? () => setUploadOpen(true) : undefined}
          />
        </div>
      </div>

      <SlidePanel
        open={uploadOpen && canUpload}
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
