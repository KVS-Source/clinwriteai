// /projects/:projectId — lands on the project's Clinical Writing module home.
//
// History: the full ProjectDashboard page was retired, and this redirect
// originally sent users back to the Projects list with an overview panel
// (/projects?open=:id). That broke the sidebar's project switcher — users
// clicked a project expecting to land ON it and ended up back on the list.
// Changed 2026-12-09 to land on the first module home (Clinical Writing)
// so clicking a project actually opens a project page.

import { Navigate, useParams } from 'react-router-dom'

export function ProjectDashboardRedirect() {
  const { projectId } = useParams<{ projectId: string }>()
  if (!projectId) return <Navigate to="/projects" replace />
  return <Navigate to={`/projects/${encodeURIComponent(projectId)}/clinical-writing`} replace />
}
