// PublisherProfile service (migration 127, 2026-12-04). CRUD +
// lifecycle for the publisher-profiles table.
//
// Design rules (locked in by the admin):
//   - No update-in-place. A new upload OR signed-package import ALWAYS
//     inserts a new row at version = (last version for this
//     (moduleKey, publisherKey)) + 1 with status='draft'.
//   - Approve is atomic: the previously-approved row of the same
//     (moduleKey, publisherKey) flips to status='retired' with
//     supersededBy = new.id, then this row flips to 'approved'.
//   - Approved + retired rows are immutable audit snapshots. The only
//     mutation allowed on them is the approve-transaction retiring
//     the previous approved row.
//
// Validation: the parsed payload (formatRules + wordCountCaps +
// citationStyle + sectionOverrides + buildPlanDelta) is passed through
// publisher-profiles/validation.ts BEFORE this service writes. The
// distiller worker (step 3) calls that validator; this service's
// createDraft() also calls it defensively so a caller that bypasses
// the distiller (signed-package import, hand-authored row) can't
// insert malformed JSON.

import type { PrismaClient, Prisma } from '@prisma/client'
import {
  validatePublisherParsedOutput,
  type PublisherCitationStyle,
  type SectionOverride,
} from './validation.js'

export type PublisherModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'
export type PublisherKind = 'journal' | 'congress' | 'health_authority' | 'society' | 'press' | 'other'
export type PublisherStatus = 'draft' | 'approved' | 'retired'

export const PUBLISHER_KINDS: readonly PublisherKind[] = [
  'journal', 'congress', 'health_authority', 'society', 'press', 'other',
] as const

export interface PublisherSource {
  /** DocumentUpload.id of the raw PDF (shared infrastructure, migration 125). */
  sourceUploadId?:      string | null
  /** Public URL the PM fetched from. */
  sourceUrl?:           string | null
  /** SHA-256 of the raw bytes — hash-share key. */
  sourceContentHash?:   string | null
  /** 'nejm.v3.2.publisher-pack.json' when imported via a signed pack. */
  importedFromPackage?: string | null
}

/** Parsed output the distiller (step 3) writes onto the row. Shape
 *  mirrors validation.ts's PublisherParseOk. */
export interface PublisherParsedPayload {
  formatRules?:      Record<string, string>
  wordCountCaps?:    Record<string, number>
  citationStyle?:    PublisherCitationStyle | null
  sectionOverrides?: Record<string, SectionOverride>
  buildPlanDelta?:   Record<string, unknown> | null
}

/** Verifier / scrubber reports the distiller produces. Stored on the
 *  row for admin review + audit replay. */
export interface PublisherParserRails {
  verifierReport?: Record<string, unknown> | null
  scrubberReport?: Record<string, unknown> | null
}

export interface PublisherCreateInput extends PublisherSource, PublisherParsedPayload, PublisherParserRails {
  moduleKey:        PublisherModuleKey
  publisherKind:    PublisherKind
  publisherKey:     string
  name:             string
}

export type PublisherServiceErrorCode =
  | 'not_found'
  | 'invalid_parsed_payload'
  | 'not_a_draft'
  | 'already_retired'
  | 'no_source'
  | 'invalid_moduleKey'
  | 'invalid_kind'

export class PublisherServiceError extends Error {
  constructor(
    public readonly code: PublisherServiceErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message)
    this.name = 'PublisherServiceError'
  }
}

function normalisePublisherKey(k: string): string {
  return k.trim().toLowerCase().replace(/[-\s]+/g, '_')
}

export class PublisherProfileService {
  constructor(private readonly prisma: PrismaClient) {}

  // ---------------------------------------------------------------- reads

  async listAllApproved(moduleKey?: PublisherModuleKey) {
    return this.prisma.publisherProfile.findMany({
      where:   { status: 'approved', ...(moduleKey ? { moduleKey } : {}) },
      orderBy: [{ moduleKey: 'asc' }, { publisherKey: 'asc' }],
    })
  }

  async getApproved(moduleKey: PublisherModuleKey, publisherKey: string) {
    return this.prisma.publisherProfile.findFirst({
      where: { moduleKey, publisherKey: normalisePublisherKey(publisherKey), status: 'approved' },
    })
  }

  async getById(id: string) {
    return this.prisma.publisherProfile.findUnique({ where: { id } })
  }

  async listVersions(moduleKey: PublisherModuleKey, publisherKey: string) {
    return this.prisma.publisherProfile.findMany({
      where:   { moduleKey, publisherKey: normalisePublisherKey(publisherKey) },
      orderBy: { version: 'desc' },
    })
  }

  /** Hash-share lookup — "has anyone on the platform already distilled a
   *  profile from a file with this content?". Returns the most recent
   *  approved row with this content hash, or null. Used by the distiller
   *  to skip re-parsing identical bytes. */
  async findApprovedByContentHash(moduleKey: PublisherModuleKey, contentHash: string) {
    return this.prisma.publisherProfile.findFirst({
      where:   { moduleKey, sourceContentHash: contentHash, status: 'approved' },
      orderBy: { version: 'desc' },
    })
  }

  // --------------------------------------------------------------- writes

  /** Insert a new draft. Auto-bumps version = (latest for (moduleKey,
   *  publisherKey)) + 1. Fails if the parsed payload is malformed.
   *
   *  No update-in-place — every new upload / import goes through here
   *  to produce a FRESH row. Older approved rows stay as audit snapshots
   *  until the admin approves the new draft, which atomically retires
   *  the previous approved row (see approve() below). */
  async createDraft(input: PublisherCreateInput, actorId: string) {
    if (!['A', 'B', 'C', 'D', 'E'].includes(input.moduleKey)) {
      throw new PublisherServiceError('invalid_moduleKey', `moduleKey must be one of A/B/C/D/E, got '${input.moduleKey}'.`)
    }
    if (!PUBLISHER_KINDS.includes(input.publisherKind)) {
      throw new PublisherServiceError('invalid_kind', `publisherKind must be one of ${PUBLISHER_KINDS.join('/')}, got '${input.publisherKind}'.`)
    }
    if (!input.sourceUploadId && !input.sourceUrl && !input.importedFromPackage) {
      throw new PublisherServiceError(
        'no_source',
        'A PublisherProfile must carry at least one source: sourceUploadId, sourceUrl, or importedFromPackage.',
      )
    }
    // Defensive re-validation of the parsed payload — distiller already
    // validated its own output; this catches signed-package imports and
    // hand-authored rows that bypass the distiller.
    const validated = validatePublisherParsedOutput({
      formatRules:      input.formatRules,
      wordCountCaps:    input.wordCountCaps,
      citationStyle:    input.citationStyle,
      sectionOverrides: input.sectionOverrides,
      buildPlanDelta:   input.buildPlanDelta,
    })
    if (!validated.ok) {
      throw new PublisherServiceError(
        'invalid_parsed_payload',
        `Parsed payload failed validation: ${validated.errors.join('; ')}`,
        { errors: validated.errors },
      )
    }

    const publisherKey = normalisePublisherKey(input.publisherKey)
    const last = await this.prisma.publisherProfile.findFirst({
      where:   { moduleKey: input.moduleKey, publisherKey },
      orderBy: { version: 'desc' },
      select:  { version: true },
    })
    const nextVersion = (last?.version ?? 0) + 1

    return this.prisma.publisherProfile.create({
      data: {
        moduleKey:           input.moduleKey,
        publisherKind:       input.publisherKind,
        publisherKey,
        name:                input.name,
        version:             nextVersion,
        status:              'draft',
        formatRules:         validated.formatRules      as unknown as Prisma.InputJsonValue,
        wordCountCaps:       validated.wordCountCaps    as unknown as Prisma.InputJsonValue,
        citationStyle:       validated.citationStyle,
        sectionOverrides:    validated.sectionOverrides as unknown as Prisma.InputJsonValue,
        ...(validated.buildPlanDelta !== null
          ? { buildPlanDelta: validated.buildPlanDelta as unknown as Prisma.InputJsonValue }
          : {}),
        sourceUploadId:      input.sourceUploadId      ?? null,
        sourceUrl:           input.sourceUrl           ?? null,
        sourceContentHash:   input.sourceContentHash   ?? null,
        importedFromPackage: input.importedFromPackage ?? null,
        ...(input.verifierReport ? { verifierReport: input.verifierReport as unknown as Prisma.InputJsonValue } : {}),
        ...(input.scrubberReport ? { scrubberReport: input.scrubberReport as unknown as Prisma.InputJsonValue } : {}),
        createdBy:           actorId,
        updatedBy:           actorId,
      },
    })
  }

  /** Promote a draft to approved. Atomic: previous approved row of the
   *  same (moduleKey, publisherKey) flips to 'retired' with
   *  supersededBy = this row id, then this row flips to 'approved'.
   *  The partial unique index on (moduleKey, publisherKey) WHERE
   *  status='approved' is defence-in-depth so even a race can't produce
   *  two live approved rows. */
  async approve(id: string, actorId: string) {
    const row = await this.prisma.publisherProfile.findUnique({ where: { id } })
    if (!row) throw new PublisherServiceError('not_found', `PublisherProfile ${id} not found.`)
    if (row.status !== 'draft') {
      throw new PublisherServiceError('not_a_draft', `Only drafts can be approved (this row is '${row.status}').`)
    }
    const { approved, previouslyApproved } = await this.prisma.$transaction(async (tx) => {
      const now = new Date()
      const previous = await tx.publisherProfile.findFirst({
        where: { moduleKey: row.moduleKey, publisherKey: row.publisherKey, status: 'approved' },
      })
      const previouslyApproved = previous
        ? await tx.publisherProfile.update({
            where: { id: previous.id },
            data: {
              status:       'retired',
              retiredAt:    now,
              retireReason: 'superseded',
              supersededBy: row.id,
              updatedBy:    actorId,
            },
          })
        : null
      const approved = await tx.publisherProfile.update({
        where: { id: row.id },
        data: {
          status:        'approved',
          approvedBy:    actorId,
          approvedAt:    now,
          effectiveDate: now,
          updatedBy:     actorId,
        },
      })
      return { approved, previouslyApproved }
    })
    return { approved, previouslyApproved }
  }

  async retire(id: string, reason: string, actorId: string) {
    const row = await this.prisma.publisherProfile.findUnique({ where: { id } })
    if (!row) throw new PublisherServiceError('not_found', `PublisherProfile ${id} not found.`)
    if (row.status === 'retired') {
      throw new PublisherServiceError('already_retired', 'Row is already retired.')
    }
    return this.prisma.publisherProfile.update({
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
