import { api } from './client'
import type {
  Publication, PublicationAuthor, Citation, SubmissionCheck, SubmissionCheckSummary,
  ReviewRound, ReviewComment, Slide,
  CreatePublicationBody, UpdatePublicationBody, AddAuthorBody,
  InsertCitationBody, SubmitReviewResponseBody, CongressExportBody,
} from '@platform/types'

export interface PubMedRecord {
  id:           string
  pmid:         string
  title:        string
  source:       string
  shortRef:     string
  fullRef:      string
  abstractText: string
  keys:         string
}

export const publicationsApi = {
  // Publications
  list:   (projectId: string) =>
    api.get<Publication[]>(`/projects/${projectId}/publications`),
  get:    (publicationId: string) =>
    api.get<Publication>(`/publications/${publicationId}`),
  // Project-scoped per API route /projects/:id/publications. The body no
  // longer includes projectId — it's taken from the URL.
  create: (projectId: string, body: Omit<CreatePublicationBody, 'projectId'>) =>
    api.post<Publication>(`/projects/${projectId}/publications`, body),
  update: (publicationId: string, body: UpdatePublicationBody) =>
    api.patch<Publication>(`/publications/${publicationId}`, body),

  // AI footprint
  getFootprint: (publicationId: string) =>
    api.get<{ totalAiPercent: number; totalHumanPercent: number; breakdown: { label: string; aiPercent: number }[] }>(
      `/publications/${publicationId}/footprint`,
    ),

  // AI debug step log — migration 105 Package B-7. Returns the per-call
  // step emissions the ai-suggest retry wrapper writes (manifest_extracted,
  // validator_check_result, validator_retry) + any future worker-driven
  // steps. Clinical has a richer GET /documents/:id/ai-debug that bundles
  // sources + flags + passes + build summary; Module B returns only the
  // steps for now.
  aiDebugSteps: (publicationId: string) =>
    api.get<{
      publicationId: string
      draftSteps: Array<{
        id:         string
        kind:       string
        message:    string
        sectionId:  string | null
        details:    Record<string, unknown>
        elapsedMs:  number | null
        timestamp:  string
      }>
    }>(`/publications/${publicationId}/ai-debug-steps`),

  // Authors
  getAuthors: (publicationId: string) =>
    api.get<PublicationAuthor[]>(`/publications/${publicationId}/authors`),
  addAuthor:  (publicationId: string, body: AddAuthorBody) =>
    api.post<PublicationAuthor>(`/publications/${publicationId}/authors`, body),
  updateAuthor: (publicationId: string, authorId: string, body: Partial<PublicationAuthor>) =>
    api.patch<PublicationAuthor>(`/publications/${publicationId}/authors/${authorId}`, body),
  runDebarmentCheck: (publicationId: string, authorId: string) =>
    api.post<{ debarmentStatus: string; debarmentCheckedAt: string }>(
      `/publications/${publicationId}/authors/${authorId}/debarment-check`,
      {},
    ),
  runPublicationDebarmentCheck: (publicationId: string) =>
    api.post<{ checkedAt: string; authorsChecked: number; matches: number; sources: string[] }>(
      `/publications/${publicationId}/debarment-check`,
      {},
    ),
  toggleICMJE: (publicationId: string, authorId: string, body: { criterionIndex: number; met: boolean; confirmedBy?: string }) =>
    api.patch<{ criterionIndex: number; met: boolean; confirmedBy: string; confirmedAt: string }>(
      `/publications/${publicationId}/authors/${authorId}/icmje`, body,
    ),
  acknowledgeICMJE: (publicationId: string, authorId: string, body: { acknowledgedBy?: string }) =>
    api.post<{ icmjeAcknowledged: boolean; icmjeAcknowledgedBy: string; icmjeAcknowledgedAt: string }>(
      `/publications/${publicationId}/authors/${authorId}/icmje/acknowledge`, body,
    ),
  remindAuthor: (publicationId: string, authorId: string) =>
    api.post<{ remindedAt: string }>(
      `/publications/${publicationId}/authors/${authorId}/remind`, {},
    ),

  // Citations
  getCitations:   (publicationId: string) =>
    api.get<Citation[]>(`/publications/${publicationId}/citations`),
  insertCitation: (publicationId: string, body: InsertCitationBody) =>
    api.post<Citation>(`/publications/${publicationId}/citations`, body),
  removeCitation: (publicationId: string, citationId: string) =>
    api.delete<{ removedAt: string }>(`/publications/${publicationId}/citations/${citationId}`),
  pubmedSearch:   (q: string) =>
    api.get<{ results: PubMedRecord[]; fetchedAt?: string }>(`/pubmed/search?q=${encodeURIComponent(q)}`),

  // Submission checks
  getSubmissionChecks: (publicationId: string) =>
    api.get<{ summary: SubmissionCheckSummary; checks: SubmissionCheck[] }>(
      `/publications/${publicationId}/submission-checks`,
    ),
  runSubmissionChecks: (publicationId: string) =>
    api.post<{ startedAt: string; checks: SubmissionCheck[] }>(
      `/publications/${publicationId}/submission-checks/run`, {},
    ),
  resolveSubmissionCheck: (publicationId: string, checkId: string, body: Partial<SubmissionCheck>) =>
    api.patch<SubmissionCheck>(`/publications/${publicationId}/submission-checks/${checkId}`, body),

  // Peer review
  getReviewRounds: (publicationId: string) =>
    api.get<ReviewRound[]>(`/publications/${publicationId}/review-rounds`),
  getReviewComments: (roundId: string) =>
    api.get<ReviewComment[]>(`/review-rounds/${roundId}/comments`),
  submitReviewResponse: (roundId: string, commentId: string, body: SubmitReviewResponseBody) =>
    api.patch<ReviewComment>(`/review-rounds/${roundId}/comments/${commentId}`, body),
  aiDraftResponse: (roundId: string, commentId: string) =>
    api.post<{ responseText: string; aiDrafted: boolean; aiModel: string; aiGeneratedAt: string }>(
      `/review-rounds/${roundId}/comments/${commentId}/ai-draft`, {},
    ),

  // Polymorphic edit history for peer-review response text (sPM-edit-history-polymorphic).
  // Same shape as Module A /sections/:id/history + Module E /atomised/:ch/history.
  getPeerReviewHistory: (roundId: string, commentId: string, filters: { mine?: boolean; origin?: 'manual' | 'ai' | 'undo' | 'restore' } = {}) => {
    const qs = new URLSearchParams()
    if (filters.mine)   qs.set('mine', 'true')
    if (filters.origin) qs.set('origin', filters.origin)
    const suffix = qs.toString() ? `?${qs}` : ''
    return api.get<{
      entityType: 'peer_review_response'
      entityId: string
      subUnitId: string
      entries: Array<{
        id: string
        actorId: string
        actorName: string
        origin: 'manual' | 'ai' | 'undo' | 'restore'
        createdAt: string
        beforeHtml: string | null
        afterHtml: string
        aiCallRecordId: string | null
        revertedFromId: string | null
        promptText: string | null
        aiModel: string | null
        interveningCount: number
        interveningByActor: Array<{ actorId: string; actorName: string; count: number }>
        canRevert: boolean
      }>
    }>(`/review-rounds/${roundId}/comments/${commentId}/history${suffix}`)
  },
  revertPeerReviewEdit: (editHistoryId: string) =>
    api.post<{ ok: true; responseText: string; revertedAt: string }>(
      `/peer-review-edits/${editHistoryId}/revert`, {},
    ),

  // Congress export
  congressExport: (publicationId: string, body: CongressExportBody) =>
    api.post<{ exportId: string; format: string; congress: string; createdAt: string }>(
      `/publications/${publicationId}/congress-export`, body,
    ),

  // Slide deck job — seeds a slide-per-section skeleton on the server and
  // returns the jobId so the UI can poll /publications/:id/slides/:jobId.
  createSlideJob: (publicationId: string, body: { styleProfileId?: string } = {}) =>
    api.post<{ jobId: string; status: 'queued' | 'generating'; slides: Slide[] }>(
      `/publications/${publicationId}/slides`, body,
    ),

  // Final output (B09)
  getFinal: (publicationId: string) =>
    api.get<FinalRecord>(`/publications/${publicationId}/final`),
  downloadFinal: (publicationId: string) =>
    api.post<{ downloadId: string; fileCount: number; createdAt: string }>(
      `/publications/${publicationId}/final/download`, {},
    ),

  // --- Sections + versioning + locks (Phase M-B.2) ------------------------
  getSections: (publicationId: string) =>
    api.get<{ publicationId: string; sections: PublicationSectionRow[] }>(
      `/publications/${publicationId}/sections`,
    ),
  saveSection: (publicationId: string, sectionId: string, contentHtml: string) =>
    api.patch<{ id: string; sectionId: string; contentHtml: string; wordCount: number; lastEditedAt: string | null }>(
      `/publications/${publicationId}/sections/${encodeURIComponent(sectionId)}`,
      { contentHtml },
    ),
  acquireSectionLock: (publicationId: string, sectionId: string) =>
    api.post<SectionLockResult>(
      `/publications/${publicationId}/sections/${encodeURIComponent(sectionId)}/lock`, {},
    ),
  releaseSectionLock: (publicationId: string, sectionId: string) =>
    api.delete<{ released: boolean }>(
      `/publications/${publicationId}/sections/${encodeURIComponent(sectionId)}/lock`,
    ),
  listLocks: (publicationId: string) =>
    api.get<{ publicationId: string; staleSeconds: number; locks: Array<{ sectionId: string; holder: SectionLockHolder }> }>(
      `/publications/${publicationId}/locks`,
    ),
  listVersions: (publicationId: string) =>
    api.get<{
      publicationId: string
      currentVersionId: string | null
      versions: Array<{ id: string; versionNumber: string; label: string; isCurrent: boolean; createdBy: string; createdAt: string }>
    }>(`/publications/${publicationId}/versions`),
  bumpVersion: (publicationId: string, body: { label: string; newVersionNumber: string; note?: string }) =>
    api.post<{ id: string; versionNumber: string; label: string; createdAt: string }>(
      `/publications/${publicationId}/versions/bump`, body,
    ),

  // --- AI initial draft (Phase M-B.3) -------------------------------------
  startAiInitialDraft: (publicationId: string, body: { aiInstructions?: string } = {}) =>
    api.post<{ jobId: string; publicationId: string; state: 'enqueued' }>(
      `/publications/${publicationId}/ai-initial-draft`, body,
    ),

  // --- Section ai-suggest (Phase M-B.4) -----------------------------------
  // Mirror of clinical ai-suggest — intent-templated rewrite / explain /
  // tighten / custom / edit, with auto-attached source PDFs + policy
  // block + SECTION_GROUNDING_RULES composed server-side.
  aiSuggestSection: (
    publicationId: string,
    sectionId: string,
    body: {
      intent:        'draft_from_source' | 'tighten' | 'explain' | 'custom' | 'edit'
      customPrompt?: string
      currentContent?: string
      selectionText?: string
      scope?:        'section' | 'document' | 'source'
      attachedSourceIds?: string[]
      model?:        string
    },
  ) =>
    api.post<{ responseText: string; model: string; recordId?: string; scope?: string }>(
      `/publications/${publicationId}/sections/${encodeURIComponent(sectionId)}/ai-suggest`,
      body,
    ),

  // --- New Publication wizard (Commit 2, 2026-12-04) ---------------------
  // Mirrors the CW New Document wizard: DB-driven type cards, unified
  // distilled source pool, source/template/cost preflights. Backed by
  // apps/api/src/modules/scientific-writing/publications/wizard-routes.ts.
  getTypeCards: () =>
    api.get<Array<{
      docType:          string
      label:            string
      guidelineKey:     string | null                 // legacy single pin
      guidelineKeys:    string[]                     // migration 122 — multi-value
      templateId:       string | null
      checklistTemplateId: string | null
      policyVersion:    number
      policyId:         string
      costLimitEnabled: boolean
      costEstimateEnabled: boolean                   // migration 122
      referenceStyle:   string                       // 'numbered' | 'author_year'
      requiresSubtype:  boolean
    }>>('/publications/type-cards'),

  // Journal profiles — DB-driven list for the wizard's Step 4 journal
  // datalist + preview of applicable format rules.
  getJournalProfiles: () =>
    api.get<Array<{
      id:              string
      name:            string
      formatRules:     string
      wordCountCaps:   { abstract?: number; manuscript?: number; discussion?: number } | null
      submissionNotes: string | null
    }>>('/publications/journal-profiles'),

  getSourcePool: (projectId: string) =>
    api.get<Array<{
      distillationId:   string
      contentHash:      string
      originalFileName: string
      status:           'approved' | 'awaiting_review' | 'distilling'
      origin:           'upload' | 'library'
      uploadId:         string | null
      librarySectionId: string | null
      title:            string | null
      pageCount:        number | null
      approvedAt:       string | null
    }>>(`/projects/${projectId}/publications/source-pool`),

  sourceCheck: (projectId: string, body: { distillationIds: string[] }) =>
    api.post<{
      ok:       boolean
      approved: Array<{ distillationId: string; originalFileName: string }>
      pending:  Array<{ distillationId: string; originalFileName: string; reason: string }>
      rejected: Array<{ distillationId: string; originalFileName: string; reason: string }>
      missing:  Array<{ distillationId: string }>
    }>(`/projects/${projectId}/publications/source-check`, body),

  templateCheck: (projectId: string, body: { type: string; subtype?: string }) =>
    api.post<
      | { ok: true;  templateRequired: false; reason: 'no_template_pinned' }
      | { ok: true;  templateRequired: true;  templateId: string; sectionCount: number }
      | { ok: false; templateRequired: true;  reason: string; templateId?: string; sectionsMissingRules?: number; message?: string }
    >(`/projects/${projectId}/publications/template-check`, body),

  costEstimate: (projectId: string, body: { type: string; subtype?: string; distillationIds?: string[] }) =>
    api.post<
      | { enabled: false }
      | { enabled: true; available: false }
      | { enabled: true; available: true; lowUsd: number; highUsd: number; sectionCount: number; sourcePages: number; basis: { outputTokensPerSection: number; inputTokensPerSourcePage: number } }
    >(`/projects/${projectId}/publications/cost-estimate`, body),

  // --- Section comments (Phase M-B.5) ------------------------------------
  listComments: (publicationId: string, sectionId?: string) =>
    api.get<{ publicationId: string; comments: PublicationSectionCommentRow[] }>(
      `/publications/${publicationId}/comments${sectionId ? `?sectionId=${encodeURIComponent(sectionId)}` : ''}`,
    ),
  createComment: (
    publicationId: string,
    sectionId: string,
    body: {
      text:             string
      severity?:        'info' | 'warning' | 'blocking'
      parentCommentId?: string
      mentionedUserIds?: string[]
    },
  ) =>
    api.post<PublicationSectionCommentRow>(
      `/publications/${publicationId}/sections/${encodeURIComponent(sectionId)}/comments`,
      body,
    ),
  resolveComment: (publicationId: string, commentId: string, body: { resolutionNote?: string } = {}) =>
    api.post<PublicationSectionCommentRow>(
      `/publications/${publicationId}/comments/${encodeURIComponent(commentId)}/resolve`,
      body,
    ),
}

export interface PublicationSectionCommentRow {
  id:               string
  publicationId:    string
  sectionId:        string
  authorId:         string
  authorName:       string
  text:             string
  severity:         'info' | 'warning' | 'blocking'
  status:           'open' | 'resolved'
  resolvedBy:       string | null
  resolvedAt:       string | null
  resolutionNote:   string | null
  parentCommentId:  string | null
  mentionedUserIds: string[]
  createdAt:        string
}

// --- Section + lock types ---

export interface PublicationSectionRow {
  id:            string
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  // Drafting guidance from the publication type's template (e.g. "Do not fabricate values…"); null when none.
  guidance?:     string | null
  contentHtml:   string
  wordCount:     number
  aiConfidence:  number | null
  aiFlags:       string[]
  lastEditedBy:  string | null
  lastEditedAt:  string | null
}

export interface SectionLockHolder {
  userId:           string
  acquiredAt:       string
  lastHeartbeatAt:  string
  expiresInSeconds: number
}

export interface SectionLockResult {
  outcome:      'acquired' | 'extended' | 'stolen' | 'conflict'
  holder:       SectionLockHolder
  staleSeconds: number
}

// --- Final output types ---

export interface OrcidEntry {
  name: string; initials: string; orcid: string; avatarBg: string; avatarFg: string
}
export interface PackageFile {
  name: string; note: string; crossModule?: boolean
}
export interface ProvenanceRow {
  label: string; meta: string; current?: boolean
}
export interface LibraryCard {
  name: string; note: string
}
export interface StatusRow {
  label: string; value: string; fg: string
}
export interface FinalRecord {
  publicationId:   string
  journal:         string
  publishedDate:   string
  articleUrl:      string
  citation:        string
  doi:             string
  doiRegisteredAt: string
  orcids:          OrcidEntry[]
  packageFiles:    PackageFile[]
  provenanceChain: {
    sourceRecord:      ProvenanceRow[]
    publicationRecord: ProvenanceRow[]
  }
  libraryCards: LibraryCard[]
  statusRows:   StatusRow[]
}
