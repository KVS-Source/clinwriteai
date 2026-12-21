// API client for the unified RBAC / RACI endpoints shipped in Chunk 2.
// Each function is a thin wrapper around apps/api/src/modules/platform/*.
// Error handling + base-URL + credentials are inherited from client.ts.

import { api } from './client'

// --- Document RACI --------------------------------------------------------

export type RaciLetter = 'R' | 'A' | 'C' | 'I' | 'Q'

export interface DocumentRaciRow {
  id: string
  documentId: string
  userId: string
  letter: RaciLetter
  sectionId: string | null
  approvalOrder: number | null
  signatureRequired: boolean
  signatureMeaning: string | null
  submittedAt: string | null
  reviewedAt: string | null
  approvedAt: string | null
  /** An Approver's whole-document approval ("Approve document"); cleared with the round. */
  documentApprovedAt?: string | null
  signatureId: string | null
  rejectedAt: string | null
  rejectionNote: string | null
  assignedBy: string
  assignedAt: string
  removedAt: string | null
  /** Assignee's display name — set by GET /documents/:id/raci only. */
  userName?: string | null
}

export interface RaciTransitionEvaluation {
  /** Legacy single-letter — kept for the StatusStrip's existing signature. */
  gatingLetter: RaciLetter | null
  /** New multi-letter shape — C and Q share the in_review gate. */
  gatingLetters?: RaciLetter[]
  nextStatus: string | null
  cohortDone: number
  cohortTotal: number
  cohortComplete: boolean
  rejectedRows: number
}

export interface PendingPerson { userId: string; name: string; letter: RaciLetter; remindedAt: string | null }

export const raciApi = {
  list: (documentId: string) =>
    api.get<DocumentRaciRow[]>(`/documents/${documentId}/raci`),

  canEdit: (documentId: string) =>
    // chainActive: a signature chain is in progress, so assignments are fixed (removing yourself aside).
    // canAddAuthors: may add authors (R) though not change the rest — a PM.
    api.get<{ canEdit: boolean; canAddAuthors?: boolean; chainActive?: boolean }>(`/documents/${documentId}/raci/can-edit`),

  /** Who the document is waiting on, and who was reminded in the last 24 hours. Authors (R) only: others get 403. */
  pending: (documentId: string) =>
    api.get<{ gatingLetters: RaciLetter[]; pending: PendingPerson[] }>(`/documents/${documentId}/pending`),

  /** Remind the people the document is waiting on. A person reminded in the last 24 hours is skipped (throttled). */
  nudge: (documentId: string, body: { targetUserIds?: string[]; message?: string } = {}) =>
    api.post<{ decisions: Array<{ targetUserId: string; status: 'nudged' | 'throttled' | 'not_in_cohort' | 'already_done' }> }>(`/documents/${documentId}/nudge`, body),

  assign: (documentId: string, body: {
    userId: string
    letter: RaciLetter
    sectionId?: string | null
    approvalOrder?: number | null
    signatureRequired?: boolean
    signatureMeaning?: string | null
    selfGrantReason?: string
  }) =>
    api.post<DocumentRaciRow>(`/documents/${documentId}/raci`, body),

  remove: (documentId: string, raciId: string) =>
    api.delete<void>(`/documents/${documentId}/raci/${raciId}`),

  // A Reviewer marking their review done on a document signed as work finishes also signs it: password etc.
  complete: (documentId: string, raciId: string, body: { signatureId?: string | null; password?: string; localTime?: string; deviceInfo?: string } = {}) =>
    api.post<{
      row: DocumentRaciRow
      transition: RaciTransitionEvaluation
      transitioned: boolean
    }>(`/documents/${documentId}/raci/${raciId}/complete`, body),

  // A Reviewer (C), QC (Q) or Approver (A) returns the document to authoring, with a required
  // note. The API moves it back to in_authoring, takes a new version snapshot and starts a new round.
  reject: (documentId: string, raciId: string, body: { note: string }) =>
    api.post<{
      row:      DocumentRaciRow
      document: { id: string; status: string }
      // Absent when a Reviewer's return was only recorded (`deferred`): the document moves once every Reviewer has finished.
      version?:  { id: string; versionNumber: string }
      deferred?: boolean
      waitingFor?: Array<{ userId: string; name: string }>
    }>(`/documents/${documentId}/raci/${raciId}/reject`, body),

  // The QC step (lead author only): to QC once every Reviewer is done (409 no_qc_assigned when nobody is QC), and to
  // approval once every QC has released it. QC releases with `complete` and sends it back with `reject` on their row.
  sendToQc: (documentId: string) =>
    api.post<{ document: { id: string; status: string } }>(`/documents/${documentId}/send-to-qc`, {}),
  sendToApproval: (documentId: string) =>
    api.post<{ document: { id: string; status: string } }>(`/documents/${documentId}/send-to-approval`, {}),
}

// --- Assignable users (RACI picker) --------------------------------------

export type Capability =
  | 'can-author'
  | 'can-review'
  | 'can-approve'
  | 'can-qc'
  | 'can-publish'

export interface AssignableUser {
  id: string
  name: string
  email: string
  initials: string | null
  capabilities: Capability[]
  projectRole: string | null
}

/** Maps a RACI letter to the capability a user must hold to be assignable. */
export function capabilityForLetter(letter: RaciLetter): Capability | null {
  switch (letter) {
    case 'R': return 'can-author'
    case 'A': return 'can-approve'
    case 'C': return 'can-review'
    case 'Q': return 'can-qc'
    case 'I': return null
  }
}

/** Someone on a project, for showing their name (see useProjectPeople). */
export interface ProjectPerson {
  id: string
  name: string
  initials: string | null
  status: string
}

export const assignableUsersApi = {
  list: (projectId: string, capability?: Capability) =>
    api.get<AssignableUser[]>(
      `/projects/${projectId}/assignable-users${capability ? `?capability=${capability}` : ''}`,
    ),
  /** RACI picker candidates — every active or invited non-admin, whatever their capabilities; a PM only if also a Contributor. */
  listForRaci: (projectId: string) =>
    api.get<AssignableUser[]>(`/projects/${projectId}/assignable-users?scope=raci`),
  /** Signature chain candidates — as listForRaci, with every PM. */
  listForSigners: (projectId: string) =>
    api.get<AssignableUser[]>(`/projects/${projectId}/assignable-users?scope=signer`),
  /** Everyone on the project, whatever their status: names to display, not a list to pick from. */
  listPeople: (projectId: string) =>
    api.get<ProjectPerson[]>(`/projects/${projectId}/assignable-users?scope=people`),
  /** New Document assignee candidates — active users, without admins. */
  listForAssignee: (projectId: string) =>
    api.get<AssignableUser[]>(`/projects/${projectId}/assignable-users?scope=assignee`),
}

// --- Project members ------------------------------------------------------

export interface ProjectMember {
  id: string
  projectId: string
  userId: string
  projectRole: string | null
  addedBy: string
  addedAt: string
  removedAt: string | null
}

export const projectMembersApi = {
  list: (projectId: string) =>
    api.get<ProjectMember[]>(`/projects/${projectId}/members`),
  add: (projectId: string, body: { userId: string; projectRole?: string | null }) =>
    api.post<ProjectMember>(`/projects/${projectId}/members`, body),
  remove: (projectId: string, memberId: string) =>
    api.delete<void>(`/projects/${projectId}/members/${memberId}`),
}

// --- PM dashboard ---------------------------------------------------------

export interface PmDashboardDocument {
  id: string
  title: string
  type: string
  status: string
  assigneeId: string
  targetCompletionDate: string | null
  reviewDueAt: string | null
  isOverdue: boolean
  raciProgress: RaciTransitionEvaluation
}

export interface PmDashboardBottleneck {
  userId: string
  pendingCount: number
}

export interface PmDashboardResponse {
  project: { id: string; name: string; status: string }
  members: Array<{ id: string; userId: string; projectRole: string | null; addedAt: string }>
  documents: PmDashboardDocument[]
  summary: {
    totalDocuments: number
    byStatus: Record<string, number>
    overdueCount: number
    activeMembers: number
  }
  bottlenecks: PmDashboardBottleneck[]
  generatedAt: string
}

export interface PortfolioDashboardProject {
  id: string
  name: string
  status: string
  memberCount: number
  documentCount: number
  overdueCount: number
  byStatus: Record<string, number>
}

export interface PortfolioDashboardResponse {
  projects: PortfolioDashboardProject[]
  totals: {
    projects: number
    documents: number
    overdueDocuments: number
    members: number
  }
  generatedAt: string
}

export const dashboardsApi = {
  pmProject: (projectId: string) =>
    api.get<PmDashboardResponse>(`/projects/${projectId}/pm-dashboard`),
  portfolio: () =>
    api.get<PortfolioDashboardResponse>(`/dashboards/portfolio`),
}

// --- Checklist (new endpoints only; existing complete/waive/add stay in checklist.ts) ---

export interface SubmitGateDecision {
  kind: 'clean' | 'warn' | 'block'
  pendingMandatory?: Array<{ id: string; text: string; framework: string }>
  pendingOptional?: Array<{ id: string; text: string; framework: string }>
}

export interface AutocheckItemResult {
  itemId: string
  tag: string
  kind: 'completed' | 'pending' | 'skipped'
  reason: string
}

export interface AiPassGatewayInfo {
  model: string
  inputTokens: number
  outputTokens: number
  costUsd: number
  limitDecision: 'allowed' | 'allowed_approaching_cap' | 'rejected_cap'
}

export const checklistRApi = {
  reorder: (documentId: string, items: Array<{ itemId: string; sortOrder: number }>) =>
    api.patch<{ updated: number; items: Array<{ id: string; sortOrder: number }> }>(
      `/documents/${documentId}/checklist/reorder`,
      { items },
    ),

  submitCheck: (documentId: string) =>
    api.get<{ decision: SubmitGateDecision; totalItems: number }>(
      `/documents/${documentId}/checklist/submit-check`,
    ),

  submitWithReason: (documentId: string, reason: string) =>
    api.post<{ decision: SubmitGateDecision; acknowledged: boolean }>(
      `/documents/${documentId}/checklist/submit-with-reason`,
      { reason },
    ),

  autocheckRun: (documentId: string) =>
    api.post<{
      evaluated: number
      flipped: number
      items: AutocheckItemResult[]
    }>(`/documents/${documentId}/checklist/autocheck/run`, {}),

  aiPass: (documentId: string, profile: 'consistency' | 'terminology' | 'tone') =>
    api.post<{
      profile: string
      result: { criticalIssues: number; summary: string }
      cached: boolean
      versionId: string | null
      gateway: AiPassGatewayInfo
    }>(`/documents/${documentId}/checklist/autocheck/ai-pass/${profile}`, {}),
}

// --- Guest invitations ----------------------------------------------------

export type GuestScope = 'document' | 'project'
export type GuestPurpose =
  | 'kol-review'
  | 'sponsor-review'
  | 'external-stat'
  | 'external-audit'
  | 'other'

export interface GuestInvitation {
  id: string
  scope: GuestScope
  documentId: string | null
  projectId: string | null
  email: string
  purpose: GuestPurpose
  invitedBy: string
  invitedAt: string
  expiresAt: string
  revokedAt: string | null
  tokenPreview: string | null
}

export interface GuestInvitationWithToken extends GuestInvitation {
  /** Full magic-link JWT. Returned only on POST, never on GET/DELETE. */
  token: string
}

// --- Guest redemption (public — no auth) ---------------------------------
//
// The guest hits GET /guest/verify/:token to probe the invitation (returns
// scope + ids on success), then GET /guest/document/:token for the stripped
// read-only view, and POST /guest/document/:token/comments to leave a
// comment. These calls carry no session cookie — the JWT in the URL is
// the sole credential.

export interface GuestVerifyResult {
  scope: GuestScope
  documentId: string | null
  projectId:  string | null
  email:      string
  purpose:    GuestPurpose
  expiresAt:  string
}

export interface GuestDocumentSection {
  sectionId:     string
  sectionNumber: string
  sectionTitle:  string
  contentHtml:   string
}

export interface GuestDocumentComment {
  id:          string
  sectionRef:  string
  text:        string
  status:      'open' | 'resolved'
  createdAt:   string
}

export interface GuestDocumentPayload {
  guest:    { email: string; purpose: string; expiresAt: string }
  document: { id: string; title: string; type: string; status: string }
  sections: GuestDocumentSection[]
  comments: GuestDocumentComment[]
}

export const guestRedemptionApi = {
  verify: (token: string) =>
    api.get<GuestVerifyResult>(`/guest/verify/${encodeURIComponent(token)}`, { on401: 'throw' }),

  fetchDocument: (token: string) =>
    api.get<GuestDocumentPayload>(`/guest/document/${encodeURIComponent(token)}`, { on401: 'throw' }),

  addComment: (token: string, body: { sectionRef: string; text: string }) =>
    api.post<GuestDocumentComment>(
      `/guest/document/${encodeURIComponent(token)}/comments`,
      body,
      { on401: 'throw' },
    ),
}

export const guestInvitationsApi = {
  listForDocument: (documentId: string) =>
    api.get<GuestInvitation[]>(`/documents/${documentId}/guest-invitations`),

  listForProject: (projectId: string) =>
    api.get<GuestInvitation[]>(`/projects/${projectId}/guest-invitations`),

  inviteToDocument: (documentId: string, body: {
    email: string
    purpose?: Exclude<GuestPurpose, 'external-audit'>
    expiresInDays?: number
  }) =>
    api.post<GuestInvitationWithToken>(`/documents/${documentId}/guest-invitations`, body),

  inviteToProject: (projectId: string, body: {
    email: string
    purpose?: 'external-audit' | 'other'
    expiresInDays?: number
  }) =>
    api.post<GuestInvitationWithToken>(`/projects/${projectId}/guest-invitations`, body),

  revoke: (id: string) =>
    api.delete<GuestInvitation>(`/guest-invitations/${id}`),
}
