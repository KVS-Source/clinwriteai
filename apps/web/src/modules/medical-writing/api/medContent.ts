import { api } from '../../../api/client'
import type {
  MedContentItem, MedClaim, PreMLRResult, AgenticReport,
  MLRReviewer, MLRComment, MLRDecision, KOLSession, MedLibraryCard,
  ContentExpiryRecord, MedContentType, ComplianceTrack, ReviewTier, ClaimStatus,
} from '@platform/types'

// --- Request body types (local to Medical Writing) ---

export interface CreateMedContentBody {
  type:                  MedContentType
  title:                 string
  complianceTrack:       ComplianceTrack
  taTag:                 string
  channels:              string[]
  targetAudience:        string[]
  projectId?:            string
  reviewTier?:           ReviewTier | null
  medicalAffairsPlanId?: string | null
  publicationPlanId?:    string | null
  ownerId?:              string
  sourceDistillationIds?: string[]   // migration 128 — picked in wizard step 3
}

export interface AISuggestBody { sectionId: string; prompt?: string }

export interface FKScoreResponse { score: number; passed: boolean; runAt: string }

export interface PreMLRRunResponse { runAt: string; result: PreMLRResult }

export interface MLRDecisionBody {
  decision:          MLRDecision
  decisionNote:      string
  signatureConfirmed: boolean
  signaturePassword: string
  decidedBy:         string
}

export interface HarvestClaimResponse {
  candidates:     MedClaim[]
  extractedCount?: number       // new claims surfaced by AI in this run (undef on older API builds)
  matchedCount?:   number       // claims that matched a Library row
  totalClaims?:    number       // size of candidates after extraction
}

export interface AdoptClaimBody {
  claimId: string
  approvedLibraryText: string
  adoptedBy: string
}

export interface WCAGFailureFixBody { fixedBy: string; note?: string }

export interface LibraryPushBody {
  cardIds: string[]
  pushedBy: string
}

// --- Client ---

export const medContentApi = {
  // Content list + CRUD
  list:   (projectId: string) =>
    api.get<MedContentItem[]>(`/projects/${projectId}/med-content`),
  get:    (contentId: string) =>
    api.get<MedContentItem>(`/med-content/${contentId}`),
  create: (projectId: string, body: CreateMedContentBody) =>
    api.post<MedContentItem>(`/projects/${projectId}/med-content`, body),
  update: (contentId: string, body: Partial<MedContentItem>) =>
    api.patch<MedContentItem>(`/med-content/${contentId}`, body),

  // Lifecycle transitions
  advanceStage: (contentId: string) =>
    api.post<MedContentItem>(`/med-content/${contentId}/advance-stage`, {}),
  archive: (contentId: string, body: { reason: string }) =>
    api.post<MedContentItem>(`/med-content/${contentId}/archive`, body),

  // Tier override
  overrideTier: (contentId: string, body: { newTier: ReviewTier; reason: string; overriddenBy: string }) =>
    api.patch<MedContentItem>(`/med-content/${contentId}/tier`, body),
  getReviewTier: (contentId: string) =>
    api.get<{ id: string; tier: 'A' | 'B' | 'C'; reusePct: number; calculatedAt: string }>(
      `/med-content/${contentId}/review-tier`,
    ),

  // FK score
  getFKScore: (contentId: string) =>
    api.get<FKScoreResponse>(`/med-content/${contentId}/fk-score`),
  recordFKScore: (contentId: string, body: { score: number; bySection?: { sectionId: string; sectionLabel: string; score: number }[] }) =>
    api.post<FKScoreResponse>(`/med-content/${contentId}/fk-score`, body),

  // AI suggest (shared with Modules A + B)
  aiSuggest: (contentId: string, body: AISuggestBody) =>
    api.post<{ responseText: string; aiModel: string; generatedAt: string }>(
      `/med-content/${contentId}/ai-suggest`, body,
    ),

  // Pre-MLR
  runPreMLR: (contentId: string) =>
    api.post<PreMLRRunResponse>(`/med-content/${contentId}/pre-mlr/run`, {}),
  getPreMLR: (contentId: string) =>
    api.get<PreMLRResult>(`/med-content/${contentId}/pre-mlr`),
  acknowledgeIssue: (contentId: string, issueId: string, body: { acknowledgedBy: string }) =>
    api.patch<{ acknowledgedAt: string }>(`/med-content/${contentId}/pre-mlr/issues/${issueId}/acknowledge`, body),

  // Agentic report
  getAgenticReport: (contentId: string) =>
    api.get<AgenticReport>(`/med-content/${contentId}/agentic-report`),
  escalateFinding: (contentId: string, findingN: number, body: { escalatedBy: string }) =>
    api.post<{ escalationAuditId: string; escalatedAt: string }>(
      `/med-content/${contentId}/agentic-report/findings/${findingN}/escalate`, body,
    ),

  // Submit to MLR
  submitToMLR: (contentId: string, body: { submittedBy: string }) =>
    api.post<{ submittedAt: string; auditEntryId: string }>(
      `/med-content/${contentId}/submit-to-mlr`, body,
    ),

  // MLR review
  getMLRReviewers: (contentId: string) =>
    api.get<MLRReviewer[]>(`/med-content/${contentId}/mlr-reviewers`),
  getMLRComments: (contentId: string) =>
    api.get<MLRComment[]>(`/med-content/${contentId}/mlr-comments`),
  addMLRComment: (contentId: string, body: { text: string; tag: MLRComment['tag']; reviewerId: string }) =>
    api.post<MLRComment>(`/med-content/${contentId}/mlr-comments`, body),
  resolveMLRComment: (contentId: string, commentId: string, body: { resolvedBy: string }) =>
    api.patch<MLRComment>(`/med-content/${contentId}/mlr-comments/${commentId}/resolve`, body),
  submitMLRDecision: (contentId: string, body: MLRDecisionBody) =>
    api.post<{ decisionAt: string; auditEntryId: string; nextStatus: string }>(
      `/med-content/${contentId}/mlr-decision`, body,
    ),
  getLatestMLRDecision: (contentId: string) =>
    api.get<{
      id: string; decision: 'approved' | 'rejected' | 'needs_edit'
      decisionNote: string; meaning: string; decidedByName: string; decidedByRole: string
      versionAtDecision: string; timestampUtc: string; documentHash: string
    }>(`/med-content/${contentId}/mlr-decision/latest`),
  submitSelfDecision: (contentId: string, body: { decision: 'approved' | 'rejected' | 'needs_edit'; note?: string }) =>
    api.post<MLRReviewer>(`/med-content/${contentId}/mlr-reviewers/self-decision`, body),

  // Claims
  getClaims: (contentId: string) =>
    api.get<MedClaim[]>(`/med-content/${contentId}/claims`),
  createClaim: (contentId: string, body: { claimText: string; sourceRef: string; sourceType: 'smpc' | 'csr' | 'publication' | 'label'; location: string }) =>
    api.post<MedClaim>(`/med-content/${contentId}/claims`, body),
  harvestClaims: (contentId: string) =>
    api.post<HarvestClaimResponse>(`/med-content/${contentId}/claims/harvest`, {}),
  adoptClaim: (contentId: string, body: AdoptClaimBody) =>
    api.post<MedClaim>(`/med-content/${contentId}/claims/adopt`, body),
  updateClaimStatus: (contentId: string, claimId: string, body: { approvalStatus: ClaimStatus; reviewerId: string }) =>
    api.patch<MedClaim>(`/med-content/${contentId}/claims/${claimId}`, body),

  // KOL session
  getKOLSession: (contentId: string) =>
    api.get<KOLSession>(`/med-content/${contentId}/kol-session`),
  uploadTranscript: (sessionId: string, body: { transcriptText: string; uploadedBy: string }) =>
    api.post<{ uploadedAt: string }>(`/kol-sessions/${sessionId}/transcript`, body),
  generateInsights: (sessionId: string) =>
    api.post<{ insightsReportText: string; generatedAt: string }>(
      `/kol-sessions/${sessionId}/insights/generate`, {},
    ),

  // Formatting / WCAG / Locales
  runWCAG: (contentId: string) =>
    api.post<{ runAt: string; passed: boolean; score: number }>(`/med-content/${contentId}/wcag/run`, {}),
  fixWCAGFailure: (contentId: string, failureId: string, body: WCAGFailureFixBody) =>
    api.patch<{ fixedAt: string }>(`/med-content/${contentId}/wcag/failures/${failureId}/fix`, body),
  getLocales: (contentId: string) =>
    api.get<{ code: string; label: string; enabled: boolean; status: string }[]>(
      `/med-content/${contentId}/locales`,
    ),

  // Final output + library push
  getFinal: (contentId: string) =>
    api.get<{
      contentItem:      MedContentItem
      libraryCards:     MedLibraryCard[]
      expiryRecord:     ContentExpiryRecord
      approvals:        { name: string; role: string; decidedAt: string }[]
    }>(`/med-content/${contentId}/final`),
  pushToLibrary: (contentId: string, body: LibraryPushBody) =>
    api.post<{ pushedAt: string; cardCount: number }>(
      `/med-content/${contentId}/library/push`, body,
    ),

  // Portfolio
  getPortfolio: (projectId: string, scope?: string) =>
    api.get<MedContentItem[]>(`/projects/${projectId}/med-content/portfolio${scope ? `?scope=${encodeURIComponent(scope)}` : ''}`),

  // Upload + classification (mirror of documentsApi.upload / confirmClassification).
  // The upload itself is driven by raw XHR in UploadMedContent.tsx so it can
  // report upload progress — fetch() can't surface upload progress events.
  // This helper is here for parity + future refactors.
  confirmClassification: (projectId: string, body: {
    uploadId: string
    documentType: string
    title: string
    version: string
    therapeuticArea: string
    complianceTrack: string
    ownerId?: string
    channels?: string[]
    targetAudience?: string[]
    overrides: string[]
  }) =>
    api.post<MedContentItem>(`/projects/${projectId}/med-content/confirm-classification`, body),

  // Slide deck — the deck job + its slides for a content item. Lazy-creates
  // the deck on first call so the editor doesn't need an explicit "create
  // deck" step.
  getSlideDeck: (contentId: string) =>
    api.get<SlideDeckResponse>(`/med-content/${contentId}/slide-deck`),
  // Fire-and-forget AI slide generation. Returns 202 + jobId; the UI polls
  // getSlideDeck until the new slide at `position` appears.
  generateSlide: (contentId: string, body: { prompt?: string; position?: number }) =>
    api.post<{ jobId: string; deckJobId: string; position: number }>(
      `/med-content/${contentId}/slides/ai-generate`, body,
    ),
  // Human edit — clears aiGenerated on the slide so pre-MLR can tell
  // pristine AI output from reviewed content.
  updateSlide: (slideId: string, body: { title?: string; bodyHtml?: string; speakerNotes?: string }) =>
    api.patch<MedSlide>(`/med-slides/${slideId}`, body),
  deleteSlide: (slideId: string) =>
    api.delete<void>(`/med-slides/${slideId}`),

  // --- Sections + versioning + locks (Phase M-C.2) -----------------------
  getSections: (contentId: string) =>
    api.get<{ contentItemId: string; sections: MedContentSectionRow[] }>(
      `/med-content/${contentId}/sections`,
    ),
  saveSection: (contentId: string, sectionId: string, contentHtml: string) =>
    api.patch<{ id: string; sectionId: string; contentHtml: string; wordCount: number; lastEditedAt: string | null }>(
      `/med-content/${contentId}/sections/${encodeURIComponent(sectionId)}`,
      { contentHtml },
    ),
  acquireSectionLock: (contentId: string, sectionId: string) =>
    api.post<MedSectionLockResult>(
      `/med-content/${contentId}/sections/${encodeURIComponent(sectionId)}/lock`, {},
    ),
  releaseSectionLock: (contentId: string, sectionId: string) =>
    api.delete<{ released: boolean }>(
      `/med-content/${contentId}/sections/${encodeURIComponent(sectionId)}/lock`,
    ),
  listSectionLocks: (contentId: string) =>
    api.get<{ contentItemId: string; staleSeconds: number; locks: Array<{ sectionId: string; holder: MedSectionLockHolder }> }>(
      `/med-content/${contentId}/locks`,
    ),
  listVersions: (contentId: string) =>
    api.get<{
      contentItemId:    string
      currentVersionId: string | null
      versions:         Array<{ id: string; versionNumber: string; label: string; isCurrent: boolean; createdBy: string; createdAt: string }>
    }>(`/med-content/${contentId}/versions`),
  bumpVersion: (contentId: string, body: { label: string; newVersionNumber: string; note?: string }) =>
    api.post<{ id: string; versionNumber: string; label: string; createdAt: string }>(
      `/med-content/${contentId}/versions/bump`, body,
    ),

  // --- AI initial draft (Phase M-C.3) ------------------------------------
  startAiInitialDraft: (contentId: string, body: { aiInstructions?: string } = {}) =>
    api.post<{ jobId: string; contentItemId: string; state: 'enqueued' }>(
      `/med-content/${contentId}/ai-initial-draft`, body,
    ),

  // --- Section ai-suggest (Phase M-C.4) ----------------------------------
  // Mirror of publications/clinical ai-suggest — intent-templated rewrite
  // / explain / tighten / custom / edit, with auto-attached source PDFs +
  // policy block + SECTION_GROUNDING_RULES composed server-side.
  aiSuggestSection: (
    contentId: string,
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
      `/med-content/${contentId}/sections/${encodeURIComponent(sectionId)}/ai-suggest`,
      body,
    ),

  // --- Section comments (Phase M-C.5) ------------------------------------
  listComments: (contentId: string, sectionId?: string) =>
    api.get<{ contentItemId: string; comments: MedContentSectionCommentRow[] }>(
      `/med-content/${contentId}/comments${sectionId ? `?sectionId=${encodeURIComponent(sectionId)}` : ''}`,
    ),
  createComment: (
    contentId: string,
    sectionId: string,
    body: {
      text:              string
      severity?:         'info' | 'warning' | 'blocking'
      parentCommentId?:  string
      mentionedUserIds?: string[]
    },
  ) =>
    api.post<MedContentSectionCommentRow>(
      `/med-content/${contentId}/sections/${encodeURIComponent(sectionId)}/comments`,
      body,
    ),
  resolveComment: (contentId: string, commentId: string, body: { resolutionNote?: string } = {}) =>
    api.post<MedContentSectionCommentRow>(
      `/med-content/${contentId}/comments/${commentId}/resolve`,
      body,
    ),

  // --- Slide comments (Phase M-C.5) --------------------------------------
  listDeckComments: (deckJobId: string) =>
    api.get<{ deckJobId: string; comments: MedSlideCommentRow[] }>(
      `/med-slide-decks/${deckJobId}/comments`,
    ),
  listSlideComments: (slideId: string) =>
    api.get<{ slideId: string; comments: MedSlideCommentRow[] }>(
      `/med-slides/${slideId}/comments`,
    ),
  createSlideComment: (
    slideId: string,
    body: {
      text:              string
      severity?:         'info' | 'warning' | 'blocking'
      parentCommentId?:  string
      mentionedUserIds?: string[]
    },
  ) =>
    api.post<MedSlideCommentRow>(
      `/med-slides/${slideId}/comments`,
      body,
    ),
  resolveSlideComment: (commentId: string, body: { resolutionNote?: string } = {}) =>
    api.post<MedSlideCommentRow>(
      `/med-slide-comments/${commentId}/resolve`,
      body,
    ),

  // AI debug step log — migration 105 Package C-8. Returns the per-call
  // step emissions the ai-suggest + slide-ai-suggest retry wrappers
  // write (manifest_extracted, validator_check_result, validator_retry).
  // Clinical has a richer GET /documents/:id/ai-debug that bundles
  // sources + flags + passes + build summary; Module C returns only the
  // steps for now (same minimum-viable shape Module B uses).
  aiDebugSteps: (contentItemId: string) =>
    api.get<{
      contentItemId: string
      draftSteps: Array<{
        id:         string
        kind:       string
        message:    string
        sectionId:  string | null
        details:    Record<string, unknown>
        elapsedMs:  number | null
        timestamp:  string
      }>
    }>(`/med-content/${contentItemId}/ai-debug-steps`),
}

// --- Comment shapes (Phase M-C.5) --------------------------------------

export interface MedContentSectionCommentRow {
  id:               string
  contentItemId:    string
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

export interface MedSlideCommentRow {
  id:               string
  slideId:          string
  deckJobId:        string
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

// --- Section + lock shapes (Phase M-C.2/4) -----------------------------

export interface MedContentSectionRow {
  id:            string
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  contentHtml:   string
  wordCount:     number
  aiConfidence:  number | null
  aiFlags:       string[]
  lastEditedBy:  string | null
  lastEditedAt:  string | null
}

export interface MedSectionLockHolder {
  userId:           string
  acquiredAt:       string
  lastHeartbeatAt:  string
  expiresInSeconds: number
}

export interface MedSectionLockResult {
  outcome:      'acquired' | 'extended' | 'stolen' | 'conflict'
  holder:       MedSectionLockHolder
  staleSeconds: number
}

// --- Slide deck shape (API returns these verbatim) ---------------------

export interface MedSlide {
  id:              string
  deckJobId:       string
  position:        number
  title:           string
  bodyHtml:        string
  speakerNotes:    string
  aiGenerated:     boolean
  aiModel:         string | null
  aiGeneratedAt:   string | null
  aiPrompt:        string | null
  lastEditedBy:    string | null
  lastEditedAt:    string | null
  createdAt:       string
  updatedAt:       string
}

export interface MedSlideDeck {
  id:                    string
  contentItemId:         string
  source:                string
  congressTarget:        string | null
  slideCountLimit:       number
  status:                'draft' | 'generating' | 'ready' | 'exported'
  aiModel:               string | null
  aiFootprintPct:        number | null
  policyVersionAtCreate: number | null
  generatedAt:           string | null
  createdAt:             string
  updatedAt:             string
}

export interface SlideDeckResponse {
  deck:   MedSlideDeck
  slides: MedSlide[]
}
