// Shared "who can edit things on this document" helper.
//
// Per docs/roles-and-permissions.md §5a: the R on a document owns the
// RACI editor, guest invitations, and the checklist. This helper is used
// by every endpoint that needs that gate so the rule lives in one place.
//
// Allowed (checklist / guests / signatures; RACI edits use the stricter
// actorCanEditRaciAssignments below, which excludes admins and PMs):
//   - tenant-admin (and legacy 'admin')
//   - any user holding letter 'R' on the document in an active row
//   - the Document.assigneeId user (bootstrap path: before the first R
//     row exists on a brand-new doc)

import type { PrismaClient } from '@prisma/client'
import { hasAnyRole, onlyRolesIn, type AuthenticatedUser } from '../../../auth/rbac.js'
import { canonicalRole } from '../../../auth/role-combos.js'
// Multiple roles: a grant applies if any role grants it (hasAnyRole); a role restriction only if
// every role the actor holds is restricted (onlyRolesIn). See auth/rbac.ts.
import { PM_PROJECT_ROLE, visibleProjectIdsForUser } from '../../projects/visibility.js'

// A fixed chain (docs/roles-and-permissions.md §4): while a signature chain is in progress
// (initiated / in_progress) the people signing and the checklist the chain was opened against
// stay as they are — RACI changes (except removing yourself) and checklist changes wait until
// the chain is cancelled or complete.
export async function signatureChainActive(prisma: PrismaClient, documentId: string): Promise<boolean> {
  // A chain signed as each person's work finishes ('as_work_finishes', signatures/workflow-chain.ts) runs from
  // the first submit to the last Approver, so it doesn't freeze the RACI or the checklist: the per-status rules
  // apply as usual, and a return to authoring cancels it. Only the older chain types lock them.
  const chain = await prisma.signatureChain.findFirst({
    where: { documentId, status: { in: ['initiated', 'in_progress'] }, chainType: { not: 'as_work_finishes' } },
    select: { id: true },
  })
  return chain !== null
}

// A signed document's RACI is view-only: the people on it stay as they were when it was signed.
export async function documentIsSigned(prisma: PrismaClient, documentId: string): Promise<boolean> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { status: true } })
  return doc?.status === 'signed'
}

export const RACI_DOCUMENT_SIGNED = {
  error: 'document_signed',
  message: "This document is signed, so its RACI can't be changed.",
} as const

export const RACI_CHAIN_ACTIVE = {
  error: 'signature_chain_active',
  message: "A signature chain is in progress for this document, so its RACI can't be changed. Cancel the chain first.",
} as const

export const CHECKLIST_CHAIN_ACTIVE = {
  error: 'signature_chain_active',
  message: "A signature chain is in progress for this document, so its checklist can't be changed. Cancel the chain first.",
} as const

export async function actorCanEditDocumentRaci(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (hasAnyRole(actor, 'tenant-admin', 'admin')) return true

  const [doc, existingR] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
    prisma.documentRaci.findFirst({
      where: {
        documentId,
        userId: actor.id,
        letter: 'R',
        removedAt: null,
      },
      select: { id: true },
    }),
  ])
  if (existingR) return true
  if (doc && doc.assigneeId === actor.id) return true
  return false
}

// Stricter gate for changing a document's RACI assignments themselves
// (add / remove / signature settings, and the panel's can-edit probe).
// RACI is owned by the document's authors: admins, PMs and auditors never edit
// it — nor the document's content — even when they happen to be the assignee
// or hold an R row. Auditors are a view-only role. The checklist / guest /
// signature routes keep actorCanEditDocumentRaci.
export const RACI_LOCKED_ROLES: ReadonlySet<string> = new Set(['tenant-admin', 'admin', 'super-admin', 'pm', 'auditor', 'qc'])

export async function actorCanEditRaciAssignments(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, RACI_LOCKED_ROLES)) return false
  return actorCanEditDocumentRaci(prisma, actor, documentId)
}

// Who may add an author (R) to a document: whoever may edit its RACI, and also a PM listed on the
// document's project as its Project Manager (its creator, or a PM added to it), so the PM who named the
// first author can add more later. A PM of another project may not. Only adding authors: removing people
// and assigning the other letters stay with the document's authors.
export async function actorCanAddAuthors(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (hasAnyRole(actor, 'pm') && (await actorIsDocumentProjectPm(prisma, actor.id, documentId))) return true
  return actorCanEditRaciAssignments(prisma, actor, documentId)
}

async function actorIsDocumentProjectPm(prisma: PrismaClient, userId: string, documentId: string): Promise<boolean> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { projectId: true } })
  if (!doc) return false
  const member = await prisma.projectMember.findFirst({
    where: { projectId: doc.projectId, userId, removedAt: null, projectRole: PM_PROJECT_ROLE },
    select: { id: true },
  })
  return member !== null
}

// Who may change a document's content (sections, section locks, versions,
// references, AI edits): its authors — an active R row on the document, or its
// assignee — until they have submitted their part for review. With several
// authors the document stays In Authoring until the last one submits, but an
// author who has submitted is done: their content is frozen until a reviewer
// returns the document (resetRaciRound clears the submissions). Admins, PMs and
// every other letter are view-only (403). The realtime sidecar gets no
// exemption: it saves on behalf of the author who typed (x-acting-user), so
// this check runs as that user.
export async function actorCanEditDocumentContent(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (!(await actorCanEditRaciAssignments(prisma, actor, documentId))) return false
  return !(await actorSubmittedOwnPart(prisma, actor.id, documentId))
}

// Whether this author has submitted their part: they hold active R rows on the
// document and every one not returned (rejectedAt) is submitted. The editor's
// "You submitted for review" state uses the same rule.
export async function actorSubmittedOwnPart(prisma: PrismaClient, userId: string, documentId: string): Promise<boolean> {
  const rows = await prisma.documentRaci.findMany({
    where:  { documentId, userId, letter: 'R', removedAt: null },
    select: { submittedAt: true, rejectedAt: true },
  })
  const open = rows.filter(r => !r.rejectedAt)
  return open.length > 0 && open.every(r => r.submittedAt !== null)
}

// Who may add a comment (action table row 15): the document's Author (R),
// Reviewer (C), QC (Q) or Approver (A). Admins, PMs, auditors and Informed (I)
// only read comments. External guests comment through their magic link
// (guest-invitations/redemption.ts), which doesn't use this gate.
export const COMMENT_LOCKED_ROLES: ReadonlySet<string> = new Set([...RACI_LOCKED_ROLES, 'auditor', 'read-only', 'qc', 'guest'])
const COMMENT_LETTERS = ['R', 'C', 'Q', 'A']

export async function actorCanAddComment(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, COMMENT_LOCKED_ROLES)) return false
  const [doc, row] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
    prisma.documentRaci.findFirst({
      where: { documentId, userId: actor.id, letter: { in: COMMENT_LETTERS }, removedAt: null },
      select: { id: true },
    }),
  ])
  // The assignee is the document's first Author, before any R row exists.
  return row !== null || (!!doc && doc.assigneeId === actor.id)
}

// A Reviewer who has marked their review done, or an Approver who has approved (signed), has given their verdict for
// this round: they add no more comments until the next round (SME decision, 2026-12-03, option a). Their signature
// says the review is finished, and a later comment would hold up everyone else. Only when every part they hold on the
// document is finished: an Author (R) or QC (Q) part, or a C / A part still to finish, still lets them comment. A
// return to authoring starts a new round (resetRaciRound clears reviewedAt and documentApprovedAt).
export async function actorSignedOffThisRound(prisma: PrismaClient, actorId: string, documentId: string): Promise<boolean> {
  const rows = await prisma.documentRaci.findMany({
    where:  { documentId, userId: actorId, letter: { in: COMMENT_LETTERS }, removedAt: null },
    select: { letter: true, reviewedAt: true, documentApprovedAt: true, rejectedAt: true },
  })
  // A QC (Q) who has released the document (reviewedAt, set only while it is in QC) has given their verdict too.
  const finished = (r: (typeof rows)[number]) =>
    ((r.letter === 'C' || r.letter === 'Q') && !!r.reviewedAt && !r.rejectedAt) || (r.letter === 'A' && !!r.documentApprovedAt)
  return rows.length > 0 && rows.every(finished)
}

// Added after their own step had passed: a Reviewer (C) who joins once the document awaits signature, or an Author (R)
// who joins after submit. They take part from the next round (SME decision, 2026-12-03; see nextRoundSigners in
// signatures/workflow-chain.ts) and for this round can only read: no comments, flags, review or return. An Approver
// (A) or QC (Q) part is never late, so anyone holding one acts as before. Mirrors that rule for the actor.
export async function actorTakesPartNextRound(prisma: PrismaClient, actorId: string, documentId: string): Promise<boolean> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { status: true } })
  // A Reviewer's step has passed once the document is in QC (REVIEWER_STEP_PASSED, workflow-chain.ts).
  if (!['in_qc', 'qc_released', 'pending_signature', 'signed'].includes(doc?.status ?? '')) return false
  const rows = await prisma.documentRaci.findMany({
    where:  { documentId, userId: actorId, letter: { in: ['R', 'C', 'Q', 'A'] }, removedAt: null },
    select: { letter: true, submittedAt: true, reviewedAt: true, rejectedAt: true },
  })
  const late = (r: (typeof rows)[number]) =>
    (r.letter === 'C' && !r.reviewedAt && !r.rejectedAt) || (r.letter === 'R' && !r.submittedAt && !r.rejectedAt)
  return rows.length > 0 && rows.every(late)
}

export const TAKES_PART_NEXT_ROUND = {
  error:   'takes_part_next_round',
  message: "You were added after your step had passed in this round, so you can only read the document now. "
    + 'If it is returned to authoring, you take part in the next round with everyone else.',
} as const

export const COMMENTS_CLOSED_AFTER_SIGNING = {
  error:   'comments_closed_after_signing',
  message: 'You have signed off this round (review done or approved), so you can no longer add comments. '
    + 'Raise anything further with the Author or another Reviewer, or an Approver can return the document.',
} as const

// Informed (I) reads the document and signs it if named, and changes nothing else. True for someone
// whose only part on the document is I. Holding any other letter, being the assignee, or a role with
// its own rules (PM, admin, auditor) is decided elsewhere. Used on the routes that have no other check
// on who may call them.
export async function actorIsOnlyInformed(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, RACI_LOCKED_ROLES)) return false
  const [doc, rows] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
    prisma.documentRaci.findMany({ where: { documentId, userId: actor.id, removedAt: null }, select: { letter: true } }),
  ])
  if (doc?.assigneeId === actor.id) return false
  return rows.length > 0 && rows.every(r => r.letter === 'I')
}

// The same across a project, for project-level records (TLF packages): I on its documents and nothing else.
export async function actorIsOnlyInformedOnProject(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  projectId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, RACI_LOCKED_ROLES)) return false
  const [assigned, rows] = await Promise.all([
    prisma.document.findFirst({ where: { projectId, deletedAt: null, assigneeId: actor.id }, select: { id: true } }),
    prisma.documentRaci.findMany({ where: { userId: actor.id, removedAt: null, document: { projectId, deletedAt: null } }, select: { letter: true } }),
  ])
  if (assigned) return false
  return rows.length > 0 && rows.every(r => r.letter === 'I')
}

export const INFORMED_READ_ONLY = {
  error: 'informed_read_only',
  message: 'Informed (I) people can read this document and sign it if named, but cannot change it.',
} as const

// Who may post a reviewer verdict (approve / return a section): Reviewer (C),
// QC (Q) or Approver (A) — action table rows 12 and 14. The Author comments
// but never approves or returns their own document.
const VERDICT_LETTERS = ['C', 'Q', 'A']

export async function actorCanGiveVerdict(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, COMMENT_LOCKED_ROLES)) return false
  const row = await prisma.documentRaci.findFirst({
    where: { documentId, userId: actor.id, letter: { in: VERDICT_LETTERS }, removedAt: null },
    select: { id: true },
  })
  return row !== null
}

// Who may waive an ICH E3 section or remove a waiver (action table row 21): the
// document's Author (R) or QC (Q). The Reviewer (C), Approver (A) and everyone
// else only view the checklist (row 20). The assignee is the first Author.
const ICH_WAIVE_LETTERS = ['R', 'Q']

export async function actorCanWaiveIchSection(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, COMMENT_LOCKED_ROLES)) return false
  const [doc, row] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
    prisma.documentRaci.findFirst({
      where: { documentId, userId: actor.id, letter: { in: ICH_WAIVE_LETTERS }, removedAt: null },
      select: { id: true },
    }),
  ])
  return row !== null || (!!doc && doc.assigneeId === actor.id)
}

// Does the actor hold one of these letters on the document (an active row, whole-document or
// section)? The assignee counts as an Author (R) before any R row exists. Admins, PMs, auditors and
// guests never do: they hold no part on a document's workflow (action table, N/A columns).
export async function actorHoldsLetter(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
  letters: readonly string[],
): Promise<boolean> {
  if (onlyRolesIn(actor, COMMENT_LOCKED_ROLES)) return false
  const [doc, row] = await Promise.all([
    letters.includes('R') ? prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }) : Promise.resolve(null),
    prisma.documentRaci.findFirst({
      where: { documentId, userId: actor.id, letter: { in: [...letters] }, removedAt: null },
      select: { id: true },
    }),
  ])
  return row !== null || (!!doc && doc.assigneeId === actor.id)
}

// Who may complete, waive, reopen, add or remove a checklist item (action table row 21; CW-012): the
// document's Author (R) and QC (Q). Whether a Tenant Admin keeps this is Decision 3, still open, so the
// admin and assignee paths of actorCanEditDocumentRaci stay as they were.
export async function actorCanEditChecklist(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (await actorCanEditDocumentRaci(prisma, actor, documentId)) return true
  return actorHoldsLetter(prisma, actor, documentId, ['Q'])
}

export const ICH_WAIVE_FORBIDDEN = {
  error: 'ich_waive_forbidden',
  message: 'Only the Author (R) or QC (Q) on this document can waive an ICH E3 section or remove a waiver.',
} as const

export const VERDICT_FORBIDDEN = {
  error: 'verdict_forbidden',
  message: 'Only the Reviewer (C), QC (Q) or Approver (A) on this document can approve or return a section.',
} as const

export const COMMENT_ADD_FORBIDDEN = {
  error: 'comment_forbidden',
  message: 'Only the Author (R), Reviewer (C), QC (Q) or Approver (A) on this document can add comments.',
} as const

export const DOCUMENT_EDIT_FORBIDDEN = {
  error: 'document_edit_forbidden',
  message: 'Only an author (R) on this document can edit it, and only until they submit their part for review.',
} as const

// Source documents belong to the project, not to one document, so "author" there
// means an author on any of the project's documents: an active R row, or a
// document's assignee (the same rule as actorCanEditDocumentContent, scoped to
// the project). Admins, PMs and auditors never; C, Q, A and I letters are
// view-only. Used to remove a project's source files.
export async function actorIsProjectAuthor(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  projectId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, [...RACI_LOCKED_ROLES, 'guest'])) return false
  const [rRow, assigned] = await Promise.all([
    prisma.documentRaci.findFirst({
      where: { userId: actor.id, letter: 'R', removedAt: null, document: { projectId, deletedAt: null } },
      select: { id: true },
    }),
    prisma.document.findFirst({ where: { projectId, deletedAt: null, assigneeId: actor.id }, select: { id: true } }),
  ])
  return !!(rRow || assigned)
}

export const SOURCE_EDIT_FORBIDDEN = {
  error: 'source_edit_forbidden',
  message: "Only an author (R) on this project's documents can change its source documents.",
} as const

// Who may see a project's source documents (list, open, download, and the references
// to them): R, C, Q or A on any of its documents (or a document's assignee), its PMs and
// auditors. Admins, Informed and guests never, whatever letters they hold.
const SOURCE_HIDDEN_ROLES: ReadonlySet<string> = new Set(['tenant-admin', 'admin', 'super-admin', 'guest'])
const SOURCE_VIEW_LETTERS = ['R', 'C', 'Q', 'A']

const pmOnProject = async (prisma: PrismaClient, actor: AuthenticatedUser, projectId: string) => {
  if (!hasAnyRole(actor, 'pm')) return false
  const visible = await visibleProjectIdsForUser(prisma, actor)
  return visible === 'all' || visible.has(projectId)
}

export async function actorCanViewSources(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  projectId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, SOURCE_HIDDEN_ROLES)) return false
  if (hasAnyRole(actor, 'auditor', 'read-only', 'qc')) return true
  if (await pmOnProject(prisma, actor, projectId)) return true
  const [row, assigned] = await Promise.all([
    prisma.documentRaci.findFirst({
      where: { userId: actor.id, letter: { in: SOURCE_VIEW_LETTERS }, removedAt: null, document: { projectId, deletedAt: null } },
      select: { id: true },
    }),
    prisma.document.findFirst({ where: { projectId, deletedAt: null, assigneeId: actor.id }, select: { id: true } }),
  ])
  return !!(row || assigned)
}

export const SOURCE_VIEW_FORBIDDEN = {
  error: 'source_view_forbidden',
  message: "You don't have access to this project's source documents.",
} as const

// Who may add a file to the library: authors, and for now the project's PMs too, who
// need it when creating a document (the source picker and the AI first draft).
export async function actorCanUploadSources(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  projectId: string,
): Promise<boolean> {
  return (await pmOnProject(prisma, actor, projectId)) || actorIsProjectAuthor(prisma, actor, projectId)
}

// Saving or discarding an existing upload is for authors. A PM only gets to finish
// or cancel their own upload; a file already saved to the library is out of their reach.
export async function actorCanChangeSource(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  upload: { projectId: string; status: string; uploadedBy: string },
): Promise<boolean> {
  if (await actorIsProjectAuthor(prisma, actor, upload.projectId)) return true
  return upload.status === 'pending_classification' && upload.uploadedBy === actor.id
    && pmOnProject(prisma, actor, upload.projectId)
}

// Deleting a source saved to the library is for the project's PMs only — not authors or anyone else.
// An upload not saved yet is only being cancelled: that stays with whoever may change it (above).
export async function actorCanDeleteSource(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  upload: { projectId: string; status: string; uploadedBy: string },
): Promise<boolean> {
  if (upload.status === 'pending_classification') return actorCanChangeSource(prisma, actor, upload)
  return pmOnProject(prisma, actor, upload.projectId)
}

/** Whether the user may delete this project's saved sources (its PMs only), for the screens. */
export async function actorCanDeleteSources(prisma: PrismaClient, actor: AuthenticatedUser, projectId: string): Promise<boolean> {
  return pmOnProject(prisma, actor, projectId)
}

// AI Chat (and the inline section AI prompt) is for a document's authors only: the
// routes also require actorCanEditDocumentContent. A PM is refused outright, even
// holding R. The web disables the entry points; the API refuses so it can't be bypassed.
export const actorCanUseAiChat = (actor: { role: string; roles?: readonly string[] }): boolean => !onlyRolesIn(actor, ['pm'])

export const AI_CHAT_FORBIDDEN = {
  error: 'ai_chat_not_allowed',
  message: "AI Chat is only available to this document's authors.",
} as const

// Admins can never hold R or be a document's assignee. A PM can, so that they sign the document as
// its author, though they still can't edit it or manage its RACI (see above).
export const NEVER_AUTHOR_ROLES: ReadonlySet<string> = new Set(['tenant-admin', 'admin', 'super-admin'])

// Nor can an auditor (read-only everywhere) or a guest be a document's assignee (CW-081).
export const NEVER_ASSIGNEE_ROLES: ReadonlySet<string> = new Set([...NEVER_AUTHOR_ROLES, 'auditor', 'read-only', 'qc', 'guest'])

/** A project manager runs the project: they go in a document's RACI only if they also hold Contributor. */
export function isPmWithoutContributor(user: { role: string; additionalRoles?: readonly string[] | null }): boolean {
  const roles = [user.role, ...(user.additionalRoles ?? [])].map(canonicalRole)
  return roles.includes('pm') && !roles.includes('contributor')
}

// An unknown id passes here and fails on the Document's foreign key as it always has.
export async function userCanBeAssignee(prisma: PrismaClient, userId: string): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, additionalRoles: true } })
  return !user || !onlyRolesIn({ role: user.role, roles: [user.role, ...(user.additionalRoles ?? [])] }, NEVER_ASSIGNEE_ROLES)
}

export const ASSIGNEE_NOT_ELIGIBLE = {
  error: 'assignee_not_eligible',
  message: 'An admin, auditor or guest cannot be assigned as the author of a document.',
} as const

// Viewing a document's versions and comparing them (read-only; restoring stays with the Author): an auditor, QC, a PM
// who can see the project, or the document's R (or assignee), C, Q or A (2026-12-23: reviewers and approvers read
// the Version Diff too). Not Informed, and not admins.
export function actorCanViewVersions(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string): Promise<boolean> {
  return auditorPmOrLetters(prisma, actor, documentId, ['R', 'C', 'Q', 'A'])
}

// Viewing a document's checklist: the same, plus its reviewers and approvers. Not Informed or a guest.
export function actorCanViewChecklist(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string): Promise<boolean> {
  return auditorPmOrLetters(prisma, actor, documentId, ['R', 'C', 'Q', 'A'])
}

async function auditorPmOrLetters(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string, letters: string[]): Promise<boolean> {
  if (hasAnyRole(actor, 'auditor', 'read-only', 'qc')) return true
  if (onlyRolesIn(actor, [...NEVER_AUTHOR_ROLES, 'guest'])) return false
  const [doc, rows] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true, projectId: true } }),
    prisma.documentRaci.findMany({
      where: { documentId, userId: actor.id, letter: { in: letters }, removedAt: null },
      select: { documentId: true },
    }),
  ])
  if (!doc) return false
  if (hasAnyRole(actor, 'pm')) {
    const visible = await visibleProjectIdsForUser(prisma, actor)
    if (visible === 'all' || visible.has(doc.projectId)) return true
  }
  return rows.length > 0 || doc.assigneeId === actor.id
}

export const CHECKLIST_VIEW_FORBIDDEN = {
  error: 'checklist_view_forbidden',
  message: "You don't have access to this document's checklist.",
} as const

// Comments that still need an answer: open ones, except an approval verdict (a sign-off, not an issue).
// The document can't go to review or to approval while there are any (SME decisions, 2026-11-24 and 25).
export function countUnresolvedComments(prisma: PrismaClient, documentId: string): Promise<number> {
  return prisma.comment.count({
    where: { documentId, status: 'open', OR: [{ verdict: null }, { verdict: { not: 'approve' } }] },
  })
}

export const commentsUnresolved = (count: number, before = 'the document goes to approval') => ({
  error: 'comments_unresolved',
  message: `${count} comment${count === 1 ? ' is' : 's are'} unresolved. Resolve every comment before ${before}.`,
  unresolvedCount: count,
})

export const VERSION_VIEW_FORBIDDEN = {
  error: 'version_view_forbidden',
  message: "You don't have access to this document's version history.",
} as const

// Reading comment text, including CRM resolution notes, AI drafts and minutes. Tenant admins can't.
// The permission matrix also leaves out auditors, but that is awaiting the product owner's confirmation.
export function actorCanViewComments(actor: AuthenticatedUser): boolean {
  return !onlyRolesIn(actor, NEVER_AUTHOR_ROLES)
}

export const COMMENT_VIEW_FORBIDDEN = {
  error: 'comment_view_forbidden',
  message: "You don't have access to this document's comments.",
} as const

// Submitting for review is for authors only: each R submits their own part
// (POST /documents/:id/submit-for-review marks their active R rows submitted),
// and the document goes to review once every R has. On a document with no R
// rows yet, its assignee submits it alone. Everyone else is refused.
export const SUBMIT_FORBIDDEN = {
  error: 'submit_forbidden',
  message: 'Only an author (R) on this document can submit it for review.',
} as const

// An author (R) on the document: an active R row, or — on a document with no R
// rows yet — its assignee. The same people who may submit for review; a PM
// holding R counts (they hold R to sign as author). Auditors are a view-only
// role and admins can never hold R. Used for author-only actions that aren't
// content edits, such as nudging the pending cohort.
export async function actorIsDocumentAuthor(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  if (onlyRolesIn(actor, [...NEVER_AUTHOR_ROLES, 'auditor', 'qc'])) return false
  const [doc, rows] = await Promise.all([
    prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } }),
    prisma.documentRaci.findMany({ where: { documentId, letter: 'R', removedAt: null }, select: { userId: true } }),
  ])
  if (!doc) return false
  if (rows.some(r => r.userId === actor.id)) return true
  return rows.length === 0 && doc.assigneeId === actor.id
}

// The document's lead (first) author: its assignee. If the assignee was cleared, the author
// assigned earliest who is still active. Only they may revert a Section History row; the other
// authors see the history but not Revert.
export async function actorIsLeadAuthor(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentId: string,
): Promise<boolean> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { assigneeId: true } })
  if (!doc) return false
  if (doc.assigneeId) return doc.assigneeId === actor.id
  const first = await prisma.documentRaci.findFirst({
    where:   { documentId, letter: 'R', removedAt: null },
    orderBy: { assignedAt: 'asc' },
    select:  { userId: true },
  })
  return first?.userId === actor.id
}

export const REVERT_FORBIDDEN = {
  error: 'revert_forbidden',
  message: 'Only the lead author of this document can revert a section to an earlier point.',
} as const

export const NUDGE_FORBIDDEN = {
  error: 'nudge_forbidden',
  message: 'Only an author (R) on this document can nudge the people it is waiting on.',
} as const

// Back to authoring (a C, Q or A returning it, a reviewer / CRM bounce, a signer
// refusal) starts a new round on the new version: every author submits their part
// again, and every reviewer, QC and approver reviews / approves the revised document
// again. Clears each active row's completion (submittedAt / reviewedAt / approvedAt
// and the completion signature) and any rejection, so no one is stuck as "rejected"
// and no earlier verdict carries over. rejectionNote is kept as the reason last given.
// Accepts the client or a transaction.
export async function resetRaciRound(
  db: { documentRaci: Pick<PrismaClient['documentRaci'], 'updateMany'> },
  documentId: string,
): Promise<void> {
  await db.documentRaci.updateMany({
    where: { documentId, removedAt: null },
    data: { submittedAt: null, reviewedAt: null, approvedAt: null, documentApprovedAt: null, signatureId: null, rejectedAt: null },
  })
}

// Recording a resolution for a comment in a CRM meeting: the document's Author (R, or the assignee),
// Reviewer (C) or Approver (A). QC and Informed can't, and a PM, admin, auditor or guest can't even
// when holding a letter. Of the given documents, returns the ones this actor may resolve comments on.
// `letters` narrows who counts (the assignee is the first Author, so they always count).
export async function documentsActorCanResolve(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentIds: string[],
  letters: readonly string[] = ['R', 'C', 'A'],
): Promise<Set<string>> {
  if (onlyRolesIn(actor, COMMENT_LOCKED_ROLES) || documentIds.length === 0) return new Set()
  const [rows, assigned] = await Promise.all([
    prisma.documentRaci.findMany({
      where: { documentId: { in: documentIds }, userId: actor.id, letter: { in: [...letters] }, removedAt: null },
      select: { documentId: true },
    }),
    prisma.document.findMany({ where: { id: { in: documentIds }, assigneeId: actor.id }, select: { id: true } }),
  ])
  return new Set([...rows.map(r => r.documentId), ...assigned.map(d => d.id)])
}

export async function actorCanResolveComments(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string): Promise<boolean> {
  return (await documentsActorCanResolve(prisma, actor, [documentId])).has(documentId)
}

// Resolving a comment outside a CRM meeting (the Comments panel and dashboard): the document's Author only
// (R, or the assignee). A Reviewer or Approver raises comments, and the Author answers them.
export async function documentsActorCanResolveAsAuthor(
  prisma: PrismaClient,
  actor: AuthenticatedUser,
  documentIds: string[],
): Promise<Set<string>> {
  return documentsActorCanResolve(prisma, actor, documentIds, ['R'])
}

export async function actorCanResolveCommentsAsAuthor(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string): Promise<boolean> {
  return (await documentsActorCanResolveAsAuthor(prisma, actor, [documentId])).has(documentId)
}

export const COMMENT_RESOLVE_AUTHOR_ONLY = {
  error: 'comment_resolve_forbidden',
  message: "Only this document's author can resolve its comments.",
} as const

export const COMMENT_RESOLVE_FORBIDDEN = {
  error: 'comment_resolve_forbidden',
  message: "Only this document's author, reviewer or approver can resolve its comments.",
} as const

// Scheduling a CRM meeting, or adding people to one (action table row 18; CW-014): a PM who can see the
// project, or the document's Author (R), Reviewer (C) or Approver (A) — the assignee is the first Author.
// Never an admin, an auditor, QC (Q) or Informed (I): Informed attend as participants only.
const CRM_SCHEDULE_LETTERS = ['R', 'C', 'A']

export async function actorCanScheduleCrm(prisma: PrismaClient, actor: AuthenticatedUser, documentId: string): Promise<boolean> {
  if (onlyRolesIn(actor, [...NEVER_AUTHOR_ROLES, 'auditor', 'read-only', 'qc', 'guest'])) return false
  if (await actorHoldsLetter(prisma, actor, documentId, CRM_SCHEDULE_LETTERS)) return true
  if (!hasAnyRole(actor, 'pm')) return false
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { projectId: true } })
  if (!doc) return false
  const visible = await visibleProjectIdsForUser(prisma, actor)
  return visible === 'all' || visible.has(doc.projectId)
}

export const CRM_SCHEDULE_FORBIDDEN = {
  error: 'crm_schedule_forbidden',
  message: "Only a project manager or the document's Author (R), Reviewer (C) or Approver (A) can schedule this meeting. Admins, QC and Informed cannot.",
} as const
