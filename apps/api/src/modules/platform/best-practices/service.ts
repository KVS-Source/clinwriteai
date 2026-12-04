// Unified BestPractice service (migration 126, 2026-12-04). One service
// for every module's BP-digest catalogue via the shared `best_practices`
// table. Replaces the five per-module services as the canonical path
// once consumers rewire; the legacy services stay in place one release.
//
// Lifecycle matches AiPromptService:
//   - draft    : mutable; one per (moduleKey, docType) at a time.
//     Written by the per-module distiller worker on PDF upload OR
//     authored by hand via PATCH.
//   - approved : immutable snapshot; exactly one per (moduleKey, docType).
//     Approve atomically retires the previous approved row.
//   - retired  : audit snapshot.

import type { PrismaClient, Prisma } from '@prisma/client'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'
export type BestPracticeStatus = 'draft' | 'approved' | 'retired'

export interface BestPracticeDigestInput {
  principles:     Array<{ scope: string; severity: 'must' | 'should' | 'nice'; text: string }>
  sourcePdfId?:   string
  distilledAt?:   string
  distilledModel?: string
}

export interface BestPracticeUpdateDraftInput {
  digest?: BestPracticeDigestInput
}

export type BestPracticeErrorCode =
  | 'not_found'
  | 'not_a_draft'
  | 'already_retired'

export class BestPracticeServiceError extends Error {
  constructor(public readonly code: BestPracticeErrorCode, message: string) {
    super(message)
    this.name = 'BestPracticeServiceError'
  }
}

function normaliseDocType(docType: string): string {
  return docType.replace(/-/g, '_')
}

export class BestPracticeService {
  constructor(private readonly prisma: PrismaClient) {}

  async getApproved(moduleKey: ModuleKey, docType: string) {
    return this.prisma.bestPractice.findFirst({
      where:   { moduleKey, docType: normaliseDocType(docType), status: 'approved' },
      orderBy: { version: 'desc' },
    })
  }

  async listVersions(moduleKey: ModuleKey, docType: string) {
    return this.prisma.bestPractice.findMany({
      where:   { moduleKey, docType: normaliseDocType(docType) },
      orderBy: { version: 'desc' },
    })
  }

  async listAllApproved(moduleKey?: ModuleKey) {
    return this.prisma.bestPractice.findMany({
      where:   { status: 'approved', ...(moduleKey ? { moduleKey } : {}) },
      orderBy: [{ moduleKey: 'asc' }, { docType: 'asc' }],
    })
  }

  async findById(id: string) {
    return this.prisma.bestPractice.findUnique({ where: { id } })
  }

  async updateDraft(id: string, input: BestPracticeUpdateDraftInput, actorId: string) {
    const row = await this.prisma.bestPractice.findUnique({ where: { id } })
    if (!row) throw new BestPracticeServiceError('not_found', `BestPractice ${id} not found.`)
    if (row.status !== 'draft') {
      throw new BestPracticeServiceError('not_a_draft', `Row is '${row.status}' and immutable. A new draft lands when the distiller runs or an admin creates one.`)
    }
    return this.prisma.bestPractice.update({
      where: { id },
      data: {
        ...(input.digest !== undefined && { digest: input.digest as unknown as Prisma.InputJsonValue }),
        updatedBy: actorId,
      },
    })
  }

  /** Approve a draft. Atomic: flips the previous 'approved' row of the
   *  same (moduleKey, docType) to 'retired' with supersededBy = new id,
   *  then flips this row to 'approved'. */
  async approve(id: string, actorId: string) {
    const row = await this.prisma.bestPractice.findUnique({ where: { id } })
    if (!row) throw new BestPracticeServiceError('not_found', `BestPractice ${id} not found.`)
    if (row.status !== 'draft') {
      throw new BestPracticeServiceError('not_a_draft', `Only drafts can be approved (this row is '${row.status}').`)
    }
    return this.prisma.$transaction(async (tx) => {
      const now = new Date()
      const previous = await tx.bestPractice.findFirst({
        where: { moduleKey: row.moduleKey, docType: row.docType, status: 'approved' },
      })
      if (previous) {
        await tx.bestPractice.update({
          where: { id: previous.id },
          data: {
            status:       'retired',
            retiredAt:    now,
            retireReason: 'superseded',
            supersededBy: row.id,
            updatedBy:    actorId,
          },
        })
      }
      return tx.bestPractice.update({
        where: { id: row.id },
        data: {
          status:        'approved',
          approvedBy:    actorId,
          approvedAt:    now,
          effectiveDate: now,
          updatedBy:     actorId,
        },
      })
    })
  }

  async retire(id: string, reason: string, actorId: string) {
    const row = await this.prisma.bestPractice.findUnique({ where: { id } })
    if (!row) throw new BestPracticeServiceError('not_found', `BestPractice ${id} not found.`)
    if (row.status === 'retired') {
      throw new BestPracticeServiceError('already_retired', 'Row is already retired.')
    }
    return this.prisma.bestPractice.update({
      where: { id },
      data: {
        status:       'retired',
        retiredAt:    new Date(),
        retireReason: reason,
        updatedBy:    actorId,
      },
    })
  }
}
