// A Reviewer who has marked their review done, or an Approver who has approved (signed), adds no more comments in
// that round (SME decision, 2026-12-03, option a): their signature says they are finished, and a later comment would
// hold up everyone else (an open comment stops the other Reviewers marking their review done).

import { describe, expect, it } from 'vitest'
import { actorSignedOffThisRound } from '../../platform/document-raci/access.js'

type Row = { letter: string; reviewedAt?: Date | null; documentApprovedAt?: Date | null; rejectedAt?: Date | null }
const prismaWith = (rows: Row[]) => ({
  documentRaci: {
    findMany: async () => rows.map(r => ({ reviewedAt: null, documentApprovedAt: null, rejectedAt: null, ...r })),
  },
}) as never
const done = new Date('2026-12-03T10:00:00Z')
const signedOff = (rows: Row[]) => actorSignedOffThisRound(prismaWith(rows), 'u-1', 'DOC-1')

describe('who has signed off this round (comments closed)', () => {
  it('a Reviewer who marked their review done', async () => {
    expect(await signedOff([{ letter: 'C', reviewedAt: done }])).toBe(true)
  })

  it('an Approver who approved and signed', async () => {
    expect(await signedOff([{ letter: 'A', documentApprovedAt: done }])).toBe(true)
  })

  it('a Reviewer or Approver still to finish can comment', async () => {
    expect(await signedOff([{ letter: 'C' }])).toBe(false)
    expect(await signedOff([{ letter: 'A' }])).toBe(false)
  })

  it('a Reviewer who returned the document has not signed: they can still comment', async () => {
    expect(await signedOff([{ letter: 'C', reviewedAt: null, rejectedAt: done }])).toBe(false)
  })

  it('someone with another part still open keeps commenting through it', async () => {
    expect(await signedOff([{ letter: 'C', reviewedAt: done }, { letter: 'A' }])).toBe(false)      // Reviewer and Approver
    expect(await signedOff([{ letter: 'C', reviewedAt: done }, { letter: 'R' }])).toBe(false)      // Reviewer and Author
    expect(await signedOff([{ letter: 'C', reviewedAt: done }, { letter: 'A', documentApprovedAt: done }])).toBe(true)
  })

  it('Authors are never closed; nor is someone with no part', async () => {
    expect(await signedOff([{ letter: 'R' }])).toBe(false)
    expect(await signedOff([])).toBe(false)
  })

  // The QC step (2026-12-21): a QC who has released the document has given their verdict for this round.
  it('QC is closed once they have released the document, and open until then', async () => {
    expect(await signedOff([{ letter: 'Q', reviewedAt: done }])).toBe(true)
    expect(await signedOff([{ letter: 'Q' }])).toBe(false)
  })
})
