import { createBrowserRouter, Navigate } from 'react-router-dom'
import { AppShell } from '../components/layout/AppShell'
import { AuthGuard } from '../components/layout/AuthGuard'
import { ProjectAccessGate } from '../components/layout/ProjectAccessGate'
import { PlaceholderScreen } from '../components/layout/PlaceholderScreen'
import { ModuleGate } from '../components/layout/ModuleGate'
import { SignIn }               from '../screens/shell/SignIn'
import { ForgotPassword }       from '../screens/shell/ForgotPassword'
import { ResetPassword }        from '../screens/shell/ResetPassword'
import { SetPassword }          from '../screens/shell/SetPassword'
import { MFAVerify }            from '../screens/shell/MFAVerify'
import { TCGate }               from '../screens/shell/TCGate'
import { AllProjects }          from '../screens/shell/AllProjects'
import { ProjectSettings }      from '../screens/shell/ProjectSettings'
import { ProjectSourcesPage }   from '../screens/shell/ProjectSourcesPage'
// NewProject is now rendered inside a SlidePanel from AllProjects — the
// standalone /projects/new route is retired. See docs/decisions/
// module-a-defaults.md §1.
// ProjectDashboard retired — the index route now redirects to the Projects
// list with the overview panel auto-opened. Component kept on disk for
// quick revert if the panel needs a feature it can't yet carry.
import { ProjectDashboardRedirect } from '../screens/shell/ProjectDashboardRedirect'
import { ClinicalWritingHome }  from '../screens/clinical-writing/ClinicalWritingHome'
// NewDocument is now rendered inside a SlidePanel from
// ClinicalWritingHome. Standalone /clinical-writing/new route retired.
import { DocumentEditor }       from '../screens/clinical-writing/DocumentEditor'
import { DiffView }             from '../screens/clinical-writing/DiffView'
import { ReviewerView }         from '../screens/clinical-writing/ReviewerView'
import { CommentsDashboard }    from '../screens/clinical-writing/CommentsDashboard'
import { CRMModule }            from '../screens/crm/CRMModule'
import { ESignature }           from '../screens/output/ESignature'
import { FinalDocument }        from '../screens/output/FinalDocument'
import { ScientificWritingHome } from '../screens/scientific-writing/ScientificWritingHome'
// NewPublicationWizard now mounts inside a slide panel on
// ScientificWritingHome. Legacy /scientific-writing/new URLs redirect
// to the home with ?new=1 so the panel auto-opens.
import { useParams as useParamsForRedirect } from 'react-router-dom'
function NewPublicationRedirect() {
  const { projectId } = useParamsForRedirect()
  return <Navigate to={`/projects/${projectId}/scientific-writing?new=1`} replace />
}
import { ManuscriptEditor }    from '../screens/scientific-writing/ManuscriptEditor'
import { ManuscriptLiveEditor } from '../screens/scientific-writing/ManuscriptLiveEditor'
import { AuthorManagement }    from '../screens/scientific-writing/AuthorManagement'
import { JournalSubmissionReadiness } from '../screens/scientific-writing/JournalSubmissionReadiness'
import { CongressAbstractExport } from '../screens/scientific-writing/CongressAbstractExport'
import { PeerReviewResponse }    from '../screens/scientific-writing/PeerReviewResponse'
import { FinalOutput }           from '../screens/scientific-writing/FinalOutput'
import { PortfolioDashboard as SciPortfolioDashboard } from '../screens/scientific-writing/PortfolioDashboard'
import { SlidedeckGenerator }         from '../screens/scientific-writing/SlidedeckGenerator'
import { MedicalWritingHome } from '../screens/medical-writing/MedicalWritingHome'
import { ContentBriefing }   from '../screens/medical-writing/ContentBriefing'
import { KOLAdvisoryBoardSession } from '../screens/medical-writing/KOLAdvisoryBoardSession'
import { ContentEditor }         from '../screens/medical-writing/ContentEditor'
import { MedContentLiveEditor }  from '../screens/medical-writing/MedContentLiveEditor'
import { PreMLRCheckPanel }      from '../screens/medical-writing/PreMLRCheckPanel'
import { MLRReview }              from '../screens/medical-writing/MLRReview'
import { ClaimsMatrixPanel }      from '../screens/medical-writing/ClaimsMatrixPanel'
import { FormattingAccessibility } from '../screens/medical-writing/FormattingAccessibility'
import { FinalOutput as MedFinalOutput } from '../screens/medical-writing/FinalOutput'
import { ContentPortfolio }              from '../screens/medical-writing/ContentPortfolio'
import { RegulatoryWritingHome }         from '../screens/regulatory-writing/RegulatoryWritingHome'
import { SubmissionSetupStrategy }       from '../screens/regulatory-writing/SubmissionSetupStrategy'
import { ECTDGranularityMap }            from '../screens/regulatory-writing/ECTDGranularityMap'
import { CTDModule2Editor }              from '../screens/regulatory-writing/CTDModule2Editor'
import { CMCNonclinicalFinalisation }    from '../screens/regulatory-writing/CMCNonclinicalFinalisation'
import { SuperReview }                   from '../screens/regulatory-writing/SuperReview'
import { ECTDPublishingMonitor }         from '../screens/regulatory-writing/ECTDPublishingMonitor'
import { PPDCCIRedactionTool }           from '../screens/regulatory-writing/PPDCCIRedactionTool'
import { GatewaySubmission }             from '../screens/regulatory-writing/GatewaySubmission'
import { HAResponseDrafting }            from '../screens/regulatory-writing/HAResponseDrafting'
import { RegulatoryIntelligence }        from '../screens/regulatory-writing/RegulatoryIntelligence'
import { FinalOutputPortfolio }          from '../screens/regulatory-writing/FinalOutputPortfolio'
import { RegulatoryDocumentLiveEditor }  from '../screens/regulatory-writing/RegulatoryDocumentLiveEditor'
import { RegulatoryDocuments }          from '../screens/regulatory-writing/RegulatoryDocuments'
import { IdeationPublishingHome }        from '../screens/ideation-publishing/IdeationPublishingHome'
import { ArtefactUploadSourceCheck }    from '../screens/ideation-publishing/ArtefactUploadSourceCheck'
import { ContentCardTagging }           from '../screens/ideation-publishing/ContentCardTagging'
import { PreReviewComplianceScreen }    from '../screens/ideation-publishing/PreReviewComplianceScreen'
import { KOLReviewInterface }           from '../screens/ideation-publishing/KOLReviewInterface'
import { SharedLibraryDocument }        from '../screens/guest/SharedLibraryDocument'
import { GuestDocumentReview }         from '../screens/guest/GuestDocumentReview'
import { MedicalAffairsApproval }       from '../screens/ideation-publishing/MedicalAffairsApproval'
import { ContentCalendar }              from '../screens/ideation-publishing/ContentCalendar'
import { PublishingMonitor }            from '../screens/ideation-publishing/PublishingMonitor'
import { FinalOutputPublishingRecord }  from '../screens/ideation-publishing/FinalOutputPublishingRecord'
import { StandardsMetadataDOI }         from '../screens/ideation-publishing/StandardsMetadataDOI'
import { IdeationArtefactLiveEditor }   from '../screens/ideation-publishing/IdeationArtefactLiveEditor'
import { NewIdeationArtefactsList }    from '../screens/ideation-publishing/NewIdeationArtefact'
import { AdminPanel }                   from '../platform/screens/AdminPanel'
// SuperAdminPanel, TenantDirectory, TenantDetail, RateCardAdmin imports
// removed 2026-11-19 — Super Admin surface retired. Screen files remain
// on disk for now (not imported anywhere); re-wire imports if the
// multi-tenant model ever comes back.
// SsoConnectionConfig import also dropped here; Phase 3 will mount it
// inside Settings → SSO.
import { UserManagement }               from '../platform/screens/UserManagement'
import { AuditTrailViewer }             from '../platform/screens/AuditTrailViewer'
import { UserManagementLive }           from '../platform/screens/tenant-admin/UserManagementLive'
import { AcceptInvitation }             from '../platform/screens/AcceptInvitation'
import { RoleHome }                     from '../platform/screens/RoleHome'
import { AuditTrailViewerLive }         from '../platform/screens/tenant-admin/AuditTrailViewerLive'
import { TATagConfiguration }           from '../platform/screens/TATagConfiguration'
import { RACIMatrix }                   from '../platform/screens/RACIMatrix'
import { OnboardingWizard }             from '../platform/screens/OnboardingWizard'
import { NotificationCentre }           from '../platform/screens/NotificationCentre'
import { RegulatoryFrameworkAdmin }     from '../platform/screens/RegulatoryFrameworkAdmin'
import { MasterLibrary }                from '../platform/screens/MasterLibrary'
import { BestPracticesLibrary }         from '../platform/screens/BestPracticesLibrary'
import { ServicesDashboard }            from '../platform/screens/ServicesDashboard'
import { ReportsAnalytics }              from '../platform/screens/ReportsAnalytics'
import { ChecklistTemplatesAdmin }      from '../platform/screens/ChecklistTemplatesAdmin'
import { AiPrompts }                    from '../platform/screens/AiPrompts'
// Per-module policy screens are now mounted inside PoliciesShell (one
// consolidated top-level tab). Their imports moved there.
import { SourceDistillations }          from '../platform/screens/SourceDistillations'
import { TemplateLibrary }              from '../platform/screens/TemplateLibrary'
import { PublisherProfiles }            from '../platform/screens/PublisherProfiles'
import { PoliciesShell }                from '../platform/screens/PoliciesShell'
import { MasterLibraryShell }           from '../platform/screens/MasterLibraryShell'
import { AdminGuard, NonAdminGuard, PmGuard }  from '../platform/components/guards'
import { PublicationLayout }            from '../components/layout/PublicationLayout'
import { SubmissionLayout }             from '../components/layout/SubmissionLayout'
import { ContentLayout }                from '../components/layout/ContentLayout'
import { IdeationProjectLayout }        from '../components/layout/IdeationProjectLayout'
import { DocumentLayout }               from '../components/layout/DocumentLayout'
import { DocumentTabGuard }             from '../components/layout/DocumentTabGuard'
import { PortfolioDashboard }           from '../screens/dashboards/PortfolioDashboard'

export const router = createBrowserRouter([
  // Auth screens — no shell
  { path: '/sign-in', element: <SignIn /> },
  { path: '/forgot-password', element: <ForgotPassword /> },
  { path: '/reset-password',  element: <ResetPassword /> },
  // Needs a session but sits outside AuthGuard — AuthGuard redirects
  // must-change sessions here, so guarding it too would loop.
  { path: '/set-password',    element: <SetPassword /> },
  { path: '/mfa',     element: <MFAVerify /> },
  { path: '/terms',   element: <TCGate /> },
  { path: '/accept-invitation', element: <AcceptInvitation /> },
  // Authenticated shell
  {
    path: '/',
    element: <AuthGuard><AppShell /></AuthGuard>,
    children: [
      { index: true, element: <Navigate to="/home" replace /> },
      { path: 'home',         element: <RoleHome /> },
      { path: 'projects',     element: <NonAdminGuard><AllProjects /></NonAdminGuard> },
      // /projects/new retired — slider lives on the AllProjects screen now.
      // Deep-links to the old URL redirect back to the list.
      { path: 'projects/new', element: <Navigate to="/projects" replace /> },
      // Portfolio dashboard — cross-project RACI-aware rollup. Backend
      // filters by membership so any auth can hit this URL and only see
      // the projects they belong to (admins see everything in-tenant).
      { path: 'dashboards/portfolio', element: <NonAdminGuard><PortfolioDashboard /></NonAdminGuard> },
      { path: 'admin',        element: <AdminGuard><AdminPanel /></AdminGuard> },
      // Super Admin surface retired 2026-11-19 — per-customer installs
      // don't use multi-tenant / rate-card. Enablement flows from the
      // signed licensing token (Settings → Licensing, migration 92).
      // Routes redirect to /projects so bookmarked URLs still land
      // somewhere valid instead of white-screening.
      { path: 'super-admin',                          element: <Navigate to="/projects" replace /> },
      { path: 'super-admin/tenants',                  element: <Navigate to="/projects" replace /> },
      { path: 'super-admin/tenants/:tenantId',        element: <Navigate to="/projects" replace /> },
      { path: 'super-admin/tenants/:tenantId/sso',    element: <Navigate to="/projects" replace /> },
      // Tenant admin (Arc 4). Live screens use the real API; the legacy
      // mock-driven ones stay mounted at /admin/users-mock + /admin/audit-mock
      // for the handover demo until Dev + QA sign off.
      { path: 'admin/users',       element: <AdminGuard><UserManagementLive /></AdminGuard> },
      { path: 'admin/users-mock',  element: <AdminGuard><UserManagement /></AdminGuard> },
      { path: 'admin/audit',       element: <AdminGuard allowPm><AuditTrailViewerLive /></AdminGuard> },
      { path: 'admin/audit-mock',  element: <AdminGuard><AuditTrailViewer /></AdminGuard> },
      { path: 'admin/taxonomy', element: <PmGuard><TATagConfiguration /></PmGuard> },
      { path: 'admin/raci',     element: <AdminGuard><RACIMatrix /></AdminGuard> },
      { path: 'notifications',  element: <NotificationCentre /> },
      // /admin/frameworks previously served the read-only variant for
      // tenant admins; the Master Library's ICH Frameworks tab now
      // covers that need for PMs. Keep the redirect so IT-admins who
      // bookmarked the old URL land on the shell (the shell's role gate
      // takes over from there).
      { path: 'admin/frameworks',       element: <Navigate to="/master-library/ich-frameworks" replace /> },
      // Legacy /library URLs redirect into the unified Master Library
      // shell so bookmarks + external links keep landing somewhere
      // sensible. See /master-library below for the live routes.
      { path: 'library',               element: <Navigate to="/master-library/documents" replace /> },
      { path: 'library/best-practices', element: <Navigate to="/master-library/best-practices" replace /> },

      // Master Library — unified shell for content standards. Every tab
      // is a nested route so switching is pure client-side AJAX. IT
      // Admin is NOT in the sidebar entry's role list (see Sidebar.tsx),
      // so admins never land here through nav; a deep link renders the
      // inner screens whose write buttons are server-gated to PM.
      //
      // Old admin URLs (/admin/templates, /admin/ai-prompts, etc.)
      // redirect in so existing bookmarks + route tests keep working.
      {
        path: 'master-library',
        element: <MasterLibraryShell />,
        children: [
          { index: true,                 element: <Navigate to="/master-library/documents" replace /> },
          { path: 'documents',           element: <MasterLibrary /> },
          { path: 'best-practices',      element: <BestPracticesLibrary /> },
          { path: 'templates',           element: <TemplateLibrary /> },
          { path: 'ai-prompts',          element: <AiPrompts /> },
          // section-templates tab retired in migration 94 — per-section
          // formatRules live inside the template now. Redirect for old
          // bookmarks.
          { path: 'section-templates',   element: <Navigate to="/master-library/templates" replace /> },
          { path: 'checklists',          element: <ChecklistTemplatesAdmin /> },
          { path: 'ich-frameworks',      element: <RegulatoryFrameworkAdmin /> },
          // Policies shell (consolidated 2026-12-04) — one tab, five
          // sub-tabs. The :moduleSlug segment is optional; default is
          // clinical. Legacy per-module slugs redirect in below.
          { path: 'policies',                      element: <PoliciesShell /> },
          { path: 'policies/:moduleSlug',          element: <PoliciesShell /> },
          { path: 'publication-policies',          element: <Navigate to="/master-library/policies/scientific" replace /> },
          { path: 'med-content-policies',          element: <Navigate to="/master-library/policies/medical"    replace /> },
          { path: 'regulatory-policies',           element: <Navigate to="/master-library/policies/regulatory" replace /> },
          { path: 'ideation-policies',             element: <Navigate to="/master-library/policies/ideation"   replace /> },
          { path: 'publishers',           element: <PublisherProfiles /> },
          // Source distillation (migration 114, X-9) — Author review queue.
          { path: 'distillations',        element: <SourceDistillations /> },
        ],
      },
      // Legacy admin URLs → Master Library equivalents. Keep around
      // until existing bookmarks + tests are migrated.
      { path: 'admin/templates',               element: <Navigate to="/master-library/templates" replace /> },
      { path: 'admin/ai-prompts',              element: <Navigate to="/master-library/ai-prompts" replace /> },
      { path: 'admin/checklist-templates',     element: <Navigate to="/master-library/checklists" replace /> },
      { path: 'admin/document-type-policies',  element: <Navigate to="/master-library/policies" replace /> },
      { path: 'super-admin/frameworks',        element: <Navigate to="/master-library/ich-frameworks" replace /> },
      { path: 'services',               element: <AdminGuard><ServicesDashboard /></AdminGuard> },
      // Rate card URL retired alongside the rest of the Super Admin surface.
      { path: 'super-admin/rate-card',  element: <Navigate to="/projects" replace /> },
      // Subscription-payment surface retired with the licensing refactor —
      // module entitlements + plan metadata ride on the signed JWT token;
      // payments are invoiced out-of-band. Redirect any bookmarked URL back
      // to the Settings screen so writers who saved the old link still land
      // somewhere sensible.
      { path: 'admin/subscription',     element: <Navigate to="/admin" replace /> },
      // Reports are the PM's (moved off the IT Admin), covering the projects they manage.
      { path: 'reports',                element: <PmGuard><ReportsAnalytics /></PmGuard> },
      {
        path: 'projects/:projectId',
        // Admins never view projects — this covers every module and document
        // page below, including a persona switch while one is open.
        // ...and a project the user can't see says so, instead of every page under it showing empty.
        element: <NonAdminGuard><ProjectAccessGate /></NonAdminGuard>,
        children: [
          { index: true, element: <ProjectDashboardRedirect /> },
          // Per-project settings — gated inside ProjectSettings to the
          // project's Lead (team member with RACI='A'); non-leads land
          // on /projects/:id instead of /home so they stay oriented.
          { path: 'settings', element: <ProjectSettings /> },
          // Shared project source-document library (2026-12-05). One
          // surface for every module in this project — the per-module
          // "Source Documents" tabs that used to live on each module
          // home were removed in favour of this.
          { path: 'sources',  element: <ProjectSourcesPage /> },
          {
            path: 'clinical-writing',
            element: <ModuleGate slug="clinical-writing" />,
            children: [
              { index: true,          element: <ClinicalWritingHome /> },
              // /clinical-writing/new retired — slider on ClinicalWritingHome.
              { path: 'new',          element: <Navigate to=".." replace relative="path" /> },
              // /classify route retired — SlidePanel on ClinicalWritingHome handles upload+classify now.
              { path: 'classify',     element: <Navigate to=".." replace relative="path" /> },
              { path: 'comments',     element: <CommentsDashboard /> },
              // Portfolio hidden — redirect old links to the module home.
              { path: 'portfolio',    element: <Navigate to=".." replace relative="path" /> },
              // Audit & QA hidden for now — redirect to the module home. Restore with
              // `element: <AuditReviewAlert />` (and the import) plus 'audit' in Sidebar MODULE_NAV.
              { path: 'audit-review', element: <Navigate to=".." replace relative="path" /> },
              { path: 'crm',          element: <CRMModule /> },
              {
                path: 'documents/:documentId',
                element: <DocumentLayout />,
                children: [
                  { index: true,      element: <DocumentTabGuard tab="editor"><DocumentEditor /></DocumentTabGuard> },
                  { path: 'diff',     element: <DocumentTabGuard tab="diff"><DiffView /></DocumentTabGuard> },
                  { path: 'review',   element: <DocumentTabGuard tab="review"><ReviewerView /></DocumentTabGuard> },
                  { path: 'crm',      element: <DocumentTabGuard tab="crm"><CRMModule /></DocumentTabGuard> },
                  { path: 'sign',    element: <DocumentTabGuard tab="sign"><ESignature /></DocumentTabGuard> },
                  { path: 'final',    element: <FinalDocument /> },
                ],
              },
            ],
          },
          {
            path: 'scientific-writing',
            element: <ModuleGate slug="scientific-writing" />,
            children: [
              { index: true,                                element: <ScientificWritingHome /> },
              { path: 'new',                                element: <NewPublicationRedirect /> },
              { path: 'portfolio',                          element: <SciPortfolioDashboard /> },
              {
                path: 'publications/:publicationId',
                element: <PublicationLayout />,
                children: [
                  { index: true,             element: <ManuscriptEditor /> },
                  { path: 'edit',            element: <ManuscriptLiveEditor /> },
                  { path: 'literature',      element: <PlaceholderScreen name="Literature & Citation Panel (B04)" /> },
                  { path: 'authors',         element: <AuthorManagement /> },
                  { path: 'submission',      element: <JournalSubmissionReadiness /> },
                  { path: 'submission-readiness', element: <JournalSubmissionReadiness /> },
                  { path: 'congress-export', element: <CongressAbstractExport /> },
                  { path: 'peer-review',     element: <PeerReviewResponse /> },
                  { path: 'slides',          element: <SlidedeckGenerator /> },
                  { path: 'final',           element: <FinalOutput /> },
                ],
              },
            ],
          },
          {
            path: 'medical-writing',
            element: <ModuleGate slug="medical-writing" />,
            children: [
              { index: true,           element: <MedicalWritingHome /> },
              { path: 'kol-session',   element: <KOLAdvisoryBoardSession /> },
              { path: 'claims-matrix', element: <ClaimsMatrixPanel /> },
              { path: 'portfolio',     element: <ContentPortfolio /> },
              {
                path: 'content/:contentId',
                element: <ContentLayout />,
                children: [
                  { index: true,         element: <ContentBriefing /> },
                  { path: 'editor',      element: <ContentEditor /> },
                  { path: 'live-editor', element: <MedContentLiveEditor /> },
                  { path: 'pre-mlr',     element: <PreMLRCheckPanel /> },
                  { path: 'mlr-review',  element: <MLRReview /> },
                  { path: 'formatting',  element: <FormattingAccessibility /> },
                  { path: 'final',       element: <MedFinalOutput /> },
                ],
              },
            ],
          },
          {
            path: 'regulatory-writing',
            element: <ModuleGate slug="regulatory-writing" />,
            children: [
              { index: true,                        element: <RegulatoryWritingHome /> },
              { path: 'intelligence',               element: <RegulatoryIntelligence /> },
              {
                path: 'submissions/:submissionId',
                element: <SubmissionLayout />,
                children: [
                  { index: true,                    element: <SubmissionSetupStrategy /> },
                  { path: 'ectd-map',              element: <ECTDGranularityMap /> },
                  { path: 'module2-editor',        element: <CTDModule2Editor /> },
                  { path: 'finalisation',          element: <CMCNonclinicalFinalisation /> },
                  { path: 'super-review',          element: <SuperReview /> },
                  { path: 'publishing',            element: <ECTDPublishingMonitor /> },
                  { path: 'redaction',             element: <PPDCCIRedactionTool /> },
                  { path: 'gateway',               element: <GatewaySubmission /> },
                  { path: 'ha-response',           element: <HAResponseDrafting /> },
                  { path: 'final',                 element: <FinalOutputPortfolio /> },
                  // Phase M-D.2+ — long-form regulatory document authoring.
                  { path: 'documents',                                   element: <RegulatoryDocuments /> },
                  { path: 'documents/:regulatoryDocumentId/live-editor', element: <RegulatoryDocumentLiveEditor /> },
                ],
              },
            ],
          },
          {
            path: 'ideation-publishing',
            element: <ModuleGate slug="ideation-publishing" />,
            children: [
              { index: true,             element: <IdeationPublishingHome /> },
              { path: 'calendar',        element: <ContentCalendar /> },
              { path: 'publishing',      element: <PublishingMonitor /> },
              {
                path: 'projects/:ideationProjectId',
                element: <IdeationProjectLayout />,
                children: [
                  { index: true,          element: <ArtefactUploadSourceCheck /> },
                  { path: 'tagging',      element: <ContentCardTagging /> },
                  { path: 'compliance',   element: <PreReviewComplianceScreen /> },
                  { path: 'ma-approval',  element: <MedicalAffairsApproval /> },
                  { path: 'final',        element: <FinalOutputPublishingRecord /> },
                  { path: 'standards',    element: <StandardsMetadataDOI /> },
                  // Phase M-E.2+ — long-form ideation artefact authoring.
                  { path: 'artefacts',    element: <NewIdeationArtefactsList /> },
                  { path: 'artefacts/:ideationArtefactId/live-editor', element: <IdeationArtefactLiveEditor /> },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  // Onboarding wizard — full-screen overlay behind AuthGuard, no AppShell (PM07)
  { path: '/onboarding/:module', element: <AuthGuard><OnboardingWizard /></AuthGuard> },
  // PUBLIC — outside AuthGuard/AppShell — KOL review link with token
  { path: '/kol-review/:token', element: <KOLReviewInterface /> },
  // PUBLIC — guest document review (clinical writing). Magic-link JWT
  // in the path is the sole credential; see
  // apps/api/src/modules/platform/guest-invitations/redemption.ts.
  { path: '/guest/document/:token', element: <GuestDocumentReview /> },
  // PUBLIC — a Master Library document shared with someone who has no account. The link alone opens nothing:
  // the reader enters a one-time code emailed to the invited address (apps/api/.../library/share.ts).
  { path: '/shared/library/:token', element: <SharedLibraryDocument /> },
  { path: '*', element: <Navigate to="/projects" replace /> },
])
