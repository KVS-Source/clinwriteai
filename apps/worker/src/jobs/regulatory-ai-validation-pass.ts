// Regulatory document AI validation-pass worker — Module D analogue of
// med_content.ai_validation_pass.
//
// Checks (in order):
//   1. Completeness (deterministic) — stripped HTML ≥ MIN_CONTENT_CHARS.
//   2. Consistency scan (deterministic) — latest ConsistencyCheckResult
//      with unresolved findings maps to the first section as a reg-level
//      signal. Folds the existing consistency surface into the author
//      loop so the drafter can't advance past 85% while cross-module
//      inconsistencies are still open.
//   3. Guideline compliance + citation grounding (LLM-gated) — Claude
//      checks the drafted sections against policy + attached source PDFs
//      and flags gaps / unsupported assertions / template mismatches.
//
// Loop control mirrors A/B/C: CONFIDENCE_TARGET=85, MIN_ITERATIONS=3,
// MAX_ITERATIONS=5.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { resolveRegPolicyForDocument } from './regulatory-policy-prompt.js'
import { CRITIQUE_OUTPUT_TOKENS } from '../token-limits.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import { buildCachedPdfBlocks } from './source-blocks.js'
import type { JobHandler } from './types.js'

interface RegAiValidationPassPayload {
  regulatoryDocumentId: string
  versionId:            string
  projectId:            string
  actorId:              string
  iteration:            number
  /** Diff-only validation (2026-12-10). Section ids re-drafted in the
   *  preceding redraft. When set on iteration > 1, the LLM critique scopes
   *  to these sections; unchanged sections carry forward their prior-pass
   *  verdict. Template/document-type agnostic. */
  priorRedraftSectionIds?: string[]
}

const FLAG_WEIGHTS: Readonly<Record<string, number>> = {
  'completeness:too_short':      40,
  'ai:self_critique':            30,
  'ai:template_mismatch':        20,
  'ai:coherence_issue':          20,
  'ai:unsupported_claim':        30,
  'ai:guideline_gap':            30,
  // Module D additions
  'consistency:unresolved':      25,   // open consistency findings on the parent submission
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
// Per-section redraft cap (bug G9). See CW ai-validation-pass.ts for full rationale.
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

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

interface SourcePdfPayload { title: string; bytes: Buffer; text?: string }

async function loadSourcePdfs(
  prisma: Parameters<JobHandler>[1]['prisma'],
  projectId: string,
  log: Parameters<JobHandler>[1]['log'],
): Promise<SourcePdfPayload[]> {
  const uploads = await prisma.documentUpload.findMany({
    where:  { projectId, contentType: 'application/pdf', status: 'confirmed' },
    select: {
      id: true, fileName: true, blobKey: true, contentType: true,
      extractedText: true, extractedTextChars: true,
    },
    take:   10,
  }).catch(() => [])
  if (uploads.length === 0) return []
  const MIN_EXTRACTED_CHARS = 500
  const reader = createBlobReaderFromEnv()
  const out: SourcePdfPayload[] = []
  for (const u of uploads) {
    // Migration 118 reader fast-path — same shape + threshold as the drafter.
    if (u.extractedText && (u.extractedTextChars ?? 0) >= MIN_EXTRACTED_CHARS) {
      out.push({ title: u.fileName, bytes: Buffer.alloc(0), text: u.extractedText })
      continue
    }
    try {
      const { bytes } = await reader.read('documents', u.blobKey)
      if (bytes.length > MAX_SOURCE_BYTES_PER_DOC) continue
      out.push({ title: u.fileName, bytes })
    } catch (err) {
      log.warn({ uploadId: u.id, err: err instanceof Error ? err.message : String(err) }, 'reg_validation: could not read source blob')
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
  apiKey:         string
  model:          string
  docType:        string
  regulatoryTrack: string | null
  sections:       Array<{ id: string; number: string; title: string; html: string }>
  sourcePdfs:     SourcePdfPayload[]
  aiInstructions: string | null
  tracker?:       ClaudeTracker
  regulatoryDocumentId?: string
}): Promise<AiCheckFlag[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY is set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const trackLine = args.regulatoryTrack
    ? `Regulatory track: ${args.regulatoryTrack}. Flag content that would fail the matching review (IND → 21 CFR 312; NDA → 21 CFR 314 / ICH M4E; MAA → EMA guideline Art 8(3); BLA → 21 CFR 601; variation → Variation Regulation (EC) 1234/2008).`
    : 'No specific regulatory track configured — flag unsupported assertions, template mismatches (section not following ICH M4 shape), or coherence problems.'

  const authorBlock = args.aiInstructions
    ? `\nAuthor's directives (consider when deciding what counts as a template mismatch): ${args.aiInstructions}\n`
    : ''

  const system = [
    `You are the validation reviewer for a regulatory submission narrative document (${args.docType}).`,
    ``,
    `Evaluate the drafted sections below against three checks:`,
    `  (a) COMPLIANCE — ${trackLine}`,
    `  (b) CITATION GROUNDING — Flag any claim (numeric value, named intervention, patient count, effect size, date, trial id, SMPC sentence) that is not supported by the attached source PDFs.`,
    `  (c) SELF-CRITIQUE — Flag sections with coherence problems, template mismatch (wrong structure for the CTD section id), or obvious fabrication.`,
    authorBlock,
    ``,
    `OUTPUT CONTRACT — return ONLY a JSON array of objects, each shaped:`,
    `  { "sectionId": "<matching section id>", "code": "ai:guideline_gap" | "ai:unsupported_claim" | "ai:coherence_issue" | "ai:template_mismatch" | "ai:self_critique", "reason": "<one sentence>" }`,
    `No prose before or after the JSON. No markdown fences. Empty array = everything passed.`,
    ``,
    `Rules:`,
    `  - Report AT MOST one flag per (sectionId, code) combination.`,
    `  - Only flag issues you are confident about.`,
    `  - Section ids MUST match the ones in the drafted-sections block exactly.`,
  ].join('\n')

  // Mirrors the drafter's call shape so the validator cache-reads the
  // attached-sources prefix (Commit E). Partition by provenance: PDFs
  // first, then text documents (migration 118 reader fast-path).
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
      entity: { type: 'regulatory_document', id: args.regulatoryDocumentId ?? null },
      intent: 'reg_validation_pass',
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

export const handleAiValidationPassRegulatoryDocument: JobHandler<RegAiValidationPassPayload> = async (
  job, { prisma, log, enqueue },
) => {
  const { regulatoryDocumentId, versionId, iteration } = job.data

  if (iteration > MAX_ITERATIONS) {
    log.warn({ regulatoryDocumentId, iteration }, 'reg_ai_validation_pass: iteration cap reached')
    await prisma.regulatoryDocument.update({
      where: { id: regulatoryDocumentId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'iteration_cap_reached', iteration }
  }

  const rowsRaw = await prisma.regulatoryDocumentSection.findMany({
    where:  { regulatoryDocumentVersionId: versionId },
    // Diff-only validation (2026-12-10): aiFlags pulled so unchanged
    // sections carry forward their prior-pass verdict.
    select: { id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true, aiSpanCount: true, aiFlags: true },
  })
  // Skip non-AI structural sections (bug G8): validator runs only on AI-authored content.
  const rows = rowsRaw.filter(r => (r.aiSpanCount ?? 0) > 0)
  // Diff-only validation (2026-12-10): on iteration > 1, scope LLM critique
  // to the re-drafted subset. Template/document-type agnostic.
  const priorRedraft = iteration > 1 && job.data.priorRedraftSectionIds && job.data.priorRedraftSectionIds.length > 0
    ? new Set(job.data.priorRedraftSectionIds)
    : null
  const rowsForCritique = priorRedraft === null ? rows : rows.filter(r => priorRedraft.has(r.sectionId))
  if (rows.length === 0) {
    log.warn({ regulatoryDocumentId, versionId }, 'reg_ai_validation_pass: no section rows')
    await prisma.regulatoryDocument.update({
      where: { id: regulatoryDocumentId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'no_sections', iteration }
  }

  const flagsBySection   = new Map<string, string[]>()
  const reasonsBySection = new Map<string, string[]>()
  // Seed carry-forward flags for sections NOT in the re-draft subset
  // (iteration > 1). Completeness re-runs below; strip its flag from the carry.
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

  const doc = await prisma.regulatoryDocument.findUnique({
    where:  { id: regulatoryDocumentId },
    select: {
      docType: true, regulatoryTrack: true, smePrompt: true, submissionId: true, projectId: true,
      regTypePolicyVersionAtCreate: true,
      regAiPromptRecordId:          true,
    },
  })

  // --- 2. Consistency run (deterministic surface) ------------------------
  // Fold open findings from the submission-level ConsistencyCheckResult
  // into the author loop. Route unresolved contradictions to the first
  // section — the loop still blocks the 85% gate until they're cleared.
  if (doc) {
    const latestConsistency = await prisma.consistencyCheckResult.findFirst({
      where:   { submissionId: doc.submissionId },
      orderBy: { runAt: 'desc' },
      include: { contradictions: { where: { resolved: false } } },
    }).catch(() => null)
    const openCount = latestConsistency?.contradictions.length ?? 0
    if (latestConsistency && openCount > 0) {
      const targetId = rows[0]!.sectionId
      const bucket = flagsBySection.get(targetId)!
      if (!bucket.includes('consistency:unresolved')) bucket.push('consistency:unresolved')
      ;(reasonsBySection.get(targetId) ?? reasonsBySection.set(targetId, []).get(targetId)!)
        .push(`${openCount} unresolved consistency finding(s) on parent submission ${doc.submissionId}.`)
    }
  }

  // --- 3. LLM checks -----------------------------------------------------
  let modelUsed: string | null = null
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  // Diff-only: skip LLM critique when the re-drafted subset is empty.
  const hasDraftedContent = rowsForCritique.length > 0
    && rowsForCritique.some(r => stripTags(r.contentHtml ?? '').length >= MIN_CONTENT_CHARS)
  if (apiKey && hasDraftedContent && doc) {
    try {
      const project = await prisma.project.findUnique({
        where: { id: job.data.projectId }, select: { tenantId: true },
      })
      modelUsed = await resolveDraftModel(prisma, project?.tenantId ?? null)
      const docType = doc.docType.toLowerCase().replace(/-/g, '_')
      const policy = await resolveRegPolicyForDocument(prisma, {
        docType,
        regTypePolicyVersionAtCreate: doc.regTypePolicyVersionAtCreate,
        regAiPromptRecordId:          doc.regAiPromptRecordId,
      })
      const sourcePdfs = await loadSourcePdfs(prisma, doc.projectId, log)

      const tracker = createClaudeTracker({
        prisma, log,
        actorId:   job.data.actorId,
        module:    'D',
        intent:    'reg_validation_pass',
        tenantId:  project?.tenantId ?? null,
        projectId: doc.projectId,
        documentId: regulatoryDocumentId,
      })

      const aiFlagged = await runLlmChecks({
        apiKey,
        model:           modelUsed,
        docType,
        regulatoryTrack: policy?.regulatoryTrack ?? doc.regulatoryTrack ?? null,
        // Diff-only: only the re-drafted subset (or every row on iteration 1).
        sections:        rowsForCritique.map(r => ({ id: r.sectionId, number: r.sectionNumber, title: r.sectionTitle, html: r.contentHtml ?? '' })),
        sourcePdfs,
        aiInstructions:  doc.smePrompt?.trim() || null,
        tracker, regulatoryDocumentId,
      })
      for (const flag of aiFlagged) {
        const bucket = flagsBySection.get(flag.sectionId)
        if (!bucket) continue
        if (!bucket.includes(flag.code)) bucket.push(flag.code)
        ;(reasonsBySection.get(flag.sectionId) ?? reasonsBySection.set(flag.sectionId, []).get(flag.sectionId)!)
          .push(flag.reason)
      }
      log.info({ regulatoryDocumentId, iteration, aiFlaggedCount: aiFlagged.length }, 'reg_ai_validation_pass: LLM checks applied')
    } catch (err) {
      log.warn({ regulatoryDocumentId, iteration, err: err instanceof Error ? err.message : String(err) }, 'reg_ai_validation_pass: LLM checks failed')
    }
  }

  // Per-section redraft counts (bug G9). Count via aiCallRecord where documentId = regulatoryDocumentId.
  const traceCounts = new Map<string, number>()
  try {
    const traceGroups = await prisma.aiCallRecord.groupBy({
      by:     ['sectionId'],
      where:  { documentId: regulatoryDocumentId, intent: 'draft_section', sectionId: { not: null } },
      _count: { _all: true },
    })
    for (const g of traceGroups) if (g.sectionId) traceCounts.set(g.sectionId, g._count._all)
  } catch (err) {
    log.warn({ err, regulatoryDocumentId }, 'reg_ai_validation_pass: redraft-cap trace count failed (non-fatal)')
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
      await tx.regulatoryDocumentSection.update({
        where: { id: row.id },
        data:  { aiConfidence: confidence, aiFlags: flags },
      })
    }
  })

  const confidenceOverall = overallConfidence(perSectionScores)
  const stop = shouldStopLoop({ iteration, confidenceOverall, failingCount: failingIds.length })

  log.info({
    regulatoryDocumentId, iteration,
    sectionsTotal: rows.length,
    failing:       failingIds.length,
    confidenceOverall,
    willStop:      stop,
  }, 'reg_ai_validation_pass: evaluated')

  const nextState: 'validating' | 'complete' = stop ? 'complete' : 'validating'
  await prisma.regulatoryDocument.update({
    where: { id: regulatoryDocumentId },
    data:  { aiDraftState: nextState },
  }).catch(() => undefined)

  if (stop) {
    try {
      const owner = await prisma.regulatoryDocument.findUnique({
        where: { id: regulatoryDocumentId }, select: { ownerId: true, title: true, projectId: true },
      })
      if (owner) {
        await prisma.notification.create({
          data: {
            recipientId: owner.ownerId,
            kind:        'regulatory_document.validation_complete',
            severity:    failingIds.length === 0 ? 'info' : 'warning',
            title:       `AI validation ${failingIds.length === 0 ? 'complete' : 'complete (with residuals)'} — "${owner.title}"`,
            body:        failingIds.length === 0
              ? `All sections cleared validation at ${confidenceOverall}% confidence (${iteration} pass${iteration === 1 ? '' : 'es'}).`
              : `${failingIds.length} section${failingIds.length === 1 ? '' : 's'} still failing after ${iteration} pass${iteration === 1 ? '' : 'es'} (${confidenceOverall}% overall).`,
            linkPath:    `/projects/${owner.projectId}/regulatory-writing/documents/${regulatoryDocumentId}`,
            channels:    ['in_app'],
            payload:     { regulatoryDocumentId, iteration, confidenceOverall, failing: failingIds.length },
          },
        }).catch(err => log.warn({ err, regulatoryDocumentId }, 'reg.validation_complete: notification write failed'))
      }
    } catch (err) {
      log.warn({ err, regulatoryDocumentId }, 'reg.validation_complete: fan-out failed')
    }

    return {
      regulatoryDocumentId, iteration,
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
    log.info({ regulatoryDocumentId, iteration, cappedCount: cappedIds.length, cappedIds }, 'reg_ai_validation_pass: redraft-cap excluded sections')
  }
  if (toRedraft.length === 0) {
    log.info({ regulatoryDocumentId, iteration }, 'reg_ai_validation_pass: all failing sections at cap — skipping redraft')
    await prisma.regulatoryDocument.update({
      where: { id: regulatoryDocumentId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return {
      regulatoryDocumentId, iteration,
      passing:           rows.length - failingIds.length,
      failing:           failingIds.length,
      failingIds,
      cappedIds,
      confidenceOverall,
      status:            'complete_with_residuals',
    }
  }

  try {
    await enqueue('regulatory.ai_initial_draft', {
      regulatoryDocumentId,
      projectId:        job.data.projectId,
      actorId:          job.data.actorId,
      targetSectionIds: toRedraft,
    }, { delayMs: 1_000, jobId: `reg-ai-redraft-${regulatoryDocumentId}-${iteration}` })

    await enqueue('regulatory.ai_validation_pass', {
      ...job.data,
      iteration: iteration + 1,
      // Diff-only validation: next pass critiques only these.
      priorRedraftSectionIds: toRedraft,
    }, { delayMs: 10_000, jobId: `reg-ai-validation-${regulatoryDocumentId}-${iteration + 1}` })
  } catch (err) {
    log.error({ regulatoryDocumentId, iteration, err: err instanceof Error ? err.message : String(err) }, 'reg_ai_validation_pass: enqueue failed — chain breaks')
    await prisma.regulatoryDocument.update({
      where: { id: regulatoryDocumentId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
  }

  return {
    regulatoryDocumentId, iteration,
    passing:           rows.length - failingIds.length,
    failing:           failingIds.length,
    failingIds,
    confidenceOverall,
    status:            'chained',
  }
}
