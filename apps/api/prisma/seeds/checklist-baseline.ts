// Platform-level checklist baseline — one ChecklistTemplate per Module A
// deliverable type, each pre-loaded with the framework-mandatory items
// Admins should always see. Shipped in code (not an admin screen) so the
// compliance floor can't be edited mid-flight by accident.
//
// Idempotency rules:
//   - A platform baseline is a ChecklistTemplate with projectId=NULL.
//   - Keyed on (deliverableType, projectId=NULL, version=1).
//   - On re-run, items are reconciled by `(templateId, text)` — new items
//     are inserted, missing-from-code items left in place (we never delete
//     seeded rows on re-run because instance items may be referencing them).
//
// Scope (2026-11-27): Protocol-only. The seed previously shipped
// baseline checklists for 10 deliverable types (csr_full, csr_synopsis,
// protocol_amendment, ib, icf, safety_narrative, dsur,
// end-of-study-summary, patient_narrative, protocol). Removing a
// checklist template via admin UI didn't stick — the next deploy
// re-created it from this seed. Ship-list trimmed to Protocol only;
// additional checklists come in through the admin UI + persist in the
// DB only. Companion to the document-templates.ts trim of the same date.
//
// Called from prisma/seed.ts and from the standalone backfill script.

import type { PrismaClient } from '@prisma/client'
import { PROTOCOL_SME_CHECKLIST, PROTOCOL_SME_CHECKLIST_REASON } from './protocol-sme-checklist.js'
import { CSR_AI_PROMPT_VERSION, CSR_SME_CHECKLIST_REASON, loadCsrAiPrompt, loadCsrSmeChecklist } from './csr-ich-e3.js'

export interface BaselineItem {
  text: string
  framework: string                                   // e.g. "ICH E3", "21 CFR Part 11"
  frameworkMandatory?: boolean                        // default true
  ownerRaci: 'R' | 'A' | 'C' | 'I'
  // The five stages every document goes through (checklist/stage.ts). The old six names are still stored on older
  // templates and read as the stage they map to.
  stage: 'authoring' | 'review' | 'approval' | 'pending_signature' | 'final_document'
  autoCompleteOn?: 'submit_for_review' | 'crm_complete' | 'document_signed' | null
}

/**
 * Keyed by document type (DB form — underscored). Keep each type to the
 * minimum compliance floor; Admins add project-specific items on top.
 */
export const BASELINE_ITEMS: Record<string, BaselineItem[]> = {
  protocol: [
    { text: 'Protocol synopsis complete',                              framework: 'ICH E6',          ownerRaci: 'R', stage: 'authoring' },
    { text: 'Risk-based monitoring plan documented',                   framework: 'ICH E6',          ownerRaci: 'C', stage: 'authoring' },
    { text: 'Statistical considerations detailed',                     framework: 'ICH E9',          ownerRaci: 'C', stage: 'authoring' },
    { text: 'Investigator Brochure cross-referenced',                  framework: 'ICH E6',          ownerRaci: 'R', stage: 'authoring' },
    { text: 'Regulatory authority approval received',                  framework: 'ICH E6',          ownerRaci: 'A', stage: 'authoring' },
    { text: 'Cross-functional review complete',                        framework: 'SOP',             ownerRaci: 'C', stage: 'review', autoCompleteOn: 'crm_complete' },
    { text: 'Final approval signatures captured',                      framework: '21 CFR Part 11',  ownerRaci: 'A', stage: 'final_document', autoCompleteOn: 'document_signed' },
  ],
}

/**
 * Normalise deliverable-type keys so both hyphenated and underscored
 * spellings map to the same canonical key when looking up the baseline.
 */
export function normaliseDeliverableType(s: string): string {
  return s.replace(/-/g, '_')
}

export interface SeedBaselineOptions {
  /** User id to credit as createdBy / approvedBy on seeded rows. */
  actorId: string
}

export interface SeedBaselineReport {
  templatesTouched: number
  templatesCreated: number
  itemsCreated: number
  itemsPreserved: number
}

/**
 * Ensure a platform-baseline ChecklistTemplate (projectId=NULL, locked)
 * exists for every type in BASELINE_ITEMS, with its full item set. Items
 * are reconciled by text — new items are inserted; items already present
 * on a template are left alone (so instance snapshots can still FK to
 * them). Running this twice is a no-op.
 */
export async function seedChecklistBaseline(
  prisma: PrismaClient,
  opts: SeedBaselineOptions,
): Promise<SeedBaselineReport> {
  const report: SeedBaselineReport = {
    templatesTouched: 0,
    templatesCreated: 0,
    itemsCreated: 0,
    itemsPreserved: 0,
  }

  for (const [deliverableType, items] of Object.entries(BASELINE_ITEMS)) {
    const canonical = normaliseDeliverableType(deliverableType)
    report.templatesTouched++

    // Look up by (deliverableType=canonical, projectId=NULL, version=1).
    // The pre-existing fallback rows (projectId NULL by default on
    // post-migration DBs) are reused — we attach items to them rather than
    // creating a parallel baseline that'd leave the fallbacks dangling.
    let template = await prisma.checklistTemplate.findFirst({
      where: { deliverableType: canonical, projectId: null, version: 1 },
    })

    if (!template) {
      template = await prisma.checklistTemplate.create({
        data: {
          deliverableType: canonical,
          projectId: null,
          version: 1,
          effectiveDate: new Date(),
          changeReason: 'Platform baseline (phase 1 seed)',
          isCurrent: true,
          templateStatus: 'locked',
          approvedBy: opts.actorId,
          approvedAt: new Date(),
          createdBy: opts.actorId,
        },
      })
      report.templatesCreated++
    } else if (template.templateStatus !== 'locked' || !template.approvedAt) {
      // An older fallback (changeReason "Auto-created fallback…") gets
      // upgraded: still version 1, still projectId NULL, but now stamped
      // as the approved baseline so the Phase 2 gates can trust it.
      await prisma.checklistTemplate.update({
        where: { id: template.id },
        data: {
          changeReason: 'Platform baseline (phase 1 seed) — upgraded from fallback',
          templateStatus: 'locked',
          approvedBy: opts.actorId,
          approvedAt: new Date(),
          effectiveDate: template.effectiveDate ?? new Date(),
        },
      })
    }

    // Reconcile items by text (case-sensitive). Not using (templateId,
    // text) as a DB unique because a project override may legitimately
    // repeat an item text with different stage/ownerRaci; here we're
    // reconciling the SAME baseline against itself across re-runs.
    const existing = await prisma.checklistTemplateItem.findMany({
      where: { templateId: template.id },
      select: { text: true },
    })
    const have = new Set(existing.map(r => r.text))

    let sortOrder = (await prisma.checklistTemplateItem.aggregate({
      where: { templateId: template.id },
      _max: { sortOrder: true },
    }))._max.sortOrder ?? 0

    for (const item of items) {
      if (have.has(item.text)) {
        report.itemsPreserved++
        continue
      }
      sortOrder += 10
      await prisma.checklistTemplateItem.create({
        data: {
          templateId: template.id,
          text: item.text,
          framework: item.framework,
          frameworkMandatory: item.frameworkMandatory ?? true,
          ownerRaci: item.ownerRaci,
          stage: item.stage,
          autoCompleteOn: item.autoCompleteOn ?? null,
          sortOrder,
        },
      })
      report.itemsCreated++
    }
  }

  return report
}

// ---------------------------------------------------------------------------
// The SME's Protocol authoring checklist (protocol-sme-checklist.ts)
// ---------------------------------------------------------------------------

export interface SeedSmeChecklistReport {
  /** The template version created, or null when it was already loaded. */
  createdVersion: number | null
  itemsCreated: number
}

/**
 * Load the SME's 147-check Protocol authoring checklist as the next platform version of the Protocol
 * checklist, current and locked. Runs once: a platform Protocol template carrying
 * PROTOCOL_SME_CHECKLIST_REASON means it is already loaded, even if an admin has since moved on to a
 * newer version, so a later deploy never brings it back. Earlier versions stay, no longer current;
 * documents keep their own checklist and are offered the new one through the existing template update.
 */
export async function seedProtocolSmeChecklist(
  prisma: PrismaClient,
  opts: SeedBaselineOptions,
): Promise<SeedSmeChecklistReport> {
  const deliverableType = 'protocol'
  const loaded = await prisma.checklistTemplate.findFirst({
    where:  { deliverableType, projectId: null, changeReason: PROTOCOL_SME_CHECKLIST_REASON },
    select: { id: true },
  })
  if (loaded) return { createdVersion: null, itemsCreated: 0 }

  return prisma.$transaction(async (tx) => {
    const latest = await tx.checklistTemplate.aggregate({
      where: { deliverableType, projectId: null },
      _max:  { version: true },
    })
    const version = (latest._max.version ?? 0) + 1
    const now = new Date()
    await tx.checklistTemplate.updateMany({
      where: { deliverableType, projectId: null, isCurrent: true },
      data:  { isCurrent: false },
    })
    const template = await tx.checklistTemplate.create({
      data: {
        deliverableType,
        projectId: null,
        version,
        effectiveDate: now,
        changeReason: PROTOCOL_SME_CHECKLIST_REASON,
        isCurrent: true,
        templateStatus: 'locked',
        approvedBy: opts.actorId,
        approvedAt: now,
        createdBy: opts.actorId,
      },
    })
    await tx.checklistTemplateItem.createMany({
      data: PROTOCOL_SME_CHECKLIST.map((item, i) => ({
        templateId: template.id,
        text: item.text,
        framework: item.framework,
        frameworkMandatory: item.mandatory,
        ownerRaci: 'R',
        stage: 'authoring',
        autoCompleteOn: null,
        groupLabel: item.group,
        itemNumber: item.number,
        sortOrder: (i + 1) * 10,
      })),
    })
    return { createdVersion: version, itemsCreated: PROTOCOL_SME_CHECKLIST.length }
  }, { timeout: 60_000 })
}

// ---------------------------------------------------------------------------
// The SME's CSR authoring + QC + approval checklist (csr-ich-e3.ts loader +
// docs/csr/csr-checklist-ich-e3.json source). 182 items × 21 groups ×
// 3 stages (authoring, qc, approval) × mixed RACI × 42 auto-complete triggers.
// ---------------------------------------------------------------------------

/**
 * Load the SME's 182-check CSR authoring + QC + approval checklist as the next platform version
 * of the csr_full checklist, current and locked. Idempotent: a platform csr_full template carrying
 * CSR_SME_CHECKLIST_REASON means it is already loaded, so a later deploy is a no-op. Earlier
 * versions are preserved (document instances may be referencing them).
 */
export async function seedCsrSmeChecklist(
  prisma: PrismaClient,
  opts: SeedBaselineOptions,
): Promise<SeedSmeChecklistReport> {
  const deliverableType = 'csr_full'
  const items = loadCsrSmeChecklist()
  const loaded = await prisma.checklistTemplate.findFirst({
    where:  { deliverableType, projectId: null, changeReason: CSR_SME_CHECKLIST_REASON },
    select: { id: true },
  })
  if (loaded) return { createdVersion: null, itemsCreated: 0 }

  return prisma.$transaction(async (tx) => {
    const latest = await tx.checklistTemplate.aggregate({
      where: { deliverableType, projectId: null },
      _max:  { version: true },
    })
    const version = (latest._max.version ?? 0) + 1
    const now = new Date()
    await tx.checklistTemplate.updateMany({
      where: { deliverableType, projectId: null, isCurrent: true },
      data:  { isCurrent: false },
    })
    const template = await tx.checklistTemplate.create({
      data: {
        deliverableType,
        projectId: null,
        version,
        effectiveDate: now,
        changeReason: CSR_SME_CHECKLIST_REASON,
        isCurrent: true,
        templateStatus: 'locked',
        approvedBy: opts.actorId,
        approvedAt: now,
        createdBy: opts.actorId,
      },
    })
    await tx.checklistTemplateItem.createMany({
      data: items.map((item, i) => ({
        templateId: template.id,
        text: item.text,
        framework: item.framework,
        frameworkMandatory: item.mandatory,
        ownerRaci: item.ownerRaci,
        stage: item.stage,
        autoCompleteOn: item.autoCompleteOn,
        groupLabel: item.group,
        itemNumber: item.number,
        sortOrder: (i + 1) * 10,
      })),
    })
    return { createdVersion: version, itemsCreated: items.length }
  }, { timeout: 60_000 })
}

// ---------------------------------------------------------------------------
// The CSR AI drafter prompt (csr-ich-e3.ts loader + docs/csr/csr-ai-prompt-ich-e3.md
// source). Mirrors how the Protocol AI prompt was shipped via migration 73 but as a
// TS-loader pattern so the prompt body is reviewable in docs/csr/ alongside the
// template + checklist, and admins can supersede it later via the Admin → AI Prompts
// screen without a schema change.
// ---------------------------------------------------------------------------

export interface SeedCsrAiPromptReport {
  /** The record version written, or null when the prompt was already loaded. */
  createdVersion: number | null
  bodyChars:      number
}

/** Load the SME-approved CSR AI prompt. Idempotent: a docType=csr_full, version=1,
 *  status=approved row means it is already loaded, so later deploys are no-ops.
 *  Earlier versions are preserved so document briefs can still back-reference them. */
export async function seedCsrAiPrompt(
  prisma: PrismaClient,
  opts: SeedBaselineOptions,
): Promise<SeedCsrAiPromptReport> {
  const seed = loadCsrAiPrompt()

  const loaded = await prisma.aiPromptRecord.findUnique({
    where:  { docType_version: { docType: seed.docType, version: seed.version } },
    select: { id: true, body: true },
  }).catch(() => null)
  if (loaded) return { createdVersion: null, bodyChars: seed.body.length }

  // The uniqueness is on (docType, version); if version N doesn't exist, insert it.
  // Demote any currently-approved csr_full row to superseded first so only one is
  // "approved" at a time — matches how migration 73 seeds the Protocol prompt.
  const now = new Date()
  await prisma.$transaction(async (tx) => {
    const current = await tx.aiPromptRecord.findFirst({
      where:  { docType: seed.docType, status: 'approved' },
      select: { id: true },
    })
    if (current) {
      await tx.aiPromptRecord.update({
        where: { id: current.id },
        data:  { status: 'superseded', retiredAt: now, retireReason: `Superseded by v${seed.version} (CSR SME prompt seed)` },
      })
    }
    await tx.aiPromptRecord.create({
      data: {
        id:                `csr_full-v${seed.version}`,
        docType:           seed.docType,
        version:           seed.version,
        status:            seed.status,
        body:              seed.body,
        sectionRules:      seed.sectionRules,
        crossCuttingRules: seed.crossCuttingRules,
        effectiveDate:     now,
        approvedBy:        opts.actorId,
        approvedAt:        now,
        createdBy:         opts.actorId,
        updatedBy:         opts.actorId,
      },
    })
  }, { timeout: 60_000 })

  return { createdVersion: CSR_AI_PROMPT_VERSION, bodyChars: seed.body.length }
}
