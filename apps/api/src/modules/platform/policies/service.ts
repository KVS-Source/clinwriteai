// Unified Policy service (migration 126, 2026-12-04). One CRUD service
// serves all five modules via the moduleKey discriminator. Replaces the
// five per-module *TypePolicyService classes as the canonical path once
// consumers rewire; the legacy services stay in place one-release so
// existing endpoints keep working.
//
// Row shape invariants (same as the per-module services this replaces):
//   • Exactly one isCurrent=true row per (moduleKey, docType) at any time.
//   • bumpVersion atomically flips the old row + inserts a new one.
//   • retire sets retiredAt/retiredBy and flips isCurrent=false; subsequent
//     create() for the same (moduleKey, docType) starts fresh at v1.
//
// Module-specific columns live in `moduleSpecific` JSONB:
//   A: { ichFramework?, ichFrameworkNames, buildPlan?, buildPlanSource?,
//        referenceStyle, costEstimateEnabled, costLimitEnabled }
//   B: { guidelineKey?, guidelineKeys, buildPlan?, buildPlanSource?,
//        referenceStyle, costEstimateEnabled, costLimitEnabled }
//   C: { complianceTrack?, reviewTierFormula? }
//   D: { regulatoryTrack?, reviewTierFormula? }
//   E: { channelHint?, reviewTierFormula? }

import type { PrismaClient } from '@prisma/client'
import { Prisma } from '@prisma/client'
import type { PolicyRequirements } from '../policy-requirements.js'
import { DEFAULT_POLICY_REQUIREMENTS } from '../policy-requirements.js'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'

export interface PolicyEditableFields {
  smePrompt?:           string
  bestPracticeDigest?:  unknown
  sectionRules?:        unknown
  templateId?:          string | null
  checklistTemplateId?: string | null
  requirements?:        PolicyRequirements
  moduleSpecific?:      Record<string, unknown>
}

export interface PolicyCreateBody extends PolicyEditableFields {
  moduleKey:  ModuleKey
  docType:    string
  smePrompt:  string                          // required on create
}

export interface PolicyBumpBody extends PolicyEditableFields {
  smePrompt:    string
  changeReason: string
}

export type PolicyServiceErrorCode =
  | 'not_found'
  | 'duplicate'
  | 'no_current_policy'

export class PolicyServiceError extends Error {
  constructor(public readonly code: PolicyServiceErrorCode, message: string) {
    super(message)
    this.name = 'PolicyServiceError'
  }
}

function normaliseDocType(docType: string): string {
  return docType.replace(/-/g, '_')
}

export class PolicyService {
  constructor(private readonly prisma: PrismaClient) {}

  // ---------------------------------------------------------------- reads

  async listAllCurrent(moduleKey?: ModuleKey) {
    return this.prisma.policy.findMany({
      where:   { ...(moduleKey ? { moduleKey } : {}), isCurrent: true, retiredAt: null },
      orderBy: [{ moduleKey: 'asc' }, { docType: 'asc' }],
    })
  }

  async getCurrent(moduleKey: ModuleKey, docType: string) {
    return this.prisma.policy.findFirst({
      where: { moduleKey, docType: normaliseDocType(docType), isCurrent: true, retiredAt: null },
    })
  }

  async getById(id: string) {
    return this.prisma.policy.findUnique({ where: { id } })
  }

  /** Full version history for a (moduleKey, docType) pair, newest first.
   *  Used by the admin version-history panel + the audit-replay path. */
  async listVersions(moduleKey: ModuleKey, docType: string) {
    return this.prisma.policy.findMany({
      where:   { moduleKey, docType: normaliseDocType(docType) },
      orderBy: { version: 'desc' },
    })
  }

  async getByVersion(moduleKey: ModuleKey, docType: string, version: number) {
    return this.prisma.policy.findUnique({
      where: { moduleKey_docType_version: { moduleKey, docType: normaliseDocType(docType), version } },
    })
  }

  // --------------------------------------------------------------- writes

  async create(input: PolicyCreateBody, actorId: string) {
    const docType = normaliseDocType(input.docType)
    const existing = await this.getCurrent(input.moduleKey, docType)
    if (existing) {
      throw new PolicyServiceError(
        'duplicate',
        `A current policy already exists for module ${input.moduleKey} + docType '${docType}' (v${existing.version}). Retire it or bump a new version.`,
      )
    }
    return this.prisma.policy.create({
      data: {
        moduleKey:          input.moduleKey,
        docType,
        version:            1,
        isCurrent:          true,
        smePrompt:          input.smePrompt,
        bestPracticeDigest: (input.bestPracticeDigest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
        sectionRules:       (input.sectionRules       ?? {})                  as unknown as Prisma.InputJsonValue,
        templateId:          input.templateId          ?? null,
        checklistTemplateId: input.checklistTemplateId ?? null,
        requirements:        (input.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as Prisma.InputJsonValue,
        moduleSpecific:      (input.moduleSpecific ?? {}) as unknown as Prisma.InputJsonValue,
        createdBy:           actorId,
        updatedBy:           actorId,
      },
    })
  }

  /** In-place edit of the current version. Mirror of the per-module
   *  update(); mergeModuleSpecific merges the incoming payload into the
   *  existing JSONB rather than replacing it so a PATCH that only sets
   *  `costLimitEnabled` doesn't blow away `buildPlan`. */
  async update(moduleKey: ModuleKey, docType: string, input: PolicyEditableFields, actorId: string) {
    const normalised = normaliseDocType(docType)
    const current = await this.getCurrent(moduleKey, normalised)
    if (!current) throw new PolicyServiceError('not_found', `No current policy for module ${moduleKey} + docType '${normalised}'.`)
    const mergedModuleSpecific = input.moduleSpecific === undefined
      ? undefined
      : { ...((current.moduleSpecific as Record<string, unknown>) ?? {}), ...input.moduleSpecific }
    return this.prisma.policy.update({
      where: { id: current.id },
      data: {
        ...(input.smePrompt           !== undefined && { smePrompt:           input.smePrompt }),
        ...(input.bestPracticeDigest  !== undefined && { bestPracticeDigest:  input.bestPracticeDigest  as unknown as Prisma.InputJsonValue }),
        ...(input.sectionRules        !== undefined && { sectionRules:        input.sectionRules        as unknown as Prisma.InputJsonValue }),
        ...(input.templateId          !== undefined && { templateId:          input.templateId }),
        ...(input.checklistTemplateId !== undefined && { checklistTemplateId: input.checklistTemplateId }),
        ...(input.requirements        !== undefined && { requirements:        input.requirements as unknown as Prisma.InputJsonValue }),
        ...(mergedModuleSpecific      !== undefined && { moduleSpecific:      mergedModuleSpecific as unknown as Prisma.InputJsonValue }),
        updatedBy: actorId,
      },
    })
  }

  /** Bump a new version. Atomic: flips the current row to isCurrent=false
   *  + supersededBy=new.id, inserts the new row as isCurrent=true. */
  async bumpVersion(moduleKey: ModuleKey, docType: string, input: PolicyBumpBody, actorId: string) {
    const normalised = normaliseDocType(docType)
    const current = await this.getCurrent(moduleKey, normalised)
    if (!current) {
      throw new PolicyServiceError(
        'no_current_policy',
        `No current policy for module ${moduleKey} + docType '${normalised}'. Use create() first.`,
      )
    }
    return this.prisma.$transaction(async (tx) => {
      const mergedModuleSpecific = input.moduleSpecific === undefined
        ? current.moduleSpecific as Prisma.InputJsonValue
        : { ...((current.moduleSpecific as Record<string, unknown>) ?? {}), ...input.moduleSpecific } as unknown as Prisma.InputJsonValue
      const next = await tx.policy.create({
        data: {
          moduleKey,
          docType:             normalised,
          version:             current.version + 1,
          isCurrent:           true,
          smePrompt:           input.smePrompt,
          bestPracticeDigest:  (input.bestPracticeDigest ?? current.bestPracticeDigest) as unknown as Prisma.InputJsonValue,
          sectionRules:        (input.sectionRules       ?? current.sectionRules)        as unknown as Prisma.InputJsonValue,
          templateId:          input.templateId          ?? current.templateId,
          checklistTemplateId: input.checklistTemplateId ?? current.checklistTemplateId,
          requirements:        (input.requirements ?? current.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as Prisma.InputJsonValue,
          moduleSpecific:      mergedModuleSpecific,
          createdBy:           actorId,
          updatedBy:           actorId,
        },
      })
      await tx.policy.update({
        where: { id: current.id },
        data:  { isCurrent: false, supersededBy: next.id, updatedBy: actorId },
      })
      return next
    })
  }

  async retire(moduleKey: ModuleKey, docType: string, reason: string, actorId: string) {
    const normalised = normaliseDocType(docType)
    const current = await this.getCurrent(moduleKey, normalised)
    if (!current) throw new PolicyServiceError('not_found', `No current policy for module ${moduleKey} + docType '${normalised}'.`)
    return this.prisma.policy.update({
      where: { id: current.id },
      data: {
        isCurrent:    false,
        retiredAt:    new Date(),
        retiredBy:    actorId,
        retireReason: reason,
        updatedBy:    actorId,
      },
    })
  }
}
