// IdeationTypePolicy service — thin pointer per ideation docType
// carrying template + checklist + reviewTierFormula + channelHint
// pins + legacy SME-prompt / digest fallback columns.
// Mirror of MedContentTypePolicyService.

import type { PrismaClient, Prisma } from '@prisma/client'
import type { PolicyRequirements } from '../../platform/policy-requirements.js'
import { DEFAULT_POLICY_REQUIREMENTS } from '../../platform/policy-requirements.js'
import { mirrorPolicyRow, safeMirror } from '../../platform/policy-sync/mirror.js'

const noopLog = { warn(_obj: object, _msg: string): void { /* intentional */ } }

function mkModuleSpecificE(row: Record<string, unknown>): Record<string, unknown> {
  return {
    channelHint:       (row.channelHint       as string | null) ?? null,
    reviewTierFormula: (row.reviewTierFormula as string | null) ?? null,
  }
}

export interface IdeationTypePolicyEditableFields {
  smePrompt?:           string
  bestPracticeDigest?:  unknown
  sectionRules?:        unknown
  templateId?:          string | null
  checklistTemplateId?: string | null
  channelHint?:     string | null
  reviewTierFormula?:   string | null
  requirements?:        PolicyRequirements
}

export interface IdeationTypePolicyCreateBody extends IdeationTypePolicyEditableFields {
  docType:   string
  smePrompt: string
}

export class IdeationTypePolicyService {
  private log: { warn(obj: object, msg: string): void } = noopLog
  constructor(private readonly prisma: PrismaClient) {}

  setLogger(log: { warn(obj: object, msg: string): void }): void {
    this.log = log
  }

  private async mirrorRow(row: Awaited<ReturnType<PrismaClient['ideationTypePolicy']['create']>>): Promise<void> {
    const r = row as unknown as Record<string, unknown>
    await safeMirror(
      () => mirrorPolicyRow(this.prisma, 'E', {
        id:                  String(r.id),
        docType:             String(r.docType),
        version:             Number(r.version),
        isCurrent:           Boolean(r.isCurrent),
        templateId:          (r.templateId as string | null) ?? null,
        checklistTemplateId: (r.checklistTemplateId as string | null) ?? null,
        smePrompt:           String(r.smePrompt ?? ''),
        bestPracticeDigest:  r.bestPracticeDigest ?? { principles: [] },
        sectionRules:        r.sectionRules ?? {},
        requirements:        r.requirements ?? DEFAULT_POLICY_REQUIREMENTS,
        effectiveDate:       r.effectiveDate as Date,
        retiredAt:           (r.retiredAt as Date | null) ?? null,
        retiredBy:           (r.retiredBy as string | null) ?? null,
        retireReason:        (r.retireReason as string | null) ?? null,
        supersededBy:        (r.supersededBy as string | null) ?? null,
        createdBy:           String(r.createdBy),
        updatedBy:           (r.updatedBy as string | null) ?? String(r.createdBy),
        createdAt:           r.createdAt as Date,
        updatedAt:           r.updatedAt as Date,
        moduleSpecific:      mkModuleSpecificE(r),
      }),
      this.log,
      { service: 'IdeationTypePolicyService', policyId: String(r.id), moduleKey: 'E' },
    )
  }

  async listAll() {
    return this.prisma.ideationTypePolicy.findMany({
      where:   { isCurrent: true, retiredAt: null },
      orderBy: { docType: 'asc' },
    })
  }

  async getCurrent(docType: string) {
    return this.prisma.ideationTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
    })
  }

  async getById(id: string) {
    return this.prisma.ideationTypePolicy.findUnique({ where: { id } })
  }

  async create(input: IdeationTypePolicyCreateBody, actorId: string) {
    const docType = input.docType.replace(/-/g, '_')
    const existing = await this.getCurrent(docType)
    if (existing) {
      throw new IdeationTypePolicyServiceError(
        'duplicate',
        `A current policy already exists for '${docType}' (version ${existing.version}). Bump a new version instead.`,
      )
    }
    const row = await this.prisma.ideationTypePolicy.create({
      data: {
        docType,
        version:             1,
        isCurrent:           true,
        smePrompt:           input.smePrompt,
        bestPracticeDigest:  (input.bestPracticeDigest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
        sectionRules:        (input.sectionRules       ?? {})                 as unknown as Prisma.InputJsonValue,
        templateId:          input.templateId          ?? null,
        checklistTemplateId: input.checklistTemplateId ?? null,
        channelHint:     input.channelHint     ?? null,
        reviewTierFormula:   input.reviewTierFormula   ?? null,
        requirements:        (input.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as Prisma.InputJsonValue,
        createdBy: actorId,
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  async update(docType: string, input: IdeationTypePolicyEditableFields, actorId: string) {
    const normalised = docType.replace(/-/g, '_')
    const current = await this.getCurrent(normalised)
    if (!current) throw new IdeationTypePolicyServiceError('not_found', `No current policy for '${normalised}'.`)
    const row = await this.prisma.ideationTypePolicy.update({
      where: { id: current.id },
      data: {
        ...(input.smePrompt           !== undefined && { smePrompt:           input.smePrompt }),
        ...(input.bestPracticeDigest  !== undefined && { bestPracticeDigest:  input.bestPracticeDigest  as unknown as Prisma.InputJsonValue }),
        ...(input.sectionRules        !== undefined && { sectionRules:        input.sectionRules        as unknown as Prisma.InputJsonValue }),
        ...(input.templateId          !== undefined && { templateId:          input.templateId }),
        ...(input.checklistTemplateId !== undefined && { checklistTemplateId: input.checklistTemplateId }),
        ...(input.channelHint     !== undefined && { channelHint:     input.channelHint }),
        ...(input.reviewTierFormula   !== undefined && { reviewTierFormula:   input.reviewTierFormula }),
        ...(input.requirements        !== undefined && { requirements:        input.requirements as unknown as Prisma.InputJsonValue }),
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  async retire(docType: string, reason: string, actorId: string) {
    const normalised = docType.replace(/-/g, '_')
    const current = await this.getCurrent(normalised)
    if (!current) throw new IdeationTypePolicyServiceError('not_found', `No current policy for '${normalised}'.`)
    const row = await this.prisma.ideationTypePolicy.update({
      where: { id: current.id },
      data: {
        isCurrent:    false,
        retiredAt:    new Date(),
        retiredBy:    actorId,
        retireReason: reason,
        updatedBy:    actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }
}

export type IdeationTypePolicyErrorCode = 'not_found' | 'duplicate'

export class IdeationTypePolicyServiceError extends Error {
  constructor(public readonly code: IdeationTypePolicyErrorCode, message: string) {
    super(message)
    this.name = 'IdeationTypePolicyServiceError'
  }
}
