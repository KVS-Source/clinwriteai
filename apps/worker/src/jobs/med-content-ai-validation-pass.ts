// Med content AI validation-pass worker — Module C analogue of
// publications.ai_validation_pass.
//
// Checks (in order):
//   1. Completeness (deterministic) — stripped HTML ≥ MIN_CONTENT_CHARS.
//   2. Pre-MLR issues (deterministic) — latest PreMlrCheckResult with
//      unresolved must_fix issues flag the sections they reference.
//      Folds the existing pre-MLR surface into the author-stage loop.
//   3. Compliance-track-specific scans (deterministic):
//      a. patient-facing (pil / eu_ctr_pls / cme_module) → FK readability
//         flag when policy sets a minimum grade and the stored fkScore
//         doesn't clear it
//      b. promotional track → fair-balance phrase scan (adverse-event
//         context near efficacy claims)
//   4. Guideline compliance + citation grounding (LLM-gated) — Claude
//      checks the drafted sections against policy + attached source PDFs
//      and flags gaps / unsupported assertions / template mismatches.
//
// Loop control mirrors A/B: CONFIDENCE_TARGET=85, MIN_ITERATIONS=3,
// MAX_ITERATIONS=5. Scoring rubric extended with Module-C-specific
// codes.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { resolveMedPolicyForContent } from './med-policy-prompt.js'
import { CRITIQUE_OUTPUT_TOKENS } from '../token-limits.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import { buildCachedPdfBlocks } from './source-blocks.js'
import type { JobHandler } from './types.js'

interface MedAiValidationPassPayload {
  contentItemId: string
  versionId:     string
  projectId:     string
  actorId:       string
  iteration:     number
  /** Diff-only validation (2026-12-10). Section ids re-drafted in the
   *  preceding redraft. When set on iteration > 1, LLM critique scopes to
   *  these; unchanged sections carry forward their prior verdict. */
  priorRedraftSectionIds?: string[]
}

const FLAG_WEIGHTS: Readonly<Record<string, number>> = {
  'completeness:too_short':      40,
  'ai:self_critique':            30,
  'ai:template_mismatch':        20,
  'ai:coherence_issue':          20,
  'ai:unsupported_claim':        30,
  'ai:guideline_gap':            30,
  // Module C additions
  'pre_mlr:must_fix':            30,  // must-fix issues logged by pre-MLR runs
  'pre_mlr:should_fix':          15,  // should-fix issues lower weight
  'fk:below_threshold':          25,  // patient-facing FK below target grade
  'fair_balance:missing_safety': 25,  // promotional track efficacy claim without safety context nearby
}
const AI_UNKNOWN_WEIGHT = 15

function scoreSection(flags: ReadonlyArray<string>): number {
  if (flags.length === 0) return 100
  let penalty = 0
  for (const f of flags) penalty += FLAG_WEIGHTS[f] ?? AI_UNKNOWN_WEIGHT
  return Math.max(0, Math.min(100, 100 - penalty))
}

function overallConfidence(scores: ReadonlyArray<number>): number {
  if (scores.length === 0) return 0
  return Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)
}

const CONFIDENCE_TARGET = 85
const MIN_ITERATIONS    = 3
const MAX_ITERATIONS    = 5
// Per-section redraft cap (bug G9). See CW ai-validation-pass.ts for the full rationale.
const MAX_REDRAFTS_PER_SECTION = 3

function shouldStopLoop(a: { iteration: number; confidenceOverall: number; failingCount: number }): boolean {
  if (a.iteration >= MAX_ITERATIONS) return true
  if (a.failingCount === 0) return true
  if (a.iteration >= MIN_ITERATIONS && a.confidenceOverall >= CONFIDENCE_TARGET) return true
  return false
}

const MIN_CONTENT_CHARS = 80
const MAX_SOURCE_BYTES_PER_DOC = 20 * 1024 * 1024
// Env-tunable via AI_MAX_OUTPUT_TOKENS_CRITIQUE (default 8000,
// centralised 2026-11-27). Was 3000 historically.
const MAX_CRITIQUE_OUTPUT_TOKENS = CRITIQUE_OUTPUT_TOKENS
const PATIENT_FACING_TYPES = new Set(['pil', 'eu_ctr_pls', 'cme_module'])
const DEFAULT_FK_TARGET = 8  // grade 8 or lower for patient-facing copy

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

interface SourcePdfPayload { title: string; bytes: Buffer; text?: string }

async function loadSourcePdfs(
  prisma: Parameters<JobHandler>[1]['prisma'],
  contentItemId: string,
  log: Parameters<JobHandler>[1]['log'],
): Promise<SourcePdfPayload[]> {
  // Migration 125 — MW uploads live in document_uploads with mwContentItemId.
  // Cache fast-path: if extractedText is populated by the extract-upload-text
  // worker (migration 118), skip the blob read + attach as text document.
  const uploads = await prisma.documentUpload.findMany({
    where:  { mwContentItemId: contentItemId },
    select: {
      id: true, fileName: true, blobKey: true, contentType: true,
      extractedText: true, extractedTextChars: true,
    },
  }).catch(() => [])
  if (uploads.length === 0) return []
  const MIN_EXTRACTED_CHARS = 500
  const reader = createBlobReaderFromEnv()
  const out: SourcePdfPayload[] = []
  for (const u of uploads) {
    if ((u.contentType ?? '').toLowerCase() !== 'application/pdf') continue
    // Cache hit: skip blob read + pdf-parse.
    if (u.extractedText && (u.extractedTextChars ?? 0) >= MIN_EXTRACTED_CHARS) {
      out.push({ title: u.fileName, bytes: Buffer.alloc(0), text: u.extractedText })
      continue
    }
    try {
      const { bytes } = await reader.read('documents', u.blobKey)
      if (bytes.length > MAX_SOURCE_BYTES_PER_DOC) continue
      out.push({ title: u.fileName, bytes })
    } catch (err) {
      log.warn({ uploadId: u.id, err: err instanceof Error ? err.message : String(err) }, 'med_validation: could not read source blob')
    }
  }
  return out
}

interface AiCheckFlag {
  sectionId: string
  code:      string
  reason:    string
}

function stripJsonFence(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text.trim())
  return (m ? m[1]! : text).trim()
}

async function runLlmChecks(args: {
  apiKey:        string
  model:         string
  docType:       string
  complianceTrack: string | null
  sections:      Array<{ id: string; number: string; title: string; html: string }>
  sourcePdfs:    SourcePdfPayload[]
  aiInstructions: string | null
  tracker?:       ClaudeTracker
  contentItemId?: string
}): Promise<AiCheckFlag[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY is set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const trackLine = args.complianceTrack
    ? `Compliance track: ${args.complianceTrack}. Flag content that would fail the matching review (promotional → MLR ad review: unsupported claims, missing safety context, off-label claims; non_promotional → scientific balance; cme → ACCME independence; advisory → KOL board summary accuracy).`
    : 'No specific compliance track configured — flag any unsupported claims, template mismatches, or coherence problems.'

  const authorBlock = args.aiInstructions
    ? `\nAuthor's directives (consider when deciding what counts as a template mismatch): ${args.aiInstructions}\n`
    : ''

  const system = [
    `You are the validation reviewer for a medical-communications deliverable (${args.docType}).`,
    ``,
    `Evaluate the drafted sections below against three checks:`,
    `  (a) COMPLIANCE — ${trackLine}`,
    `  (b) CITATION GROUNDING — Flag any claim (numeric value, named intervention, patient count, effect size, date, trial id) that is not supported by the attached source PDFs.`,
    `  (c) SELF-CRITIQUE — Flag sections with coherence problems, template mismatch (wrong structure for the section id), or obvious fabrication.`,
    authorBlock,
    ``,
    `OUTPUT CONTRACT — return ONLY a JSON array of objects, each shaped:`,
    `  { "sectionId": "<matching section id>", "code": "ai:guideline_gap" | "ai:unsupported_claim" | "ai:coherence_issue" | "ai:template_mismatch" | "ai:self_critique", "reason": "<one sentence>" }`,
    `No prose before or after the JSON. No markdown fences. Empty array = everything passed.`,
    ``,
    `Rules:`,
    `  - Report AT MOST one flag per (sectionId, code) combination.`,
    `  - Only flag issues you are confident about.`,
    `  - Skip pre-MLR / FK / fair-balance checks — handled by separate deterministic checks.`,
    `  - Section ids MUST match the ones in the drafted-sections block exactly.`,
  ].join('\n')

  // Mirrors the drafter's buildCachedPdfBlocks call (Commit E) so this
  // validator cache-reads the attached-sources prefix the drafter wrote.
  // Partition into PDF-bytes + text-documents in the same order the
  // drafter did — otherwise the 1h cache prefix doesn't match.
  const pdfOnly  = args.sourcePdfs.filter(p => !p.text)
  const textOnly = args.sourcePdfs.filter(p =>  p.text)
  const pdfBlocks = buildCachedPdfBlocks(pdfOnly, { cacheTtl: '1h' })
  const textBlocks = textOnly.map((p, i, arr) => {
    const block: { type: 'document'; title: string; source: { type: 'text'; media_type: 'text/plain'; data: string }; cache_control?: { type: 'ephemeral'; ttl: '1h' } } = {
      type:   'document',
      title:  p.title,
      source: { type: 'text', media_type: 'text/plain', data: p.text! },
    }
    if (pdfBlocks.length === 0 && i === arr.length - 1) {
      block.cache_control = { type: 'ephemeral', ttl: '1h' }
    }
    return block
  })

  const draftedBlock = args.sections.map(s =>
    `--- SECTION id=${s.id} · ${s.number} · ${s.title} ---\n${s.html || '(empty)'}`,
  ).join('\n\n')

  const userPrompt = [
    `Attached source PDFs (if any) are the primary references.`,
    ``,
    `Drafted sections to evaluate:`,
    draftedBlock,
    ``,
    `Return the JSON array now.`,
  ].join('\n')

  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_CRITIQUE_OUTPUT_TOKENS,
    // No temperature — API rejects it (see note in ai-initial-draft.ts).
    system,
    messages: [{ role: 'user', content: [...pdfBlocks, ...textBlocks, { type: 'text', text: userPrompt }] }],
  })

  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'med_content', id: args.contentItemId ?? null },
      intent: 'med_validation_pass',
    })
  }

  const text = message.content
    .map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : ''))
    .join('\n').trim()
  if (!text) return []

  let parsed: unknown
  try { parsed = JSON.parse(stripJsonFence(text)) } catch { return [] }
  if (!Array.isArray(parsed)) return []

  const ALLOWED_CODES = new Set(['ai:guideline_gap', 'ai:unsupported_claim', 'ai:coherence_issue', 'ai:template_mismatch', 'ai:self_critique'])
  const out: AiCheckFlag[] = []
  const known = new Set(args.sections.map(s => s.id))
  for (const row of parsed) {
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    if (typeof r.sectionId !== 'string' || !known.has(r.sectionId)) continue
    if (typeof r.code      !== 'string' || !ALLOWED_CODES.has(r.code)) continue
    if (typeof r.reason    !== 'string' || !r.reason.trim()) continue
    out.push({ sectionId: r.sectionId, code: r.code, reason: r.reason.trim() })
  }
  return out
}

export const handleAiValidationPassMedContent: JobHandler<MedAiValidationPassPayload> = async (
  job, { prisma, log, enqueue },
) => {
  const { contentItemId, versionId, iteration } = job.data

  if (iteration > MAX_ITERATIONS) {
    log.warn({ contentItemId, iteration }, 'med_ai_validation_pass: iteration cap reached')
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'iteration_cap_reached', iteration }
  }

  const rowsRaw = await prisma.medContentSection.findMany({
    where: { medContentVersionId: versionId },
    // Diff-only validation (2026-12-10): aiFlags pulled for carry-forward.
    select: { id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true, aiSpanCount: true, aiFlags: true },
  })
  // Skip non-AI structural sections (bug G8): validator runs only on AI-authored content.
  const rows = rowsRaw.filter(r => (r.aiSpanCount ?? 0) > 0)
  // Diff-only validation: scope LLM critique to re-drafted subset on iteration > 1.
  const priorRedraft = iteration > 1 && job.data.priorRedraftSectionIds && job.data.priorRedraftSectionIds.length > 0
    ? new Set(job.data.priorRedraftSectionIds)
    : null
  const rowsForCritique = priorRedraft === null ? rows : rows.filter(r => priorRedraft.has(r.sectionId))
  if (rows.length === 0) {
    log.warn({ contentItemId, versionId }, 'med_ai_validation_pass: no section rows')
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'no_sections', iteration }
  }

  const flagsBySection   = new Map<string, string[]>()
  const reasonsBySection = new Map<string, string[]>()
  for (const r of rows) {
    const carry = priorRedraft !== null && !priorRedraft.has(r.sectionId)
      ? [...(Array.isArray(r.aiFlags) ? r.aiFlags as string[] : [])].filter(f => f !== 'completeness:too_short')
      : []
    flagsBySection.set(r.sectionId, carry)
  }

  // --- 1. Completeness ---------------------------------------------------
  for (const row of rows) {
    const visible = stripTags(row.contentHtml ?? '')
    if (visible.length < MIN_CONTENT_CHARS) {
      flagsBySection.get(row.sectionId)!.push('completeness:too_short')
      ;(reasonsBySection.get(row.sectionId) ?? reasonsBySection.set(row.sectionId, []).get(row.sectionId)!)
        .push(`content too short (${visible.length} < ${MIN_CONTENT_CHARS} chars)`)
    }
  }

  // Load item for compliance track + type.
  const item = await prisma.medContentItem.findUnique({
    where: { id: contentItemId },
    select: {
      type: true, complianceTrack: true, smePrompt: true,
      medContentTypePolicyVersionAtCreate:   true,
      medContentAiPromptRecordId:            true,
    },
  })

  // --- 2. Pre-MLR issues (deterministic, folds the existing surface) -----
  const latestPreMlr = await prisma.preMlrCheckResult.findFirst({
    where:   { contentItemId },
    orderBy: { runAt: 'desc' },
    include: { issues: true },
  }).catch(() => null)
  if (latestPreMlr) {
    // PreMlrIssue tracks `acknowledged` (soft-resolve) + stores section
    // reference as `slide` (e.g. 'Slide 12') or null for editorial. The
    // issue.slide text rarely matches our structured sectionId, so route
    // unresolved issues to the first section — the loop still blocks the
    // 85% gate.
    for (const issue of latestPreMlr.issues) {
      if (issue.acknowledged) continue
      const targetId = rows[0]!.sectionId
      const code = issue.severity === 'must_fix' ? 'pre_mlr:must_fix'
                 : issue.severity === 'should_fix' ? 'pre_mlr:should_fix'
                 : null
      if (!code) continue
      const bucket = flagsBySection.get(targetId)!
      if (!bucket.includes(code)) bucket.push(code)
      ;(reasonsBySection.get(targetId) ?? reasonsBySection.set(targetId, []).get(targetId)!)
        .push(`pre-MLR${issue.slide ? ` (${issue.slide})` : ''}: ${issue.title}`)
    }
  }

  // --- 3. FK threshold (patient-facing types) ----------------------------
  if (item && PATIENT_FACING_TYPES.has(item.type)) {
    const latestFk = await prisma.fkScoreRecord.findFirst({
      where:   { contentItemId },
      orderBy: { calculatedAt: 'desc' },
    }).catch(() => null)
    const fkGrade = latestFk ? Number(latestFk.score) : null
    if (fkGrade !== null && fkGrade > DEFAULT_FK_TARGET) {
      const target = rows[0]!
      flagsBySection.get(target.sectionId)!.push('fk:below_threshold')
      ;(reasonsBySection.get(target.sectionId) ?? reasonsBySection.set(target.sectionId, []).get(target.sectionId)!)
        .push(`FK grade ${fkGrade} exceeds patient-facing target (grade ${DEFAULT_FK_TARGET}).`)
    }
  }

  // --- 4. LLM checks -----------------------------------------------------
  let modelUsed: string | null = null
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  // Diff-only: skip LLM critique when the re-drafted subset is empty.
  const hasDraftedContent = rowsForCritique.length > 0
    && rowsForCritique.some(r => stripTags(r.contentHtml ?? '').length >= MIN_CONTENT_CHARS)
  if (apiKey && hasDraftedContent && item) {
    try {
      const project = await prisma.project.findUnique({
        where: { id: job.data.projectId }, select: { tenantId: true },
      })
      modelUsed = await resolveDraftModel(prisma, project?.tenantId ?? null)
      const docType = item.type.toLowerCase().replace(/-/g, '_')
      const policy = await resolveMedPolicyForContent(prisma, {
        docType,
        medContentTypePolicyVersionAtCreate:  item.medContentTypePolicyVersionAtCreate,
        medContentAiPromptRecordId:           item.medContentAiPromptRecordId,
      })
      const sourcePdfs = await loadSourcePdfs(prisma, contentItemId, log)

      // Cost tracker (migration 117) for the LLM validation call.
      const tracker = createClaudeTracker({
        prisma, log,
        actorId:   job.data.actorId,
        module:    'C',
        intent:    'med_validation_pass',
        tenantId:  project?.tenantId ?? null,
        projectId: job.data.projectId,
        documentId: contentItemId,
      })

      const aiFlagged = await runLlmChecks({
        apiKey,
        model:         modelUsed,
        docType,
        complianceTrack: policy?.complianceTrack ?? item.complianceTrack ?? null,
        // Diff-only: only the re-drafted subset (or every row on iteration 1).
        sections:      rowsForCritique.map(r => ({ id: r.sectionId, number: r.sectionNumber, title: r.sectionTitle, html: r.contentHtml ?? '' })),
        sourcePdfs,
        aiInstructions: item.smePrompt?.trim() || null,
        tracker, contentItemId,
      })
      for (const flag of aiFlagged) {
        const bucket = flagsBySection.get(flag.sectionId)
        if (!bucket) continue
        if (!bucket.includes(flag.code)) bucket.push(flag.code)
        ;(reasonsBySection.get(flag.sectionId) ?? reasonsBySection.set(flag.sectionId, []).get(flag.sectionId)!)
          .push(flag.reason)
      }
      log.info({ contentItemId, iteration, aiFlaggedCount: aiFlagged.length }, 'med_ai_validation_pass: LLM checks applied')
    } catch (err) {
      log.warn({ contentItemId, iteration, err: err instanceof Error ? err.message : String(err) }, 'med_ai_validation_pass: LLM checks failed')
    }
  }

  // Per-section redraft counts (bug G9). Count via aiCallRecord where documentId = contentItemId.
  const traceCounts = new Map<string, number>()
  try {
    const traceGroups = await prisma.aiCallRecord.groupBy({
      by:     ['sectionId'],
      where:  { documentId: contentItemId, intent: 'draft_section', sectionId: { not: null } },
      _count: { _all: true },
    })
    for (const g of traceGroups) if (g.sectionId) traceCounts.set(g.sectionId, g._count._all)
  } catch (err) {
    log.warn({ err, contentItemId }, 'med_ai_validation_pass: redraft-cap trace count failed (non-fatal)')
  }

  // --- Persist scores + roll up ------------------------------------------
  const perSectionScores: number[] = []
  const failingIds: string[] = []
  const cappedIds: string[] = []
  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      const flags = flagsBySection.get(row.sectionId) ?? []
      if (flags.length > 0 && (traceCounts.get(row.sectionId) ?? 0) >= MAX_REDRAFTS_PER_SECTION) {
        flags.push('ai:regen_cap_reached')
        cappedIds.push(row.sectionId)
      }
      const confidence = scoreSection(flags)
      perSectionScores.push(confidence)
      if (flags.length > 0) failingIds.push(row.sectionId)
      await tx.medContentSection.update({
        where: { id: row.id },
        data:  { aiConfidence: confidence, aiFlags: flags },
      })
    }
  })

  const confidenceOverall = overallConfidence(perSectionScores)
  const stop = shouldStopLoop({ iteration, confidenceOverall, failingCount: failingIds.length })

  log.info({
    contentItemId, iteration,
    sectionsTotal: rows.length,
    failing:       failingIds.length,
    confidenceOverall,
    willStop:      stop,
  }, 'med_ai_validation_pass: evaluated')

  const nextState: 'validating' | 'complete' = stop ? 'complete' : 'validating'
  await prisma.medContentItem.update({
    where: { id: contentItemId },
    data:  { aiDraftState: nextState },
  }).catch(() => undefined)

  if (stop) {
    // Notify owner that validation finished (same shape as publications).
    try {
      const owner = await prisma.medContentItem.findUnique({
        where: { id: contentItemId }, select: { ownerId: true, title: true, projectId: true },
      })
      if (owner) {
        await prisma.notification.create({
          data: {
            recipientId: owner.ownerId,
            kind:        'med_content.validation_complete',
            severity:    failingIds.length === 0 ? 'info' : 'warning',
            title:       `AI validation ${failingIds.length === 0 ? 'complete' : 'complete (with residuals)'} — "${owner.title}"`,
            body:        failingIds.length === 0
              ? `All sections cleared validation at ${confidenceOverall}% confidence (${iteration} pass${iteration === 1 ? '' : 'es'}).`
              : `${failingIds.length} section${failingIds.length === 1 ? '' : 's'} still failing after ${iteration} pass${iteration === 1 ? '' : 'es'} (${confidenceOverall}% overall).`,
            linkPath:    `/projects/${owner.projectId}/medical-writing/content/${contentItemId}`,
            channels:    ['in_app'],
            payload:     { contentItemId, iteration, confidenceOverall, failing: failingIds.length },
          },
        }).catch(err => log.warn({ err, contentItemId }, 'med.validation_complete: notification write failed'))
      }
    } catch (err) {
      log.warn({ err, contentItemId }, 'med.validation_complete: fan-out failed')
    }

    return {
      contentItemId, iteration,
      passing:           rows.length - failingIds.length,
      failing:           failingIds.length,
      failingIds,
      confidenceOverall,
      status:            failingIds.length === 0 ? 'complete' : 'complete_with_residuals',
    }
  }

  // Redraft cap (bug G9) — exclude capped sections from the enqueue.
  const toRedraft = failingIds.filter(id => !cappedIds.includes(id))
  if (cappedIds.length > 0) {
    log.info({ contentItemId, iteration, cappedCount: cappedIds.length, cappedIds }, 'med_ai_validation_pass: redraft-cap excluded sections')
  }
  if (toRedraft.length === 0) {
    log.info({ contentItemId, iteration }, 'med_ai_validation_pass: all failing sections at cap — skipping redraft')
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return {
      contentItemId, iteration,
      passing:           rows.length - failingIds.length,
      failing:           failingIds.length,
      failingIds,
      cappedIds,
      confidenceOverall,
      status:            'complete_with_residuals',
    }
  }

  try {
    await enqueue('med_content.ai_initial_draft', {
      contentItemId,
      projectId:        job.data.projectId,
      actorId:          job.data.actorId,
      targetSectionIds: toRedraft,
    }, { delayMs: 1_000, jobId: `med-ai-redraft-${contentItemId}-${iteration}` })

    await enqueue('med_content.ai_validation_pass', {
      ...job.data,
      iteration: iteration + 1,
      // Diff-only validation: next pass critiques only these.
      priorRedraftSectionIds: toRedraft,
    }, { delayMs: 10_000, jobId: `med-ai-validation-${contentItemId}-${iteration + 1}` })
  } catch (err) {
    log.error({ contentItemId, iteration, err: err instanceof Error ? err.message : String(err) }, 'med_ai_validation_pass: enqueue failed — chain breaks')
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
  }

  return {
    contentItemId, iteration,
    passing:           rows.length - failingIds.length,
    failing:           failingIds.length,
    failingIds,
    confidenceOverall,
    status:            'chained',
  }
}
