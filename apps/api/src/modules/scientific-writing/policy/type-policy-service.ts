// PublicationTypePolicy service — thin pointer per manuscript docType
// carrying template / checklist / guideline pins + legacy SME-prompt /
// digest fallback columns. Mirror of Module A's DocumentTypePolicyService.
//
// After Phase M-B.4 the resolver prefers PublicationAiPromptRecord +
// PublicationBestPracticeRecord for SME prompt / digest; this row's
// columns stay as a legacy fallback until Phase 3 of the pointer refactor
// (same migration path Module A is on).

import type { PrismaClient } from '@prisma/client'
// Prisma is imported as a value for Prisma.JsonNull (nullable JSON writes).
import { Prisma } from '@prisma/client'
import type { PolicyRequirements } from '../../platform/policy-requirements.js'
import { DEFAULT_POLICY_REQUIREMENTS } from '../../platform/policy-requirements.js'
import { mirrorPolicyRow, safeMirror } from '../../platform/policy-sync/mirror.js'

const noopLog = { warn(_obj: object, _msg: string): void { /* intentional */ } }

/** Build the Module-B moduleSpecific JSONB payload from a legacy row. */
function mkModuleSpecificB(row: Record<string, unknown>): Record<string, unknown> {
  return {
    guidelineKey:        (row.guidelineKey        as string | null) ?? null,
    guidelineKeys:       (row.guidelineKeys       as string[] | undefined) ?? [],
    buildPlan:           row.buildPlan            ?? null,
    buildPlanSource:     row.buildPlanSource      ?? null,
    referenceStyle:      (row.referenceStyle      as string | undefined) ?? 'numbered',
    costEstimateEnabled: (row.costEstimateEnabled as boolean | undefined) ?? false,
    costLimitEnabled:    (row.costLimitEnabled    as boolean | undefined) ?? false,
  }
}

export interface PublicationTypePolicyEditableFields {
  smePrompt?:           string
  bestPracticeDigest?:  unknown
  sectionRules?:        unknown
  templateId?:          string | null
  checklistTemplateId?: string | null
  guidelineKey?:        string | null
  requirements?:        PolicyRequirements
  // Migration 122 — structural parity with DocumentTypePolicy. Same
  // semantics + defaults as the CW equivalents.
  guidelineKeys?:       string[]                      // multi-value guideline pins
  buildPlan?:           unknown | null                 // signed policy-package build plan
  buildPlanSource?:     unknown | null                 // { packageId, packageVersion, sha256, importedAt, importedBy }
  referenceStyle?:      'numbered' | 'author_year'
  costEstimateEnabled?: boolean
  costLimitEnabled?:    boolean
}

export interface PublicationTypePolicyCreateBody extends PublicationTypePolicyEditableFields {
  docType:    string
  smePrompt:  string          // required on create
}

/** Full re-post of the policy body + a change reason. Mirror of Module A's
 *  bumpVersionSchema — the admin posts the whole shape so a new version is
 *  a conscious edit, not a drive-by mutation of a single field. */
export interface PublicationTypePolicyBumpBody extends PublicationTypePolicyEditableFields {
  smePrompt:    string
  changeReason: string
}

export class PublicationTypePolicyService {
  private log: { warn(obj: object, msg: string): void } = noopLog
  constructor(private readonly prisma: PrismaClient) {}

  /** Inject a log for mirror-write failures. Non-fatal when unset (tests). */
  setLogger(log: { warn(obj: object, msg: string): void }): void {
    this.log = log
  }

  private async mirrorRow(row: Awaited<ReturnType<PrismaClient['publicationTypePolicy']['create']>>): Promise<void> {
    const r = row as unknown as Record<string, unknown>
    await safeMirror(
      () => mirrorPolicyRow(this.prisma, 'B', {
        id:                   String(r.id),
        docType:              String(r.docType),
        version:              Number(r.version),
        isCurrent:            Boolean(r.isCurrent),
        templateId:           (r.templateId as string | null) ?? null,
        checklistTemplateId:  (r.checklistTemplateId as string | null) ?? null,
        smePrompt:            String(r.smePrompt ?? ''),
        bestPracticeDigest:   r.bestPracticeDigest ?? { principles: [] },
        sectionRules:         r.sectionRules ?? {},
        requirements:         r.requirements ?? DEFAULT_POLICY_REQUIREMENTS,
        effectiveDate:        r.effectiveDate as Date,
        retiredAt:            (r.retiredAt as Date | null) ?? null,
        retiredBy:            (r.retiredBy as string | null) ?? null,
        retireReason:         (r.retireReason as string | null) ?? null,
        supersededBy:         (r.supersededBy as string | null) ?? null,
        createdBy:            String(r.createdBy),
        updatedBy:            (r.updatedBy as string | null) ?? String(r.createdBy),
        createdAt:            r.createdAt as Date,
        updatedAt:            r.updatedAt as Date,
        moduleSpecific:       mkModuleSpecificB(r),
      }),
      this.log,
      { service: 'PublicationTypePolicyService', policyId: String(r.id), moduleKey: 'B' },
    )
  }

  async listAll() {
    return this.prisma.publicationTypePolicy.findMany({
      where:   { isCurrent: true, retiredAt: null },
      orderBy: { docType: 'asc' },
    })
  }

  async getCurrent(docType: string) {
    return this.prisma.publicationTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
    })
  }

  async getById(id: string) {
    return this.prisma.publicationTypePolicy.findUnique({ where: { id } })
  }

  /** Full version history for a docType, newest first — mirror of
   *  DocumentTypePolicyService.listVersions. */
  async listVersions(docType: string) {
    return this.prisma.publicationTypePolicy.findMany({
      where:   { docType: docType.replace(/-/g, '_') },
      orderBy: { version: 'desc' },
    })
  }

  /** A specific (docType, version) pair — used by the audit-replay path
   *  that reconstructs what rules applied when a Publication was signed. */
  async getByVersion(docType: string, version: number) {
    return this.prisma.publicationTypePolicy.findUnique({
      where: { docType_version: { docType: docType.replace(/-/g, '_'), version } },
    })
  }

  async create(input: PublicationTypePolicyCreateBody, actorId: string) {
    const docType = input.docType.replace(/-/g, '_')
    const existing = await this.getCurrent(docType)
    if (existing) {
      throw new PublicationTypePolicyServiceError(
        'duplicate',
        `A current policy already exists for '${docType}' (version ${existing.version}). Bump a new version instead.`,
      )
    }
    const row = await this.prisma.publicationTypePolicy.create({
      data: {
        docType,
        version:            1,
        isCurrent:          true,
        smePrompt:          input.smePrompt,
        bestPracticeDigest: (input.bestPracticeDigest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
        sectionRules:       (input.sectionRules       ?? {})                  as unknown as Prisma.InputJsonValue,
        templateId:          input.templateId          ?? null,
        checklistTemplateId: input.checklistTemplateId ?? null,
        guidelineKey:        input.guidelineKey        ?? null,
        guidelineKeys:       input.guidelineKeys       ?? [],
        requirements:        (input.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as Prisma.InputJsonValue,
        ...(input.buildPlan       !== undefined ? { buildPlan:       input.buildPlan       as unknown as Prisma.InputJsonValue }       : {}),
        ...(input.buildPlanSource !== undefined ? { buildPlanSource: input.buildPlanSource as unknown as Prisma.InputJsonValue } : {}),
        referenceStyle:      input.referenceStyle      ?? 'numbered',
        costEstimateEnabled: input.costEstimateEnabled ?? false,
        costLimitEnabled:    input.costLimitEnabled    ?? false,
        createdBy: actorId,
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  async update(docType: string, input: PublicationTypePolicyEditableFields, actorId: string) {
    const normalised = docType.replace(/-/g, '_')
    const current = await this.getCurrent(normalised)
    if (!current) throw new PublicationTypePolicyServiceError('not_found', `No current policy for '${normalised}'.`)
    const row = await this.prisma.publicationTypePolicy.update({
      where: { id: current.id },
      data: {
        ...(input.smePrompt           !== undefined && { smePrompt:           input.smePrompt }),
        ...(input.bestPracticeDigest  !== undefined && { bestPracticeDigest:  input.bestPracticeDigest  as unknown as Prisma.InputJsonValue }),
        ...(input.sectionRules        !== undefined && { sectionRules:        input.sectionRules        as unknown as Prisma.InputJsonValue }),
        ...(input.templateId          !== undefined && { templateId:          input.templateId }),
        ...(input.checklistTemplateId !== undefined && { checklistTemplateId: input.checklistTemplateId }),
        ...(input.guidelineKey        !== undefined && { guidelineKey:        input.guidelineKey }),
        ...(input.guidelineKeys       !== undefined && { guidelineKeys:       input.guidelineKeys }),
        ...(input.requirements        !== undefined && { requirements:        input.requirements as unknown as Prisma.InputJsonValue }),
        // Prisma: nullable JSON columns need Prisma.JsonNull (not plain null) for null writes.
        ...(input.buildPlan           !== undefined && { buildPlan:           (input.buildPlan       ?? Prisma.JsonNull) as unknown as Prisma.InputJsonValue }),
        ...(input.buildPlanSource     !== undefined && { buildPlanSource:     (input.buildPlanSource ?? Prisma.JsonNull) as unknown as Prisma.InputJsonValue }),
        ...(input.referenceStyle      !== undefined && { referenceStyle:      input.referenceStyle }),
        ...(input.costEstimateEnabled !== undefined && { costEstimateEnabled: input.costEstimateEnabled }),
        ...(input.costLimitEnabled    !== undefined && { costLimitEnabled:    input.costLimitEnabled }),
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  /** Bump a new version. Atomically flips the current row to
   *  isCurrent=false + supersededBy=new.id and inserts the new row as
   *  isCurrent=true. Mirror of DocumentTypePolicyService.bumpVersion —
   *  publications don't yet pin a `policyVersionAtCreate` the way documents
   *  do, so there's no `version_in_use` gate here. */
  async bumpVersion(docType: string, input: PublicationTypePolicyBumpBody, actorId: string) {
    const normalised = docType.replace(/-/g, '_')
    const current = await this.getCurrent(normalised)
    if (!current) {
      throw new PublicationTypePolicyServiceError(
        'not_found',
        `No current policy for '${normalised}'. Use create() first.`,
      )
    }
    const { next, retired } = await this.prisma.$transaction(async (tx) => {
      const next = await tx.publicationTypePolicy.create({
        data: {
          docType:             normalised,
          version:             current.version + 1,
          isCurrent:           true,
          smePrompt:           input.smePrompt,
          bestPracticeDigest:  (input.bestPracticeDigest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
          sectionRules:        (input.sectionRules       ?? {})                  as unknown as Prisma.InputJsonValue,
          templateId:          input.templateId          ?? null,
          checklistTemplateId: input.checklistTemplateId ?? null,
          guidelineKey:        input.guidelineKey        ?? null,
          // Carry-over semantics match CW: when the bump omits a parity
          // field, the previous version's value flows forward.
          guidelineKeys:       input.guidelineKeys       ?? current.guidelineKeys ?? [],
          requirements:        (input.requirements ?? current.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as Prisma.InputJsonValue,
          // buildPlan / buildPlanSource only flow in from policy-package imports.
          // A manual bump carries them forward untouched.
          ...(current.buildPlan != null ? {
            buildPlan:       current.buildPlan as unknown as Prisma.InputJsonValue,
            ...(current.buildPlanSource != null
              ? { buildPlanSource: current.buildPlanSource as unknown as Prisma.InputJsonValue }
              : {}),
          } : {}),
          referenceStyle:      input.referenceStyle      ?? current.referenceStyle,
          costEstimateEnabled: input.costEstimateEnabled ?? current.costEstimateEnabled,
          costLimitEnabled:    input.costLimitEnabled    ?? current.costLimitEnabled,
          createdBy:           actorId,
          updatedBy:           actorId,
        },
      })
      const retired = await tx.publicationTypePolicy.update({
        where: { id: current.id },
        data:  { isCurrent: false, supersededBy: next.id, updatedBy: actorId },
      })
      return { next, retired }
    })
    await this.mirrorRow(next)
    await this.mirrorRow(retired)
    return next
  }

  async retire(docType: string, reason: string, actorId: string) {
    const normalised = docType.replace(/-/g, '_')
    const current = await this.getCurrent(normalised)
    if (!current) throw new PublicationTypePolicyServiceError('not_found', `No current policy for '${normalised}'.`)
    const row = await this.prisma.publicationTypePolicy.update({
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

export type PublicationTypePolicyErrorCode =
  | 'not_found'
  | 'duplicate'

export class PublicationTypePolicyServiceError extends Error {
  constructor(public readonly code: PublicationTypePolicyErrorCode, message: string) {
    super(message)
    this.name = 'PublicationTypePolicyServiceError'
  }
}
