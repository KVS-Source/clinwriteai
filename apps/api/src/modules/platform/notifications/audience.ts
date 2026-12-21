// Which of a two-role user's roles a notification belongs to (role switcher — auth/active-role.ts).
//
// A user holding Project manager + Contributor works as one at a time. Their feed lists every
// notification, but one meant for the other role is opened only after switching: the Notification
// Centre shows a warning with a "Switch to …" action instead of the notification (the web decides from
// `forRole`). Worked out from the kind when the feed is read, so older notifications get it too.
//
//   Project manager — being added as a project's PM, project calendar overdue alerts, a newer
//                     checklist template affecting a project document, the automatic ICH framework sync.
//   Contributor     — document work on a RACI letter: signature requests, @mentions, a document sent
//                     back to its author, nudges, being assigned to a document, adopting a newer checklist template,
//                     a document submitted for review, a comment resolution meeting invite. A PM alone can't
//                     do that work (signatures/access.ts).
//   Anything else (invitations, AI quota…) belongs to no particular role.
//
// Only for users holding more than one role, and only a role they hold; otherwise null.

export const PM_NOTIFICATION_KINDS: ReadonlySet<string> = new Set([
  'project_manager_added',
  'calendar_entry_overdue',
  'checklist_template_update_project',   // a newer checklist template affects a project document
  'ich_frameworks_synced',               // the automatic 30-day ICH sync ran (frameworks/ich-auto-sync.ts)
])

export const CONTRIBUTOR_NOTIFICATION_KINDS: ReadonlySet<string> = new Set([
  'signature_requested',
  'comment.mention',
  'document.returned_to_authoring',
  'document_nudge',
  'document.raci_assigned',              // put on a document as Author, Reviewer, Approver, QC or Informed
  'checklist_template_update',         // the Author may adopt a newer checklist template
  'review_requested',                    // an author submitted: the Reviewer / QC / Approver opens /review
  'crm.meeting_invited',                 // invited to a document's comment resolution meeting
  'document.review_finished',            // every Reviewer is done: the lead author sends the document to QC
  'document.sent_to_qc',               // the lead author sent the document to QC: the QC opens /review
  'document.qc_released',                // every QC released it: the lead author sends it to approval
])

export function notificationRole(kind: string, heldRoles: readonly string[]): string | null {
  if (heldRoles.length < 2) return null
  const role = PM_NOTIFICATION_KINDS.has(kind) ? 'pm' : CONTRIBUTOR_NOTIFICATION_KINDS.has(kind) ? 'contributor' : null
  return role && heldRoles.includes(role) ? role : null
}
