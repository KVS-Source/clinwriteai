import { describe, expect, it } from 'vitest'
import { diffChecklistTemplate, type InstanceItemLike, type TemplateItemLike } from './template-update.js'
import { ACCEPTED_CHECKLIST_STAGES, CHECKLIST_STAGES, LEGACY_CHECKLIST_STAGES, normalizeChecklistStage } from './stage.js'

describe('checklist stages', () => {
  it('reads each old stage as the new one it maps to, CRM as part of Review', () => {
    expect(normalizeChecklistStage('study_start_up')).toBe('authoring')
    expect(normalizeChecklistStage('during_study')).toBe('authoring')
    expect(normalizeChecklistStage('reporting')).toBe('authoring')
    expect(normalizeChecklistStage('cross_functional_review')).toBe('review')
    expect(normalizeChecklistStage('crm')).toBe('review')
    expect(normalizeChecklistStage('final_output')).toBe('final_document')
  })

  it('leaves the new stage names as they are, and accepts both spellings', () => {
    for (const s of CHECKLIST_STAGES) expect(normalizeChecklistStage(s)).toBe(s)
    expect(ACCEPTED_CHECKLIST_STAGES).toHaveLength(CHECKLIST_STAGES.length + LEGACY_CHECKLIST_STAGES.length)
    expect(CHECKLIST_STAGES).toEqual(['authoring', 'review', 'approval', 'pending_signature', 'final_document'])
  })

  it('does not report a stage change between an old name and the new one it maps to', () => {
    const base = { text: 'ICF signed', framework: 'ICH', frameworkMandatory: true, ownerRaci: 'R', autoCompleteOn: null, sortOrder: 10 }
    const onDocument: InstanceItemLike = { ...base, id: 'i1', templateItemId: 't0', isUserAdded: false, status: 'pending', stage: 'study_start_up' }
    const sameStage: TemplateItemLike = { ...base, id: 't1', stage: 'authoring' }
    const movedStage: TemplateItemLike = { ...base, id: 't2', stage: 'review' }

    expect(diffChecklistTemplate([onDocument], [sameStage]).changed).toHaveLength(0)
    expect(diffChecklistTemplate([onDocument], [sameStage]).unchanged).toHaveLength(1)
    const moved = diffChecklistTemplate([onDocument], [movedStage]).changed
    expect(moved).toHaveLength(1)
    expect(moved[0]!.fields).toEqual(['stage'])
  })
})
