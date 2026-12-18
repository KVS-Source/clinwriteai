// Every page under /projects/:projectId. A project the signed-in user can't see (the API answers 404, so that
// it doesn't say whether it exists) shows a "not available" message with a way back to their projects, instead
// of each page rendering empty: a blank Clinical Writing page with "0 documents" looked like a loading fault.
// This is how a user can land on one: an old bookmark or a shared link, or the sign-in page sending them back
// to the page that was open when the previous person's session ended.
//
// Pages render as usual while the project loads; they read the same ['project', id] query, so nothing is fetched
// twice. Other failures (server busy, offline) are left to the pages, which retry.

import { Link, Outlet, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { projectsApi } from '../../api/projects'
import { ApiError } from '../../api/client'

export function ProjectAccessGate() {
  const { t } = useTranslation()
  const { projectId } = useParams()
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
    retry:    (failures, err) => !(err instanceof ApiError && err.status === 404) && failures < 1,
  })
  const noAccess = project.error instanceof ApiError && project.error.status === 404
  if (!noAccess) return <Outlet />
  return (
    <div className="flex h-full items-start justify-center bg-slate-50 px-8 py-16" data-project-unavailable>
      <div role="alert" className="max-w-md rounded-lg border border-slate-200 bg-white p-6 text-center">
        <h1 className="text-[16px] font-bold text-slate-900">{t('component.project_access.title')}</h1>
        <p className="mt-2 text-[13px] text-slate-600">{t('component.project_access.body')}</p>
        <Link to="/projects" className="mt-4 inline-block rounded-md bg-slate-900 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-slate-800" data-action="go-to-projects">
          {t('component.project_access.go_to_projects')}
        </Link>
      </div>
    </div>
  )
}
