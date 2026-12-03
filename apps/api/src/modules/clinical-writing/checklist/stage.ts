// The stage a checklist item belongs to. Documents now go through the same five stages whatever their type:
//
//   Authoring → Review → Approval → Pending signature → Final document
//
// Items used to be filed under six other stages (study start-up, during study, reporting, cross-functional review,
// CRM, final output). Those values are still stored on older templates and on the checklists of existing documents,
// so nothing is rewritten: they are read as the new stage they map to, and anything saved from now on uses the new
// names. CRM is optional and part of Review.

export const CHECKLIST_STAGES = ['authoring', 'review', 'approval', 'pending_signature', 'final_document'] as const
export type ChecklistStage = (typeof CHECKLIST_STAGES)[number]

export const LEGACY_CHECKLIST_STAGES = [
  'study_start_up', 'during_study', 'reporting', 'cross_functional_review', 'crm', 'final_output',
] as const

/** Every stage value the API accepts: the new names, and the old ones (read as the stage they map to). */
export const ACCEPTED_CHECKLIST_STAGES = [...CHECKLIST_STAGES, ...LEGACY_CHECKLIST_STAGES] as const

const FROM_LEGACY: Record<string, ChecklistStage> = {
  study_start_up:          'authoring',
  during_study:            'authoring',
  reporting:               'authoring',
  cross_functional_review: 'review',
  crm:                     'review',
  final_output:            'final_document',
}

/** The new stage for a stored or submitted one. A value that is neither (never stored) stays as it is. */
export function normalizeChecklistStage(raw: string): ChecklistStage {
  return (FROM_LEGACY[raw] ?? raw) as ChecklistStage
}
