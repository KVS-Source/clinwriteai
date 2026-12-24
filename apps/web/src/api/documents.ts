import { api } from './client'
import type { SourceCategoryOption } from '../utils/sourceCategories'
import type { ChecklistStageKey } from '../utils/checklistStage'
import type { DiffHunk } from '../panels/wordDiff'
import type {

  Document, ChecklistItem, AuditEntry, Comment,
  AISuggestion, SignatureRecord, DocumentVersion, DocumentStage, VoiceNote,
  CreateDocumentBody, UpdateSectionBody, CompleteItemBody, WaiveItemBody,
  RestoreSectionsBody, SubmitForReviewBody, AddCommentBody,
  ResolveCommentBody, AISuggestBody, AcceptSuggestionBody,
  RegulatoryRegion,
} from '@platform/types'

/** A Section History row's change: the changed places, capped in size by the API. */
export interface SectionHistoryChange {
  added: number
  removed: number
  hunks: DiffHunk[]
  /** Places that changed but are cut from `hunks`. */
  moreHunks: number
}

export interface MentionablePerson { id: string; name: string; initials: string | null; projectRole: string | null }

/** GET /documents/:id/checklist/template-update — `available` is null when the checklist is on the current template. */
export type ChecklistTemplateUpdate =
  | { available: null }
  | {
      currentVersion: number
      available: { templateId: string; version: number; effectiveDate: string; changeReason: string; scope: 'platform' | 'project' }
      added:   Array<{ text: string; framework: string; stage: string; frameworkMandatory: boolean }>
      changed: Array<{ text: string; fields: Array<'frameworkMandatory' | 'ownerRaci' | 'stage' | 'autoCompleteOn'> }>
      removed: Array<{ text: string; framework: string; stage: string; status: string }>
      unchangedCount: number
      canAdopt: boolean
    }

// Submit for review, when other authors (R) still have to submit their part.
export interface PartSubmittedResponse {
  id:             string
  status:         string
  partSubmitted:  true
  pendingAuthors: Array<{ userId: string; name: string }>
}

// Protocol-metadata patch body for PATCH /documents/:id/protocol-metadata.
// Every key is optional + nullable: present+null clears the column, absent
// leaves it untouched. The panel's onBlur autosave sends one field at a time.
export interface ProtocolMetadataPatch {
  studyTitle?: string | null
  protocolNumber?: string | null
  protocolVersion?: string | null
  sponsor?: string | null
  investigationalProduct?: string | null
  studyDesign?: string | null
  targetPopulation?: string | null
  regulatoryRegion?: RegulatoryRegion | null
}

// --- Source documents (per-project upload library) ---

export type SourceDocState = 'saved' | 'rejected'
export type SourceDocSort = 'title' | 'file' | 'category' | 'state' | 'scan' | 'usedIn' | 'size' | 'uploaded'

export interface SourceDocument {
  id: string
  title: string
  fileName: string
  fileSizeBytes: number
  contentType: string
  /** PDF / raster image — can be opened in the viewer panel */
  previewable: boolean
  /** Source category key (see utils/sourceCategories.ts) */
  category: string
  /** 'set' = chosen when saved to the library; 'detected' = filename guess for an unsaved/legacy file */
  categorySource: 'set' | 'detected'
  origin: string | null
  version: string | null
  state: SourceDocState
  virusScanStatus: string
  /** Documents written from this source */
  usedIn: Array<{ id: string; title: string }>
  uploadedBy: { id: string; name: string | null; email: string | null }
  uploadedAt: string
  /** What the upload-time checks found; null for files uploaded before them. */
  check?: SourceFileCheck | null
}

export type SourceRole = 'evidence' | 'example'

/** Upload-time checks of a source file (API source-check.ts fileCheckOf). */
export interface SourceFileCheck {
  /** The AI drafter can read it; null when not checked yet. */
  usable:           boolean | null
  problem:          string | null
  scannedPages:     number | null
  /** Looks like a sample, template or mock-up rather than a real study document. */
  looksLikeExample: boolean
  exampleReason:    string | null
  study:            { protocolNumber: string | null; drug: string | null; sponsor: string | null } | null
  duplicateOf:      { id: string; title: string } | null
  /** The role chosen when the file was saved to the library (optional: files saved before it have none). */
  sourceRole?:      SourceRole | null
}

/** The AI drafting cost estimate (POST …/documents/cost-estimate). Amounts in `currency`. */
export type CostEstimate =
  | { enabled: false }
  | { enabled: true; available: false }
  | {
      enabled: true; available: true
      currency: string; rateMissing: boolean
      low: number; high: number; lowUsd: number; highUsd: number
      minutesLow: number; minutesHigh: number
      model: string; rateCardVersion: string | null
      basis: { sections: number; sourceTokens: number; perSectionSourceTokens: number; cached: boolean; validationPasses: [number, number] }
    }

/** New Document source check (POST …/documents/source-check). */
export interface SourceCheckIssue {
  code:      string
  severity:  'block' | 'warn'
  message:   string
  uploadIds: string[]
}
export interface SourceCheckResult {
  ok:         boolean
  issues:     SourceCheckIssue[]
  unknownIds: string[]
}

export interface SourceDocumentPage {
  items: SourceDocument[]
  total: number
  page: number
  pageSize: number
  summary: { files: number; saved: number; rejected: number }
}

export interface SourceDocumentQuery {
  q?: string
  state?: SourceDocState | 'all'
  sort?: SourceDocSort
  dir?: 'asc' | 'desc'
  page?: number
  pageSize?: number
}

// --- Reference links (document text -> source document), FR-A-022 ---

export interface SourceReference {
  id: string
  documentId: string
  sectionId: string
  spanText: string
  uploadId: string
  fileName: string | null
  contentType: string | null
  previewable: boolean
  page: number | null
  locator: string | null
  /** range in the section's whitespace-collapsed text; null on older references (located by text) */
  startOffset: number | null
  endOffset: number | null
  createdBy: { id: string; name: string | null }
  createdAt: string
}

// A source a document is based on, with the sections that cite it.
export interface DocumentSourceLink {
  uploadId: string
  title: string
  fileName: string
  category: string
  origin: string | null
  version: string | null
  contentType: string
  previewable: boolean
  linkedAt: string
  /** one of the document's own sources (not an example): only these can be cited */
  citable?: boolean
  sections: Array<{ sectionId: string; number: string | null; title: string; references: number }>
}

export interface CreateSourceReferenceBody {
  sectionId: string
  spanText: string
  uploadId: string
  page?: number
  locator?: string
  startOffset?: number
  endOffset?: number
  /** the text is "[n]": the source's number in the References section; a source not listed there yet is added */
  citeNumber?: number
}

export interface SaveSourceBody {
  title: string
  category: string
  origin?: string
  version?: string
  overrides?: string[]
  /** Evidence or Example: the role a new document starts this source with. */
  role?: SourceRole
  /** Source-distillation tag (migration 114, X-9). The 'example' side is sent
   *  through the distillation pipeline when FEATURE_SOURCE_DISTILLATION is on
   *  server-side. Usually mirrors `role` but is persisted on the upload row
   *  (not the per-document link), so it carries across documents. */
  sourceKind?: SourceRole
}

export interface ReturnBaseline {
  versionNumber: string
  returnedAt: string
  sections: Array<{ sectionId: string; sectionNumber: string; sectionTitle: string; contentHtml: string }>
}

export interface HeadingFlag {
  sectionId: string
  number:    string
  title:     string
  /** missing: no introduction though the sub-sections have text; stale: a sub-section changed after it. */
  reason:    'missing' | 'stale'
  changed:   Array<{ number: string; title: string }>
}
export interface HeadingFlagsResult { flags: HeadingFlag[]; drafting: boolean; canAct: boolean; locked: string | null }

/** How an AI edit of a section came out (API section-answer.ts). */
export interface AiAnswerDetails {
  mode:          'blocks' | 'section' | 'selection'
  cutOffAt:      { subsection: string | null; lastWords: string } | null
  changes:       Array<{ op: 'replace' | 'insert' | 'delete'; id: string; before: string; after: string }>
  warnings:      Array<{ code: 'much_shorter' | 'much_longer' | 'lost_table' | 'lost_heading' | 'no_change'; percent?: number; count?: number }>
  sources:       Array<{ uploadId: string; title: string; how: 'text' | 'pdf' | 'image' | 'unread'; chars: number; totalChars: number; places: string[]; note: string | null }>
  selectionText: string | null
}

export const documentsApi = {
  // Sources a document is based on
  listDocumentSources: (documentId: string) =>
    api.get<{ documentId: string; items: DocumentSourceLink[] }>(`/documents/${documentId}/sources`),
  /** Which of the document's sources lists each published work (References entries that aren't uploaded files) */
  findReferenceLinks: (documentId: string, entries: string[]) =>
    api.post<{ items: Array<{ entry: string; uploadId: string; page: number | null; quote: string }> }>(`/documents/${documentId}/reference-links`, { entries }),
  // Reference links
  listReferences: (documentId: string, sectionId?: string) =>
    api.get<{ projectId: string; items: SourceReference[] }>(
      `/documents/${documentId}/references${sectionId ? `?sectionId=${encodeURIComponent(sectionId)}` : ''}`),
  createReference: (documentId: string, body: CreateSourceReferenceBody) =>
    api.post<SourceReference>(`/documents/${documentId}/references`, body),
  // Withdraw a link — the API keeps the original record and logs the removal
  removeReference: (documentId: string, referenceId: string, reason?: string) =>
    api.post<{ id: string; removedAt: string }>(`/documents/${documentId}/references/${encodeURIComponent(referenceId)}/remove`, reason ? { reason } : {}),
  // PDF / image bytes for the viewer panel. `fromDocumentId` puts the view on that document's audit trail.
  previewSource: (projectId: string, uploadId: string, fromDocumentId?: string) =>
    api.download(`/projects/${projectId}/source-documents/${encodeURIComponent(uploadId)}/preview${fromDocumentId ? `?documentId=${encodeURIComponent(fromDocumentId)}` : ''}`),

  // Source-document categories: the built-ins plus the organisation's own (a PM adds them).
  listSourceCategories: () =>
    api.get<{ items: SourceCategoryOption[] }>('/source-categories'),
  addSourceCategory: (label: string) =>
    api.post<SourceCategoryOption>('/source-categories', { label }),

  // Source documents
  getSourceAccess: (projectId: string) =>
    api.get<{ canView: boolean; canUpload: boolean; canDelete: boolean }>(`/projects/${projectId}/source-documents/access`),
  listSources: (projectId: string, query: SourceDocumentQuery = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '' && v !== 'all') qs.set(k, String(v))
    const suffix = qs.toString() ? `?${qs}` : ''
    return api.get<SourceDocumentPage>(`/projects/${projectId}/source-documents${suffix}`)
  },
  // Original file, as a Blob. Goes through the shared client so auth, the demo-persona
  // header and error bodies behave like every other call.
  downloadSource: (projectId: string, uploadId: string, fromDocumentId?: string) =>
    api.download(`/projects/${projectId}/source-documents/${encodeURIComponent(uploadId)}/download${fromDocumentId ? `?documentId=${encodeURIComponent(fromDocumentId)}` : ''}`),

  // Documents
  list: (projectId: string) =>
    api.get<Document[]>(`/projects/${projectId}/documents`),
  get: (documentId: string) =>
    api.get<Document>(`/documents/${documentId}`),
  // The Final Document screen's read — same content, but the API refuses those who may not
  // read the Final Document (admin, guest, QC (Q) alone), as the screen does.
  getFinal: (documentId: string) =>
    api.get<Document>(`/documents/${documentId}/final`),
  // The fonts the document's template sets for body text and headings (null: the template names none).
  getTemplateFormat: (documentId: string) =>
    api.get<{ fonts: { body: string | null; heading: string | null } }>(`/documents/${documentId}/template-format`),
  // The server-made PDF of the Final Document, as a Blob.
  downloadFinalPdf: (documentId: string) =>
    api.download(`/documents/${documentId}/final/pdf`),
  create: (projectId: string, body: CreateDocumentBody) =>
    api.post<Document>(`/projects/${projectId}/documents`, body),
  /** The AI drafting cost estimate, when the document type's policy shows it. */
  costEstimate: (projectId: string, body: { type: string; sources: Array<{ uploadId: string; role: SourceRole }> }) =>
    api.post<CostEstimate>(`/projects/${projectId}/documents/cost-estimate`, body),
  /** Raise a document's AI cost limit (set at New Document), in the install's currency. PMs only. */
  setAiCostLimit: (documentId: string, amount: number) =>
    api.put<{ limit: { amount: number; currency: string; usd: number }; spent: number; currency: string }>(`/documents/${documentId}/ai-cost-limit`, { amount }),
  /** Main headings whose introduction is missing or older than their sub-sections (right panel "Section introductions"). */
  headingFlags: (documentId: string) =>
    api.get<HeadingFlagsResult>(`/documents/${documentId}/heading-flags`),
  /** An AI introduction for a main heading, from its sub-sections. A preview: nothing is saved. */
  redraftHeading: (documentId: string, sectionId: string) =>
    api.post<{ html: string; aiCallRecordId: string | null; model: string; cutOff?: boolean; cutOffAt?: AiAnswerDetails['cutOffAt'] }>(`/documents/${documentId}/headings/${encodeURIComponent(sectionId)}/redraft`, {}),
  /** Save a previewed introduction as an AI-drafted edit (when the section isn't open in this editor). */
  acceptHeading: (documentId: string, sectionId: string, body: { html: string; aiCallRecordId?: string; model?: string }) =>
    api.post<{ ok: true; versionNumber: string }>(`/documents/${documentId}/headings/${encodeURIComponent(sectionId)}/accept`, body),
  /** Keep the heading as it is; it is flagged again only when a sub-section changes. */
  keepHeading: (documentId: string, sectionId: string) =>
    api.post<{ ok: true }>(`/documents/${documentId}/headings/${encodeURIComponent(sectionId)}/keep`, {}),
  /** Can these sources be drafted from, and what will be missing (shown before Create). */
  sourceCheck: (projectId: string, body: { type: string; sources: Array<{ uploadId: string; role: SourceRole }> }) =>
    api.post<SourceCheckResult>(`/projects/${projectId}/documents/source-check`, body),
  upload: (projectId: string, formData: FormData) =>
    api.upload(`/projects/${projectId}/documents/upload`, formData),
  // Throw away an upload the user never saved to the library (cancelled the upload form).
  discardSource: (projectId: string, uploadId: string) =>
    api.delete<void>(`/projects/${projectId}/source-documents/${encodeURIComponent(uploadId)}`),
  saveSource: (projectId: string, uploadId: string, body: SaveSourceBody) =>
    api.post<{ id: string; title: string; category: string }>(
      `/projects/${projectId}/source-documents/${encodeURIComponent(uploadId)}/save`, body),
  confirmClassification: (projectId: string, body: unknown) =>
    api.post<Document>(`/projects/${projectId}/documents/confirm-classification`, body),
  updateSection: (documentId: string, sectionId: string, body: UpdateSectionBody) =>
    api.patch<Document>(`/documents/${documentId}/sections/${sectionId}`, body),
  // Search-and-replace of a TBD placeholder: every section of the current version, one section
  // (`sectionId`), or one occurrence in it (`occurrence`, from 0). One tx, one audit entry.
  // `historyId`s undo it.
  // `match: 'text'` is the Search tab's replace (visible text only, `caseSensitive` as chosen; `expected` = the total shown).
  replaceTbd: (documentId: string, body: { find: string; replace: string; sectionId?: string; expected?: number; match?: 'placeholder' | 'text'; caseSensitive?: boolean }) =>
    api.post<{
      sectionsAffected: number
      totalOccurrences: number
      updated:          Array<{ sectionId: string; occurrences: number; historyId?: string }>
    }>(`/documents/${documentId}/tbd-replace`, body),
  undoTbdReplace: (documentId: string, historyIds: string[]) =>
    api.post<{ sectionsAffected: number }>(`/documents/${documentId}/tbd-replace/undo`, { historyIds }),
  // AI auto-fill TBDs from attached sources — the AI is given the passages
  // that match each TBD and answers it. One run takes a fixed number of TBDs;
  // `remaining` says how many are left for the next. Answerable items are applied
  // server-side via the same replaceAcrossSections; unanswerable items
  // come back with a diagnostic reason so the writer knows what to fix.
  tbdAutofill: (documentId: string) =>
    api.post<{
      scanned:          number
      filled:           Array<{ tbd: string; marker: string; value?: string; occurrences: number }>
      unresolvable:     Array<{ tbd: string; marker: string; reason?: string }>
      missed:           Array<{ tbd: string; marker: string; reason?: string }>
      sectionsAffected: number
      /** Not asked yet: run again. */
      remaining:        number
      /** Asked in an earlier run about the same sources, without an answer: not asked again. */
      alreadyChecked:   number
      unreadable:       Array<{ title: string; reason: string }>
    }>(`/documents/${documentId}/tbd-autofill`, {}),
  // Instructions for the AI drafter. Empty clears them; the server trims and audits.
  updateAiInstructions: (documentId: string, instructions: string) =>
    api.patch<{ smePrompt: string | null }>(`/documents/${documentId}/ai-instructions`, { instructions }),
  // Protocol metadata (migration 60). Partial, nullable; server validates.
  updateProtocolMetadata: (documentId: string, patch: ProtocolMetadataPatch) =>
    api.patch<Document>(`/documents/${documentId}/protocol-metadata`, patch),
  // Mark a section complete / reopen it. Saving content moves a section back
  // to in_progress, so this is the only route to complete (ICH E3 validator).
  setSectionIchStatus: (documentId: string, sectionId: string, status: 'complete' | 'in_progress') =>
    api.patch<{ sectionId: string; ichStatus: 'complete' | 'in_progress' }>(
      `/documents/${documentId}/sections/${encodeURIComponent(sectionId)}/ich-status`, { status },
    ),
  // Versions
  // Deadlines after creation: the target date is the PM's, the review due date the authors'.
  getDeadlineAccess: (documentId: string) =>
    api.get<{ canEditTarget: boolean; canEditReviewDue: boolean }>(`/documents/${documentId}/deadlines/access`),
  setTargetDate: (documentId: string, date: string | null) =>
    api.patch<{ targetCompletionDate: string | null }>(`/documents/${documentId}/target-date`, { date }),
  setReviewDueDate: (documentId: string, date: string) =>
    api.patch<{ reviewDueAt: string | null }>(`/documents/${documentId}/review-due-date`, { date }),
  getVersionAccess: (documentId: string) =>
    api.get<{ canView: boolean }>(`/documents/${documentId}/versions/access`),
  // The text as it was when the document was last sent back to authoring; null on a first round.
  getChangesSinceReturn: (documentId: string) =>
    api.get<{ baseline: ReturnBaseline | null }>(`/documents/${documentId}/changes-since-return`),
  getVersions: (documentId: string) =>
    api.get<DocumentVersion[]>(`/documents/${documentId}/versions`),
  // One version's sections as stored (Version Diff compares two of these).
  getVersionSections: (documentId: string, versionId: string) =>
    api.get<{
      id: string
      versionNumber: string
      sections: Array<{ sectionId: string; sectionNumber: string; sectionTitle: string; contentHtml: string }>
    }>(`/documents/${documentId}/versions/${versionId}/sections`),
  // Explicit "Create new version" — snapshots the current section set into a
  // brand-new DocumentVersion row. Normal section saves mutate in place; this
  // is one of the three sanctioned triggers for a new version (the others are
  // review-bounce and restore).
  createVersion: (documentId: string, body: { label?: 'Draft' | 'For Review' | 'Final'; note?: string } = {}) =>
    api.post<DocumentVersion>(`/documents/${documentId}/versions`, body),
  restoreSections: (documentId: string, body: RestoreSectionsBody) =>
    api.post<Document>(`/documents/${documentId}/restore`, body),
  // Review
  // Each author (R) submits their own part. 200 → every author has submitted and the
  // document is in review; 202 → this author's part is in, others still to submit.
  submitForReview: (documentId: string, body: SubmitForReviewBody) =>
    api.post<Document | PartSubmittedResponse>(`/documents/${documentId}/submit-for-review`, body),
  // Stage (PRD-A-010 linear stage-gated progression). Advance moves the
  // document to the next stage in [study-start-up → during-study → post-study
  // → cross-functional-review → crm → final-output]. Fails 422 when the
  // document is already at Final Output.
  getStage: (documentId: string) =>
    api.get<{
      documentId: string
      current:      DocumentStage | null
      currentLabel: string | null
      next:         DocumentStage | null
      nextLabel:    string | null
      terminal:     boolean
    }>(`/documents/${documentId}/stage`),
  // Adds the template's empty headings to a document that has no sections.
  applyTemplateSections: (documentId: string) =>
    api.post<{ sectionCount: number }>(`/documents/${documentId}/apply-template`, {}),
  advanceStage: (documentId: string) =>
    api.post<Document>(`/documents/${documentId}/advance-stage`, {}),
  // Section locks (sPM-autosave). Lease-based advisory lock on
  // (documentId, sectionId). The hook useSectionLock drives this; the
  // bottom-line contract is: hold a live lock before you call
  // updateSection, or the server returns 423 Locked.
  acquireSectionLock: (documentId: string, sectionId: string) =>
    api.post<{
      outcome: 'acquired' | 'extended' | 'stolen'
      holder: { userId: string; acquiredAt: string; lastHeartbeatAt: string; expiresInSeconds: number }
      staleSeconds: number
    }>(`/documents/${documentId}/sections/${sectionId}/lock`, {}),
  releaseSectionLock: (documentId: string, sectionId: string) =>
    api.delete<{ released: boolean }>(`/documents/${documentId}/sections/${sectionId}/lock`),
  getDocumentLocks: (documentId: string) =>
    api.get<{
      documentId: string
      staleSeconds: number
      locks: Array<{ sectionId: string; holder: { userId: string; acquiredAt: string; lastHeartbeatAt: string; expiresInSeconds: number } }>
    }>(`/documents/${documentId}/locks`),
  // Project-level checklist summary — read-only aggregate used by the home
  // page's "Checklist status" box. Never materialises missing instances.
  getProjectChecklistSummary: (projectId: string) =>
    api.get<{
      totalDocuments: number
      documentsWithChecklist: number
      totalItems: number
      complete: number
      pending: number
      waived: number
      mandatoryPending: number
    }>(`/projects/${projectId}/checklist-summary`),

  // Phase 4b admin — template management. All admin-gated.
  listChecklistTemplates: () =>
    api.get<Array<{
      id: string
      deliverableType: string
      /** Filed under the old hyphenated spelling: no document uses it, and it can't be changed. */
      legacySpelling: boolean
      storedType: string
      projectId: string | null
      version: number
      effectiveDate: string
      changeReason: string
      isCurrent: boolean
      templateStatus: 'draft' | 'locked'
      approvedBy: string | null
      approvedByName?: string | null
      approvedAt: string | null
      createdBy: string
      createdByName?: string
      createdAt: string
      itemCount: number
      instanceCount: number
      /** The projects that use this project checklist; empty for the platform baseline (all other projects). */
      projects?: Array<{ id: string; name: string }>
    }>>(`/checklist-templates`),
  getChecklistTemplate: (templateId: string) =>
    api.get<{
      id: string
      deliverableType: string
      legacySpelling: boolean
      storedType: string
      projectId: string | null
      version: number
      effectiveDate: string
      changeReason: string
      isCurrent: boolean
      templateStatus: 'draft' | 'locked'
      approvedBy: string | null
      approvedByName?: string | null
      approvedAt: string | null
      createdBy: string
      createdByName?: string
      createdAt: string
      instanceCount: number
      // Approval cycle (CW-029): who authored this draft, and whether the caller may approve it.
      draftAuthors?: string[]
      canApprove?: boolean
      // Whether the caller may change this template (Project Managers only; everyone else reads).
      canEdit?: boolean
      // The projects that use this project checklist (empty for the platform baseline, which serves the rest).
      projects?: Array<{ id: string; name: string }>
      items: Array<{
        id: string
        text: string
        framework: string
        frameworkMandatory: boolean
        ownerRaci: 'R' | 'A' | 'C' | 'Q' | 'I'
        // Stored under the new names, or (older templates) the old six: read it with normalizeChecklistStage.
        stage:
          | ChecklistStageKey
          | 'study_start_up' | 'during_study' | 'reporting' | 'cross_functional_review' | 'crm' | 'final_output'
        autoCompleteOn: string | null
        sortOrder: number
      }>
    }>(`/checklist-templates/${templateId}`),
  approveChecklistTemplate: (templateId: string) =>
    api.post<{ id: string; version: number; inFlightDocumentsNotified?: number }>(`/checklist-templates/${templateId}/approve`, {}),
  createChecklistTemplate: (body: {
    deliverableType: string
    changeReason?: string
    items: Array<{
      text: string
      framework: string
      frameworkMandatory: boolean
      ownerRaci: 'R' | 'A' | 'C' | 'Q' | 'I'
      stage: ChecklistStageKey
      autoCompleteOn: string | null
    }>
    /** Empty: the platform baseline. Otherwise a project checklist these projects use. */
    projectIds?: string[]
  }) => api.post<{ id: string; version: number; templateStatus: 'draft' }>('/checklist-templates', body),
  setChecklistTemplateProjects: (templateId: string, projectIds: string[]) =>
    api.put<{ projects: Array<{ id: string; name: string }> }>(`/checklist-templates/${templateId}/projects`, { projectIds }),
  bumpChecklistTemplateDraft: (templateId: string) =>
    api.post<{ id: string; version: number; templateStatus: 'draft' }>(`/checklist-templates/${templateId}/bump-draft`, {}),
  cloneChecklistTemplateToProject: (templateId: string, projectId: string) =>
    api.post<{ id: string; projectId: string; version: number; templateStatus: 'draft' }>(
      `/checklist-templates/${templateId}/clone-to-project`,
      { projectId },
    ),
  addChecklistTemplateItem: (templateId: string, body: {
    text: string
    framework: string
    frameworkMandatory?: boolean
    ownerRaci: 'R' | 'A' | 'C' | 'Q' | 'I'
    stage: ChecklistStageKey
    autoCompleteOn?: string | null
  }) => api.post<{ id: string }>(`/checklist-templates/${templateId}/items`, body),
  patchChecklistTemplateItem: (itemId: string, body: {
    text?: string
    framework?: string
    frameworkMandatory?: boolean
    ownerRaci?: 'R' | 'A' | 'C' | 'Q' | 'I'
    stage?: ChecklistStageKey
    autoCompleteOn?: string | null
  }) => api.patch<{ id: string }>(`/checklist-templates/items/${itemId}`, body),
  deleteChecklistTemplateItem: (itemId: string) =>
    api.delete<void>(`/checklist-templates/items/${itemId}`),
  moveChecklistTemplateItem: (itemId: string, direction: 'up' | 'down') =>
    api.post<{ ok: true }>(`/checklist-templates/items/${itemId}/move`, { direction }),

  // Checklist
  getChecklistAccess: (documentId: string) =>
    api.get<{ canView: boolean; canEdit?: boolean; chainActive?: boolean }>(`/documents/${documentId}/checklist/access`),
  getChecklist: (documentId: string) =>
    api.get<ChecklistItem[]>(`/documents/${documentId}/checklist`),
  // A newer approved checklist template for this document (CW-028, FR-A-001c): what adopting it changes.
  getChecklistTemplateUpdate: (documentId: string) =>
    api.get<ChecklistTemplateUpdate>(`/documents/${documentId}/checklist/template-update`),
  adoptChecklistTemplate: (documentId: string, templateId: string) =>
    api.post<{ templateVersion: number; added: number; changed: number; removed: number; unchanged: number }>(
      `/documents/${documentId}/checklist/adopt-template`, { templateId },
    ),
  // Compliance Summary appendix of the output document (FR-A-030 / AC-A-029).
  getComplianceSummary: (documentId: string) =>
    api.get<{
      documentId: string
      checklistTemplateVersion: number | null
      generatedAt: string
      frameworks: Array<{
        name: string
        version: string | null
        jurisdiction: string | null
        description: string | null
        sourceUrl: string | null
        inRegistry: boolean
        rules: Array<{ text: string; mandatory: boolean; status: string; group?: string | null }>
      }>
      waivedMandatory: Array<{ text: string; framework: string; waivedBy: string | null; waivedAt: string | null; reason: string | null }>
      removedMandatory?: Array<{ text: string; framework: string; removedBy: string | null; removedAt: string | null; reason: string | null }>
    }>(`/documents/${documentId}/compliance-summary`),
  completeItem: (documentId: string, itemId: string, body: CompleteItemBody) =>
    api.patch<ChecklistItem>(`/documents/${documentId}/checklist/${itemId}/complete`, body),
  waiveItem: (documentId: string, itemId: string, body: WaiveItemBody) =>
    api.patch<ChecklistItem>(`/documents/${documentId}/checklist/${itemId}/waive`, body),
  removeChecklistItem: (documentId: string, itemId: string, body: { reason: string }) =>
    api.post<ChecklistItem>(`/documents/${documentId}/checklist/${itemId}/remove`, body),
  reopenChecklistItem: (documentId: string, itemId: string, body: { reason?: string }) =>
    api.post<ChecklistItem>(`/documents/${documentId}/checklist/${itemId}/reopen`, body),
  addChecklistItem: (documentId: string, body: { text: string; framework: string; frameworkMandatory?: boolean; stage?: NonNullable<ChecklistItem['stage']> }) =>
    api.post<ChecklistItem>(`/documents/${documentId}/checklist`, body),
  // Comments
  getComments: (documentId: string) =>
    api.get<Comment[]>(`/documents/${documentId}/comments`),
  // Every comment on the project's documents in one call (each row has its documentId).
  getProjectComments: (projectId: string) =>
    api.get<Comment[]>(`/projects/${projectId}/comments`),
  getCommentAccess: (documentId: string) =>
    api.get<{ canAdd: boolean; closedAfterSigning?: boolean; takesPartNextRound?: boolean }>(`/documents/${documentId}/comments/access`),
  // People who can be @mentioned in a comment on this document (its project's people, not you).
  getMentionable: (documentId: string) =>
    api.get<MentionablePerson[]>(`/documents/${documentId}/comments/mentionable`),
  addComment: (documentId: string, body: AddCommentBody) =>
    api.post<Comment>(`/documents/${documentId}/comments`, body),
  // The UI's ResolutionType is hyphenated ('accept-with-modification'); the API's
  // enum is underscored ('accept_with_modification') and rejects the hyphenated form.
  resolveComment: (documentId: string, commentId: string, body: ResolveCommentBody) =>
    api.patch<Comment>(`/documents/${documentId}/comments/${commentId}/resolve`, {
      ...body, resolutionType: body.resolutionType.replace(/-/g, '_'),
    }),
  // Audit
  // Newest first. Without `page` the server returns up to its default page.
  // `from` / `to` (ISO instants) narrow it to a date-time range; `sectionId` /
  // `sectionNumber` to one section's entries (total and paging count only those).
  getAuditTrail: (documentId: string, page?: { limit: number; offset: number; from?: string; to?: string; sectionId?: string; sectionNumber?: string; filter?: 'edits' | 'ai' | 'comments' | 'signatures' | 'access' | 'review' | 'status' | 'crm' | 'locks' | 'export' | 'setup' }) => {
    const qs = page
      ? new URLSearchParams(Object.entries({ limit: page.limit, offset: page.offset, from: page.from, to: page.to, sectionId: page.sectionId, sectionNumber: page.sectionNumber, filter: page.filter })
          .filter(([, v]) => v !== undefined && v !== '')
          .map(([k, v]) => [k, String(v)])).toString()
      : ''
    return api.get<{ entries: AuditEntry[]; total: number; limit: number; offset: number }>(
      `/documents/${documentId}/audit${qs ? `?${qs}` : ''}`,
    )
  },
  // Voice notes
  getVoiceNotes: (documentId: string) =>
    api.get<VoiceNote[]>(`/documents/${documentId}/voice-notes`),
  // Multipart upload — audio bytes as the file field, sectionRef + duration
  // as query params (API contract §7). The server stores the audio in the
  // 'voice' blob bucket + enqueues a transcription job; the returned
  // VoiceNote has `transcript: ""` until the worker completes.
  uploadVoiceNote: (
    documentId: string,
    args: { audio: Blob; filename: string; sectionRef: string; durationSeconds?: number },
  ) => {
    const form = new FormData()
    form.append('audio', args.audio, args.filename)
    const qs = new URLSearchParams({ sectionRef: args.sectionRef })
    if (args.durationSeconds !== undefined) qs.set('durationSeconds', String(args.durationSeconds))
    return api.upload<VoiceNote>(`/documents/${documentId}/voice-notes?${qs}`, form)
  },
  getVoiceNoteAudioUrl: (documentId: string, noteId: string) =>
    api.get<{ url: string; expiresInSeconds: number }>(
      `/documents/${documentId}/voice-notes/${noteId}/audio`,
    ),
  // AI
  aiSuggest: (documentId: string, body: AISuggestBody) =>
    api.post<AISuggestion>(`/documents/${documentId}/ai-suggest`, body),
  acceptSuggestion: (documentId: string, body: AcceptSuggestionBody) =>
    api.post<Document>(`/documents/${documentId}/ai-accept`, body),
  // Document Brief + AI-emitted open flags (sPM-carry-prompt step D).
  // Open flags are escape-hatch tokens the AI produced instead of
  // fabricating; the writer resolves or dismisses each one on the AI
  // Chat panel's yellow cards.
  listOpenFlags: (documentId: string, status?: 'open' | 'resolved' | 'dismissed') => {
    const qs = status ? `?status=${status}` : ''
    return api.get<{
      flags: Array<{
        id:             string
        documentId:     string
        sectionId:      string
        type:           'information_required' | 'conflict' | 'reference_verification_required' | 'missing_cross_ref_target'
        text:           string
        aiCallRecordId: string | null
        status:         'open' | 'resolved' | 'dismissed'
        resolvedBy:     string | null
        resolvedAt:     string | null
        resolutionNote: string | null
        createdAt:      string
        updatedAt:      string
      }>
    }>(`/documents/${documentId}/brief/open-flags${qs}`)
  },
  resolveOpenFlag: (documentId: string, flagId: string, body: { status: 'resolved' | 'dismissed'; resolutionNote?: string | null }) =>
    api.post<{ id: string; status: string }>(`/documents/${documentId}/brief/open-flags/${flagId}/resolve`, body),
  // Unified per-section edit history (sPM-section-history). Every save
  // writes a row — manual, AI accept, undo, restore. The optional filters
  // let the UI switch between the user's own feed and the team-wide view,
  // or restrict to one origin kind.
  getSectionHistory: (documentId: string, sectionId: string, filters: { mine?: boolean; origin?: 'manual' | 'ai' | 'undo' | 'restore' } = {}) => {
    const qs = new URLSearchParams()
    if (filters.mine)   qs.set('mine', 'true')
    if (filters.origin) qs.set('origin', filters.origin)
    const suffix = qs.toString() ? `?${qs}` : ''
    return api.get<{
      documentId: string
      sectionId: string
      currentVersionId: string | null
      /** The viewer is an author but not the lead author, so Revert is not offered to them. */
      revertLeadOnly?: boolean
      entries: Array<{
        id: string
        actorId: string
        actorName: string
        origin: 'manual' | 'ai' | 'undo' | 'restore'
        createdAt: string
        documentVersionId: string
        aiCallRecordId: string | null
        revertedFromId: string | null
        promptText: string | null
        aiIntent:  string | null
        aiModel:   string | null
        interveningCount: number
        interveningByActor: Array<{ actorId: string; actorName: string; count: number }>
        /** Plain-text preview of pre-edit content for the Section History row (sPM-autosave). */
        beforeExcerpt?: string
        /** Plain-text preview of post-edit content for the Section History row (sPM-autosave). */
        afterExcerpt?:  string
        /** What really changed, found on the full text: the changed words with a little text around them. */
        change?: SectionHistoryChange
        canRevert: boolean
      }>
      /** Rolled-up session view (sPM-autosave). Same shape as entries plus session fields. */
      sessions?: Array<{
        id: string
        actorId: string
        actorName: string
        origin: 'manual' | 'ai' | 'undo' | 'restore'
        createdAt: string
        documentVersionId: string
        aiCallRecordId: string | null
        revertedFromId: string | null
        promptText: string | null
        aiIntent:  string | null
        aiModel:   string | null
        interveningCount: number
        interveningByActor: Array<{ actorId: string; actorName: string; count: number }>
        beforeExcerpt?: string
        afterExcerpt?:  string
        change?: SectionHistoryChange
        canRevert: boolean
        sessionEntryCount: number
        sessionStartedAt:  string
        sessionRawRowIds:  string[]
      }>
    }>(`/documents/${documentId}/sections/${sectionId}/history${suffix}`)
  },
  // NOTE: these three "top-level" endpoints (/section-edits/*,
  // /ai-chat-messages/*) are registered inside documentsRoutes, which the
  // server mounts under prefix='/documents'. So the real serving path is
  // /documents/section-edits/... — not /section-edits/.... Prefixing the
  // client call here matches reality until the server plugin split lands.
  revertSectionEdit: (editHistoryId: string) =>
    api.post<{ ok: true; documentId: string; sectionId: string; contentHtml: string; revertedAt: string }>(
      `/documents/section-edits/${editHistoryId}/revert`, {},
    ),
  // Full before/after HTML for one history row (sPM-autosave diff expand).
  // Called lazily when the user clicks "Show change" on a row — avoids
  // shipping multi-KB snapshots on every history list GET.
  getSectionEditDiff: (editHistoryId: string) =>
    api.get<{
      editHistoryId: string
      documentId:    string | null
      sectionId:     string | null
      origin:        string
      createdAt:     string
      beforeHtml:    string | null
      afterHtml:     string
    }>(`/documents/section-edits/${editHistoryId}/diff`),

  // AI chat (sPM-ai-chat) — per-user, per-section conversation thread.
  // Every /ai-suggest call writes two rows (user turn + assistant turn)
  // into this thread; the panel renders them chronologically oldest-first.
  getAiChat: (documentId: string, sectionId: string) =>
    api.get<{
      documentId: string
      sectionId:  string
      actorId:    string
      messages: Array<{
        id:               string
        role:             'user' | 'assistant' | 'system'
        content:          string
        scope:            'section' | 'document' | 'source' | null
        /** 'incomplete': the answer stopped part-way; it can't be accepted. */
        kind:             'suggest' | 'explain' | 'incomplete' | null
        /** How a suggestion came out; null for other messages and for suggestions from before this was kept. */
        answer?:          AiAnswerDetails | null
        intent:           string | null
        aiModel:          string | null
        aiCallRecordId:   string | null
        appliedToSection: boolean
        appliedAt:        string | null
        createdAt:        string
      }>
    }>(`/documents/${documentId}/sections/${sectionId}/ai-chat`),
  // Same /documents prefix caveat as revertSectionEdit above — the route is
  // registered inside documentsRoutes so the real path has the /documents
  // prefix even though the endpoint isn't scoped to any one document.
  /** `currentContent`: the section as it is in the editor. Returns the section with the suggestion in it (or the revised passage). */
  acceptAiChatMessage: (messageId: string, currentContent?: string) =>
    api.post<{ id: string; appliedToSection: boolean; appliedAt: string | null; aiCallRecordId?: string | null; html?: string; mode?: AiAnswerDetails['mode'] | null }>(
      `/documents/ai-chat-messages/${messageId}/accept`, currentContent === undefined ? {} : { currentContent },
    ),
  // Signatures
  // The API at /documents/:id/signature-chains returns SignatureChain[]
  // (each with nested records). The UI consumes a flat SignatureRecord[]
  // of the active chain, so pick the most-recent chain's records here.
  // Prisma denorms are signerName + signerRole; the UI shape uses signer +
  // role + initials — map both here.
  getSignatureChain: async (documentId: string): Promise<SignatureRecord[]> => {
    type ApiRecord = {
      id: string; signerName: string; signerRole: string; meaning: string
      status: string; step: number; timestampUtc?: string | null
      authMethod?: string; documentHash?: string; versionAtDecision?: string
      signerDepartment?: string | null; signerTitle?: string | null
    }
    const chains = await api.get<Array<{ id: string; initiatedAt: string; records: ApiRecord[] }>>(
      `/documents/${documentId}/signature-chains`,
    )
    if (!Array.isArray(chains) || chains.length === 0) return []
    const records = chains[0].records ?? []
    return records.map(r => ({
      id:        r.id,
      signer:    r.signerName,
      initials:  r.signerName.split(/\s+/).slice(0, 2).map(w => (w[0] ?? '').toUpperCase()).join(''),
      role:      r.signerRole,
      meaning:   r.meaning as SignatureRecord['meaning'],
      status:    r.status as SignatureRecord['status'],
      step:      r.step,
      timestamp: r.timestampUtc ?? undefined,
      authMethod: r.authMethod,
      documentHash: r.documentHash,
      version_at_signing: r.versionAtDecision,
      signerDepartment: r.signerDepartment ?? null,
      signerTitle: r.signerTitle ?? null,
    }))
  },
  // Signing goes through the chain API (signaturesApi.signRecord →
  // POST /signature-records/:recordId/sign); POST /documents/:id/sign never existed.
  // Reference tools
  getTLF: (documentId: string) =>
    api.get<{
      package: { version: string; validatedBy: string; validatedDate: string }
      items: Array<{
        type: 'T' | 'L' | 'F'
        id: string                          // human-readable ref (e.g. "T-14.1.1")
        title: string
        linkedSections: string[]            // sectionRefs citing this item on THIS doc
        referenceCount: number
      }>
    }>(`/documents/${documentId}/tlf`),
  // The getICHE3 return shape is tightly coupled to ICHValidatorPanel —
  // if you change one, change the other in the same commit. A previous
  // piecemeal landing (see c5150ef) left the panel's as-cast reading
  // fields the wrapper didn't declare and tanked the demo deploy's
  // `tsc && vite build`. The panel consumes `code`, `sectionId`, `status`,
  // `inDocument`, `conditional` and the optional `waiver` payload directly
  // off this shape. `applicable` is false for anything but a full CSR;
  // `canWaive` is the API's own check for the current user (R or Q on the document).
  getICHE3: (documentId: string) =>
    api.get<{
      applicable:        boolean
      canWaive:          boolean
      canMarkComplete?:  boolean   // the Author, while the document is open for authoring (CW-039)
      documentTitle:     string
      completionPercent: number
      completeSections:  number
      completeCount:     number
      waivedCount:       number
      totalSections:     number
      sections: Array<{
        code:        string
        title:       string
        sectionId:   string
        status:      'complete' | 'in_progress' | 'not_started' | 'waived' | 'warning'
        inDocument:  boolean
        conditional: boolean
        hasContent?:  boolean
        wordCount?:   number
        requirement?: 'required' | 'not-required'
        // Breakdown behind the status-icon tooltip — informational, the
        // status above doesn't depend on it.
        progress?: {
          wordCount:        number
          minWords:         number
          placeholders:     number
          markedComplete:   boolean
          subsections?:     { total: number; completed: number }
          openComments:     number
          sourceReferences: number
          lastEditedAt:     string | null
          lastEditedByName: string | null
          checks:           Array<{ key: 'has_content' | 'no_placeholders' | 'subsections_complete' | 'no_open_comments' | 'marked_complete'; passed: boolean }>
          checksDone:       number
          checksTotal:      number
        }
        waiver?: {
          waivedBy:     string
          waivedByName: string | null
          waivedAt:     string
          reason:       string
          versionAtWaiver: string
        }
      }>
    }>(`/documents/${documentId}/ich-e3`),
  // The ICH E3 report as a formatted PDF (CW-040).
  downloadICHE3Pdf: (documentId: string) =>
    api.download(`/documents/${documentId}/ich-e3/pdf`),
  waiveICHE3Section: (documentId: string, sectionCode: string, reason: string) =>
    api.post<unknown>(`/documents/${documentId}/ich-e3/${encodeURIComponent(sectionCode)}/waive`, { reason }),
  unwaiveICHE3Section: (documentId: string, sectionCode: string) =>
    api.delete<void>(`/documents/${documentId}/ich-e3/${encodeURIComponent(sectionCode)}/waive`),
  // Presence
  updatePresence: (documentId: string, body: { sectionId: string; status: string }) =>
    api.post<{ activeSessions: unknown[] }>(`/documents/${documentId}/presence`, body),
  endPresence: (documentId: string) =>
    api.delete<void>(`/documents/${documentId}/presence`),
  // QA review
  getQAReview: (documentId: string) =>
    api.get<{ cadenceDays: number; lastReviewedAt: string | null; nextDueAt: string; isOverdue: boolean; daysOverdue: number }>(`/documents/${documentId}/qa-review`),
  logQAReview: (documentId: string, body: { reviewedBy: string; notes?: string }) =>
    api.post<{ auditEntryId: string; nextDueAt: string }>(`/documents/${documentId}/qa-review`, body),

  // Document templates — section skeleton + source-category rules per
  // deliverable type. Powers the New Document wizard.
  listTemplates: () =>
    api.get<DocumentTemplate[]>('/document-templates'),
}

export interface DocumentTemplateSection {
  id:      string
  number:  string
  title:   string
  usOnly?: boolean
}

export interface DocumentTemplate {
  id:                       string
  type:                     string
  label:                    string
  description:              string
  framework:                string
  sections:                 DocumentTemplateSection[]
  requiredSourceCategories: string[]
  version:                  number
  updatedAt:                string
  // Admin-shape extensions (optional so listTemplates callers stay typed).
  // The admin routes always populate these; the wizard's existing read
  // ignores them.
  isCurrent?:               boolean
  retiredAt?:               string | null
  createdAt?:               string
  createdBy?:               string
}
