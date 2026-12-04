// MedContentAiPromptRecord service — Module C analogue of
// PublicationAiPromptService. Draft → approved → retired lifecycle
// scoped to medical content doctypes.

import type { PrismaClient, Prisma } from '@prisma/client'
import { mirrorAiPromptRow, safeMirror } from '../../platform/policy-sync/mirror.js'

const noopLog = { warn(_obj: object, _msg: string): void { /* intentional */ } }

export type MedContentAiPromptStatus = 'draft' | 'approved' | 'retired'

export type MedContentAiSectionRulesMap = Record<
  string,
  Array<{ severity: 'must' | 'should' | 'nice'; text: string }>
>

export interface MedContentAiCreateInput {
  docType:       string
  smePrompt:     string
  sectionRules?: MedContentAiSectionRulesMap
}

export interface MedContentAiUpdateDraftInput {
  smePrompt?:    string
  sectionRules?: MedContentAiSectionRulesMap
}

export class MedContentAiPromptService {
  private log: { warn(obj: object, msg: string): void } = noopLog
  constructor(private readonly prisma: PrismaClient) {}

  setLogger(log: { warn(obj: object, msg: string): void }): void {
    this.log = log
  }

  private async mirrorRow(row: Awaited<ReturnType<PrismaClient['medContentAiPromptRecord']['create']>>): Promise<void> {
    const r = row as unknown as Record<string, unknown>
    await safeMirror(
      () => mirrorAiPromptRow(this.prisma, 'C', {
        id:            String(r.id),
        docType:       String(r.docType),
        version:       Number(r.version),
        status:        String(r.status),
        smePrompt:     String(r.smePrompt),
        sectionRules:  r.sectionRules ?? {},
        supersededBy:  (r.supersededBy as string | null) ?? null,
        effectiveDate: (r.effectiveDate as Date | null) ?? null,
        retiredAt:     (r.retiredAt as Date | null) ?? null,
        retireReason:  (r.retireReason as string | null) ?? null,
        approvedBy:    (r.approvedBy as string | null) ?? null,
        approvedAt:    (r.approvedAt as Date | null) ?? null,
        createdBy:     String(r.createdBy),
        updatedBy:     String(r.updatedBy),
        createdAt:     r.createdAt as Date,
        updatedAt:     r.updatedAt as Date,
      }),
      this.log,
      { service: 'MedContentAiPromptService', aiPromptId: String(r.id), moduleKey: 'C' },
    )
  }

  async getApproved(docType: string) {
    return this.prisma.medContentAiPromptRecord.findFirst({
      where:   { docType, status: 'approved' },
      orderBy: { version: 'desc' },
    })
  }

  async listVersions(docType: string) {
    return this.prisma.medContentAiPromptRecord.findMany({
      where:   { docType },
      orderBy: { version: 'desc' },
    })
  }

  async listAllApproved() {
    return this.prisma.medContentAiPromptRecord.findMany({
      where:   { status: 'approved' },
      orderBy: { docType: 'asc' },
    })
  }

  async findById(id: string) {
    return this.prisma.medContentAiPromptRecord.findUnique({ where: { id } })
  }

  async createDraft(input: MedContentAiCreateInput, actorId: string) {
    const docType = input.docType.replace(/-/g, '_')
    const existingDraft = await this.prisma.medContentAiPromptRecord.findFirst({
      where: { docType, status: 'draft' },
    })
    if (existingDraft) {
      throw new MedContentAiPromptServiceError(
        'draft_exists',
        `A draft prompt already exists for '${docType}' (version ${existingDraft.version}). Edit or approve it instead.`,
      )
    }
    const last = await this.prisma.medContentAiPromptRecord.findFirst({
      where:   { docType },
      orderBy: { version: 'desc' },
      select:  { version: true },
    })
    const nextVersion = (last?.version ?? 0) + 1
    const row = await this.prisma.medContentAiPromptRecord.create({
      data: {
        docType,
        version:      nextVersion,
        status:       'draft',
        smePrompt:    input.smePrompt,
        sectionRules: (input.sectionRules ?? {}) as unknown as Prisma.InputJsonValue,
        createdBy:    actorId,
        updatedBy:    actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  async updateDraft(id: string, input: MedContentAiUpdateDraftInput, actorId: string) {
    const row = await this.prisma.medContentAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new MedContentAiPromptServiceError('not_found', `MedContentAiPromptRecord ${id} not found.`)
    if (row.status !== 'draft') {
      throw new MedContentAiPromptServiceError(
        'not_a_draft',
        `Row is '${row.status}' and immutable. Start a new draft to change the prompt.`,
      )
    }
    const updated = await this.prisma.medContentAiPromptRecord.update({
      where: { id },
      data:  {
        ...(input.smePrompt    !== undefined && { smePrompt:    input.smePrompt }),
        ...(input.sectionRules !== undefined && { sectionRules: input.sectionRules as unknown as Prisma.InputJsonValue }),
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(updated)
    return updated
  }

  async approve(id: string, actorId: string) {
    const row = await this.prisma.medContentAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new MedContentAiPromptServiceError('not_found', `MedContentAiPromptRecord ${id} not found.`)
    if (row.status !== 'draft') {
      throw new MedContentAiPromptServiceError('not_a_draft', `Only drafts can be approved (this row is '${row.status}').`)
    }
    const { approved, previouslyApproved } = await this.prisma.$transaction(async (tx) => {
      const now = new Date()
      const previous = await tx.medContentAiPromptRecord.findFirst({
        where: { docType: row.docType, status: 'approved' },
      })
      const previouslyApproved = previous
        ? await tx.medContentAiPromptRecord.update({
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
      const approved = await tx.medContentAiPromptRecord.update({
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
    await this.mirrorRow(approved)
    if (previouslyApproved) await this.mirrorRow(previouslyApproved)
    return approved
  }

  async retire(id: string, reason: string, actorId: string) {
    const row = await this.prisma.medContentAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new MedContentAiPromptServiceError('not_found', `MedContentAiPromptRecord ${id} not found.`)
    if (row.status === 'retired') {
      throw new MedContentAiPromptServiceError('already_retired', 'Row is already retired.')
    }
    const updated = await this.prisma.medContentAiPromptRecord.update({
      where: { id },
      data: {
        status:       'retired',
        retiredAt:    new Date(),
        retireReason: reason,
        updatedBy:    actorId,
      },
    })
    await this.mirrorRow(updated)
    return updated
  }
}

export type MedContentAiPromptErrorCode =
  | 'not_found'
  | 'draft_exists'
  | 'not_a_draft'
  | 'already_retired'

export class MedContentAiPromptServiceError extends Error {
  constructor(public readonly code: MedContentAiPromptErrorCode, message: string) {
    super(message)
    this.name = 'MedContentAiPromptServiceError'
  }
}
