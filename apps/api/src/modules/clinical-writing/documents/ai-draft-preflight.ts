// AI-draft preflight.
//
// Before kicking off an initial draft, verify every input the worker
// needs is actually available. When anything is missing we return a
// structured issue list (code + human message + fix path) so the UI
// can open the AI Debug panel with actionable blockers instead of
// surfacing a generic modal / toast.
//
// Blockers (severity 'block' — Continue button stays disabled until fixed):
//   - ai_not_configured     → no Anthropic key + stub mode off
//   - no_policy_for_doctype → no current DocumentTypePolicy for this doc type
//   - no_template           → policy.requirements.requireTemplate but no template resolves
//   - no_checklist          → policy exists but no platform checklist resolves
//                             (pinned id missing OR no locked baseline for doc type)
//   - no_sources            → zero DocumentSource rows attached
//                             (only when policy.requirements.requireSources)
//   - all_sources_dropped   → sources attached but all would be dropped
//                             (not PDF / Word / text, exceeds cap, not confirmed, virus-failed)
//   - no_evidence_sources   → sources attached but every one is an example
//                             (facts come only from evidence — source-check.ts)
//   - no_purpose            → policy.requirements.requirePurpose but
//                             document.aiInstructions is blank
//
// Pure read function: never writes. Callers (preflight route, start
// route, document-create flow) use the result to gate enqueue.

import type { PrismaClient } from '@prisma/client'
import { resolvePolicyAssets } from '../../platform/document-type-policy/resolve-assets.js'
import { resolveAnthropicKey } from '../../platform/ai-gateway/resolve-anthropic-key.js'
import { stubAllowed } from '../../platform/ai-gateway/service.js'
import { requirementsOf } from '../../platform/document-type-policy/schema.js'
import { sourceKind } from './source-inspect.js'

export type PreflightIssueCode =
  | 'ai_not_configured'
  | 'no_policy_for_doctype'
  | 'no_template'
  | 'no_checklist'
  | 'no_sources'
  | 'all_sources_dropped'
  | 'no_evidence_sources'
  | 'no_purpose'
  // Distillation gate (user-agreed 2026-12-10, Commit 3a). Every attached
  // source must have an approved SourceDistillation + a populated parsedContent
  // before the drafter runs. A blocker here opens the Distillations UI so the
  // user can see the status + hit the Retry button.
  | 'source_parse_pending'
  | 'source_parse_failed'
  | 'source_distillation_pending'
  | 'source_distillation_awaiting_review'
  | 'source_distillation_failed'
  | 'source_distillation_rejected'

export interface PreflightIssue {
  code:     PreflightIssueCode
  severity: 'block'
  message:  string
  fixPath?: string
}

export interface PreflightResult {
  ok:     boolean
  issues: PreflightIssue[]
}

/** Matches the worker's size cap (ai-initial-draft.ts). */
const MAX_SOURCE_BYTES = 20 * 1024 * 1024

export async function computeDraftPreflight(
  prisma:     PrismaClient,
  documentId: string,
): Promise<PreflightResult> {
  const doc = await prisma.document.findUnique({
    where:  { id: documentId },
    select: { id: true, type: true, projectId: true, smePrompt: true, deletedAt: true },
  })
  if (!doc || doc.deletedAt) {
    return { ok: false, issues: [] }
  }

  const issues: PreflightIssue[] = []

  // 1. AI engine configured (or stub mode is on for dev/CI).
  const anthropicKey = await resolveAnthropicKey(prisma)
  if (!anthropicKey && !stubAllowed()) {
    issues.push({
      code:     'ai_not_configured',
      severity: 'block',
      message:  'No AI engine is configured for this deployment. Set up an engine in Admin before drafting.',
      // The Admin panel's AI engine tab (there is no /admin/ai-engines page in the app).
      fixPath:  '/admin?tab=ai-engine',
    })
  }

  // 2. Policy exists for this doc type. Everything else is read from the
  //    policy's `requirements` block so PMs can switch each check off per
  //    doc type without re-deploying the server.
  const normalisedType = doc.type.replace(/-/g, '_')
  const policy = await prisma.documentTypePolicy.findFirst({
    where:  { docType: normalisedType, isCurrent: true, retiredAt: null },
    select: {
      id: true, docType: true,
      templateId: true, checklistTemplateId: true,
      ichFramework: true, ichFrameworkNames: true,
      requirements: true,
    },
  })
  if (!policy) {
    issues.push({
      code:     'no_policy_for_doctype',
      severity: 'block',
      message:  `No policy is anchored for doc type '${normalisedType}'. Anchor one in Master Library → Policies before drafting.`,
      fixPath:  '/master-library/policies',
    })
    // Without a policy we can't read requirements, so stop checking now;
    // the policy anchor is what unblocks the rest.
    return { ok: false, issues }
  }

  const requirements = requirementsOf(policy)
  const assets       = await resolvePolicyAssets(prisma, policy)

  // 3. Template resolves (pinned or auto-matched) — only when the PM
  //    requires it on this doc type.
  if (requirements.requireTemplate && assets.template.effective === 'none') {
    issues.push({
      code:     'no_template',
      severity: 'block',
      message:  `No template resolves for doc type '${normalisedType}'. Lock one in Master Library → Templates, or pin an existing template on the policy.`,
      fixPath:  '/master-library/templates',
    })
  }

  // 4. Checklist resolves. Always checked — the compliance appendix the
  //    final-PDF renderer stamps needs a baseline to measure against.
  if (assets.checklist.effective === 'none') {
    issues.push({
      code:     'no_checklist',
      severity: 'block',
      message:  `No platform checklist resolves for doc type '${normalisedType}'. Lock one in Master Library → Checklists before drafting.`,
      fixPath:  '/master-library/checklists',
    })
  }

  // 5. Sources attached + at least one usable — only when required.
  if (requirements.requireSources) {
    // Pool 1: project-local uploads (DocumentSource)
    const sourceLinks = await prisma.documentSource.findMany({
      where:  { documentId },
      select: { uploadId: true, role: true },
    })
    // Pool 2: Master Library picks (DocumentMasterSource, migration 137). Guarded for the
    // handful of unit-test mocks that still shape Prisma without the new delegate.
    const masterLinks = prisma.documentMasterSource
      ? await prisma.documentMasterSource.findMany({
          where:  { documentId },
          select: { librarySectionId: true, role: true },
        })
      : []
    if (sourceLinks.length === 0 && masterLinks.length === 0) {
      issues.push({
        code:     'no_sources',
        severity: 'block',
        message:  'No source documents are attached. The drafter grounds every section on the attached sources — add at least one before drafting.',
        fixPath:  `/projects/${doc.projectId}/clinical-writing/documents/${documentId}#sources`,
      })
    } else {
      const uploads = sourceLinks.length ? await prisma.documentUpload.findMany({
        where:  { id: { in: sourceLinks.map(l => l.uploadId) } },
        select: {
          id: true, contentType: true, fileSizeBytes: true, fileName: true,
          status: true, virusScanStatus: true,
        },
      }) : []
      // The drafter reads PDF, Word (.docx) and plain-text files.
      const uploadUsable = uploads.some(u => {
        return u.status === 'confirmed'
            && u.virusScanStatus !== 'failed'
            && sourceKind(u.fileName ?? '', u.contentType) !== 'other'
            && u.fileSizeBytes <= MAX_SOURCE_BYTES
      })
      // Master Library docs are always readable PDFs/Word when they were accepted by the library
      // upload path (library/routes.ts rejects unparseable files up front); any master pick counts
      // as a usable source for this check.
      const usable = uploadUsable || masterLinks.length > 0
      if (!usable) {
        issues.push({
          code:     'all_sources_dropped',
          severity: 'block',
          message:  'Every attached source was dropped by the drafter (not a PDF, Word or text file, too large, or not yet confirmed). Attach a usable source before drafting.',
          fixPath:  `/projects/${doc.projectId}/clinical-writing/documents/${documentId}#sources`,
        })
      } else {
        const allExample = [...sourceLinks, ...masterLinks].every(l => l.role === 'example')
        if (allExample) {
          issues.push({
            code:     'no_evidence_sources',
            severity: 'block',
            message:  'Every attached source is marked as an example, so the drafter has no facts about this study. Mark this study’s own documents as evidence.',
            fixPath:  `/projects/${doc.projectId}/clinical-writing/documents/${documentId}#sources`,
          })
        }
      }
    }
  }

  // 6. Purpose (= Create wizard's "Instructions for the AI drafter"
  //    field) — only when the policy requires it. Stored on
  //    document.smePrompt.
  if (requirements.requirePurpose && !doc.smePrompt?.trim()) {
    issues.push({
      code:     'no_purpose',
      severity: 'block',
      message:  "The document's purpose is required for this doc type — open AI instructions in the editor header and describe what this document is for.",
      fixPath:  `/projects/${doc.projectId}/clinical-writing/documents/${documentId}#purpose`,
    })
  }

  // 7. Distillation gate (Commit 3a, 2026-12-10). Per user's design: the
  //    drafter MUST consume approved SourceDistillation + parsedContent,
  //    never the raw PDF. Any attached source that hasn't completed both
  //    pipelines blocks the draft. The Distillations tab in Master Library
  //    is the resolution surface; we link straight to it.
  if (requirements.requireSources) {
    await addDistillationBlockers(prisma, documentId, doc.projectId ?? '', issues)
  }

  return { ok: issues.length === 0, issues }
}

async function addDistillationBlockers(
  prisma:     PrismaClient,
  documentId: string,
  projectId:  string,
  issues:     PreflightIssue[],
): Promise<void> {
  const links = await prisma.documentSource.findMany({
    where:  { documentId },
    select: { uploadId: true },
  })
  if (links.length === 0) return
  const uploads = await prisma.documentUpload.findMany({
    where:  { id: { in: links.map(l => l.uploadId) } },
    select: {
      id: true, fileName: true, sourceKind: true, contentType: true, contentHash: true,
      parsedContent: true, status: true,
    },
  })
  const distillationsFix = `/master-library/documents#distillations`
  for (const u of uploads) {
    if (u.status !== 'confirmed') continue
    if ((u.contentType ?? '').toLowerCase() !== 'application/pdf') continue   // non-PDFs don't distill

    // Parse status (Commit 1 — parsedContent JSONB cache).
    const parsed = u.parsedContent as unknown as { parseError?: string | null; pages?: unknown[] } | null
    if (parsed === null) {
      issues.push({
        code:     'source_parse_pending',
        severity: 'block',
        message:  `Source "${u.fileName}" is still being parsed. Try again in a few seconds.`,
        fixPath:  distillationsFix,
      })
      continue
    }
    if (parsed && parsed.parseError) {
      issues.push({
        code:     'source_parse_failed',
        severity: 'block',
        message:  `Source "${u.fileName}" could not be parsed (${parsed.parseError}). Re-parse from the Distillations tab.`,
        fixPath:  distillationsFix,
      })
      continue
    }

    // Distillation status (Commit 2a/2b/2c — SourceDistillation). Only
    // required when the source has a kind (evidence/example).
    if (u.sourceKind !== 'evidence' && u.sourceKind !== 'example') continue
    if (!u.contentHash) continue

    const dist = await prisma.sourceDistillation.findFirst({
      where:   { sourceContentHash: u.contentHash, kind: u.sourceKind },
      orderBy: { updatedAt: 'desc' },
    })
    if (!dist || dist.status === 'distilling') {
      issues.push({
        code:     'source_distillation_pending',
        severity: 'block',
        message:  `Source "${u.fileName}" is still being distilled. Try again in ~30 seconds.`,
        fixPath:  distillationsFix,
      })
    } else if (dist.status === 'awaiting_review') {
      issues.push({
        code:     'source_distillation_awaiting_review',
        severity: 'block',
        message:  `Source "${u.fileName}" distillation needs review. Approve or re-parse from the Distillations tab.`,
        fixPath:  distillationsFix,
      })
    } else if (dist.status === 'failed') {
      issues.push({
        code:     'source_distillation_failed',
        severity: 'block',
        message:  `Source "${u.fileName}" distillation failed (${dist.failureReason ?? 'unknown'}). Re-parse from the Distillations tab.`,
        fixPath:  distillationsFix,
      })
    } else if (dist.status === 'rejected') {
      issues.push({
        code:     'source_distillation_rejected',
        severity: 'block',
        message:  `Source "${u.fileName}" distillation was rejected. Re-parse from the Distillations tab or detach the source.`,
        fixPath:  distillationsFix,
      })
    }
    // status='approved' or 'superseded' → no blocker (approved rows are usable;
    // superseded means a newer row replaced it, which the drafter picks up).
  }
  void projectId  // kept for future fixPath variants that need the project route
}
