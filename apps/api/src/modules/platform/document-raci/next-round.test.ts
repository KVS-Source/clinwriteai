// Added after their own step had passed: a Reviewer (C) once the document awaits signature takes part from the next
// round and is read-only now. Approvers and QC are never late.

import { describe, expect, it } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { actorTakesPartNextRound } from './access.js'

type Row = { letter: string; submittedAt?: Date | null; reviewedAt?: Date | null; rejectedAt?: Date | null }
const NOW = new Date()

function prismaWith(status: string, rows: Row[]): PrismaClient {
  return {
    document:     { findUnique: async () => ({ status }) },
    documentRaci: { findMany: async () => rows.map(r => ({ submittedAt: null, reviewedAt: null, rejectedAt: null, ...r })) },
  } as unknown as PrismaClient
}

describe('actorTakesPartNextRound', () => {
  it('is true for a Reviewer who has not reviewed once the document awaits signature', async () => {
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'C' }]), 'u', 'd')).toBe(true)
  })
  it('is false while the document is still in review', async () => {
    expect(await actorTakesPartNextRound(prismaWith('in_review', [{ letter: 'C' }]), 'u', 'd')).toBe(false)
  })
  it('is false for a Reviewer who finished their review', async () => {
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'C', reviewedAt: NOW }]), 'u', 'd')).toBe(false)
  })
  it('is false for an Approver, or anyone who also holds Approver or QC', async () => {
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'A' }]), 'u', 'd')).toBe(false)
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'C' }, { letter: 'A' }]), 'u', 'd')).toBe(false)
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'C' }, { letter: 'Q' }]), 'u', 'd')).toBe(false)
  })
  it('is true for an Author added after submit, false for one who submitted', async () => {
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'R' }]), 'u', 'd')).toBe(true)
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', [{ letter: 'R', submittedAt: NOW }]), 'u', 'd')).toBe(false)
  })
  it('is false for someone with no part on the document', async () => {
    expect(await actorTakesPartNextRound(prismaWith('pending_signature', []), 'u', 'd')).toBe(false)
  })
})
