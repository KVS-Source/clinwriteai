// A CRM meeting held while the document is in review locks it for authoring (SME decision, 2026-12-01): the
// Reviewers have signed the content, so changes go back through a return to authoring. A meeting held during
// authoring leaves it editable.

import { describe, expect, it } from 'vitest'
import { crmReviewLockReason } from './document-status.js'

const prismaWith = (heldInAuthoring: boolean) => ({
  crmMeeting: { findFirst: async () => (heldInAuthoring ? { id: 'm-1' } : null) },
})

describe('crmReviewLockReason', () => {
  it('locks a document whose CRM meeting is held in review', async () => {
    const lock = await crmReviewLockReason(prismaWith(false), 'DOC-1', 'crm_in_progress')
    expect(lock).toMatchObject({ error: 'document_locked', status: 'crm_in_progress' })
  })

  it('leaves a CRM meeting held during authoring editable', async () => {
    expect(await crmReviewLockReason(prismaWith(true), 'DOC-1', 'crm_in_progress')).toBeNull()
  })

  it('does nothing outside a CRM meeting', async () => {
    for (const status of ['in_authoring', 'in_review', 'pending_signature']) {
      expect(await crmReviewLockReason(prismaWith(false), 'DOC-1', status)).toBeNull()
    }
  })
})
