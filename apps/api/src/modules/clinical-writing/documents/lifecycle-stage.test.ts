import { describe, expect, it } from 'vitest'
import { approversSignedByDocument, lifecycleStageOf } from './lifecycle-stage.js'

describe('lifecycleStageOf', () => {
  it('maps every status onto the five stages, CRM staying in Review', () => {
    expect(lifecycleStageOf('not_started', 0)).toBe('authoring')
    expect(lifecycleStageOf('in_authoring', 0)).toBe('authoring')
    expect(lifecycleStageOf('in_review', 0)).toBe('review')
    expect(lifecycleStageOf('crm_in_progress', 0)).toBe('review')
    expect(lifecycleStageOf('signed', 2)).toBe('final-document')
  })

  it('splits awaiting signature by whether an Approver has signed', () => {
    expect(lifecycleStageOf('pending_signature', 0)).toBe('approval')
    expect(lifecycleStageOf('pending-signature', 0)).toBe('approval')
    expect(lifecycleStageOf('pending_signature', 1)).toBe('pending-signature')
  })

  it('treats an unknown status as Authoring', () => {
    expect(lifecycleStageOf(undefined, 0)).toBe('authoring')
    expect(lifecycleStageOf('something_else', 0)).toBe('authoring')
  })
})

describe('approversSignedByDocument', () => {
  it('counts signed Approver records per document, and asks nothing for no documents', async () => {
    let asked: unknown = null
    const prisma = {
      signatureRecord: {
        findMany: async (args: unknown) => {
          asked = args
          return [{ chain: { documentId: 'D1' } }, { chain: { documentId: 'D1' } }, { chain: { documentId: 'D2' } }]
        },
      },
    }
    const counts = await approversSignedByDocument(prisma as never, ['D1', 'D2', 'D3'])
    expect(counts.get('D1')).toBe(2)
    expect(counts.get('D2')).toBe(1)
    expect(counts.has('D3')).toBe(false)
    expect(asked).toMatchObject({ where: { meaning: 'approved', status: 'signed', chain: { status: { in: ['initiated', 'in_progress'] } } } })

    asked = null
    expect((await approversSignedByDocument(prisma as never, [])).size).toBe(0)
    expect(asked).toBeNull()
  })
})
