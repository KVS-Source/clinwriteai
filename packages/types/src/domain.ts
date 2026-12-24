// Platform domain types — Module A Clinical Writing
// Source: docs/Technical_Architecture.md §4

// --- Enum union types ---

export type ProjectStatus = 'initiated' | 'ongoing' | 'on-hold' | 're-open' | 'closed'

// in-qc / qc-released: the QC step between review and approval (2026-12-21). The lead author sends the document to
// QC once every Reviewer is done, and to approval once every QC has released it.
export type DocumentStatus =
  | 'not-started' | 'in-authoring' | 'in-review' | 'in-qc' | 'qc-released'
  | 'crm-in-progress' | 'pending-signature' | 'signed'

export type DocumentStage =
  | 'study-start-up' | 'during-study' | 'post-study'
  | 'cross-functional-review' | 'crm' | 'final-output'

export type DocumentType =
  | 'csr-full' | 'csr-synopsis' | 'protocol' | 'protocol-amendment'
  | 'ib' | 'icf' | 'safety-narrative' | 'dsur' | 'end-of-study-summary'
  | 'patient-narrative'

export type RACIRole = 'R' | 'A' | 'C' | 'I'

export type PanelMode =
  | 'ai' | 'ai-help' | 'history' | 'traceability' | 'voice' | 'checklist' | 'audit' | 'comments' | 'sources'
  | 'review-assignment' | 'crm-resolution' | 'ich-e3' | 'meddra' | 'tlf' | 'raci'
  | 'ai-drafting-report'
  | 'protocol-metadata'
  | 'heading-redraft'
  | 'ai-instructions'
  | null

export type SignatureStatus = 'signed' | 'awaiting' | 'queued'
export type SignatureMeaning = 'authored' | 'reviewed' | 'approved' | 'acknowledged'
export type CommentSeverity = 'major' | 'minor' | 'query'
export type CommentStatus = 'open' | 'resolved'
export type ChecklistItemStatus = 'pending' | 'in-progress' | 'complete' | 'waived' | 'removed'
export type ICHSectionStatus = 'complete' | 'in-progress' | 'not-started' | 'warning'
export type TLFItemType = 'T' | 'L' | 'F'
export type ResolutionType = 'accept' | 'accept-with-modification' | 'reject'
export type PresenceStatus = 'active' | 'locked' | 'idle'

// Protocol metadata — populated when document.type is 'protocol' or
// 'protocol-amendment' via the editor's right-side Protocol panel. Every
// field is independently nullable + optional: a brand-new protocol row
// starts empty and the panel fills it in over time (per-field autosave).
export type RegulatoryRegion = 'us' | 'eu' | 'india' | 'global' | 'other'

// --- Core interfaces ---

export interface User {
  id: string
  name: string
  initials: string
  role: string
  roles?: string[]           // the role(s) in use — narrowed to the active role for a two-role user
  allRoles?: string[]        // every role held, primary first (GET /auth/me) — the top-bar role switcher
  email: string
  colourKey: keyof typeof USER_COLOURS
}

export interface Project {
  id: string
  name: string
  shortTitle: string
  client: string
  therapeuticArea: string
  // Free-text indication / disease area ("NSCLC", "HFpEF + T2DM", etc.).
  // Shown on the project dashboard subtitle. Optional for backwards
  // compat with the older VELORA-only fixture.
  indication?: string
  phase: string
  status: ProjectStatus
  startDate: string
  dataCutoff?: string
  activeModules: string[]
  submissionCountries: string[]
  // Optional reference publication / prior-art link.
  referenceTrial?: string
  team: TeamMember[]
  // Live (non-deleted) document count; only returned by the project list
  // endpoint. Equal to the sum of the per-module counts below.
  documentCount?: number
  // Per-module breakdown of the document count — drives the colour chips
  // on the Projects list's Documents column. Modules with 0 render no
  // chip. Ideation & Publishing is always 0 today (rollup deferred — its
  // ideationProjectId is a separate concept).
  documentCountByModule?: {
    clinicalWriting:    number
    scientificWriting:  number
    medicalWriting:     number
    regulatoryWriting:  number
    ideationPublishing: number
  }
  // Running total AI spend (USD) across every AiCallRecord tagged with this
  // project. Shown as a single column on the Projects list; the full
  // breakdown (per model / drafts accepted / latency) lives on the
  // project overview panel + /reports/projects/:id/ai-usage.
  aiSpendUsd?: number
}

export interface TeamMember {
  userId: string
  name: string
  initials: string
  role: string
  raci: RACIRole
  colourKey: string
}

/**
 * Where a Clinical Writing document is in its life, the same for every document: Authoring → Review → Approval →
 * Pending signature → Final document. Worked out from the status (and, while it awaits signature, whether any
 * Approver has signed yet): a CRM meeting keeps the document in Review. Unlike `stage`, which follows the checklist.
 */
export type DocumentLifecycleStage = 'authoring' | 'review' | 'approval' | 'pending-signature' | 'final-document'

export interface Document {
  id: string
  projectId: string
  type: DocumentType
  title: string
  status: DocumentStatus
  stage: DocumentStage
  /** The document's lifecycle stage (see DocumentLifecycleStage); absent on older payloads, then read from the status. */
  lifecycleStage?: DocumentLifecycleStage
  version: string
  therapeuticArea: string
  assigneeId: string
  updatedAt: string | null
  createdAt?: string
  targetCompletionDate?: string | null
  /** Review due date set on Submit for review (null when never submitted / not set). */
  reviewDueAt?: string | null
  /** When the last signature completed the chain (null until the document is signed). */
  signedAt?: string | null
  /** Interim versions are watermarked; cleared on final sign-off (FR-A-011). */
  watermarked?: boolean
  /** The assignee's RACI letters on this document (list route only), e.g. ['R']. */
  assigneeRaci?: string[]
  myRaci?: string[]
  /** The caller is invited to a scheduled or running CRM meeting on this document. */
  myCrmInvite?: boolean
  // --- Protocol metadata (migration 60). Present on every Document shape
  // but only populated for protocol / protocol-amendment documents via the
  // Protocol right-panel. Null / absent = "not yet set" (the panel treats
  // empty string the same way — the mapper writes null for a trimmed-empty
  // patch). Study phase + therapeutic area are read-only in the panel and
  // continue to come from Project.phase + Document.therapeuticArea.
  /** Instructions for the AI drafter (the Create wizard's field, editable later in the editor's AI instructions panel). */
  smePrompt?: string | null
  studyTitle?: string | null
  protocolNumber?: string | null
  protocolVersion?: string | null
  sponsor?: string | null
  investigationalProduct?: string | null
  studyDesign?: string | null
  targetPopulation?: string | null
  regulatoryRegion?: RegulatoryRegion | null
  sections: Section[]
}

export interface Section {
  id: string
  number: string
  title: string
  status: ICHSectionStatus
  // HTML body of the section — populated by the detail route (full
  // shape), empty string in list shape. Editor mounts a textarea
  // against this; save PATCHes back via UpdateSectionBody.
  contentHtml: string
  // Who last saved this section and when; null/absent for a section nobody has edited.
  lastEditedAt?: string | null
  lastEditedByName?: string | null
  // Provenance counts from the API (AI-drafted vs. human-authored saves); absent on older payloads.
  aiSpanCount?: number
  humanSpanCount?: number
  presenceUserId?: string
  isLocked?: boolean
  lockedByUserId?: string
}

export type ReviewerVerdict = 'approve' | 'request_changes' | 'block_approval'

export interface Comment {
  id: string // CMT-###
  documentId: string
  canResolve?: boolean // the signed-in user (the document's Author) may resolve it; only the comment list routes send this
  canResolveInCrm?: boolean // the signed-in user may record a resolution for it in a CRM meeting (Author, Reviewer or Approver)
  // False when the author is an admin, PM or auditor (they cannot comment; old data): kept out of reviewer lists. Project list only.
  reviewerCanComment?: boolean
  sectionRef: string
  reviewerId: string
  reviewerName: string
  reviewerInitials: string
  text: string
  severity: CommentSeverity
  status: CommentStatus
  // Phase 2.2 — null for plain comments; non-null when the comment is
  // a reviewer verdict. See docs/decisions/module-a-defaults.md §3.
  verdict?: ReviewerVerdict | null
  createdAt: string
  age: string // computed display value e.g. "3 days ago"
  // Latest change to the comment. Comments can't be edited after posting, so today this is the
  // resolve (who + when); all null while the comment is untouched. Optional: older payloads omit them.
  lastEditedAt?: string | null
  lastEditedByName?: string | null
  lastEditedAge?: string | null
}

export interface ChecklistItem {
  id: string
  templateItemId: string | null
  text: string
  framework: string
  frameworkMandatory: boolean
  status: ChecklistItemStatus
  isUserAdded?: boolean
  completedBy?: string
  completedAt?: string
  waivedBy?: string
  waivedAt?: string
  waiverReason?: string
  // Set when status === 'removed' (PRD FR-A-001b): who removed it, when, why.
  removal?: { by: string | null; at: string | null; reason: string | null }
  // Whether the caller may complete / waive / add / remove items (R on the
  // document, its assignee, or an admin). Absent = assume yes.
  canEdit?: boolean
  // A signature chain is in progress, so nobody may change the checklist until it is
  // cancelled or complete (canEdit is then false). Absent = no chain.
  chainActive?: boolean
  // Phase 1+ fields — snapshotted from the template item at document
  // creation so a later template bump never retro-mutates an in-flight
  // document (PRD rule). Values match DbStage / RACI letter / trigger name.
  // 'Q' (Quality Control) joined the RACI set when QC became a first-class
  // letter per docs/roles-and-permissions.md §4.
  ownerRaci?: 'R' | 'A' | 'C' | 'I' | 'Q'
  // The five stages every document goes through; items stored under the old six names (study_start_up …) are
  // read as the stage they map to (apps/web/src/utils/checklistStage.ts).
  stage?:
    | 'authoring' | 'review' | 'approval' | 'pending_signature' | 'final_document'
    | 'study_start_up' | 'during_study' | 'reporting' | 'cross_functional_review' | 'crm' | 'final_output'
  // Autocheck trigger. Historical legacy values were a fixed set of
  // workflow hooks ('submit_for_review' | 'crm_complete' | 'document_signed');
  // the autocheck engine (apps/api/.../checklist/autocheck/) now accepts
  // tagged strategies ('content-min-words:300:11.4.1', 'references-complete',
  // 'signal:tlf-validated', 'ai-pass:consistency', etc.). The field stays
  // open-string so the UI reads whatever the server sends.
  autoCompleteOn?: string | null
  // From an SME checklist with numbered groups: the group heading ("1. Project initiation and
  // configuration") and the check's number ("1.1"). Null/absent on checklists without groups.
  groupLabel?: string | null
  itemNumber?: string | null
}

export interface AuditEntry {
  id: string
  timestamp: string
  actor: string
  actorInitials: string
  actorColourKey: string
  action: string
  eventType:
    | 'content-edited' | 'ai-draft' | 'comment-added' | 'comment-resolved'
    | 'checklist-waived' | 'checklist-completed' | 'document-signed'
    | 'version-restore' | 'voice-note-added' | 'qa-review-completed' | 'ai-requested'
    | 'signature-started' | 'signature-cancelled' | 'signature-failed'
    | 'document-accessed' | 'presence-session'
    | 'review-decision' | 'status-change' | 'crm-event' | 'lock-event' | 'export-event' | 'setup-change'
  detail: string
  // Raw audit details (sectionId / sectionRef, before / after for section edits, …).
  details?: Record<string, unknown> | null
}

export interface DocumentVersion {
  id: string
  versionNumber: string
  label: string
  createdBy: string
  /** The creator's name, resolved by GET /documents/:id/versions (null for an unknown id). */
  createdByName?: string | null
  createdAt: string
  isCurrent: boolean
  contentHash: string
}

export interface SignatureRecord {
  id: string // SIG-####-##
  signer: string
  initials: string
  role: string
  meaning: SignatureMeaning
  status: SignatureStatus
  step: number
  timestamp?: string
  authMethod?: string
  documentHash?: string
  version_at_signing?: string
  /** The signer's department and job title as they are now (printed in the signature block, as in the PDF). */
  signerDepartment?: string | null
  signerTitle?: string | null
}

export interface CRMMeeting {
  id: string
  documentId: string
  documentTitle: string
  meetingRef: string
  version: string
  date: string
  startTime: string
  endTime: string
  startedAt?: string
  endedAt?: string
  /** scheduled → in_progress (Start) → complete (End) · or cancelled. */
  status?: 'scheduled' | 'in_progress' | 'complete' | 'cancelled'
  /** Started during authoring: completing it put the document back in authoring, not on to signing. */
  heldDuringAuthoring?: boolean
  chair: TeamMember
  attendees: TeamMember[]
  commentIds: string[]
  resolvedIds: string[]
  activeId: string | null
  pendingIds: string[]
}

export interface VoiceNote {
  id: string
  documentId: string
  sectionRef: string
  actorId: string
  actorName: string
  audioRef: string
  transcript: string
  duration: number
  createdAt: string
}

export interface TLFItem {
  type: TLFItemType
  id: string
  title: string
  linkedSections: string[]
  referenceCount?: number
}

export interface MedDRATerm {
  pt: string
  code: string
  soc: string
  usedInDocument: boolean
  sections?: string[]
}

export interface ICHSection {
  section: string
  title: string
  status: ICHSectionStatus
  note?: string
}

export interface AISuggestion {
  text: string
  sources: string[]
  model: string
  generatedAt: string
}

export interface PresenceState {
  userId: string
  sectionId: string
  status: PresenceStatus
  initials: string
  colourKey: string
}

export interface CRMResolution {
  commentId: string
  type: ResolutionType
  note: string
  resolvedBy: string
  resolvedAt: string
}

// --- Lookup constants ---

export const USER_COLOURS = {
  MW: { bg: '#DBEAFE', text: '#1D4ED8' },
  SC: { bg: '#F0FDF4', text: '#15803D' },
  JO: { bg: '#F5F3FF', text: '#7C3AED' },
  EV: { bg: '#FEF3C7', text: '#D97706' },
  PN: { bg: '#FEE2E2', text: '#DC2626' },
  AH: { bg: '#E0F2FE', text: '#0369A1' },
  RT: { bg: '#FCE7F3', text: '#9D174D' },
  LP: { bg: '#F3F4F6', text: '#374151' },
  AI: { bg: '#F5F3FF', text: '#7C3AED' },
} as const

export const STATUS_META: Record<DocumentStatus, { bg: string; fg: string; label: string }> = {
  'not-started':      { bg: '#F8FAFC', fg: '#64748B', label: 'Not Started' },
  'in-authoring':     { bg: '#EFF6FF', fg: '#2563EB', label: 'In Authoring' },
  'in-review':        { bg: '#FFFBEB', fg: '#B45309', label: 'In Review' },
  'in-qc':            { bg: '#ECFEFF', fg: '#0E7490', label: 'In QC' },
  'qc-released':      { bg: '#F0FDFA', fg: '#0F766E', label: 'QC Released' },
  'crm-in-progress':  { bg: '#F5F3FF', fg: '#7C3AED', label: 'CRM In Progress' },
  'pending-signature':{ bg: '#FFFBEB', fg: '#B45309', label: 'Pending Signature' },
  'signed':           { bg: '#F0FDF4', fg: '#15803D', label: 'Signed ✓' },
}

export const RACI_META: Record<RACIRole, { bg: string; fg: string; border?: string }> = {
  R: { bg: '#EFF6FF', fg: '#2563EB' },
  A: { bg: '#F0FDF4', fg: '#15803D' },
  C: { bg: '#F8FAFC', fg: '#64748B', border: '#E2E8F0' },
  I: { bg: '#F8FAFC', fg: '#94A3B8', border: '#E2E8F0' },
}

// --- Request body types ---

export interface CreateDocumentBody {
  type: DocumentType
  title: string
  templateId?: string
  assigneeId: string
  targetCompletionDate?: string
  description?: string
  /** Uploaded source documents (project library) the document is written from. */
  sourceUploadIds?: string[]
  /** Master Library documents (tenant-wide reference docs — Protocol, IB, SmPC) attached
   *  to this document. Each id is a LibrarySection row. The drafter reads both pools;
   *  Master picks auto-track the LibrarySection's current version via supersededBy. */
  masterLibraryItemIds?: string[]
  /** What each source is for: 'evidence' (this study's facts) or 'example' (structure and wording only). Default evidence. */
  sourceRoles?: Record<string, 'evidence' | 'example'>
  /** AI drafting cost limit in the install's currency; only used when the policy's cost estimate is on. */
  aiCostLimit?: { amount: number }
  /**
   * When true, the server enqueues a clinical.ai_initial_draft BullMQ
   * job after creating the document — the worker drafts every section
   * from the attached source documents. The document is created
   * immediately in 'in_authoring' with empty sections; the draft fills
   * them in asynchronously. Ignored when sourceUploadIds is empty.
   */
  aiDraft?: boolean
  /**
   * Author's free-text prompt to the AI drafter — language, tone,
   * structure, or house-style directives (e.g. "draft in Japanese",
   * "plain English, no jargon", "include tables where helpful").
   *
   * Persisted on Document.smePrompt (migration 132 renamed from aiInstructions)
   * and injected into the system prompt of every AI call for this document
   * (initial draft, validation re-drafts, and the future per-section
   * regenerate). Capped at 2000 chars server-side.
   *
   * Only applied when `aiDraft` is true. Omitted / empty = no directive.
   */
  smePrompt?: string
  /**
   * Opt-in to the Anthropic Message Batches API for the validation pass
   * (~50% off the critique call, delivered within 24h). Added 2026-12-08
   * alongside migration 130. When true + the IT admin has left
   * platform_settings.aiExecution.batchAvailable=true, the worker routes
   * the validation iterations to clinical.ai_validation_pass_batch. When
   * either is false, falls back to the sync queue. Default false — PMs
   * pick batch mode per document.
   */
  useBatchValidation?: boolean
}

export interface UpdateSectionBody {
  // The HTML body of the section. Server stores as section.contentHtml;
  // field name here matches the Prisma + API shape so the client
  // doesn't translate.
  contentHtml: string
  sectionNumber?: string
  sectionTitle?: string
  // The section's `lastEditedAt` as the editor loaded it (null = never edited). The server
  // refuses the save (409 `section_changed`) if someone saved the section since.
  baseLastEditedAt?: string | null
  // Part 11 §11.70 provenance — set when the save originated from an
  // AI suggestion. Server REFUSES to save with aiDrafted=true if
  // aiModel is missing.
  aiDrafted?: boolean
  aiModel?: string
  sourceRef?: string
  // When the save originated from Accept on an AI Suggest response, the
  // UI passes the AiCallRecord id. The server stamps that record with
  // postCallDocumentVersionId so AI History can later tie prompt →
  // version + offer section-level Undo (sPM-history).
  aiCallRecordId?: string
}

export interface WaiveItemBody {
  waivedBy: string
  reason: string
}

export interface CompleteItemBody {
  completedBy: string
}

export interface RestoreSectionsBody {
  sections: Array<{ sectionId: string; fromVersionId: string }>
  reason: string
}

export interface SubmitForReviewBody {
  reviewType: 'parallel' | 'sequential'
  reviewers: Array<{ userId: string; raci: RACIRole }>
  dueDate: string
  /** Submitting signs the document as Author: the Author's login password, local time and device. */
  password?: string
  localTime?: string
  deviceInfo?: string
}

export interface AddCommentBody {
  sectionRef: string
  // Required unless `verdict` is set. Reviewer verdicts carry the
  // explanation in `text`; a bare "approve" verdict may have empty text.
  text: string
  severity: CommentSeverity
  // Phase 2.2 — reviewer verdict. See
  // docs/decisions/module-a-defaults.md §3.
  verdict?: ReviewerVerdict
  // People @mentioned in `text`; each gets an in-app notification.
  mentionedUserIds?: string[]
}

export interface ResolveCommentBody {
  resolutionType: ResolutionType
  note: string
}

export interface SignDocumentBody {
  meaning: SignatureMeaning
  credentialHash: string
  scope?: string[]
}

export interface AISuggestBody {
  sectionId: string
  prompt?: string
  context?: string
}

export interface AcceptSuggestionBody {
  sectionId: string
  text: string
  model: string
  sources: string[]
  generatedAt: string
}

// ============================================================================
// MODULE B — Scientific Writing
// ============================================================================

export type PublicationType =
  | 'manuscript' | 'abstract' | 'poster' | 'pls'
  | 'plain-language-summary' | 'letter' | 'review'

export type PublicationSubtype =
  | 'original-research' | 'case-report' | 'systematic-review'
  | 'meta-analysis' | 'commentary' | null

export type PublicationStage =
  | 'planning' | 'authoring' | 'review' | 'submission' | 'published'

export type PublicationStatus =
  | 'not-started' | 'in-authoring' | 'in-review'
  | 'under-peer-review' | 'submitted' | 'accepted' | 'published' | 'withdrawn'

export type ReportingGuideline =
  | 'CONSORT' | 'STROBE' | 'PRISMA' | 'CARE' | 'SPIRIT' | 'STARD' | 'ARRIVE'

export type PublicationCoiStatus  = 'pending' | 'submitted' | 'expired' | 'not-required'
export type DebarmentStatus       = 'unchecked' | 'checking' | 'clear' | 'flagged'
export type BaaStatus             = 'not-applicable' | 'required' | 'in-progress' | 'signed'
export type GPP2022Status         = 'progress' | 'submitted' | 'complete' | 'not-applicable'

export type SubmissionCheckState  = 'pass' | 'warn' | 'block' | 'ack'
export type SubmissionCheckGroup  = 'format' | 'words' | 'equator' | 'figures' | 'statements' | 'plagiarism' | 'refs'

export type ReviewCommentStatus   = 'not-started' | 'in-progress' | 'responded' | 'accepted'
export type ReviewerTab           = 'r1' | 'r2' | 'r3' | 'ed'

export interface ICMJECriterion {
  criterionIndex: number
  met: boolean
  confirmedBy: string | null
  confirmedAt: string | null
}

export interface Publication {
  id: string
  projectId: string
  type: PublicationType
  subtype: PublicationSubtype
  title: string
  stage: PublicationStage
  status: PublicationStatus
  version: string
  guideline: ReportingGuideline
  journal: string | null
  targetSubmissionDate: string | null
  keyMessage: string | null
  baaStatus: BaaStatus
  sourceDocumentId: string | null
  sourceDocumentLabel: string | null
  ownerId: string
  ownerInitials: string
  createdBy: string
  createdAt: string
  updatedAt: string
  project: string
  doi: string | null
  gpp2022: GPP2022Status
  aiLabel: string | null
  warning: string | null
  due: string | null
}

export interface PublicationAuthor {
  id: string
  publicationId: string
  userId: string | null
  name: string
  initials: string
  role: string
  raci: RACIRole
  isExternal: boolean
  coiStatus: PublicationCoiStatus
  coiSubmittedAt: string | null
  debarmentStatus: DebarmentStatus
  debarmentCheckedAt: string | null
  invitedAt: string | null
  inviteEmail: string | null
  addedBy: string
  addedAt: string
  removedAt: string | null
  avatarBg: string
  avatarFg: string
  icmjeCriteria: ICMJECriterion[]
  icmjeAcknowledged: boolean
  icmjeAcknowledgedBy: string | null
  icmjeAcknowledgedAt: string | null
}

export interface Citation {
  id: string
  publicationId: string
  pmid: string | null
  title: string
  shortRef: string
  fullRef: string
  locus: string
  isSourceDocument: boolean
  insertedBy: string
  insertedAt: string
  removedBy: string | null
  removedAt: string | null
}

export interface SubmissionCheck {
  id: string
  groupId: SubmissionCheckGroup
  label: string
  state: SubmissionCheckState
  note: string
  lastRunAt: string
  resolvedBy: string | null
  resolvedAt: string | null
}

export interface SubmissionCheckSummary {
  total: number
  pass:  number
  warn:  number
  block: number
  ack:   number
}

export interface ReviewRound {
  id: string
  publicationId: string
  roundNumber: number
  journalSubmissionRef: string
  reviewerCount: number
  createdAt: string
}

export interface ReviewComment {
  id: string
  roundId: string
  reviewerTab: ReviewerTab
  commentNumber: number
  commentText: string
  responseText: string
  status: ReviewCommentStatus
  aiDrafted: boolean
  aiModel: string | null
  aiGeneratedAt: string | null
  aiAcceptedBy: string | null
  aiAcceptedAt: string | null
  respondedBy: string | null
  respondedAt: string | null
  auditEntryId: string | null
}

// --- Module B lookup constants ---

export const PUBLICATION_STATUS_META: Record<PublicationStatus, { bg: string; fg: string; label: string }> = {
  'not-started':       { bg: '#F8FAFC', fg: '#64748B', label: 'Not Started' },
  'in-authoring':      { bg: '#EFF6FF', fg: '#2563EB', label: 'In Authoring' },
  'in-review':         { bg: '#FFFBEB', fg: '#B45309', label: 'In Review' },
  'under-peer-review': { bg: '#FFFBEB', fg: '#B45309', label: 'Under Peer Review' },
  'submitted':         { bg: '#F0FDF4', fg: '#15803D', label: 'Submitted' },
  'accepted':          { bg: '#F0FDF4', fg: '#15803D', label: 'Accepted' },
  'published':         { bg: '#F0FDF4', fg: '#15803D', label: 'Published' },
  'withdrawn':         { bg: '#F1F5F9', fg: '#475569', label: 'Withdrawn' },
}

export const CHECK_STATE_META: Record<SubmissionCheckState, { bg: string; fg: string; label: string }> = {
  pass:  { bg: '#F0FDF4', fg: '#15803D', label: 'Pass' },
  warn:  { bg: '#FFFBEB', fg: '#B45309', label: 'Warn' },
  block: { bg: '#F0F7FA', fg: '#005F8E', label: 'Blocking' }, // steel blue — no red per Module B rule
  ack:   { bg: '#F1F5F9', fg: '#475569', label: 'Acknowledged' },
}

export const CONGRESS_META: Record<string, { label: string; deadline: string | null }> = {
  ASCO: { label: 'ASCO Annual Meeting',       deadline: '2027-02-01' },
  ESMO: { label: 'ESMO Congress',             deadline: '2027-04-15' },
  ASH:  { label: 'ASH Annual Meeting',        deadline: '2027-08-01' },
  AACR: { label: 'AACR Annual Meeting',       deadline: '2027-01-15' },
}

// Module B Teal (locked)
export const MODULE_B_ACCENT = {
  primary:  '#0D9488',
  primaryHover: '#0F766E',
  bgLight:  '#F0FDFA',
  border:   '#99F6E4',
} as const

// --- Module B request body types ---

export interface CreatePublicationBody {
  projectId: string
  type: PublicationType
  subtype?: PublicationSubtype
  title: string
  guideline: ReportingGuideline
  journal?: string | null
  targetSubmissionDate?: string | null
  keyMessage?: string | null
  sourceDocumentId?: string | null
  sourceDocumentLabel?: string | null
  ownerId: string
}

export interface UpdatePublicationBody {
  title?: string
  stage?: PublicationStage
  status?: PublicationStatus
  version?: string
  journal?: string | null
  targetSubmissionDate?: string | null
  keyMessage?: string | null
}

export interface AddAuthorBody {
  publicationId: string
  userId?: string | null
  name: string
  initials: string
  role: string
  raci: RACIRole
  isExternal: boolean
  inviteEmail?: string
  addedBy: string
}

export interface InsertCitationBody {
  pmid?: string | null
  title: string
  shortRef: string
  fullRef: string
  locus: string
  insertedBy: string
}

export interface SubmitReviewResponseBody {
  responseText: string
  respondedBy: string
  status: ReviewCommentStatus
}

export interface CongressExportBody {
  format: 'pdf' | 'docx' | 'pptx'
  congress: string
  abstractType?: 'oral' | 'poster' | 'e-poster'
}

// ============================================================================
// MODULE C — Medical Writing
// ============================================================================

export type MedContentType =
  | 'hcp-slide-deck' | 'mi-letter' | 'pil' | 'cme-module'
  | 'disease-dossier' | 'eu-ctr-pls' | 'advisory-report'

export type ComplianceTrack = 'mlr' | 'accme'

export type MedContentStatus =
  | 'briefing' | 'kol-session' | 'in-authoring' | 'pre-mlr'
  | 'in-mlr-review' | 'mlr-approved' | 'formatting' | 'final-output' | 'expired'

export type ReviewTier = 1 | 2 | 3

export type ClaimStatus = 'approved' | 'modified' | 'new' | 'must-fix'

export type PreMLRSeverity = 'must-fix' | 'should-fix' | 'note'

export type MLRDecision =
  | 'approve' | 'approve-with-revisions' | 'return-to-author' | 'reject'

export type GDPRConsent = 'confirmed' | 'pending' | 'declined' | 'internal'

export interface MedContentItem {
  id:                          string
  projectId:                   string
  sourceModuleAProjectId:      string | null
  sourceModuleBPublicationId:  string | null
  type:                        MedContentType
  title:                       string
  status:                      MedContentStatus
  stage:                       number
  complianceTrack:             ComplianceTrack
  taTag:                       string
  version:                     string
  channels:                    string[]
  targetAudience:              string[]
  reviewTier:                  ReviewTier | null
  reviewTierOverriddenBy:      string | null
  fkScore:                     number | null
  fkPassed:                    boolean | null
  aiFootprintPct:              number
  expiryDate:                  string | null
  approvedAt:                  string | null
  medicalAffairsPlanId:        string | null
  publicationPlanId:           string | null
  ownerId:                     string
  createdBy?:                  string
  createdAt?:                  string
  updatedAt?:                  string
  project?:                    string
  lane?:                       string
  mlrDueDate?:                 string
  mlrOverdue?:                 boolean
  tierPending?:                boolean
}

export interface MedClaim {
  id:                   string
  contentItemId:        string
  claimText:            string
  sourceRef:            string | null
  sourceType:           string | null
  location:             string
  approvalStatus:       ClaimStatus
  reviewerId:           string | null
  similarityPct:        number
  approvedLibraryText:  string | null
  adoptedAt:            string | null
}

export interface PreMLRIssue {
  id:              string
  severity:        PreMLRSeverity
  slide:           string | null
  title:           string
  detail:          string
  suggestedFix:    string | null
  acknowledged:    boolean
  acknowledgedBy:  string | null
  acknowledgedAt:  string | null
}

export interface PreMLRResult {
  id:              string
  contentItemId:   string
  runAt:           string
  mustFixCount:    number
  shouldFixCount:  number
  noteCount:       number
  passed:          boolean
  runBy:           string
  auditEntryId:    string
  issues:          PreMLRIssue[]
}

export interface AgenticFinding {
  n:                   number
  slide:               string
  severity:            PreMLRSeverity
  title:               string
  detail:              string
  escalatedToMustFix:  boolean
  escalatedBy:         string | null
  escalatedAt:         string | null
  escalationAuditId:   string | null
}

export interface AgenticReport {
  id:                  string
  contentItemId:       string
  runAt:               string
  model:               string
  passedToMLRTeamAt:   string
  auditEntryId:        string
  findings:            AgenticFinding[]
}

export interface MLRReviewer {
  id:              string
  contentItemId:   string
  userId:          string
  name:            string
  initials:        string
  role:            string
  assignedAt:      string
  submittedAt:     string | null
  decision:        MLRDecision | null
  decisionNote:    string | null
  pillBg:          string
  pillFg:          string
  pillBorder:      string
  avBg:            string
  avFg:            string
}

export interface MLRComment {
  id:                     string
  contentItemId:          string
  reviewerId:             string
  reviewerName:           string
  reviewerStamp:          string
  text:                   string
  tag:                    'Must Fix' | 'Should Fix' | 'Note' | 'Advisory'
  tagBg:                  string
  tagFg:                  string
  createdAt:              string
  resolvedAt:             string | null
  resolvedBy:             string | null
  escalatedFromAgentic:   boolean
  escalatedBy:            string | null
  escalatedAt:            string | null
  escalationAuditId:      string | null
}

export interface KOLAttendee {
  name:         string
  affiliation:  string
  gdprConsent:  GDPRConsent
  role:         string
  consentBg:    string
  consentFg:    string
}

export interface KOLSession {
  id:                          string
  contentItemId:               string
  sessionDate:                 string
  attendees:                   KOLAttendee[]
  preReads?:                   string[]
  voiceNoteIds?:               string[]
  transcriptRef?:              string | null
  transcriptionEngine?:        string | null
  transcriptionTimestamp?:     string | null
  transcriptUploadedAt?:       string | null
  insightsReport?:             unknown | null
  insightsReportGeneratedAt?:  string | null
}

export interface MedLibraryCard {
  id:                  string
  contentItemId:       string
  cardType:            'claim' | 'safety' | 'reference' | 'mi-paragraph' | 'slide' | 'framework'
  name:                string
  tags:                string
  taTag:               string
  channels:            string[]
  availableInModules:  string[]
  expiryDate:          string
  pushedBy:            string
  pushedAt:            string
  deprecatedAt:        string | null
}

export interface ContentExpiryRecord {
  id:                string
  contentItemId:     string
  expiryDate:        string
  alert60dSentAt:    string | null
  alert30dSentAt:    string | null
  expired:           boolean
  alertRecipients:   string[]
}

// --- Module C lookup constants ---

export const MED_CONTENT_TYPE_META: Record<MedContentType, { label: string; code: string; bg: string; fg: string; patientFacing: boolean }> = {
  'hcp-slide-deck':   { label: 'HCP Slide Deck',        code: 'HCP DECK', bg: '#F5F3FF', fg: '#6D28D9', patientFacing: false },
  'mi-letter':        { label: 'MI Letter',              code: 'MI',       bg: '#F5F3FF', fg: '#6D28D9', patientFacing: false },
  'pil':              { label: 'Patient Info Leaflet',   code: 'PIL',      bg: '#F0FDFA', fg: '#0F766E', patientFacing: true  },
  'cme-module':       { label: 'CME Module',             code: 'CME',      bg: '#EFF6FF', fg: '#1D4ED8', patientFacing: false },
  'disease-dossier':  { label: 'Disease Dossier',        code: 'DOSSIER',  bg: '#F5F3FF', fg: '#6D28D9', patientFacing: false },
  'eu-ctr-pls':       { label: 'EU CTR PLS',             code: 'PLS',      bg: '#F0FDFA', fg: '#0F766E', patientFacing: true  },
  'advisory-report':  { label: 'Advisory Report',        code: 'ADVBOARD', bg: '#F5F3FF', fg: '#6D28D9', patientFacing: false },
}

export const MED_CONTENT_STATUS_META: Record<MedContentStatus, { bg: string; fg: string; label: string }> = {
  briefing:        { bg: '#F1F5F9', fg: '#64748B', label: 'Briefing' },
  'kol-session':   { bg: '#F5F3FF', fg: '#7C3AED', label: 'KOL Session' },
  'in-authoring':  { bg: '#EFF6FF', fg: '#2563EB', label: 'In Authoring' },
  'pre-mlr':       { bg: '#F5F3FF', fg: '#7C3AED', label: 'Pre-MLR' },
  'in-mlr-review': { bg: '#FFFBEB', fg: '#B45309', label: 'In MLR Review' },
  'mlr-approved':  { bg: '#F0FDF4', fg: '#15803D', label: 'MLR Approved' },
  formatting:      { bg: '#EFF6FF', fg: '#2563EB', label: 'Formatting' },
  'final-output':  { bg: '#F0FDF4', fg: '#15803D', label: 'Final Output' },
  expired:         { bg: '#FFF1F2', fg: '#BE123C', label: 'Expired ⚠' },
}

export const REVIEW_TIER_META: Record<ReviewTier, { label: string; threshold: string; bg: string; fg: string }> = {
  1: { label: 'Tier 1', threshold: 'Low risk · self-approval',     bg: '#F0FDF4', fg: '#15803D' },
  2: { label: 'Tier 2', threshold: 'Standard · MLR review',        bg: '#FFFBEB', fg: '#B45309' },
  3: { label: 'Tier 3', threshold: 'High risk · full MLR + Legal', bg: '#EFF6FF', fg: '#005F8E' },
}

export const MLR_DECISION_META: Record<MLRDecision, { label: string; bg: string; fg: string; border: string }> = {
  'approve':                { label: 'Approve',                bg: '#F0FDF4', fg: '#15803D', border: '1px solid #BBF7D0' },
  'approve-with-revisions': { label: 'Approve with revisions', bg: '#EFF6FF', fg: '#1D4ED8', border: '1px solid #BFDBFE' },
  'return-to-author':       { label: 'Return to author',       bg: '#FFFBEB', fg: '#B45309', border: '1px solid #FDE68A' },
  'reject':                 { label: 'Reject',                 bg: '#FEE2E2', fg: '#B91C1C', border: '1px solid #FECACA' },
}

export const MODULE_C_ACCENT = {
  primary:      '#7C3AED',
  primaryHover: '#6D28D9',
  bgLight:      '#F5F3FF',
  bgMedium:     '#EDE9FE',
  border:       '#DDD6FE',
} as const

// ============================================================================
// MODULE D — REGULATORY WRITING (Technical Architecture v4.0 §32)
// ============================================================================

export type RegSubmissionType =
  | 'ind' | 'nda-maa' | 'psur-pbrer' | 'rmp-rems' | 'ha-response' | 'cer' | 'orphan-drug'

export type SubmissionStatus =
  | 'source-gathering' | 'module2-authoring' | 'finalisation'
  | 'super-review' | 'publishing' | 'submitted' | 'post-submission'

export type CTDModuleStatus =
  | 'not-started' | 'in-authoring' | 'in-review' | 'signed' | 'auto-generated' | 'read-only'

export type GatewayTarget       = 'fda-esg' | 'ema-cesp' | 'cdsco' | 'mhra'
export type GatewayACKStatus    = 'pending' | 'ack1' | 'ack2' | 'ack3' | 'nack'
export type ConsistencySeverity = 'major' | 'minor'
export type RedactionType       = 'ppd' | 'cci'

export interface RegulatorySubmission {
  id:                          string
  projectId:                   string
  sourceModuleAProjectId:      string | null
  submissionType:              RegSubmissionType
  status:                      SubmissionStatus
  stage:                       number
  targetHAs:                   GatewayTarget[]
  ectdVersion:                 '3.2.2' | '4.0'
  taTag:                       string
  validatorEngine:             'extedo' | 'lorenz'
  title:                       string
  compound:                    string
  indication:                  string
  ownerId:                     string
  createdBy:                   string
  createdAt:                   string
  updatedAt:                   string
  project?:                    string
  lane?:                       string
  consistencyFlagged?:         boolean
  consistencyContradictions?:  number
  cmcReadinessAcknowledged?:   boolean
  cmcReadinessPct?:            number
  canonicalJsonIndexed?:       boolean
  canonicalJsonDataPoints?:    number
  raciSignedCount?:            number
  raciTotalCount?:             number
  gatewayAck2ConfirmedAt?:     string | null
  gatewayAck2Gateway?:         string
}

export interface ECTDNode {
  id:                  string
  submissionId:        string
  moduleSection:       string
  sectionTitle:        string
  status:              CTDModuleStatus
  isReadOnly:          boolean
  isSystemGenerated:   boolean
  lastUpdated:         string
  documentId?:         string | null
  hasContradiction?:   boolean
  contradictionCount?: number
}

export interface CMCReadinessSection {
  section:      string
  title:        string
  status:       'complete' | 'gap' | 'not-started'
  completePct:  number
  missingItems: { item: string; required: boolean; expectedDate: string | null }[]
}

export interface CMCReadinessReport {
  id:              string
  submissionId:    string
  completenessPct: number
  generatedAt:     string
  acknowledgedBy:  string | null
  acknowledgedAt:  string | null
  riskNote:        string | null
  sections:        CMCReadinessSection[]
  ichQValidation?: Record<string, Record<string, string>>
}

export interface ConsistencyContradiction {
  id:             string
  sourceSection:  string
  targetSection:  string
  sourceValue:    string
  targetValue:    string
  severity:       ConsistencySeverity
  resolved:       boolean
  resolvedBy:     string | null
  resolvedAt:     string | null
  resolutionNote: string | null
}

export interface ConsistencyCheckResult {
  id:             string
  submissionId:   string
  runAt:          string
  model:          string
  passed:         boolean
  auditEntryId:   string
  contradictions: ConsistencyContradiction[]
}

export interface ECTDValidationError {
  id:                string
  severity:          'critical' | 'major' | 'minor'
  rule:              string
  description:       string
  detail:            string
  fixInstructions?:  string
  autoFixAvailable:  boolean
  fixed:             boolean
}

export interface ECTDValidationResult {
  id:                string
  submissionId:      string
  runAt:             string
  validator:         'extedo' | 'lorenz'
  validatorVersion?: string
  criticalCount:     number
  majorCount:        number
  minorCount:        number
  passed:            boolean
  auditEntryId:      string
  errors:            ECTDValidationError[]
}

export interface RedactionItem {
  id:           string
  page:         number
  location:     string
  originalText: string
  redactedAs:   string
  type:         RedactionType
  confirmed:    boolean
  confirmedBy:  string | null
  confirmedAt:  string | null
}

export interface RedactionDocument {
  documentId:    string
  documentTitle: string
  ppdDetected:   number
  ppdConfirmed:  number
  cciDetected:   number
  cciConfirmed:  number
  totalPages:    number
  ppdItems:      RedactionItem[]
  cciItems:      RedactionItem[]
}

export interface RedactionRecord {
  id:              string
  submissionId:    string
  stageAtCreation: number
  totalPPD:        number
  totalCCI:        number
  confirmedPPD:    number
  confirmedCCI:    number
  documents:       RedactionDocument[]
}

export interface SuperReviewer {
  id:              string
  submissionId:    string
  // Nullable when the submission's reviewer SEAT has no matching
  // ProjectMember assigned yet (API returns { assigned: false,
  // userId: null, name: null, initials: null } so the UI can render
  // an "unassigned" badge). See
  // apps/api/.../regulatory-writing/aliases-and-stubs.ts seats block.
  userId:          string | null
  name:            string | null
  initials:        string | null
  role:            string
  signedAt:        string | null
  signedAtDisplay: string | null
  pillBg:          string
  pillFg:          string
  pillBorder?:     string
  avBg:            string
  avFg:            string
}

export interface PartElevenSignature {
  meaning:       string
  timestamp:     string
  signatoryName: string
  signatoryRole: string
}

export interface GatewaySubmissionRecord {
  id:                         string
  submissionId:               string
  gateway:                    GatewayTarget
  gatewayLabel:               string
  status:                     GatewayACKStatus
  transmittedAt:              string | null
  transmittedBy:              string | null
  transmittedByName?:         string
  transmittedByRole?:         string
  ack1At:                     string | null
  ack1ElapsedMinutes?:        number
  ack2At:                     string | null
  ack2ElapsedHours?:          number
  ack3At:                     string | null
  ack3EstimatedDate?:         string
  ack3ElapsedHours?:          number
  nackCode:                   string | null
  partEleven:                 PartElevenSignature | null
  packageSize?:               string
  sectionCount?:              number
  packageHash?:               string
  masterLibraryPushUnlocked?: boolean
  masterLibraryPushedAt?:     string | null
  masterLibraryCardsPushed?:  number
}

export interface HAQuestion {
  questionId:       string
  number:           number
  category:         'clinical' | 'cmc' | 'administrative'
  text:             string
  assignedTo:       string
  assignedRole:     string
  status:           'not-started' | 'in-progress' | 'responded'
  respondedAt:      string | null
  aiDraftGenerated: boolean
  aiFootprintPct:   number | null
}

export interface HACorrespondence {
  id:                   string
  submissionId:         string
  direction:            'inbound' | 'outbound'
  type:                 'loq' | 'response' | 'ack' | 'approval' | 'nack'
  gateway:              GatewayTarget
  contentSummary:       string
  receivedAt:           string | null
  respondedAt:          string | null
  loqDocId?:            string | null
  loqDocTitle?:         string
  questionsExtracted?:  number
  questionsCategories?: { clinical: number; cmc: number; administrative: number }
  responsePkgDocId?:    string | null
  questions?:           HAQuestion[]
}

export interface RegulatoryAlert {
  id:                      string
  frameworkName:           string
  changeSummary:           string
  effectiveDate:           string
  isEffectiveDateEstimate: boolean
  affectedModules:         string[]
  alertedAt:               string
  acknowledgedByIds:       string[]
  affectedDossierSections: string[]
  actionRequired:          string
  sourceUrl:               string
}

export interface RegulatoryLibraryCard {
  id:                 string
  submissionId:       string
  cardType:           'ctd-section' | 'label' | 'rmp' | 'ha-response-template'
  name:               string
  tags:               string
  taTag:              string
  submissionType:     RegSubmissionType
  haTarget:           string
  availableInModules: string[]
  pushedBy:           string
  pushedAt:           string
  deprecatedAt:       string | null
}

export interface ODDAssessment {
  id:                   string
  submissionId:         string
  projectId:            string
  compound:             string
  indication:           string
  taTag:                string
  prevalenceScore:      number
  eu: {
    prevalence:      string
    threshold:       string
    meetsThreshold:  boolean
    patientEstimate: string
    status:          string
  }
  us: {
    prevalencePatients: number
    threshold:          string
    meetsThreshold:     boolean
    status:             string
  }
  eligibilityScore:     number
  eligibilityLabel:     string
  benefitDraft:         string
  benefitDraftStatus:   'clinical-lead-pending' | 'clinical-lead-signed'
  clinicalLeadSignedAt: string | null
  generatedAt:          string
}

// --- Lookup constants ---

export const GATEWAY_PRIORITY: Record<GatewayTarget, { priority: number; label: string; apiReady: boolean }> = {
  'fda-esg':  { priority: 1, label: 'FDA ESG',  apiReady: true  },
  'ema-cesp': { priority: 2, label: 'EMA CESP', apiReady: true  },
  'cdsco':    { priority: 3, label: 'CDSCO',    apiReady: true  },
  'mhra':     { priority: 4, label: 'MHRA',     apiReady: false },
}

export const CTD_STATUS_META: Record<CTDModuleStatus, { symbol: string; bg: string; fg: string; label: string }> = {
  'not-started':    { symbol: '○', bg: '#F1F5F9', fg: '#64748B', label: 'Not started' },
  'in-authoring':   { symbol: '✎', bg: '#EFF6FF', fg: '#1D4ED8', label: 'In authoring' },
  'in-review':      { symbol: '◔', bg: '#FFFBEB', fg: '#B45309', label: 'In review' },
  'signed':         { symbol: '✓', bg: '#F0FDF4', fg: '#15803D', label: 'Signed' },
  'auto-generated': { symbol: '✦', bg: '#FFF5F5', fg: '#B0200D', label: 'Auto-generated' },
  'read-only':      { symbol: '🔒', bg: '#EFF6FF', fg: '#005F8E', label: 'Read-only · Module A' },
}

export const MODULE_D_ACCENT = {
  primary:      '#B0200D',
  primaryHover: '#8B1A0A',
  bgLight:      '#FFF5F5',
  bgMedium:     '#FFE0E0',
  border:       '#FFC5C5',
  blockingBlue: '#005F8E',
} as const

// ============================================================================
// MODULE E — IDEATION & PUBLISHING (Technical Architecture v4.0 §39)
// ============================================================================

export type IdeationStage        = 'uploaded' | 'under-review' | 'reviewed' | 'approved'
export type ContentCardStatus    = 'uploaded' | 'under-review' | 'reviewed' | 'approved' | 'rejected'
export type ChannelFormat        =
  | 'linkedin' | 'twitter' | 'blog' | 'email' | 'hcp' | 'medical-affairs' | 'instagram' | 'facebook'
export type ClaimCurrencyStatus  = 'current' | 'potentially-superseded' | 'conflicting'
export type SourceCurrencyStatus = 'current' | 'superseded' | 'warned' | 'external-confirmed'
export type ApprovalStatusCheck  = 'passed' | 'blocked' | 'confirmed-external' | 'pending'
export type SourceModuleOrigin   = 'A' | 'B' | 'C' | 'D' | 'external'

export interface IdeationProject {
  id:                    string
  projectId:             string
  sourceType:            'master-library' | 'upload'
  taTag:                 string
  status:                IdeationStage
  stage:                 number
  title:                 string
  compound:              string
  indication:            string
  createdBy:             string
  createdByName:         string
  createdByRole:         string
  createdAt:             string
  updatedAt:             string
  contentCardCount:      number
  approvedCardCount:     number
  scheduledCount:        number
  publishedCount:        number
  maApprovedAt:          string | null
  maApprovedBy:          string | null
  maApprovedByName?:     string | null
  maApprovedByRole?:     string | null
  sourceGateStatus?:     'passed' | 'blocked' | 'pending'
  sourceGateReason?:     string
}

export interface IdeationArtefact {
  id:                       string
  ideationProjectId:        string
  sourceModule:             SourceModuleOrigin
  sourceDocId:              string | null
  filePath?:                string
  title:                    string
  originalApprovalDate:     string | null
  version:                  string
  sourceCurrencyStatus:     SourceCurrencyStatus
  approvalStatusCheck:      ApprovalStatusCheck
  approvalStatusNote:       string
  externalConfirmedBy?:     string
  externalConfirmedAt?:     string
  masterLibraryPushDate:    string | null
  withinNinetyDays:         boolean | null
  claimCurrencyChecked:     boolean
  claimCurrencyCheckedAt?:  string
}

export interface ClaimCurrencyFlag {
  flagId:              string
  text:                string
  acknowledgedBy:      string
  acknowledgedAt:      string
  acknowledgementNote: string
}

export interface IdeationCardProvenance {
  sourceDoc:        string
  sourceDocVersion: string
  section:          string
  passage:          string
  approvalDate:     string
  originModule:     SourceModuleOrigin
}

export interface IdeationContentCard {
  id:                   string
  ideationArtefactId:   string
  ideationProjectId:    string
  sourceSection:        string
  sourcePassage:        string
  claimCurrencyStatus:  ClaimCurrencyStatus
  claimCurrencyFlag?:   ClaimCurrencyFlag
  channelFormats:       ChannelFormat[]
  kolStatus:            'pending' | 'approved' | 'rejected'
  kolApprovedAt:        string | null
  kolApprovedBy:        string | null
  maStatus:             'pending' | 'approved' | 'rejected'
  maApprovedAt:         string | null
  overallStatus:        ContentCardStatus
  provenance:           IdeationCardProvenance
  provenanceChain:      string[]
  title:                string
  cardType:             'efficacy' | 'safety' | 'subgroup' | 'other'
}

export interface AtomisedContentComplianceFix {
  issue:      string
  fixApplied: boolean
}

export interface AtomisedContent {
  id:                    string
  ideationContentCardId: string
  channel:               ChannelFormat
  channelLabel:          string
  contentText:           string
  aiGenerated:           boolean
  aiFootprintHash:       string
  brandScreenPassed:     boolean
  complianceScreenPassed: boolean
  complianceFixes:       AtomisedContentComplianceFix[]
  characterCount:        number
  wordCount:             number
}

export interface ClaimCurrencyClaim {
  id:                    string
  text:                  string
  status:                ClaimCurrencyStatus
  source:                string
  verifiedAgainst:       string
  flagNote?:             string
  acknowledgedBy?:       string
  acknowledgedByName?:   string
  acknowledgedAt?:       string
  acknowledgementNote?:  string
}

export interface ClaimCurrencyCheck {
  id:                    string
  ideationArtefactId:    string
  ideationProjectId:     string
  runAt:                 string
  totalClaimsExtracted:  number
  results:               { current: number; potentiallySuperseded: number; conflicting: number }
  claimsExtracted:       ClaimCurrencyClaim[]
  acknowledgedBy:        string | null
  acknowledgedAt:        string | null
}

export interface CalendarEntry {
  id:                        string
  ideationContentCardId:     string
  ideationProjectId:         string
  channel:                   ChannelFormat
  channelLabel:              string
  cardTitle:                 string
  scheduledDate:             string
  assignedCreativeId:        string
  assignedCreativeName:      string
  status:                    'scheduled' | 'published' | 'overdue' | 'cancelled'
  publishedAt:               string | null
  publishedBy:               string | null
  utmParams:                 string | null
  seoMetadata:               Record<string, unknown>
  sentimentScore:            number | null
  sentimentAlertSent:        boolean
  isOverdue:                 boolean
  overdueHours?:             number
  overdueAlertSentAt?:       string
  maAdvanceNotificationSent?: boolean
  maAdvanceNotificationSentAt?: string
}

export interface SocialListeningAlert {
  id:                  string
  publishRecordId:     string
  calendarEntryId:     string
  ideationProjectId:   string
  cardTitle:           string
  alertType:           'sentiment' | 'engagement'
  thresholdBreached:   boolean
  sentimentScore:      number
  sentimentThreshold:  number
  triggeredAt:         string
  notifiedMALeadAt:    string
  notifiedMALeadName:  string
  autoStopTriggered:   boolean
  autoStopNote:        string
  resolvedAt:          string | null
  resolvedBy:          string | null
  resolvedByName:      string | null
  resolutionNote:      string | null
}

export interface KOLReviewDecision {
  cardId:   string
  decision: 'approved' | 'rejected' | 'pending'
  comment:  string | null
}

export interface KOLContact {
  id:                 string
  ideationProjectId:  string
  name:               string
  title:              string
  email:              string
  reviewLinkToken:    string
  reviewLinkExpiry:   string
  signedOffAt:        string | null
  reminder1SentAt:    string | null
  reminder2SentAt:    string | null
  escalatedAt:        string | null
  reviewDecisions:    KOLReviewDecision[]
}

// --- Lookup constants ---

export const CHANNEL_META: Record<ChannelFormat, { label: string; charLimit?: number }> = {
  linkedin:          { label: 'LinkedIn',        charLimit: 3000 },
  twitter:           { label: 'X / Twitter',     charLimit: 280 },
  blog:              { label: 'Blog Post' },
  email:             { label: 'Email' },
  hcp:               { label: 'HCP Summary' },
  'medical-affairs': { label: 'Medical Affairs' },
  instagram:         { label: 'Instagram',       charLimit: 2200 },
  facebook:          { label: 'Facebook' },
}

export const IDEATION_STAGE_META: Record<IdeationStage, { label: string; bg: string; fg: string }> = {
  uploaded:       { label: 'Uploaded',     bg: '#F1F5F9', fg: '#64748B' },
  'under-review': { label: 'Under Review', bg: '#FFFBEB', fg: '#B45309' },
  reviewed:       { label: 'Reviewed',     bg: '#F0FDFA', fg: '#0F766E' },
  approved:       { label: 'Approved',     bg: '#F0FDF4', fg: '#15803D' },
}

export const CLAIM_CURRENCY_META: Record<ClaimCurrencyStatus, { label: string; bg: string; fg: string }> = {
  current:                 { label: 'Current',                bg: '#F0FDF4', fg: '#15803D' },
  'potentially-superseded':{ label: 'Potentially Superseded', bg: '#FFFBEB', fg: '#B45309' },
  conflicting:             { label: 'Conflicting',            bg: '#EFF6FF', fg: '#005F8E' },
}

export const MODULE_E_ACCENT = {
  primary:      '#0D9488',
  primaryHover: '#0F766E',
  bgLight:      '#F0FDFA',
  bgMedium:     '#CCFBF1',
  border:       '#99F6E4',
  blockingRose: '#BE123C',
  blockingBg:   '#FFF1F2',
} as const

// ============================================================================
// MODULE PM — Platform & Admin (sPM04–sPM18) + Module B sB10
// ============================================================================

export type PlatformUserRole =
  // Canonical post-migration-48 roles. See docs/roles-and-permissions.md
  // + apps/api/prisma/migrations/00000000000048_role_values_cutover.
  | 'tenant-admin'
  | 'pm'
  | 'contributor'
  | 'auditor'
  | 'qc'          // Quality Control: reads all content, approves framework supersede requests
  | 'guest'
  // Legacy roles — still returned on users whose role field hasn't been
  // rewritten yet. Removed from this union once the cutover is complete.
  | 'admin'
  | 'ideation-lead'
  | 'regulatory-writer'
  | 'ma-team-lead'
  | 'content-calendar-manager'
  | 'clinical-lead'
  | 'cmc-lead'
  | 'author'
  | 'qc-checker'
  | 'e-signatory'
  | 'creative-team-member'
  | 'clinical-writer'
  | 'clinical-pm'
  | 'biostatistician'
  | 'clinical-data-manager'
  | 'pharmacovigilance-lead'
  | 'regulatory-affairs-reviewer'
  | 'scientific-writer'
  | 'medical-writer'
  | 'reviewer'
  | 'read-only'

export type PlatformUserStatus = 'active' | 'invited' | 'suspended'
export type ModuleKey          = 'A' | 'B' | 'C' | 'D' | 'E' | 'platform'
export type AiEngineStatus     = 'active' | 'available' | 'disabled'
export type PaymentGatewayStatus = 'active' | 'inactive'
export type ExternalApiStatus  = 'connected' | 'not-configured' | 'inactive'
export type FeatureFlagStatus  = 'enabled' | 'disabled' | 'beta'
export type RateCardStatus     = 'active' | 'archived' | 'draft'
export type NotificationEventType =
  | 'stage_advance' | 'review_assigned' | 'ma_advance_notice' | 'system'
  | 'comment' | 'kol_reminder_1' | 'kol_reminder_2' | 'kol_invitation'
  | 'publishing_overdue' | 'gate_failure'
export type AuditActionType =
  | 'SIGNATURE_APPLIED' | 'DOCUMENT_EDITED' | 'ARTEFACT_UPLOADED'
  | 'ACK2_RECEIVED' | 'SUBMISSION_TRANSMITTED' | 'MA_APPROVED'
  | 'CLAIM_CURRENCY_ACKNOWLEDGED' | 'COMMENT_ADDED' | 'USER_INVITED'
  | 'TC_ACCEPTED' | 'FRAMEWORK_ALERT_TRIGGERED' | 'STAGE_ADVANCED'
  | 'CONTRADICTION_RESOLVED' | 'CONTENT_CARD_TAGGED' | 'RATE_CARD_UPDATED'
  | 'MA_REVIEW_RESOLVED' | 'TA_TAG_CREATED' | 'CLIENT_CREATED'
  | 'FRAMEWORK_ACKNOWLEDGED'
export type RegulatoryFrameworkStatus = 'Current' | 'Updated' | 'Draft revision' | 'Deprecated'
export type SubscriptionStatus = 'active' | 'suspended' | 'expired'
export type PaymentMethodType  = 'card' | 'bank-transfer' | 'upi'
export type ReportType =
  | 'project-summary' | 'module-activity' | 'ai-usage'
  | 'user-activity' | 'compliance' | 'publishing-performance'
export type MasterLibraryItemType = 'document' | 'section' | 'best-practice'
export type TATagStatus = 'active' | 'archived'
export type SlideDeckStatus = 'draft' | 'generating' | 'ready' | 'exported'

export interface PlatformUser {
  id:         string
  name:       string
  email:      string
  role:       PlatformUserRole
  // Every role held, primary first (a user may hold two — rights are the union). Absent = [role].
  roles?:     PlatformUserRole[]
  // Every role held, primary first. A two-role user works as one at a time (role / roles above) and
  // switches from the top bar; absent = roles.
  allRoles?:  PlatformUserRole[]
  modules:    Array<'A' | 'B' | 'C' | 'D' | 'E'>
  status:     PlatformUserStatus
  lastActive: string | null
  // Post 2026-10-27 role consolidation: tenantId=null is the platform-admin
  // marker (what super-admin used to indicate). Tenant-scoped users carry
  // their tenant id. Optional for fixtures / demo users that were seeded
  // before the field existed.
  tenantId?:  string | null
  // Modules this install is licensed for (Phase 2 — Settings → Licensing).
  // Populated from the /auth/me response on sign-in + refresh. Absent on
  // fixtures loaded before the field existed; `isModuleEnabled` in that
  // case falls back to the VITE_MODULES_ENABLED env var.
  enabledModules?: Array<'A' | 'B' | 'C' | 'D' | 'E'>
}

export interface RaciAssignment {
  admin?:                    RACIRole
  author?:                   RACIRole
  'regulatory-writer'?:      RACIRole
  'clinical-lead'?:          RACIRole
  'cmc-lead'?:               RACIRole
  'qc-checker'?:             RACIRole
  'e-signatory'?:            RACIRole
  'ideation-lead'?:          RACIRole
  'ma-team-lead'?:           RACIRole
  'content-calendar-manager'?: RACIRole
  'creative-team-member'?:   RACIRole
  'clinical-writer'?: RACIRole
  'clinical-pm'?: RACIRole
  'biostatistician'?: RACIRole
  'clinical-data-manager'?: RACIRole
  'pharmacovigilance-lead'?: RACIRole
  'regulatory-affairs-reviewer'?: RACIRole
}

export interface RaciTask {
  id:          string
  label:       string
  assignments: RaciAssignment
}

export interface RaciModule {
  label: string
  tasks: RaciTask[]
}

export interface RaciMatrix {
  version:       string
  effectiveDate: string
  modules:       Partial<Record<'A' | 'B' | 'C' | 'D' | 'E', RaciModule>>
}

// Per-project RACI override row — GET/PUT/DELETE /projects/:projectId/raci.
// `activity` is `${moduleKey}:${taskId}` from the RaciMatrix template.
export interface ProjectRaciAssignment {
  id:            string
  projectId:     string
  activity:      string
  responsibleId: string | null
  accountableId: string | null
  consultedIds:  string[]
  informedIds:   string[]
  notes:         string | null
  updatedBy:     string
  updatedAt:     string
  createdAt:     string
}

export interface ProjectRaciAssignmentBody {
  activity:      string
  responsibleId: string | null
  accountableId: string | null
  consultedIds:  string[]
  informedIds:   string[]
  notes?:        string
}

export interface AiEngineOption { id: string; label: string; provider: string; status: AiEngineStatus }
export interface VoiceEngineOption { id: string; label: string; status: AiEngineStatus }
export interface PaymentGateway { id: string; label: string; status: PaymentGatewayStatus; lastTested: string | null }
export interface ExternalApi    { id: string; label: string; status: ExternalApiStatus;    lastTested: string | null; note?: string; owner?: string }
export interface FeatureFlag    { id: string; label: string; status: FeatureFlagStatus }

// Body of PUT /admin/config/ai-engine (Admin Panel -> AI Engine -> Save changes).
export interface AiEngineSaveBody {
  default:                  string
  fallback:                 string
  perModuleOverrideEnabled: boolean
  /** Each engine's default model: { anthropic: 'claude-…', openai: 'gpt-…', gemini: 'gemini-…' }. */
  engineModels?:            Partial<Record<string, string>>
  /** Each engine's enabled models (the IT admin's ticks); the engine's default is always one of them. */
  enabledModels?:           Partial<Record<string, string[]>>
}

// Admin Panel -> AI engine, per engine (GET /admin/ai-engines and its test / models calls).
export interface AiModelOption { id: string; label: string }
export interface AiEngineLastTest {
  status:   string                 // 'connected' | 'failed' | 'not-configured'
  model:    string | null
  latency:  number | null
  message:  string | null
  testedAt: string
}
export interface AiEngineView {
  id:             string           // 'anthropic' | 'openai' | 'gemini' | an added engine 'ai-…'
  label:          string
  keyUrl:         string
  keyPlaceholder: string
  key: {
    hasKey:    boolean
    masked:    string | null
    /** 'company' = the company's own key; 'platform' = the platform key, used because the company has none. */
    source:    'company' | 'platform' | null
    updatedAt: string | null
  }
  /** Has what a call needs: a key, or (a self-hosted engine) an address that needs none. */
  configured:     boolean
  /** Claude, GPT and Gemini read the source PDFs; an added engine drafts from their text. */
  readsPdf:       boolean
  defaultModel:   string
  /** The models the IT admin enabled for this engine, including its default. */
  enabledModels:  string[]
  models:         AiModelOption[]
  isDefault:      boolean
  /** Can be deleted here: Claude, GPT and Gemini (brought back with Add engine), or an engine this admin's scope added. */
  removable:      boolean
  lastTest:       AiEngineLastTest | null
  /** Its last AI call failed and the next engine with a key took over: when (ISO). Null when it last answered. */
  lastFailedAt?:  string | null
  /** An engine added with Add engine; null for Claude, GPT and Gemini. */
  added:          AiAddedEngineInfo | null
}
export interface AiAddedEngineInfo {
  preset:      string
  baseUrl:     string | null
  /** Added by this company, or by the platform for every company. */
  addedBy:     'company' | 'platform'
  keyOptional: boolean
  removable:   boolean
}
/** An engine Add engine offers. */
export interface AiEnginePreset {
  id:             string
  label:          string
  baseUrl:        string
  keyUrl:         string
  keyPlaceholder: string
  keyOptional:    boolean
  editableUrl:    boolean
  defaultModel:   string
  models:         AiModelOption[]
  note:           string | null
}
export interface AiEngineAddBody { preset: string; label?: string; baseUrl?: string; apiKey?: string }
export interface AiEnginesView {
  scope:         'company' | 'platform'
  settings:      Required<AiEngineSaveBody>
  /** The model documents are drafted with: the default model, on any engine. */
  draftingModel: string
  engines:       AiEngineView[]
  /** Claude, GPT or Gemini deleted here; Add engine brings them back. */
  deletedEngines: Array<{ id: string; label: string }>
  presets:       AiEnginePreset[]
}
export interface AiEngineModelList { source: 'live' | 'catalog'; models: AiModelOption[]; message: string | null }

// Result of POST /admin/test-connection (Admin Panel -> AI Engine).
export interface AiConnectionTestResult {
  status:   'connected' | 'failed' | 'not-configured'
  model:    string
  latency:  number | null
  message:  string | null
  testedAt: string
}

// Result of POST /admin/ai-engines/:engine/test — shown under that engine's key.
export interface AiEngineTestResult extends AiConnectionTestResult {
  provider:  string
  keyTested: 'typed' | 'saved' | 'none'
}

export interface PlatformConfig {
  clientId:                 string
  clientName:               string
  plan:                     string | null
  planStartDate:            string | null
  renewalDate:              string | null
  contractedTokensPerMonth: number | null
  currency:                 string
  aiEngine: {
    default:                    string
    fallback:                   string
    perModuleOverrideEnabled:   boolean
    engineModels?:              Partial<Record<string, string>>
    enabledModels?:             Partial<Record<string, string[]>>
    availableEngines:           AiEngineOption[]
    // null until the first "Test connection"; status is what that test found
    // ('connected' | 'failed' | 'not-configured'), or 'never-tested' / 'not-configured'
    // before any test has run.
    lastTested:                 string | null
    lastTestedLatencyMs:        number | null
    lastTestedStatus:           string
  }
  voiceTranscription: {
    engine:                 string
    availableEngines:       VoiceEngineOption[]
    gdprJurisdiction:       string
    audioRetentionPolicy:   string
    auditDeletionLogged:    boolean
  }
  ectd: {
    defaultVersion:                       string
    validationTool:                       string
    validationCredentialsLastValidated:   string
  }
  paymentGateways: PaymentGateway[]
  externalApis:    ExternalApi[]
  featureFlags:    FeatureFlag[]
  seats?:          { used: number; total: number }
}

export interface MasterLibraryItem {
  id:                string
  name:              string
  /** Set when the list was searched: matched on the title (or a tag), or only inside the document's text. */
  searchMatch?:      'title' | 'text'
  /** For a text match: the words around it, "…" where cut. */
  matchExcerpt?:     string
  module:            ModuleKey
  itemType:          MasterLibraryItemType
  docType:           string
  ta:                string[]
  version:           string
  pushedAt:          string
  pushedBy:          string
  pushedByName:      string
  projectId:         string
  projectName:       string
  tags:              string[]
  isArchived:        boolean
  archivedReason?:   string
  // Withdrawn from the library by an admin (as opposed to archived because its project closed).
  isWithdrawn?:      boolean
  // An earlier version a later one replaced: kept for audit, opened only by a PM or Auditor, never shared.
  isSuperseded?:     boolean
  // Added by a Project Manager from their computer, not pushed from a signed document.
  uploaded?:         boolean
  // The library entry itself: who pushed this version (editedByName), who pushed the
  // first version and when (createdByName / createdAt), all ISO.
  editedByName?:     string
  createdByName?:    string
  createdAt?:        string
  updatedAt?:        string
  // The source document's people (creator, editors, RACI, signatures) are not carried here: the
  // Master Library shows only the provenance chain and the version history (SME decision, 2026-11-16).
  provenanceChain:   string[]
  // Text of a pushed section — what "Pull into document" inserts. Absent for
  // whole documents and for items that carry no text.
  body?:             string
}

/** One version of a Master Library document (GET /library/:id/versions), newest first: the library entries of the
 *  same source document, matched on the source, never on the title. */
export interface MasterLibraryVersion {
  id:              string
  /** The library entry's version, "v2.0". */
  version:         string
  /** The source document's version it was pushed from ("v1.0"), when known. */
  documentVersion: string | null
  /** ISO 8601 UTC. */
  pushedAt:        string
  pushedByName:    string
  /** The version the library lists (the latest, not withdrawn). */
  isCurrent:       boolean
  isWithdrawn:     boolean
}

/** One row of a Master Library document's share history (GET /library/:id/shares), newest first. One row per
 *  person per share; a re-share is a new row. Never carries link tokens, codes or hashes. */
export interface MasterLibraryShareRecord {
  /** The address the document was shared with. */
  sharedWith: string
  /** Name of the user who shared it; null when that account no longer exists. */
  sharedBy:   string | null
  /** ISO 8601 UTC. */
  sharedAt:   string
  /** Times the person opened it under this share: each correct one-time code for an invitation, each view for a
   *  colleague. Counted until the same person is shared with again (that share is a new row). */
  openCount:  number
  /** ISO 8601 UTC of the latest of those opens; null when not opened yet. */
  lastOpenedAt: string | null
}

/** One row of a Master Library document's Audit trail (GET /library/:id/audit and /audit/full). Only what the
 *  panel shows — no raw details, IPs, hashes or tokens. */
export interface MasterLibraryAuditEntry {
  /** ISO 8601 UTC. */
  timestamp: string
  /** Who did it ("System" for automatic entries). */
  actor:     string
  /** Raw action name (e.g. 'library_document_shared'), for the label when there is no eventType. */
  action:    string
  /** Same event types as the Clinical Writing Audit Trail panel; null when it has no badge for the action. */
  eventType: AuditEntry['eventType'] | null
  /** Readable detail, as in the Clinical Writing Audit Trail panel. */
  detail:    string
}

/** A page of entries, newest first (the library activity, or GET /library/:id/audit/full). */
export interface MasterLibraryAuditPage {
  /** Entries older than the requested `from` (sent only when `from` is given without `to`). */
  olderTotal?: number
  entries: MasterLibraryAuditEntry[]
  total:   number
  limit:   number
  offset:  number
}

export interface BestPractice {
  id:                 string
  module:             ModuleKey
  category:           string
  name:               string
  guidance:           string
  applicableDocTypes: string[]
  frameworkRefs:      string[]
  effectiveFrom:      string
  validUntil:         string
  version:            string
  createdBy:          string
  updatedAt:          string
  reviewDue:          boolean
  reviewDueNote?:     string
}

export interface PlatformNotification {
  id:            string
  eventType:     NotificationEventType
  title:         string
  body:          string
  module:        ModuleKey
  projectId:     string | null
  entityRef:     string | null
  targetUserId:  string
  sentAt:        string
  isRead:        boolean
  ctaLabel:      string
  ctaRoute:      string
}

export interface NotificationPreference {
  userId:     string
  eventType:  NotificationEventType | string
  email:      boolean
  inApp:      boolean
  sms:        boolean
}

export interface PartElevenRecord {
  signatoryName:        string
  role:                 string
  email:                string
  meaning:              string
  documentVersionHash:  string
  timestamp:            string
}

export interface AuditTrailEntry {
  id:          string
  timestamp:   string
  userId:      string
  userName:    string
  action:      AuditActionType
  entityType:  string
  entityId:    string
  entityLabel: string
  module:      ModuleKey
  details:     string
  ipAddress:   string | null
  sessionId:   string | null
  partEleven:  PartElevenRecord | null
}

export interface RateCardEntry {
  module:      string
  serviceType: string
  unit:        string
  rate:        number
}

export interface RateCard {
  id:                     string
  version:                string
  label:                  string
  status:                 RateCardStatus
  effectiveFrom:          string
  validUntil:             string
  archivedAt:             string | null
  createdBy:              string
  createdByName:          string
  isDisruptionRateCard:   boolean
  note?:                  string
  expiryReminderSentAt?:  string | null
  currency:               string
  rates:                  RateCardEntry[]
}

export interface ModuleBreakdown {
  module:          ModuleKey
  label:           string
  tokensConsumed:  number
  cost:            number
  pctOfTotal:      number
  // Measured against an allowance, which isn't recorded per module yet: null until it is.
  burnRate:        'low' | 'on-track' | 'high' | null
  status:          'healthy' | 'monitor' | 'over' | null
}

export interface Invoice {
  id:       string
  date:     string
  amount:   number
  services: string
  status:   'paid' | 'pending' | 'overdue' | 'failed'
  pdfUrl:   string
}

export interface MarketValueSavingsRow {
  module:           ModuleKey
  hoursEquivalent:  number
  standardRate:     number
  savings:          number
}

// The signed-in tenant's plan and AI usage (GET /services/dashboard, /admin/subscription). Usage is real;
// whatever nothing records yet (allowance, fee, payment method, savings) is null rather than made up.
export interface Subscription {
  clientId:                 string
  clientName:               string | null        // null for a platform admin (all tenants)
  scope:                    'tenant' | 'platform'
  hasSubscription:          boolean
  planName:                 string | null
  monthlyCapUsd:            number | null        // the AI spending cap, not a fee
  contractedTokensPerMonth: number | null
  currency:                 string
  monthlyFee:               number | null
  renewalDate:              string | null
  autoRenew:                boolean
  currentMonthRunningTotal?: number
  // null until a payment gateway is connected and a method is on file.
  paymentMethod: {
    type:         PaymentMethodType
    brand:        string
    last4:        string
    expiryMonth:  number
    expiryYear:   number
  } | null
  activeGateways: string[]
  currentPeriod: {
    month:                string
    tokensConsumed:       number
    tokensRemaining:      number | null
    estimatedSpend:       number
    burnRatePerDay:       number
    projectedEndOfMonth:  number
  }
  moduleBreakdown: ModuleBreakdown[]
  invoices:        Invoice[]
  marketValueSavings: {
    total:                 number
    calculatedAt:          string
    rateCardVersion:       string
    rateCardSetBy:         string
    rateCardEffectiveDate: string
    breakdown:             MarketValueSavingsRow[]
  } | null
  burnRateAlert?: {
    active:                    boolean
    affectedModules:           string[]
    affectedPct:               number
    projectedExhaustionDate:   string
    daysBeforeRenewal:         number
    message:                   string
  }
}

export interface ReportDefinition {
  id:               string
  type:             ReportType
  label:            string
  description:      string
  availableFormats: Array<'pdf' | 'csv'>
  lastGenerated:    string | null
  generatedBy:      string | null
}

export interface ModuleHealthScore {
  module:             ModuleKey
  label:              string
  healthScore:        number
  completionRate:     number
  reviewPassRate:     number
  crmCompletionRate:  number
  avgStageDays:       number
  activeDocuments:    number
  overdueDocuments:   number
}

export interface TATag {
  id:              string
  name:            string
  abbreviation:    string
  status:          TATagStatus
  projectCount:    number
  documentCount:   number
  createdAt:       string
  createdBy:       string
  archivedAt?:     string
}

export interface RegulatoryFramework {
  id:             string
  code:           string
  name:           string
  issuer:         string
  version:        string
  effectiveDate:  string
  scope:          Array<'A' | 'B' | 'C' | 'D' | 'E'>
  status:         RegulatoryFrameworkStatus
  lastUpdated:    string
  changeSummary:  string | null
  /** Official text (for ICH guidelines, the PDF on database.ich.org). */
  sourceUrl?:     string | null
  /** quality | safety | efficacy | multidisciplinary for ICH guidelines. */
  category?:      string
}

export interface SlideFigure {
  figureId:          string
  altText:           string | null
  figureDescription?: string
}

export interface Slide {
  id:            string
  position:      number
  title:         string
  bodyText:      string
  figures:       SlideFigure[]
  speakerNotes:  string
}

export interface AccessibilityMissingAltText {
  slideId:            string
  slideTitle:         string
  figureId:           string
  figureDescription:  string
}

// Target-journal catalogue entry (JournalSubmissionReadiness).
// Backed by the `journals` table + GET /journals route. Static reference
// data; impactFactor / acceptanceRate / timeToDecision are nullable so
// entries without published figures still serialise.
export interface Journal {
  id:                       string
  name:                     string
  abbreviation:             string
  impactFactor:             number | null
  acceptanceRate:           number | null
  timeToDecision:           number | null
  isICMJE:                  boolean
  isEQUATOR:                boolean
  scope:                    string | null
  submissionGuidelinesUrl:  string | null
}

export interface SlideDeckJob {
  id:                    string
  publicationId:         string
  publicationTitle:      string
  source:                string
  congressTarget:        string
  slideCountLimit:       number
  status:                SlideDeckStatus
  aiModel:               string
  aiFootprintPct:        number
  generatedAt:           string
  totalSlides:           number
  clientTemplate:        { id: string; label: string; applied: boolean }
  congressGateActive:    boolean
  congressGateMessage:   string
  accessibilityGate: {
    active:            boolean
    missingAltText:    AccessibilityMissingAltText[]
  }
  slides:                Slide[]
}

export const PLATFORM_ACCENT = {
  primary:      '#1A3C5E',   // navy-700
  primaryHover: '#12304F',
  bgTint:       '#EFF6FF',   // navy-50
  bgLight:      '#DBEAFE',   // navy-100
  borderMedium: '#BFDBFE',   // navy-200
  destructive:  '#B91C1C',
} as const

export const MODULE_B_SB10_ACCENT = {
  primary:      '#7B3C9A',
  primaryHover: '#5B21B6',
} as const

export type PlatformClientStatus = 'active' | 'suspended' | 'churned'

export interface PlatformClient {
  id:               string
  name:             string
  note?:            string
  plan:             string | null                // null: no active subscription
  status:           PlatformClientStatus
  adminContactName: string | null
  createdAt:        string
  revenueToDateGBP: number | null                // null: billing isn't connected
}

export interface PlatformAnalytics {
  totalActiveUsers:          number
  activeProjects:            number
  documentsCreatedRolling30: number
  aiTokensRolling30:         number
  aiTokensUnattributedRolling30?: number         // AI use that can't be tied to a client
  // null: billing isn't connected and no fee is stored, so revenue is unknown.
  mrrGBP:                    number | null
  arrGBP:                    number | null
  activeSubscriptions?:      number
  churnThisQuarter:          number
  avgTokensPerClientMonth:   number
  clientCounts: {
    active:    number
    suspended: number
    churned:   number
  }
}

export const PLATFORM_USER_ROLE_LABEL: Record<PlatformUserRole, string> = {
  // Canonical post-migration-48 labels.
  'tenant-admin':              'Tenant Admin',
  'pm':                        'Project Manager',
  'contributor':               'Contributor',
  'auditor':                   'Auditor',
  'qc':                        'QC',
  'guest':                     'Guest',
  // Legacy labels — kept for users whose role hasn't been rewritten yet.
  'admin':                     'Admin',
  'ideation-lead':             'Ideation Lead',
  'regulatory-writer':         'Regulatory Writer',
  'ma-team-lead':              'MA Team Lead',
  'content-calendar-manager':  'Content Calendar Manager',
  'clinical-lead':             'Clinical Lead',
  'cmc-lead':                  'CMC Lead',
  'author':                    'Author',
  'qc-checker':                'QC Checker',
  'e-signatory':               'E-Signatory',
  'creative-team-member':      'Creative Team Member',
  'clinical-writer': 'Clinical Writer',
  'clinical-pm': 'Clinical PM',
  'biostatistician': 'Biostatistician',
  'clinical-data-manager': 'Data Manager',
  'pharmacovigilance-lead': 'PV Lead',
  'regulatory-affairs-reviewer': 'RA Reviewer',
  'scientific-writer': 'Scientific Writer',
  'medical-writer': 'Medical Writer',
  'reviewer': 'Reviewer',
  'read-only': 'Read-only',
}
