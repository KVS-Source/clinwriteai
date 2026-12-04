// DocumentTypePolicy service — all the row-shape invariants live here
// so the routes stay thin.
//
// Invariants:
//   - Exactly one `isCurrent = true` row per docType at any time. A
//     new version flips the old row's `isCurrent = false` + `supersededBy`
//     to the new row id, atomically.
//   - Editing a policy IN PLACE (updatePolicy) is only legal if no
//     Document has pinned `policyVersionAtCreate` to this version yet.
//     Once a document has been authored under a policy version, that
//     version becomes immutable — later edits must bump a new version.
//   - Retiring a policy sets retiredAt + retiredBy + retireReason and
//     flips isCurrent=false. A subsequent create() for the same docType
//     starts fresh at version 1 (semantic: the doc type was pulled
//     from production and reintroduced).

import type { PrismaClient } from '@prisma/client'
import { defaultPlaceholderSmePrompt, DEFAULT_POLICY_REQUIREMENTS } from './schema.js'
import type {
  BestPracticeDigest, CreatePolicyInput, SectionRules, UpdatePolicyInput, BumpVersionInput,
} from './schema.js'
import { mirrorPolicyRow, safeMirror } from '../policy-sync/mirror.js'

// Minimal logger fallback the service uses when a mirror write fails.
// Fastify / worker callers can replace it via setLogger() — tests just
// swallow. Keeps the mirror non-fatal without threading a log parameter
// through every mutation method's public signature.
const noopLog = { warn(_obj: object, _msg: string): void { /* intentional */ } }

/** Build the Module-A moduleSpecific JSONB payload from a legacy row. */
function mkModuleSpecificA(row: {
  ichFramework?: string | null
  ichFrameworkNames?: string[]
  buildPlan?: unknown
  buildPlanSource?: unknown
  referenceStyle?: string | null
  costEstimateEnabled?: boolean
  costLimitEnabled?: boolean
}): Record<string, unknown> {
  return {
    ichFramework:        row.ichFramework        ?? null,
    ichFrameworkNames:   row.ichFrameworkNames   ?? [],
    buildPlan:           row.buildPlan           ?? null,
    buildPlanSource:     row.buildPlanSource     ?? null,
    referenceStyle:      row.referenceStyle      ?? 'numbered',
    costEstimateEnabled: row.costEstimateEnabled ?? false,
    costLimitEnabled:    row.costLimitEnabled    ?? false,
  }
}

export class DocumentTypePolicyService {
  private log: { warn(obj: object, msg: string): void } = noopLog
  constructor(private readonly prisma: PrismaClient) {}

  /** Inject a pino / Fastify log so mirror failures surface in prod
   *  observability. Falls back to no-op when not set (tests). */
  setLogger(log: { warn(obj: object, msg: string): void }): void {
    this.log = log
  }

  /** Mirror a freshly-written DocumentTypePolicy row into the unified
   *  `policies` table. Non-fatal — if the mirror throws, the legacy row
   *  is the authoritative write; a reconciliation job can catch the gap. */
  private async mirrorRow(row: Awaited<ReturnType<PrismaClient['documentTypePolicy']['create']>>): Promise<void> {
    const r = row as unknown as Record<string, unknown>
    await safeMirror(
      () => mirrorPolicyRow(this.prisma, 'A', {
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
        moduleSpecific:       mkModuleSpecificA(r as never),
      }),
      this.log,
      { service: 'DocumentTypePolicyService', policyId: String(r.id), moduleKey: 'A' },
    )
  }

  // ---------------------------------------------------------------- reads

  /** Current policy for a doc type, or null if none has been authored. */
  async getCurrent(docType: string) {
    return this.prisma.documentTypePolicy.findFirst({
      where: { docType, isCurrent: true, retiredAt: null },
    })
  }

  /** Full version history for a doc type, newest first. */
  async listVersions(docType: string) {
    return this.prisma.documentTypePolicy.findMany({
      where:   { docType },
      orderBy: { version: 'desc' },
    })
  }

  /** Every current, non-retired policy across all doc types — powers
   *  the admin "which doc types have policies" overview. */
  async listAllCurrent() {
    return this.prisma.documentTypePolicy.findMany({
      where:   { isCurrent: true, retiredAt: null },
      orderBy: { docType: 'asc' },
    })
  }

  /** Load a specific (docType, version) pair. Used by the audit-replay
   *  path when reconstructing what rules applied to a signed document. */
  async getByVersion(docType: string, version: number) {
    return this.prisma.documentTypePolicy.findUnique({
      where: { docType_version: { docType, version } },
    })
  }

  // --------------------------------------------------------------- writes

  /** First-version create. Fails 409 if a current policy already exists
   *  for this docType (caller should use bumpVersion instead).
   *
   *  `smePrompt` defaults to the "configure in AI Prompts" placeholder
   *  when the admin didn't supply one — the real SME text lives on an
   *  AiPromptRecord that the policy auto-resolves per docType. */
  async create(input: CreatePolicyInput, actorId: string) {
    const existing = await this.getCurrent(input.docType)
    if (existing) {
      throw new PolicyServiceError('already_exists', `A current policy already exists for docType '${input.docType}' (version ${existing.version}). Use bumpVersion.`)
    }
    const smePrompt = input.smePrompt?.trim() || defaultPlaceholderSmePrompt(input.docType)
    const row = await this.prisma.documentTypePolicy.create({
      data: {
        docType:             input.docType,
        version:             1,
        isCurrent:           true,
        smePrompt,
        bestPracticeDigest:  (input.bestPracticeDigest ?? { principles: [] }) as unknown as object,
        sectionRules:        (input.sectionRules ?? {})                        as unknown as object,
        templateId:          input.templateId          ?? null,
        checklistTemplateId: input.checklistTemplateId ?? null,
        ichFramework:        input.ichFramework        ?? null,
        ichFrameworkNames:   input.ichFrameworkNames   ?? [],
        requirements:        (input.requirements ?? DEFAULT_POLICY_REQUIREMENTS) as unknown as object,
        ...(input.referenceStyle ? { referenceStyle: input.referenceStyle } : {}),
        ...(input.costLimitEnabled !== undefined ? { costLimitEnabled: input.costLimitEnabled } : {}),
        createdBy:           actorId,
        updatedBy:           actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  /** Bump a new version. Atomically flips the old row to isCurrent=false +
   *  supersededBy = new.id, inserts the new row as isCurrent=true. */
  async bumpVersion(docType: string, input: BumpVersionInput, actorId: string) {
    const current = await this.getCurrent(docType)
    if (!current) {
      throw new PolicyServiceError('no_current_policy', `No current policy for docType '${docType}'. Use create() first.`)
    }
    const { next, retired } = await this.prisma.$transaction(async (tx) => {
      const next = await tx.documentTypePolicy.create({
        data: {
          docType,
          version:             current.version + 1,
          isCurrent:           true,
          smePrompt:           input.smePrompt,
          bestPracticeDigest:  (input.bestPracticeDigest ?? { principles: [] }) as unknown as object,
          sectionRules:        (input.sectionRules ?? {})                        as unknown as object,
          templateId:          input.templateId          ?? null,
          checklistTemplateId: input.checklistTemplateId ?? null,
          ichFramework:        input.ichFramework        ?? null,
          ichFrameworkNames:   input.ichFrameworkNames   ?? current.ichFrameworkNames ?? [],
          requirements:        (input.requirements ?? (current.requirements ?? DEFAULT_POLICY_REQUIREMENTS)) as unknown as object,
          // The build plan comes only from a policy package; a new version keeps it.
          ...carriedBuildPlan(current),
          referenceStyle:      input.referenceStyle ?? current.referenceStyle,
          costLimitEnabled:    input.costLimitEnabled ?? current.costLimitEnabled,
          createdBy:           actorId,
          updatedBy:           actorId,
        },
      })
      const retired = await tx.documentTypePolicy.update({
        where: { id: current.id },
        data:  { isCurrent: false, supersededBy: next.id },
      })
      return { next, retired }
    })
    await this.mirrorRow(next)
    await this.mirrorRow(retired)
    return next
  }

  /**
   * A new version that is the current one with this build plan (policy-package import). With no policy yet for the
   * doc type, the first version is created with the defaults, so a plan can arrive before anyone writes a policy.
   */
  async newVersionWithPlan(docType: string, buildPlan: object, buildPlanSource: object, actorId: string) {
    const { next, retired } = await this.prisma.$transaction(async (tx) => {
      const current = await tx.documentTypePolicy.findFirst({ where: { docType, isCurrent: true, retiredAt: null } })
      if (!current) {
        const last = await tx.documentTypePolicy.findFirst({ where: { docType }, orderBy: { version: 'desc' }, select: { version: true } })
        const firstVersion = await tx.documentTypePolicy.create({
          data: {
            docType,
            version:      (last?.version ?? 0) + 1,
            isCurrent:    true,
            smePrompt:    defaultPlaceholderSmePrompt(docType),
            requirements: DEFAULT_POLICY_REQUIREMENTS as unknown as object,
            buildPlan,
            buildPlanSource,
            createdBy:    actorId,
            updatedBy:    actorId,
          },
        })
        return { next: firstVersion, retired: null }
      }
      const next = await tx.documentTypePolicy.create({
        data: {
          docType,
          version:             current.version + 1,
          isCurrent:           true,
          smePrompt:           current.smePrompt,
          bestPracticeDigest:  current.bestPracticeDigest as object,
          sectionRules:        current.sectionRules as object,
          templateId:          current.templateId,
          checklistTemplateId: current.checklistTemplateId,
          ichFramework:        current.ichFramework,
          ichFrameworkNames:   current.ichFrameworkNames,
          requirements:        current.requirements as object,
          referenceStyle:      current.referenceStyle,
          costLimitEnabled:    current.costLimitEnabled,
          buildPlan,
          buildPlanSource,
          createdBy:           actorId,
          updatedBy:           actorId,
        },
      })
      const retired = await tx.documentTypePolicy.update({
        where: { id: current.id },
        data: { isCurrent: false, supersededBy: next.id },
      })
      return { next, retired }
    })
    await this.mirrorRow(next)
    if (retired) await this.mirrorRow(retired)
    return next
  }

  /** In-place edit of the current version. Fails 409 if any Document
   *  has pinned policyVersionAtCreate to this version — once used, it's
   *  immutable; call bumpVersion for further changes. */
  async updateCurrent(docType: string, input: UpdatePolicyInput, actorId: string) {
    const current = await this.getCurrent(docType)
    if (!current) {
      throw new PolicyServiceError('no_current_policy', `No current policy for docType '${docType}'.`)
    }
    const usedCount = await this.prisma.document.count({
      where: { type: docType.replace(/-/g, '_'), policyVersionAtCreate: current.version },
    })
    if (usedCount > 0) {
      // A setting (required inputs, reference style, cost limit, ICH frameworks) changed on a version documents
      // already use: saved as the next version, everything else carried over, so those documents keep theirs.
      const keys = Object.keys(input).filter(k => (input as Record<string, unknown>)[k] !== undefined)
      if (keys.length > 0 && keys.every(k => SETTING_KEYS.has(k))) return this.nextVersionWith(current, input, actorId)
      throw new PolicyServiceError('version_in_use', `Policy version ${current.version} has been pinned by ${usedCount} document(s). Use bumpVersion to create a new editable version.`)
    }
    const row = await this.prisma.documentTypePolicy.update({
      where: { id: current.id },
      data: {
        ...(input.smePrompt           !== undefined && { smePrompt: input.smePrompt }),
        ...(input.bestPracticeDigest  !== undefined && { bestPracticeDigest:  input.bestPracticeDigest  as unknown as object }),
        ...(input.sectionRules        !== undefined && { sectionRules:        input.sectionRules        as unknown as object }),
        ...(input.templateId          !== undefined && { templateId:          input.templateId }),
        ...(input.checklistTemplateId !== undefined && { checklistTemplateId: input.checklistTemplateId }),
        ...(input.ichFramework        !== undefined && { ichFramework:        input.ichFramework }),
        ...(input.ichFrameworkNames   !== undefined && { ichFrameworkNames:   input.ichFrameworkNames }),
        ...(input.requirements        !== undefined && { requirements:        input.requirements        as unknown as object }),
        ...(input.referenceStyle      !== undefined && { referenceStyle:      input.referenceStyle }),
        ...(input.costLimitEnabled    !== undefined && { costLimitEnabled:    input.costLimitEnabled }),
        updatedBy: actorId,
      },
    })
    await this.mirrorRow(row)
    return row
  }

  /** The current version with these settings changed, as a new current version (updateCurrent on a used version). */
  private async nextVersionWith(
    current: NonNullable<Awaited<ReturnType<DocumentTypePolicyService['getCurrent']>>>,
    input: UpdatePolicyInput,
    actorId: string,
  ) {
    const { next, retired } = await this.prisma.$transaction(async (tx) => {
      const next = await tx.documentTypePolicy.create({
        data: {
          docType:             current.docType,
          version:             current.version + 1,
          isCurrent:           true,
          smePrompt:           current.smePrompt,
          bestPracticeDigest:  current.bestPracticeDigest as object,
          sectionRules:        current.sectionRules as object,
          templateId:          current.templateId,
          checklistTemplateId: current.checklistTemplateId,
          ichFramework:        current.ichFramework,
          ichFrameworkNames:   input.ichFrameworkNames ?? current.ichFrameworkNames,
          requirements:        (input.requirements ?? current.requirements) as object,
          referenceStyle:      input.referenceStyle ?? current.referenceStyle,
          costEstimateEnabled: current.costEstimateEnabled,
          costLimitEnabled:    input.costLimitEnabled ?? current.costLimitEnabled,
          ...carriedBuildPlan(current),
          createdBy:           actorId,
          updatedBy:           actorId,
        },
      })
      const retired = await tx.documentTypePolicy.update({
        where: { id: current.id },
        data: { isCurrent: false, supersededBy: next.id },
      })
      return { next, retired }
    })
    await this.mirrorRow(next)
    await this.mirrorRow(retired)
    return next
  }

  /** Retire the current policy. isCurrent flips to false; retiredAt +
   *  retiredBy + retireReason set. A later create() for the same docType
   *  is treated as a fresh re-introduction (starts at version 1). */
  async retire(docType: string, reason: string, actorId: string) {
    const current = await this.getCurrent(docType)
    if (!current) {
      throw new PolicyServiceError('no_current_policy', `No current policy for docType '${docType}'.`)
    }
    const row = await this.prisma.documentTypePolicy.update({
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

// --- typed error ---------------------------------------------------------

export type PolicyServiceErrorCode =
  | 'already_exists'
  | 'no_current_policy'
  | 'version_in_use'

/** Thrown by the service for 409 / 422 conditions. Routes map
 *  `code` onto the response; message goes into details. */
export class PolicyServiceError extends Error {
  constructor(public readonly code: PolicyServiceErrorCode, message: string) {
    super(message)
    this.name = 'PolicyServiceError'
  }
}

// Shape helper for bestPracticeDigest reads. Prisma returns Json as
// Prisma's JsonValue; routes + consumers want the structured type.
export function digestOf(row: { bestPracticeDigest: unknown }): BestPracticeDigest {
  return row.bestPracticeDigest as BestPracticeDigest
}

export function sectionRulesOf(row: { sectionRules: unknown }): SectionRules {
  return row.sectionRules as SectionRules
}

/** Settings that may change on a version documents already use: the change becomes the next version. */
const SETTING_KEYS: ReadonlySet<string> = new Set(['requirements', 'referenceStyle', 'costLimitEnabled', 'ichFrameworkNames'])

/** The build plan fields of a policy row, to copy onto its next version (nothing when it has none). */
function carriedBuildPlan(row: { buildPlan?: unknown; buildPlanSource?: unknown }): { buildPlan?: object; buildPlanSource?: object } {
  if (row.buildPlan == null) return {}
  return { buildPlan: row.buildPlan as object, ...(row.buildPlanSource != null ? { buildPlanSource: row.buildPlanSource as object } : {}) }
}
