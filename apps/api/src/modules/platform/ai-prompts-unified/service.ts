// Unified AiPrompt service (migration 126, 2026-12-04). One service for
// every module's AI-prompt catalogue via the shared `ai_prompts` table.
// Replaces the five per-module services (AiPromptService,
// PublicationAiPromptService, MedContentAiPromptService,
// RegulatoryAiPromptService, IdeationAiPromptService) as the canonical
// path once consumers rewire; the legacy services stay in place one
// release so existing endpoints keep working.
//
// Lifecycle (same as the per-module services this replaces):
//   - draft    : mutable; one per (moduleKey, docType) at a time.
//   - approved : immutable snapshot; exactly one per (moduleKey, docType).
//     Approve atomically retires the previous approved row with
//     supersededBy = new id.
//   - retired  : audit snapshot; cannot be revived (need a new draft).

import type { PrismaClient, Prisma } from '@prisma/client'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'
export type AiPromptStatus = 'draft' | 'approved' | 'retired'

export type AiPromptSectionRulesMap = Record<
  string,
  Array<{ severity: 'must' | 'should' | 'nice'; text: string }>
>

export type AiPromptCrossCuttingRules = Array<{
  severity: 'must' | 'should' | 'nice'
  text:     string
}>

export interface AiPromptCreateInput {
  moduleKey:          ModuleKey
  docType:            string
  smePrompt:          string
  sectionRules?:      AiPromptSectionRulesMap
  crossCuttingRules?: AiPromptCrossCuttingRules
}

export interface AiPromptUpdateDraftInput {
  smePrompt?:         string
  sectionRules?:      AiPromptSectionRulesMap
  crossCuttingRules?: AiPromptCrossCuttingRules
}

export type AiPromptErrorCode =
  | 'not_found'
  | 'draft_exists'
  | 'not_a_draft'
  | 'already_retired'

export class AiPromptServiceError extends Error {
  constructor(public readonly code: AiPromptErrorCode, message: string) {
    super(message)
    this.name = 'AiPromptServiceError'
  }
}

function normaliseDocType(docType: string): string {
  return docType.replace(/-/g, '_')
}

export class AiPromptService {
  constructor(private readonly prisma: PrismaClient) {}

  async getApproved(moduleKey: ModuleKey, docType: string) {
    return this.prisma.aiPrompt.findFirst({
      where:   { moduleKey, docType: normaliseDocType(docType), status: 'approved' },
      orderBy: { version: 'desc' },
    })
  }

  async listVersions(moduleKey: ModuleKey, docType: string) {
    return this.prisma.aiPrompt.findMany({
      where:   { moduleKey, docType: normaliseDocType(docType) },
      orderBy: { version: 'desc' },
    })
  }

  async listAllApproved(moduleKey?: ModuleKey) {
    return this.prisma.aiPrompt.findMany({
      where:   { status: 'approved', ...(moduleKey ? { moduleKey } : {}) },
      orderBy: [{ moduleKey: 'asc' }, { docType: 'asc' }],
    })
  }

  async findById(id: string) {
    return this.prisma.aiPrompt.findUnique({ where: { id } })
  }

  async createDraft(input: AiPromptCreateInput, actorId: string) {
    const docType = normaliseDocType(input.docType)
    const existingDraft = await this.prisma.aiPrompt.findFirst({
      where: { moduleKey: input.moduleKey, docType, status: 'draft' },
    })
    if (existingDraft) {
      throw new AiPromptServiceError(
        'draft_exists',
        `A draft prompt already exists for module ${input.moduleKey} + docType '${docType}' (v${existingDraft.version}). Edit or approve it instead.`,
      )
    }
    const last = await this.prisma.aiPrompt.findFirst({
      where:   { moduleKey: input.moduleKey, docType },
      orderBy: { version: 'desc' },
      select:  { version: true },
    })
    const nextVersion = (last?.version ?? 0) + 1
    return this.prisma.aiPrompt.create({
      data: {
        moduleKey:         input.moduleKey,
        docType,
        version:           nextVersion,
        status:            'draft',
        smePrompt:         input.smePrompt,
        sectionRules:      (input.sectionRules      ?? {}) as unknown as Prisma.InputJsonValue,
        crossCuttingRules: (input.crossCuttingRules ?? []) as unknown as Prisma.InputJsonValue,
        createdBy:         actorId,
        updatedBy:         actorId,
      },
    })
  }

  async updateDraft(id: string, input: AiPromptUpdateDraftInput, actorId: string) {
    const row = await this.prisma.aiPrompt.findUnique({ where: { id } })
    if (!row) throw new AiPromptServiceError('not_found', `AiPrompt ${id} not found.`)
    if (row.status !== 'draft') {
      throw new AiPromptServiceError('not_a_draft', `Row is '${row.status}' and immutable. Start a new draft to change the prompt.`)
    }
    return this.prisma.aiPrompt.update({
      where: { id },
      data:  {
        ...(input.smePrompt         !== undefined && { smePrompt:         input.smePrompt }),
        ...(input.sectionRules      !== undefined && { sectionRules:      input.sectionRules      as unknown as Prisma.InputJsonValue }),
        ...(input.crossCuttingRules !== undefined && { crossCuttingRules: input.crossCuttingRules as unknown as Prisma.InputJsonValue }),
        updatedBy: actorId,
      },
    })
  }

  /** Approve a draft. Atomic: flips the previous 'approved' row of the same
   *  (moduleKey, docType) to 'retired' with supersededBy = new id, then
   *  flips this row to 'approved'. */
  async approve(id: string, actorId: string) {
    const row = await this.prisma.aiPrompt.findUnique({ where: { id } })
    if (!row) throw new AiPromptServiceError('not_found', `AiPrompt ${id} not found.`)
    if (row.status !== 'draft') {
      throw new AiPromptServiceError('not_a_draft', `Only drafts can be approved (this row is '${row.status}').`)
    }
    return this.prisma.$transaction(async (tx) => {
      const now = new Date()
      const previous = await tx.aiPrompt.findFirst({
        where: { moduleKey: row.moduleKey, docType: row.docType, status: 'approved' },
      })
      if (previous) {
        await tx.aiPrompt.update({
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
      return tx.aiPrompt.update({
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
    const row = await this.prisma.aiPrompt.findUnique({ where: { id } })
    if (!row) throw new AiPromptServiceError('not_found', `AiPrompt ${id} not found.`)
    if (row.status === 'retired') {
      throw new AiPromptServiceError('already_retired', 'Row is already retired.')
    }
    return this.prisma.aiPrompt.update({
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
