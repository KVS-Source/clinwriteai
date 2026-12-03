// The stage a checklist item belongs to: the same five stages for every document, as in the document's own stage
// progress: Authoring → Review → Approval → Pending signature → Final document.
//
// Older templates and the checklists of existing documents still hold the old six names (study start-up, during
// study, reporting, cross-functional review, CRM, final output). They are not rewritten: they are read as the new
// stage they map to, so every item shows under one of the five, and anything saved from now on uses the new names.
// CRM is optional and part of Review. (The server does the same: apps/api/.../checklist/stage.ts.)

export const CHECKLIST_STAGE_ORDER = ['authoring', 'review', 'approval', 'pending_signature', 'final_document'] as const
export type ChecklistStageKey = (typeof CHECKLIST_STAGE_ORDER)[number]

/** The labels are the lifecycle stage names, so the checklist and the document use the same words. */
export const CHECKLIST_STAGE_LABEL_KEYS: Record<ChecklistStageKey, string> = {
  authoring:         'component.document_labels.lifecycle_authoring',
  review:            'component.document_labels.lifecycle_review',
  approval:          'component.document_labels.lifecycle_approval',
  pending_signature: 'component.document_labels.lifecycle_pending_signature',
  final_document:    'component.document_labels.lifecycle_final_document',
}

const LEGACY_ORDER = ['study_start_up', 'during_study', 'reporting', 'cross_functional_review', 'crm', 'final_output'] as const

const FROM_LEGACY: Record<string, ChecklistStageKey> = {
  study_start_up:          'authoring',
  during_study:            'authoring',
  reporting:               'authoring',
  cross_functional_review: 'review',
  crm:                     'review',
  final_output:            'final_document',
}

/** The stage an item shows under; null when it has none (or an unknown one), which the panel lists as "unscoped". */
export function normalizeChecklistStage(raw: string | null | undefined): ChecklistStageKey | null {
  if (!raw) return null
  const mapped = FROM_LEGACY[raw] ?? raw
  return (CHECKLIST_STAGE_ORDER as readonly string[]).includes(mapped) ? (mapped as ChecklistStageKey) : null
}

/**
 * Where an item sits inside its group. Items of one new stage can have been stored under several old ones, and keep
 * the order those had (start-up before during study before reporting…); new names follow in their own order.
 */
export function checklistStageRank(raw: string | null | undefined): number {
  if (!raw) return 99
  const legacy = (LEGACY_ORDER as readonly string[]).indexOf(raw)
  if (legacy >= 0) return legacy
  const current = (CHECKLIST_STAGE_ORDER as readonly string[]).indexOf(raw)
  return current >= 0 ? 10 + current : 99
}
