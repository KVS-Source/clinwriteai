// Dual-write mirror for the one-release deprecation window of the
// policy consolidation (migration 126, 2026-12-04). Every legacy
// per-module service (DocumentTypePolicyService, PublicationType
// PolicyService, etc.) calls these helpers right after its own
// create/update/bump/retire so the unified `policies` / `ai_prompts` /
// `best_practices` tables stay in lock-step with the legacy writes.
//
// Why dual-write + not DB triggers: the unified tables fold the
// module-specific columns into a JSONB `moduleSpecific` payload, which
// a trigger could do but at the cost of hiding business logic in the
// database. Dual-write keeps the transformation visible + unit-testable.
// All mirror writes are UPSERT-shaped (`upsert` or `updateMany ... create`)
// so a mirror that's stale for whatever reason heals on the next write.
//
// Non-fatal on failure: the mirror is best-effort. If a mirror write
// throws, the legacy mutation already succeeded and the legacy table
// has the authoritative row; the caller logs + moves on. A follow-up
// reconciliation job (to be scheduled with the legacy drop) can catch
// any mirror rows that fell out of sync.

import type { PrismaClient, Prisma } from '@prisma/client'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'

// ---------------------------------------------------------------- policies

/** Shape of a legacy policy row at the point its service returns. Only
 *  carries the fields the mirror needs; each legacy service passes its
 *  own row shape through. moduleSpecific is per-module (see migration
 *  126 header for the per-module keys). */
export interface LegacyPolicyRow {
  id:                   string
  docType:              string
  version:              number
  isCurrent:            boolean
  templateId:           string | null
  checklistTemplateId:  string | null
  smePrompt:            string
  bestPracticeDigest:   unknown
  sectionRules:         unknown
  requirements:         unknown
  effectiveDate:        Date
  retiredAt:            Date | null
  retiredBy:            string | null
  retireReason:         string | null
  supersededBy:         string | null
  createdBy:            string
  updatedBy:            string | null                                   // CW has NULL on older rows
  createdAt:            Date
  updatedAt:            Date
  moduleSpecific:       Record<string, unknown>                          // caller builds this from its own columns
}

export async function mirrorPolicyRow(
  prisma: PrismaClient,
  moduleKey: ModuleKey,
  row: LegacyPolicyRow,
): Promise<void> {
  const data = {
    moduleKey,
    docType:             row.docType,
    version:             row.version,
    isCurrent:           row.isCurrent,
    templateId:          row.templateId,
    checklistTemplateId: row.checklistTemplateId,
    smePrompt:           row.smePrompt,
    bestPracticeDigest:  (row.bestPracticeDigest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
    sectionRules:        (row.sectionRules       ?? {})                  as unknown as Prisma.InputJsonValue,
    requirements:        row.requirements as unknown as Prisma.InputJsonValue,
    moduleSpecific:      (row.moduleSpecific ?? {}) as unknown as Prisma.InputJsonValue,
    effectiveDate:       row.effectiveDate,
    retiredAt:           row.retiredAt,
    retiredBy:           row.retiredBy,
    retireReason:        row.retireReason,
    supersededBy:        row.supersededBy,
    createdBy:           row.createdBy,
    updatedBy:           row.updatedBy ?? row.createdBy,
    createdAt:           row.createdAt,
    updatedAt:           row.updatedAt,
  }
  await prisma.policy.upsert({
    where:  { id: row.id },
    create: { id: row.id, ...data },
    update: data,
  })
}

// ---------------------------------------------------------------- ai_prompts

export interface LegacyAiPromptRow {
  id:                 string
  docType:            string
  version:            number
  status:             string
  smePrompt:          string
  sectionRules:       unknown
  crossCuttingRules?: unknown                                            // only Module A legacy has this column
  supersededBy:       string | null
  effectiveDate:      Date | null
  retiredAt:          Date | null
  retireReason:       string | null
  approvedBy:         string | null
  approvedAt:         Date | null
  createdBy:          string
  updatedBy:          string
  createdAt:          Date
  updatedAt:          Date
}

export async function mirrorAiPromptRow(
  prisma: PrismaClient,
  moduleKey: ModuleKey,
  row: LegacyAiPromptRow,
): Promise<void> {
  const data = {
    moduleKey,
    docType:           row.docType,
    version:           row.version,
    status:            row.status,
    smePrompt:         row.smePrompt,
    sectionRules:      (row.sectionRules ?? {}) as unknown as Prisma.InputJsonValue,
    crossCuttingRules: (row.crossCuttingRules ?? []) as unknown as Prisma.InputJsonValue,
    supersededBy:      row.supersededBy,
    effectiveDate:     row.effectiveDate,
    retiredAt:         row.retiredAt,
    retireReason:      row.retireReason,
    approvedBy:        row.approvedBy,
    approvedAt:        row.approvedAt,
    createdBy:         row.createdBy,
    updatedBy:         row.updatedBy,
    createdAt:         row.createdAt,
    updatedAt:         row.updatedAt,
  }
  await prisma.aiPrompt.upsert({
    where:  { id: row.id },
    create: { id: row.id, ...data },
    update: data,
  })
}

// ------------------------------------------------------------- best_practices

export interface LegacyBestPracticeRow {
  id:             string
  docType:        string
  version:        number
  status:         string
  digest:         unknown
  sourcePdfId:    string | null
  distilledAt:    Date | null
  distilledModel: string | null
  supersededBy:   string | null
  effectiveDate:  Date | null
  retiredAt:      Date | null
  retireReason:   string | null
  approvedBy:     string | null
  approvedAt:     Date | null
  createdBy:      string
  updatedBy:      string
  createdAt:      Date
  updatedAt:      Date
}

export async function mirrorBestPracticeRow(
  prisma: PrismaClient,
  moduleKey: ModuleKey,
  row: LegacyBestPracticeRow,
): Promise<void> {
  const data = {
    moduleKey,
    docType:        row.docType,
    version:        row.version,
    status:         row.status,
    digest:         (row.digest ?? { principles: [] }) as unknown as Prisma.InputJsonValue,
    sourcePdfId:    row.sourcePdfId,
    distilledAt:    row.distilledAt,
    distilledModel: row.distilledModel,
    supersededBy:   row.supersededBy,
    effectiveDate:  row.effectiveDate,
    retiredAt:      row.retiredAt,
    retireReason:   row.retireReason,
    approvedBy:     row.approvedBy,
    approvedAt:     row.approvedAt,
    createdBy:      row.createdBy,
    updatedBy:      row.updatedBy,
    createdAt:      row.createdAt,
    updatedAt:      row.updatedAt,
  }
  await prisma.bestPractice.upsert({
    where:  { id: row.id },
    create: { id: row.id, ...data },
    update: data,
  })
}

// ---- safe-wrapper -------------------------------------------------------

/** Wraps a mirror call in a try/catch so a mirror failure never fails the
 *  legacy mutation. Logs via the provided logger; callers pass their
 *  Fastify / worker log. Non-fatal by design. */
export async function safeMirror(
  op: () => Promise<void>,
  log: { warn(obj: object, msg: string): void },
  context: Record<string, unknown>,
): Promise<void> {
  try { await op() }
  catch (err) {
    log.warn({ ...context, err: err instanceof Error ? err.message : String(err) }, 'policy-sync mirror write failed (non-fatal)')
  }
}
