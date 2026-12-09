// ExampleDistillation CRUD + lifecycle service.
//
// Table is keyed by content hash so the same source file uploaded to any
// number of projects distills once. A partial unique index enforces "at most
// one active distillation per hash" (statuses 'distilling' / 'awaiting_review'
// / 'approved'); historical 'superseded' / 'rejected' rows may freely share
// the hash.
//
// All functions here take a PrismaClient (or an interactive transaction) as
// their first argument so they compose inside `prisma.$transaction(tx => …)`.
// No AI, no blob, no app decorators — pure DB operations against the
// ExampleDistillation model.

import { Prisma, type PrismaClient } from '@prisma/client'
import type { LayerAResults, DistilledRecord } from './validators.js'

export type DistillationStatus =
  | 'distilling'        // worker picked it up; result not yet written
  | 'awaiting_review'   // Layers A+B+C flagged something; needs Author spot-check
  | 'approved'          // auto-pass OR Author-cleared; drafter may consume
  | 'rejected'          // Author rejected or hard Layer-A failure; cannot be revived without re-upload
  | 'superseded'        // a newer row replaced this one (re-upload with different content hash)

/** "Live" set — the API uses this when asking "is there already a
 *  distillation we can reuse for this hash?". A row in any of these states
 *  will be returned by findActiveByHash; the drafter only consumes approved. */
export const LIVE_STATUSES: readonly DistillationStatus[] = ['distilling', 'awaiting_review', 'approved'] as const

export type DbClient = PrismaClient | Prisma.TransactionClient

// -----------------------------------------------------------------------
// Reads
// -----------------------------------------------------------------------

/** Find the one active distillation for a given content hash (or null).
 *  Active = status in LIVE_STATUSES; the partial unique index guarantees
 *  at most one. */
export async function findActiveByHash(prisma: DbClient, sourceContentHash: string) {
  return prisma.sourceDistillation.findFirst({
    where: {
      sourceContentHash,
      status: { in: [...LIVE_STATUSES] },
    },
  })
}

/** Find the approved distillation for a given hash (or null). Drafter
 *  path — only approved distillations may feed into a draft. */
export async function findApprovedByHash(prisma: DbClient, sourceContentHash: string) {
  return prisma.sourceDistillation.findFirst({
    where: { sourceContentHash, status: 'approved' },
  })
}

// -----------------------------------------------------------------------
// Writes — lifecycle
// -----------------------------------------------------------------------

export interface CreateDistillingArgs {
  sourceContentHash: string
  /** 'evidence' | 'example'. Defaults to 'example' when omitted so the
   *  legacy distill-example call sites keep working without change.
   *  Required to be passed explicitly from distill-source.ts (Commit 2b). */
  kind?:             'evidence' | 'example'
  originalFileName:  string
  originalPageCount?: number | null
  createdBy:         string
  classifierDecision?: Prisma.InputJsonValue | null
}

/** Open a new distillation row in state 'distilling'. Caller is the worker
 *  picking the job up. Throws if an active distillation already exists for
 *  this (hash, kind) — caller should have resolved that via findActiveByHash first. */
export async function createDistillingRecord(prisma: DbClient, args: CreateDistillingArgs) {
  return prisma.sourceDistillation.create({
    data: {
      sourceContentHash:  args.sourceContentHash,
      kind:               args.kind ?? 'example',
      originalFileName:   args.originalFileName,
      originalPageCount:  args.originalPageCount ?? null,
      status:             'distilling',
      createdBy:          args.createdBy,
      ...(args.classifierDecision !== undefined
        ? { classifierDecision: args.classifierDecision ?? Prisma.JsonNull }
        : {}),
    },
  })
}

export interface CompleteDistillationArgs {
  id:                  string
  distilledJson:       DistilledRecord
  layerA:              LayerAResults
  layerB?:             Prisma.InputJsonValue | null
  layerC?:             Prisma.InputJsonValue | null
  distilledWith:       string                              // '<model>:<promptHash>'
  // Explicit — lets the worker decide "auto-approve" vs "hold for Author".
  nextStatus:          'approved' | 'awaiting_review'
}

/** Finalise a distillation that is currently 'distilling'. The caller has
 *  run Layer A (and typically Layer B) and decided the target status based
 *  on their reports. Writes distilledJson + all layer reports in one UPDATE. */
export async function completeDistillation(prisma: DbClient, args: CompleteDistillationArgs) {
  return prisma.sourceDistillation.update({
    where: { id: args.id },
    data: {
      status:        args.nextStatus,
      distilledJson: args.distilledJson as unknown as Prisma.InputJsonValue,
      layerAResults: args.layerA as unknown as Prisma.InputJsonValue,
      ...(args.layerB !== undefined ? { layerBResults: args.layerB ?? Prisma.JsonNull } : {}),
      ...(args.layerC !== undefined ? { layerCResults: args.layerC ?? Prisma.JsonNull } : {}),
      distilledWith: args.distilledWith,
    },
  })
}

/** Hard failure path — the row stays in the DB (for audit) but is terminal.
 *  Only a re-upload of the source file (new hash → new row) brings things back. */
export async function markRejected(
  prisma: DbClient,
  args: { id: string; reason: string; reviewedById?: string | null },
) {
  return prisma.sourceDistillation.update({
    where: { id: args.id },
    data: {
      status:          'rejected',
      rejectionReason: args.reason,
      reviewedById:    args.reviewedById ?? null,
      reviewedAt:      new Date(),
    },
  })
}

/** Author clears a previously-held distillation ('awaiting_review' → 'approved'). */
export async function markApproved(
  prisma: DbClient,
  args: { id: string; reviewedById: string; reviewerNote?: string | null },
) {
  return prisma.sourceDistillation.update({
    where: { id: args.id },
    data: {
      status:       'approved',
      reviewedById: args.reviewedById,
      reviewerNote: args.reviewerNote ?? null,
      reviewedAt:   new Date(),
    },
  })
}

/** Mark any currently-active distillations for a content hash as superseded.
 *  Called when the source is re-uploaded with different content (different
 *  hash) and a new distillation begins — the old row's uploads still point
 *  at the old hash, but new uploads use the new hash. Keeps history for audit.
 *  Returns the number of rows touched. */
export async function supersedeActive(prisma: DbClient, args: { sourceContentHash: string; supersededById: string }) {
  const res = await prisma.sourceDistillation.updateMany({
    where: {
      sourceContentHash: args.sourceContentHash,
      status: { in: [...LIVE_STATUSES] },
      id: { not: args.supersededById },
    },
    data: {
      status:         'superseded',
      supersededById: args.supersededById,
      supersededAt:   new Date(),
    },
  })
  return res.count
}
