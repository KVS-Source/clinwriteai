// IdeationAiPromptRecord service — Module E analogue of
// MedContentAiPromptService. Draft → approved → retired lifecycle
// scoped to ideation document doctypes.

import type { PrismaClient, Prisma } from '@prisma/client'
import { mirrorAiPromptRow, safeMirror } from '../../platform/policy-sync/mirror.js'

const noopLog = { warn(_obj: object, _msg: string): void { /* intentional */ } }

export type IdeationAiPromptStatus = 'draft' | 'approved' | 'retired'

export type IdeationAiSectionRulesMap = Record<
  string,
  Array<{ severity: 'must' | 'should' | 'nice'; text: string }>
>

export interface IdeationAiCreateInput {
  docType:       string
  smePrompt:     string
  sectionRules?: IdeationAiSectionRulesMap
}

export interface IdeationAiUpdateDraftInput {
  smePrompt?:    string
  sectionRules?: IdeationAiSectionRulesMap
}

export class IdeationAiPromptService {
  private log: { warn(obj: object, msg: string): void } = noopLog
  constructor(private readonly prisma: PrismaClient) {}

  setLogger(log: { warn(obj: object, msg: string): void }): void {
    this.log = log
  }

  private async mirrorRow(row: Awaited<ReturnType<PrismaClient['ideationAiPromptRecord']['create']>>): Promise<void> {
    const r = row as unknown as Record<string, unknown>
    await safeMirror(
      () => mirrorAiPromptRow(this.prisma, 'E', {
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
      { service: 'IdeationAiPromptService', aiPromptId: String(r.id), moduleKey: 'E' },
    )
  }

  async getApproved(docType: string) {
    return this.prisma.ideationAiPromptRecord.findFirst({
      where:   { docType, status: 'approved' },
      orderBy: { version: 'desc' },
    })
  }

  async listVersions(docType: string) {
    return this.prisma.ideationAiPromptRecord.findMany({
      where:   { docType },
      orderBy: { version: 'desc' },
    })
  }

  async listAllApproved() {
    return this.prisma.ideationAiPromptRecord.findMany({
      where:   { status: 'approved' },
      orderBy: { docType: 'asc' },
    })
  }

  async findById(id: string) {
    return this.prisma.ideationAiPromptRecord.findUnique({ where: { id } })
  }

  async createDraft(input: IdeationAiCreateInput, actorId: string) {
    const docType = input.docType.replace(/-/g, '_')
    const existingDraft = await this.prisma.ideationAiPromptRecord.findFirst({
      where: { docType, status: 'draft' },
    })
    if (existingDraft) {
      throw new IdeationAiPromptServiceError(
        'draft_exists',
        `A draft prompt already exists for '${docType}' (version ${existingDraft.version}). Edit or approve it instead.`,
      )
    }
    const last = await this.prisma.ideationAiPromptRecord.findFirst({
      where:   { docType },
      orderBy: { version: 'desc' },
      select:  { version: true },
    })
    const nextVersion = (last?.version ?? 0) + 1
    const row = await this.prisma.ideationAiPromptRecord.create({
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

  async updateDraft(id: string, input: IdeationAiUpdateDraftInput, actorId: string) {
    const row = await this.prisma.ideationAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new IdeationAiPromptServiceError('not_found', `IdeationAiPromptRecord ${id} not found.`)
    if (row.status !== 'draft') {
      throw new IdeationAiPromptServiceError(
        'not_a_draft',
        `Row is '${row.status}' and immutable. Start a new draft to change the prompt.`,
      )
    }
    const updated = await this.prisma.ideationAiPromptRecord.update({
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
    const row = await this.prisma.ideationAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new IdeationAiPromptServiceError('not_found', `IdeationAiPromptRecord ${id} not found.`)
    if (row.status !== 'draft') {
      throw new IdeationAiPromptServiceError('not_a_draft', `Only drafts can be approved (this row is '${row.status}').`)
    }
    const { approved, previouslyApproved } = await this.prisma.$transaction(async (tx) => {
      const now = new Date()
      const previous = await tx.ideationAiPromptRecord.findFirst({
        where: { docType: row.docType, status: 'approved' },
      })
      const previouslyApproved = previous
        ? await tx.ideationAiPromptRecord.update({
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
      const approved = await tx.ideationAiPromptRecord.update({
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
    const row = await this.prisma.ideationAiPromptRecord.findUnique({ where: { id } })
    if (!row) throw new IdeationAiPromptServiceError('not_found', `IdeationAiPromptRecord ${id} not found.`)
    if (row.status === 'retired') {
      throw new IdeationAiPromptServiceError('already_retired', 'Row is already retired.')
    }
    const updated = await this.prisma.ideationAiPromptRecord.update({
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

export type IdeationAiPromptErrorCode =
  | 'not_found'
  | 'draft_exists'
  | 'not_a_draft'
  | 'already_retired'

export class IdeationAiPromptServiceError extends Error {
  constructor(public readonly code: IdeationAiPromptErrorCode, message: string) {
    super(message)
    this.name = 'IdeationAiPromptServiceError'
  }
}
