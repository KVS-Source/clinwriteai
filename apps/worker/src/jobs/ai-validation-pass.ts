// AI validation-pass worker — M4 of the New Document rework.
//
// Runs after clinical.ai_initial_draft completes a document (chained via
// the enqueue in ai-initial-draft.ts). Each pass evaluates every section
// against a battery of checks, collects the failing sections, and — if
// any fail AND the iteration cap isn't reached — enqueues a targeted
// re-draft that only touches the failing sections; that re-draft queues
// the next iteration once it has written them.
//
// Checks (in order):
//   1. Completeness (deterministic) — contentHtml must have ≥
//      MIN_CONTENT_CHARS visible characters after stripping tags.
//      Catches sections the drafter left blank or that stub-returned
//      an empty string. Always runs.
//   2. AI self-critique (LLM-gated) — Claude reviews the whole doc
//      and flags sections with coherence / factual-gap / template-
//      mismatch issues. Only runs when ANTHROPIC_API_KEY is set.
//   3. Cross-source consistency (LLM-gated) — Claude verifies the
//      drafted claims against the attached source PDFs and flags
//      sections with unsupported assertions. Only runs when the key
//      AND source PDFs are available.
//
// If any check fails for a section, the section is added to the
// re-draft set. One re-draft call fixes everything the pass found
// across all three check kinds; the next pass re-evaluates everything
// again from scratch.
//
// Loop protection:
//   - MAX_ITERATIONS caps the chain at 5 passes. Beyond that the handler
//     logs the final failing set and stops without re-enqueueing.
//   - On idle passes (nothing failing), the handler returns clean and
//     does NOT re-enqueue itself — the loop ends cleanly.
//   - Each enqueued pass carries a deterministic jobId so BullMQ dedupes
//     accidental double-fires.

import { CONFIDENCE_TARGET, MAX_ITERATIONS, MAX_REDRAFTS_PER_SECTION, MIN_ITERATIONS, overallConfidence, sectionScorer } from './confidence.js'
import { providerAccountProblem } from './provider-account-problem.js'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { buildSourceBlocks, inputUsage } from './source-blocks.js'
import { asBuildPlan, headingNumbers } from './build-plan.js'
import { asFactSheet, factSheetBlock, type FactSheet } from './fact-sheet.js'
import { finishSafely, type FinishFlags } from './finishing-run.js'
import { loadCostGuard, notifyCostLimitReached } from './cost-guard.js'
import { EXAMPLE_SOURCES_RULE, isExample, readSourceText, SOURCE_ORDER, sourceKind } from './source-files.js'
import { projectTenantId } from '../ai-engine-settings.js'
import { failoverEngines, messagesClientFor, resolveDraftEngine, type DraftEngine } from './engine-client.js'
import { resolveAnthropicKey } from './resolve-anthropic-key.js'
import { createStepLogger } from './ai-draft-step.js'
import { recordAiCall } from './ai-call-record.js'
import { CRITIQUE_OUTPUT_TOKENS } from '../token-limits.js'
import { ANSWERABLE_TBD_CHECK, draftingDateLine, draftingTimeZone, isOwnVersionDate, notAProblemRules, quoteIsInSection } from './draft-rules.js'
import { parsedSourceText } from './parsed-source-text.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import type { JobHandler } from './types.js'

interface AiValidationPassPayload {
  documentId:      string
  versionId:       string
  projectId:       string
  type:            string
  sourceUploadIds: string[]
  assigneeId:      string
  actorId:         string
  iteration:       number
  /** Cost-optimisation Commit F. When true, the LLM check is submitted via
   *  Anthropic's Batch API (~50% off). Set by the clinical.ai_validation_pass_batch
   *  queue handler (ai-validation-pass-batch.ts); off for the sync queue. */
  useBatchApi?:    boolean
  // The draft run this pass belongs to (ai-initial-draft.ts): part of the chain's job ids, so a resumed run's jobs
  // are never dropped as duplicates of an earlier run's.
  run?:            string
  /** Diff-only validation (2026-12-10). The sections re-drafted in the
   *  preceding redraft, forwarded by the drafter's chainNextPass. When set
   *  and non-empty on iteration > 1, the validator re-evaluates ONLY these
   *  sections — unchanged sections carry their prior-pass verdict forward.
   *  Omit or leave empty on the initial validation pass (iteration=1) where
   *  every drafted section must be reviewed. */
  priorRedraftSectionIds?: string[]
  /** A "Draft the empty sections" run's check (ai-initial-draft.ts): score and flag sections, never re-draft.
   *  With priorRedraftSectionIds, only those (the newly drafted sections) are checked and the rest keep their last
   *  verdict; without, every AI-drafted section is checked (the document had no earlier pass). One pass, then
   *  finishing and complete: not counted against the loop's pass cap. */
  checkOnly?:      boolean
}

// ────────────────────────────────────────────────────────────────────────
// Confidence rubric: the shared numbers are in confidence.ts. The API's copy
// (documents/ai-confidence.ts) is checked against them by confidence-numbers.test.ts.

/** This module's own flags, beside the common ones (confidence.ts). */
export const FLAG_WEIGHTS: Readonly<Record<string, number>> = {
  // Post-generation validator flags (migration 104, Package 5). Also
  // used to score rewrite results from the ai-suggest route when a
  // section accumulates flags across multiple rewrites. Keep in sync
  // with apps/api/.../ai-confidence.ts FLAG_WEIGHTS.
  'dropped_cross_ref':      25,
  'invented_citation':      35,
  'number_drift':           20,
  'undefined_acronym':      10,
  // Module C — Medical FK regression soft flag (migration 105 C-5).
  'fk_score_raised':        15,
  // Module C — CME MCQ structure (D-3) + expiry gate (D-4), both soft.
  'mcq_structure_invalid':  15,
  'content_past_expiry':    10,
  // Module D — HA response structural check (R-5), soft.
  'ha_response_structure_invalid': 15,
  // Module D — CTD invented-cross-ref soft check (RD-2).
  'ctd_invalid_cross_ref':         15,
  // Module E — content-type-aware soft checks (E-5).
  'consent_disclosure_missing':    20,
  'disclaimer_missing':            15,
  'press_release_structure_invalid': 10,
  // Per-section redraft cap (bug G9). Signals the critique kept firing after N
  // rewrite attempts; the author must step in. 0 penalty on top of whatever
  // underlying flag(s) already brought the confidence down — the cap itself
  // doesn't make the section worse, only non-remediable by this loop.
  'ai:regen_cap_reached':          0,
}
const scoreSection = sectionScorer(FLAG_WEIGHTS)

// Stops at the cap, when nothing is flagged, or — after the minimum passes — once the overall score is on
// target AND no single section is still below it. A high average alone doesn't stop the loop: a few weak
// sections can hide behind it (QA saw 96% overall stop at pass 3 with 8 sections under 85%).
export function shouldStopLoop(a: { iteration: number; confidenceOverall: number; failingCount: number; belowTargetCount: number }): boolean {
  if (a.iteration >= MAX_ITERATIONS) return true
  if (a.failingCount === 0) return true
  if (a.iteration >= MIN_ITERATIONS && a.confidenceOverall >= CONFIDENCE_TARGET && a.belowTargetCount === 0) return true
  return false
}

// ────────────────────────────────────────────────────────────────────────

// Minimum visible-text length (stripped of HTML tags) a drafted section
// must have to count as "complete". Set deliberately low — the point is
// to catch empty / near-empty sections, not to enforce page counts.
const MIN_CONTENT_CHARS = 80

/** Said once a section has been written as often as the cap allows and the check still finds something. */
export const CAP_REASON = `The AI has written this section ${MAX_REDRAFTS_PER_SECTION} times and the check still finds a problem. Please correct it by hand.`

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

export const handleAiValidationPass: JobHandler<AiValidationPassPayload> = async (job, { prisma, log, enqueue }) => {
  const { documentId, versionId, iteration } = job.data
  const run = job.data.run ?? String((job as { timestamp?: number }).timestamp ?? Date.now())
  const passStartedAt = new Date()
  const steps = createStepLogger(prisma, log, { documentId, versionId })
  const checkOnly = job.data.checkOnly === true
  await steps.emit('validation_pass_start',
    checkOnly
      ? `Validation pass ${iteration} starting: checking the newly drafted sections (flags only, nothing is rewritten).`
      : `Validation pass ${iteration} starting.`, {
      details: { iteration, cap: MAX_ITERATIONS, ...(checkOnly && { checkOnly: true }) },
    })

  // Stopped or paused after this pass was queued: don't run it, and don't move the state on (a pass that ran after
  // Stop set 'validating' again and queued re-drafts, so the draft looked as if Stop did nothing).
  const heldBefore = (await prisma.document.findUnique({ where: { id: documentId }, select: { aiDraftState: true } }).catch(() => null))?.aiDraftState
  // 'failed': the API's stalled-draft check gave the draft up while this pass waited in the queue.
  if (heldBefore === 'cancelled' || heldBefore === 'paused' || heldBefore === 'failed') {
    if (heldBefore === 'cancelled') {
      // The drafting is done; finishing is code only (no AI): run it, so the references, abbreviations and section
      // cross-references aren't left half-made (raw "[XREF: …]" text) after a Stop just before this pass.
      await finishSafely({ prisma, log }, { documentId, versionId, docType: job.data.type, actorId: job.data.actorId, sourceUploadIds: job.data.sourceUploadIds, steps })
      await steps.emit('job_cancelled', `Validation pass ${iteration} not run — the draft was stopped. Code finishing (references, abbreviations, cross-references) still ran.`, { details: { iteration } })
    }
    if (heldBefore === 'paused') {
      // Paused while this pass waited in the queue: record it as where Resume picks up. The start step above makes
      // any earlier pause point out of date, so without this Resume ran a whole new draft, and for a "Draft the empty
      // sections" check, a normal run whose loop can rewrite sections.
      await steps.emit('job_paused', `Paused before validation pass ${iteration} started. Resume runs this pass.`, {
        details: { iteration, resume: { iteration, ...(checkOnly && { checkOnly: true, sectionIds: job.data.priorRedraftSectionIds ?? [] }) } },
      })
    }
    return { documentId, iteration, skipped: heldBefore }
  }

  if (!checkOnly && iteration > MAX_ITERATIONS) {
    log.warn({ documentId, iteration }, 'ai_validation_pass: iteration cap reached — stopping chain')
    await steps.emit('warning',
      `Validation hit iteration cap (${MAX_ITERATIONS}) — stopping chain.`, { details: { iteration } })
    await prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'iteration_cap_reached', iteration }
  }

  const allRows = await prisma.sectionContent.findMany({
    where: { documentVersionId: versionId },
    // Diff-only validation (2026-12-10): aiFlags pulled too so unchanged
    // sections can carry forward their prior-pass verdict when we skip
    // the LLM critique on them.
    select: { id: true, sectionId: true, sectionNumber: true, contentHtml: true, aiSpanCount: true, aiFlags: true, aiConfidence: true },
  })
  // With a build plan, main headings and code-built sections are left empty on purpose: never flag or re-draft them.
  const notDrafted = await sectionsNotDraftedByAi(prisma, documentId, job.data.type, allRows.map(r => r.sectionNumber))
  // Also skip sections with aiSpanCount=0 (bug G8): those carry structural content
  // the code-builder wrote (TOC, List of Tables, etc.). Validating AI critique on
  // non-AI content produced false-positive flags + meaningless confidence scores.
  const rows = allRows
    .filter(r => !notDrafted.has(r.sectionNumber.trim()))
    .filter(r => (r.aiSpanCount ?? 0) > 0)
  // Diff-only validation (2026-12-10): on iteration > 1, scope the LLM
  // critique to the sections re-drafted since the last pass. Unchanged
  // sections keep their prior aiFlags — the document-wide confidence is
  // still computed over EVERY row so overall confidence is unaffected.
  // Template/document-type agnostic: just a section-id set filter.
  const priorRedraft = (iteration > 1 || checkOnly) && job.data.priorRedraftSectionIds && job.data.priorRedraftSectionIds.length > 0
    ? new Set(job.data.priorRedraftSectionIds)
    : null
  // A check-only pass also checks every AI section never scored yet (no confidence): after a paused and resumed
  // "Draft the empty sections" run, the sections drafted before the pause aren't in the list, and without a score
  // of their own they counted as flawless.
  if (checkOnly && priorRedraft) {
    for (const r of rows) if (r.aiConfidence === null || r.aiConfidence === undefined) priorRedraft.add(r.sectionId)
  }
  const rowsForCritique = priorRedraft === null ? rows : rows.filter(r => priorRedraft.has(r.sectionId))
  if (rows.length === 0) {
    log.warn({ documentId, versionId }, 'ai_validation_pass: no section_content rows — nothing to validate')
    await prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'no_sections', iteration }
  }

  // Flag collector keyed by sectionId. Each section accumulates ≥0 flag
  // codes from the three check kinds; the rubric scores them.
  //
  // Diff-only validation (2026-12-10): on iteration > 1, seed with the
  // prior-pass aiFlags for sections NOT in the re-draft set — they
  // weren't re-critiqued this pass, so their verdict carries forward.
  // Completeness is cheap and still runs on every row (clears + re-adds).
  const flagsBySection = new Map<string, string[]>()
  const reasonsBySection = new Map<string, string[]>()
  for (const row of rows) {
    const carry = priorRedraft !== null && !priorRedraft.has(row.sectionId)
      ? [...(Array.isArray(row.aiFlags) ? row.aiFlags as string[] : [])].filter(f => f !== 'completeness:too_short' && f !== 'ai:regen_cap_reached')
      : []
    flagsBySection.set(row.sectionId, carry)
  }
  // Their reasons too: a tag without its reason tells the writer nothing.
  if (priorRedraft !== null) {
    const before = await Promise.resolve(prisma.aiDraftingPass.findUnique?.({
      where: { documentId_passNumber: { documentId, passNumber: iteration - 1 } }, select: { flagsJson: true },
    })).catch(() => null)
    for (const b of (Array.isArray(before?.flagsJson) ? before.flagsJson : []) as Array<{ sectionId?: unknown; reasons?: unknown }>) {
      if (typeof b?.sectionId !== 'string' || !flagsBySection.get(b.sectionId)?.length || !Array.isArray(b.reasons)) continue
      const kept = b.reasons.filter((r): r is string => typeof r === 'string' && !r.startsWith('content too short') && r !== CAP_REASON)
      if (kept.length) reasonsBySection.set(b.sectionId, kept)
    }
  }

  // --- 1. Completeness check (deterministic) ----------------------------
  for (const row of rows) {
    const visible = stripTags(row.contentHtml ?? '')
    if (visible.length < MIN_CONTENT_CHARS) {
      flagsBySection.get(row.sectionId)!.push('completeness:too_short')
      ;(reasonsBySection.get(row.sectionId) ?? reasonsBySection.set(row.sectionId, []).get(row.sectionId)!)
        .push(`content too short (${visible.length} < ${MIN_CONTENT_CHARS} chars)`)
    }
  }

  // --- 2+3. LLM self-critique + cross-source consistency ----------------
  // Combined into one Claude call per pass. Only runs when a key is set
  // AND there's enough drafted content to be worth critiquing.
  let modelUsed: string | null = null
  // The engine the document was drafted with — the company's default model (Admin Panel -> AI engine) — and its key.
  const tenantId = await projectTenantId(prisma, job.data.projectId)
  // `let`: when this engine fails, the next engine with a key takes over (as in the drafter).
  let draftEngine = await resolveDraftEngine(prisma, tenantId)
  const triedEngines = new Set<string>([draftEngine.id])
  // Truthy when the engine can be called; a self-hosted engine may need no key.
  let apiKey = draftEngine.kind === 'anthropic'
    ? await resolveAnthropicKey(prisma, tenantId)
    : draftEngine.configured ? (draftEngine.key || 'keyless-engine') : ''
  // Diff-only: critique only runs when there's a non-empty critique subset
  // AND that subset has drafted content. If the prior pass flagged nothing
  // (which would mean the chain had already stopped) or the re-drafted set
  // came back empty, skip the LLM call and let the carry-forward flags + the
  // completeness recount drive the pass.
  const hasDraftedContent = rowsForCritique.length > 0
    && rowsForCritique.some(r => stripTags(r.contentHtml ?? '').length >= MIN_CONTENT_CHARS)
  // The AI cost limit: pause before this pass's AI call would pass it (cost-guard.ts). Resume starts again here.
  const costGuard = apiKey && hasDraftedContent ? await loadCostGuard(prisma, documentId) : null
  if (costGuard?.reached) {
    await prisma.document.update({ where: { id: documentId }, data: { aiDraftState: 'paused' } }).catch(() => undefined)
    await steps.emit('job_paused', costGuard.describe(), { details: { reason: 'cost_limit', spentUsd: costGuard.spentUsd, limitUsd: costGuard.limitUsd, iteration, resume: { iteration, ...(checkOnly && { checkOnly: true, sectionIds: job.data.priorRedraftSectionIds ?? [] }) } } })
    await notifyCostLimitReached(prisma, documentId, costGuard).catch((err: unknown) => {
      log.warn({ documentId, err: err instanceof Error ? err.message : String(err) }, 'ai_validation_pass: cost-limit notification failed')
    })
    return { documentId, iteration, paused: 'cost_limit' }
  }
  // The critique call is also written to ai_call_records (AI Usage Report, plan usage) — ai-call-record.ts.
  let critiqueStartMs = 0
  let critiqueRecorded = false
  if (apiKey && hasDraftedContent) {
    for (;;) {
    try {
      modelUsed = draftEngine.model
      const sourcePdfs = await loadSourcePdfsForJob(prisma, documentId, job.data.sourceUploadIds, log)
      // Thread the author's instructions through so the critique scores
      // sections against the SAME directives the drafter was asked to
      // follow (e.g. "draft in Japanese" — the validator shouldn't flag
      // Japanese prose as off-template).
      const docRow = await prisma.document.findUnique({
        where:  { id: documentId },
        select: { smePrompt: true, factSheet: true },
      })
      const aiInstructions = docRow?.smePrompt?.trim() || null
      // The date the drafter was told to put beside this document's version: without it the check takes it for invented.
      const timeZone = draftingTimeZone((await Promise.resolve(prisma.platformSettings?.findUnique({ where: { id: 'default' }, select: { localisation: true } })).catch(() => null))?.localisation)
      // Cost tracker (migration 117) — records the successful critique call into ai_call_records.
      // A failed call is recorded below with recordAiCall (the tracker only records answers).
      const tracker = createClaudeTracker({
        prisma, log,
        actorId:   job.data.actorId,
        module:    'A',
        intent:    'validation_pass',
        tenantId,
        projectId: job.data.projectId,
        documentId,
      })
      critiqueStartMs = Date.now()
      const { flags: aiFlagged, inputTokens: inTok, outputTokens: outTok } = await runLlmChecks({
        apiKey,
        model:     modelUsed,
        docType:   job.data.type,
        // Diff-only: only the re-drafted subset (or every row on iteration 1)
        // is sent to Claude for critique. Unchanged sections carry forward
        // their prior aiFlags via the seed loop above.
        sections:  rowsForCritique.map(r => ({ id: r.sectionId, html: r.contentHtml ?? '' })),
        sourcePdfs,
        aiInstructions,
        factSheet: asFactSheet(docRow?.factSheet),
        tracker, documentId,
        dateLine: draftingDateLine(passStartedAt, timeZone),
        isOwnVersionDate: quote => isOwnVersionDate(quote, passStartedAt, timeZone),
        engine: draftEngine,
        // Anthropic's Batch API exists for Claude only.
        useBatchApi: job.data.useBatchApi === true && draftEngine.kind === 'anthropic',
        log,
      })
      critiqueRecorded = true   // the tracker wrote the row
      for (const flag of aiFlagged) {
        const bucket = flagsBySection.get(flag.sectionId)
        if (!bucket) continue
        // Map the free-text reason to one of the three AI flag codes so
        // the rubric can weight it. Simple heuristic — the LLM's own
        // narrative is kept in reasonsBySection for the report panel.
        const code = classifyAiReason(flag.reason)
        bucket.push(code)
        ;(reasonsBySection.get(flag.sectionId) ?? reasonsBySection.set(flag.sectionId, []).get(flag.sectionId)!)
          .push(flag.reason)
      }
      log.info({ documentId, iteration, aiFlaggedCount: aiFlagged.length }, 'ai_validation_pass: Claude critique applied')
      await steps.emit('section_ai_call',
        `Pass ${iteration} critique call — ${aiFlagged.length} section${aiFlagged.length === 1 ? '' : 's'} flagged. Tokens: ${inTok.toLocaleString()} in / ${outTok.toLocaleString()} out.`, {
          details: {
            iteration, sectionsReviewed: rows.length, sectionsFlagged: aiFlagged.length,
            model: modelUsed, inputTokens: inTok, outputTokens: outTok, outputLimit: MAX_CRITIQUE_OUTPUT_TOKENS,
            sourcesAttached: sourcePdfs.length,
          },
        })
      break
    } catch (err) {
      const callFailed = !!critiqueStartMs && !critiqueRecorded && !!modelUsed
      if (callFailed) {
        await recordAiCall(prisma, log, {
          documentId, projectId: job.data.projectId, actorId: job.data.actorId, documentVersionId: versionId ?? null,
          intent: 'validation_pass', model: modelUsed!, latencyMs: Date.now() - critiqueStartMs, errorCode: 'provider_err',
        })
      }
      const message = err instanceof Error ? err.message : String(err)
      // The engine failed: the next engine with a key takes over and runs the critique (the saved default stays).
      const next = callFailed ? (await failoverEngines(prisma, tenantId, triedEngines))[0] : undefined
      if (next) {
        triedEngines.add(next.id)
        await steps.emit('warning', `${draftEngine.label} failed (${message.replace(/\s+/g, ' ').slice(0, 200)}). ${next.label} takes over for this check (${next.model}).`, {
          details: { iteration, failover: { from: draftEngine.id, to: next.id, model: next.model, error: message.slice(0, 200) } },
        })
        draftEngine = next
        apiKey = next.key || 'keyless-engine'
        critiqueStartMs = 0
        continue
      }
      // Out of credit, or the key is refused: the re-drafts this pass would queue are refused too. End as failed.
      const accountIssue = providerAccountProblem(err)
      if (accountIssue) {
        log.warn({ documentId, iteration, err: message }, 'ai_validation_pass: provider refused the account — draft failed')
        await steps.emit('warning', `Validation pass ${iteration} stopped. ${accountIssue}`, { details: { iteration, err: message, providerAccountProblem: true } })
        const held = (await prisma.document.findUnique({ where: { id: documentId }, select: { aiDraftState: true } }).catch(() => null))?.aiDraftState
        if (held !== 'cancelled' && held !== 'paused') {
          await prisma.document.update({ where: { id: documentId }, data: { aiDraftState: 'failed' } }).catch(() => undefined)
        }
        return { documentId, iteration, failed: 'provider_account' }
      }
      log.warn({ documentId, iteration, err: message }, 'ai_validation_pass: Claude critique failed — continuing with completeness only')
      await steps.emit('warning',
        `Pass ${iteration} critique call failed — continuing with completeness-only check. ${message.slice(0, 200)}`, {
          details: { iteration, err: message },
        })
      break
    }
    }
  }

  // Per-section redraft counts (bug G9). Count the drafter's trace rows per section
  // — one row per draft_section call, including the initial draft. A section with
  // >= MAX_REDRAFTS_PER_SECTION traces has already been rewritten the capped number
  // of times; the current pass's flags on it get an ai:regen_cap_reached code and
  // the section is removed from the next re-draft enqueue.
  const traceCounts = new Map<string, number>()
  try {
    const traceGroups = await prisma.aiSectionDraftTrace.groupBy({
      by:     ['sectionId'],
      where:  { documentId },
      _count: { _all: true },
    })
    for (const g of traceGroups) traceCounts.set(g.sectionId, g._count._all)
  } catch (err) {
    log.warn({ err, documentId }, 'ai_validation_pass: redraft-cap trace count failed (non-fatal) — cap will not apply this pass')
  }

  // --- Compute scores + persist per-section + build report snapshot -----
  const perSectionScores: number[] = []
  const reportSnapshot: SectionReport[] = []
  const failingIds: string[] = []
  const cappedIds: string[] = []

  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      const flags = flagsBySection.get(row.sectionId) ?? []
      const reasons = reasonsBySection.get(row.sectionId) ?? []
      if (flags.length > 0 && (traceCounts.get(row.sectionId) ?? 0) >= MAX_REDRAFTS_PER_SECTION) {
        flags.push('ai:regen_cap_reached')
        reasons.push(CAP_REASON)
        cappedIds.push(row.sectionId)
      }
      const confidence = scoreSection(flags)
      perSectionScores.push(confidence)
      reportSnapshot.push({
        sectionId:     row.sectionId,
        sectionNumber: row.sectionNumber,
        confidence,
        flags,
        reasons,
      })
      if (flags.length > 0) failingIds.push(row.sectionId)
      await tx.sectionContent.update({
        where: { id: row.id },
        data:  { aiConfidence: confidence, aiFlags: flags },
      })
    }
  })

  const confidenceOverall = overallConfidence(perSectionScores)
  const belowTargetCount = perSectionScores.filter(score => score < CONFIDENCE_TARGET).length
  // A check-only pass never re-drafts: it stops after this pass whatever it finds.
  const stop = checkOnly || shouldStopLoop({ iteration, confidenceOverall, failingCount: failingIds.length, belowTargetCount })

  log.info({
    documentId,
    iteration,
    sectionsTotal: rows.length,
    failing:       failingIds.length,
    confidenceOverall,
    willStop:      stop,
  }, 'ai_validation_pass: evaluated')

  await steps.emit('validation_pass_end',
    `Pass ${iteration} complete — ${confidenceOverall}% overall · ${failingIds.length} flagged · ${checkOnly ? 'flags only, nothing rewritten' : stop ? 'loop stops' : 'will re-draft flagged sections'}.`, {
      details: {
        iteration, sectionsTotal: rows.length, sectionsFailing: failingIds.length,
        confidenceOverall, modelUsed, willStop: stop, ...(checkOnly && { checkOnly: true }),
      },
    })

  // The last pass: the build plan's finishing in code (cross-references, references, abbreviations, fact
  // consistency), before the document is marked complete so nobody edits a section while code rewrites it.
  const finished: FinishFlags = stop ? await finishSafely({ prisma, log }, { documentId, versionId, docType: job.data.type, actorId: job.data.actorId, sourceUploadIds: job.data.sourceUploadIds, steps }) : new Map()
  const finalSnapshot = withFinishFlags(reportSnapshot, finished)

  // --- Persist document roll-up + log this pass -------------------------
  // Paused or stopped while this pass ran: keep that state, and don't queue the re-draft. Resume re-drafts the
  // flagged sections and carries on with the next pass.
  // Stopped during the last pass too: keep 'cancelled' rather than marking the draft complete over it.
  const heldState = (await prisma.document.findUnique({ where: { id: documentId }, select: { aiDraftState: true } }).catch(() => null))?.aiDraftState
  // Marked failed while it ran (the stalled-draft check): keep that, so the writer is not told it carried on.
  const held = heldState === 'failed' || (stop ? heldState === 'cancelled' : (heldState === 'paused' || heldState === 'cancelled'))
  const nextState: 'validating' | 'complete' = stop ? 'complete' : 'validating'
  const passFinishedAt = new Date()
  await prisma.$transaction([
    prisma.document.update({
      where: { id: documentId },
      data: {
        ...(!held && { aiDraftState: nextState }),
        aiConfidenceOverall: confidenceOverall,
        aiLastPassAt:        passFinishedAt,
        aiLastPassNumber:    iteration,
      },
    }),
    prisma.aiDraftingPass.upsert({
      where:  { documentId_passNumber: { documentId, passNumber: iteration } },
      create: {
        documentId,
        versionId,
        passNumber:      iteration,
        startedAt:       passStartedAt,
        finishedAt:      passFinishedAt,
        sectionsFlagged: failingIds.length,
        confidenceAfter: confidenceOverall,
        modelUsed,
        flagsJson:       finalSnapshot as unknown as object,
      },
      update: {
        finishedAt:      passFinishedAt,
        sectionsFlagged: failingIds.length,
        confidenceAfter: confidenceOverall,
        modelUsed,
        flagsJson:       finalSnapshot as unknown as object,
      },
    }),
  ])

  if (stop) {
    log.info({ documentId, iteration, confidenceOverall, residualFailing: failingIds.length }, 'ai_validation_pass: loop stopped')
    return {
      documentId,
      iteration,
      passing:            rows.length - failingIds.length,
      failing:            failingIds.length,
      failingIds,
      confidenceOverall,
      status:             failingIds.length === 0 ? 'complete' : 'complete_with_residuals',
    }
  }

  if (held) {
    if (heldState === 'paused') {
      await steps.emit('job_paused', `Paused after validation pass ${iteration}. Resume re-drafts the ${failingIds.length} flagged section${failingIds.length === 1 ? '' : 's'}, then runs pass ${iteration + 1}.`, {
        details: { iteration, resume: { targetSectionIds: failingIds, nextIteration: iteration + 1 } },
      })
    }
    return { documentId, iteration, held: heldState }
  }

  // Still below target + under the cap. Enqueue a targeted re-draft of the failing sections; it queues the next
  // validation pass when it ends (nextIteration), so that pass checks the new text and finishing runs after it.
  // Sections at the per-section redraft cap (bug G9) are excluded from the enqueue — their ai:regen_cap_reached
  // flag now surfaces in the SPA, telling the author to address them manually.
  const toRedraft = failingIds.filter(id => !cappedIds.includes(id))
  if (cappedIds.length > 0) {
    log.info({ documentId, iteration, cappedCount: cappedIds.length, cappedIds }, 'ai_validation_pass: redraft-cap excluded sections')
    await steps.emit('redraft_cap_reached',
      `${cappedIds.length} section${cappedIds.length === 1 ? '' : 's'} hit the ${MAX_REDRAFTS_PER_SECTION}-rewrite cap — author will address manually.`, {
        details: { iteration, cappedSectionIds: cappedIds, cap: MAX_REDRAFTS_PER_SECTION },
      })
  }
  if (toRedraft.length === 0) {
    log.info({ documentId, iteration }, 'ai_validation_pass: all failing sections at cap — skipping redraft, finishing run instead')
    const flagged = await finishSafely({ prisma, log }, { documentId, versionId, docType: job.data.type, actorId: job.data.actorId, sourceUploadIds: job.data.sourceUploadIds, steps })
    // This pass is already saved: add what finishing flagged, so the report can say why.
    if (flagged.size > 0) {
      await Promise.resolve(prisma.aiDraftingPass.update?.({
        where: { documentId_passNumber: { documentId, passNumber: iteration } },
        data:  { flagsJson: withFinishFlags(reportSnapshot, flagged) as unknown as object },
      })).catch(() => undefined)
    }
    await prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return {
      documentId,
      iteration,
      passing:            rows.length - failingIds.length,
      failing:            failingIds.length,
      failingIds,
      cappedIds,
      confidenceOverall,
      status:             'complete_with_residuals',
    }
  }
  try {
    await enqueue('clinical.ai_initial_draft', {
      documentId,
      versionId,
      projectId:        job.data.projectId,
      type:             job.data.type,
      sourceUploadIds:  job.data.sourceUploadIds,
      assigneeId:       job.data.assigneeId,
      actorId:          job.data.actorId,
      targetSectionIds: toRedraft,
      // Why each section failed, so its re-draft can fix it instead of repeating the same prompt.
      redraftReasons:   Object.fromEntries(toRedraft.map(id => [id, reasonsBySection.get(id) ?? []])),
      nextIteration:    iteration + 1,
      run,
    }, { delayMs: 1_000, jobId: `ai-redraft-${documentId}-${run}-${iteration}` })
  } catch (err) {
    log.error({ err, documentId, iteration }, 'ai_validation_pass: failed to enqueue re-draft — chain breaks')
    // Chain broke mid-loop; mark complete so the SPA stops polling.
    await prisma.document.update({
      where: { id: documentId },
      data:  { aiDraftState: 'complete' },
    }).catch(() => undefined)
  }

  return {
    documentId,
    iteration,
    passing:            rows.length - failingIds.length,
    failing:            failingIds.length,
    failingIds,
    confidenceOverall,
    status:             'reworking',
  }
}

interface SectionReport { sectionId: string; sectionNumber: string; confidence: number; flags: string[]; reasons: string[] }

/** The pass's report with what finishing flagged afterwards (an undefined abbreviation, a broken reference). */
function withFinishFlags(report: SectionReport[], finished: FinishFlags): SectionReport[] {
  return report.map(r => {
    const f = finished.get(r.sectionId)
    return f ? { ...r, flags: [...new Set([...r.flags, ...f.flags])], reasons: [...new Set([...r.reasons, ...f.reasons])] } : r
  })
}

/** Collapse Claude's free-text reason into one of the weighted codes. */
function classifyAiReason(reason: string): string {
  const r = reason.toLowerCase()
  if (/\b(unsupported|not supported by|no evidence|without (evidence|support)|not (in|from) the evidence|drawn from the example|invent(ed)?|fabricat)/.test(r)) {
    return 'ai:unsupported_claim'
  }
  if (/\b(template|section (number|title|structure)|should (contain|include))/.test(r)) {
    return 'ai:template_mismatch'
  }
  if (/\b(coherence|incoherent|disjointed|inconsistent|contradict)/.test(r)) {
    return 'ai:coherence_issue'
  }
  return 'ai:self_critique'
}

// -------- LLM-gated check helpers ------------------------------------------

const MAX_SOURCE_BYTES_PER_DOC = 20 * 1024 * 1024
// Env-tunable via AI_MAX_OUTPUT_TOKENS_CRITIQUE (default 8000).
// At 2000 the answer for a 50-section Protocol was cut off and read as
// "no flags" (2026-11-26). Centralised 2026-11-27.
const MAX_CRITIQUE_OUTPUT_TOKENS = CRITIQUE_OUTPUT_TOKENS

interface SourcePdfPayload {
  title:   string
  bytes:   Buffer
  /** Word / plain-text sources: their text. */
  text?:   string
  /** A sample or another study's document (document_sources.role = 'example'). */
  example: boolean
}

async function loadSourcePdfsForJob(
  prisma: Parameters<JobHandler>[1]['prisma'],
  documentId: string,
  sourceUploadIds: string[],
  log: Parameters<JobHandler>[1]['log'],
): Promise<SourcePdfPayload[]> {
  if (sourceUploadIds.length === 0) return []
  const [uploads, links] = await Promise.all([
    prisma.documentUpload.findMany({
      where: { id: { in: sourceUploadIds } },
      orderBy: [...SOURCE_ORDER],
      select: {
        id: true, title: true, fileName: true, blobKey: true, contentType: true,
        // The stored parse — the same text the drafter sends (parsed-source-text.ts). MUST match the drafter's
        // ordering + .text values so the cache_read prefix (Commit E, 1h TTL) hits byte-for-byte.
        parsedContent: true,
      },
    }),
    prisma.documentSource.findMany({ where: { documentId }, select: { uploadId: true, role: true } }).catch(() => []),
  ])
  const reader = createBlobReaderFromEnv()
  const out: SourcePdfPayload[] = []
  for (const u of uploads) {
    const kind = sourceKind(u.fileName, u.contentType)
    if (kind === 'other') continue
    const example = isExample(links.find(l => l.uploadId === u.id)?.role)
    // Cache hit — skip blob read + parse and use the text of the parse stored at upload time.
    const parsedText = parsedSourceText(u.parsedContent, kind)
    if (parsedText !== null) {
      out.push({ title: u.title ?? u.fileName, bytes: Buffer.alloc(0), text: parsedText, example })
      continue
    }
    try {
      const { bytes } = await reader.read('documents', u.blobKey)
      if (bytes.length > MAX_SOURCE_BYTES_PER_DOC) continue
      const text = kind === 'pdf' ? undefined : await readSourceText(bytes, kind)
      out.push({ title: u.title ?? u.fileName, bytes, text, example })
    } catch (err) {
      log.warn({ sourceId: u.id, err: err instanceof Error ? err.message : String(err) }, 'validation: could not read source blob')
    }
  }
  return out
}

/** Cut at a word, so the writer never reads half a one. */
const shorten = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max).replace(/\s+\S*$/, '')}…`)

interface AiCheckFlag {
  sectionId: string
  reason:    string
}

/**
 * One Claude call that runs both self-critique and cross-source
 * consistency over the entire drafted document. Returns a flat list of
 * { sectionId, reason } objects; sections not in the list are deemed
 * acceptable by Claude for this pass.
 *
 * Response is coerced through JSON.parse — Claude is told to return a
 * JSON array only. If parsing fails, the caller treats the whole check
 * as a no-op (completeness-only path still applies) rather than
 * failing the chain.
 */
async function runLlmChecks(args: {
  apiKey:     string
  /** The engine to check with (Admin Panel -> AI engine); omitted = Claude with apiKey. */
  engine?:    DraftEngine
  model:      string
  docType:    string
  sections:   Array<{ id: string; html: string }>
  sourcePdfs: SourcePdfPayload[]
  aiInstructions: string | null
  /** Today's date as the drafter was given it, and whether a quote is only this document's own version and date. */
  dateLine:   string
  isOwnVersionDate: (quote: string) => boolean
  /** The study fact sheet the sections were drafted with, when there is one. */
  factSheet?: FactSheet | null
  /** Cost tracker (migration 117). Records the Claude call into ai_call_records. */
  tracker?: ClaudeTracker
  documentId?: string
  /** Submit via Anthropic's Batch API (~50% off) + poll for completion.
   *  Cost-optimisation Commit F. Default false (sync call). */
  useBatchApi?: boolean
  log?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void }
}): Promise<{ flags: AiCheckFlag[]; inputTokens: number; outputTokens: number }> {
  // Claude through its SDK; GPT, Gemini or an added engine through the adapter, which speaks Claude's format.
  const client = await messagesClientFor(args.engine, args.apiKey)

  // Author's instructions anchor the "Template compliance" judgement
  // when they override defaults (e.g. "draft in Japanese" — the critic
  // mustn't flag Japanese prose as off-template). Omitted when null.
  const authorBlock = args.aiInstructions
    ? [
        ``,
        `Author's instructions for this document (judge sections AGAINST these, not against defaults):`,
        args.aiInstructions,
        ``,
      ].join('\n')
    : ''

  const system = [
    `You are reviewing a draft of a regulatory clinical writing deliverable (${args.docType}) for quality issues.`,
    `For every section, judge:`,
    `  1. Coherence — is the prose internally consistent + well-structured?`,
    `  2. Factual gaps — does it leave required material unaddressed?`,
    `  3. Template compliance — does it match what this section number/title should contain for a ${args.docType}?`,
    `  4. Source consistency — are the quantitative/clinical claims supported by the attached source documents?`,
    ...(args.sourcePdfs.some(p => p.example)
      ? [`  5. Facts from examples: a fact that appears only in an EXAMPLE source and not in any EVIDENCE source is an unsupported claim.`, EXAMPLE_SOURCES_RULE]
      : []),
    ...(args.factSheet
      ? [`  6. Study facts: a value that contradicts the STUDY FACT SHEET in the request, or a [TBD] fact filled in with a value, is an unsupported claim.`]
      : []),
    `  7. ${ANSWERABLE_TBD_CHECK}`,
    notAProblemRules(args.dateLine),
    `Return ONLY a JSON array of { "sectionId": "...", "quote": "the exact words of the section that are wrong, copied, at most 25 words; empty when something is missing", "reason": "one or two short, plain sentences: what is wrong, which source shows it, and how to fix it" } for sections that need revision.`,
    `Return an EMPTY array ("[]") if every section passes. No prose before or after. No code fences.`,
    authorBlock,
  ].join('\n')

  const sectionList = args.sections
    .map(s => `--- sectionId: ${s.id} ---\n${s.html}`)
    .join('\n\n')

  // 1h cache TTL (Commit E): matches the drafter's cache marker so the
  // validator cache-reads the exact prefix the drafter wrote. Validator
  // pays only cache_read on the attached sources — the biggest line
  // item on the bill before this.
  const { blocks } = await buildSourceBlocks(args.sourcePdfs, args.model, {
    cacheTtl: '1h',
    ...(args.engine && { pdfInput: args.engine.readsPdf, contextTokens: args.engine.contextTokens }),
  })

  const userPrompt = [
    `Attached sources (reference for the source-consistency check):`,
    args.sourcePdfs.length === 0 ? '(none)' : args.sourcePdfs.map(p => `- ${p.title}${p.example ? ' (EXAMPLE: structure and wording only, no facts)' : ' (EVIDENCE)'}`).join('\n'),
    ``,
    ...(args.factSheet ? [factSheetBlock(args.factSheet), ``] : []),
    `Draft sections to review:`,
    sectionList,
    ``,
    `Return the JSON array of sections that need revision.`,
  ].join('\n')

  const params = {
    model:      args.model,
    max_tokens: MAX_CRITIQUE_OUTPUT_TOKENS,
    // No temperature: see the note at the top of the drafter's call site
    // (ai-initial-draft.ts §building-the-call) — the SDK's API version
    // rejects temperature / top_p / top_k with 400. Non-convergence across
    // passes (bug G7) is inherent to the stochastic critique; the per-section
    // redraft cap (MAX_REDRAFTS_PER_SECTION, bug G9) bounds the cost impact.
    system,
    messages: [
      {
        role: 'user' as const,
        content: [
          ...blocks,
          { type: 'text' as const, text: userPrompt },
        ],
      },
    ],
  }

  const callStart = Date.now()
  const message = args.useBatchApi
    ? await submitBatchAndPoll(client, params, args.log)
    : await client.messages.create(params)

  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'validation_pass', id: args.documentId ?? null },
      intent: args.useBatchApi ? 'validation_pass_batch' : 'validation_pass',
    })
  }
  // Batch-API shape has `usage: ... | null` where the sync shape has
  // `usage | undefined`. Coerce for inputUsage's narrower signature.
  const usage = message.usage ?? undefined
  const { inputTokens } = inputUsage(usage)
  const outputTokens = typeof (usage?.output_tokens) === 'number' ? usage.output_tokens : 0

  const text = message.content
    .map((b: { type: string; text?: string }) => (b.type === 'text' ? (b.text ?? '') : ''))
    .join('\n')
    .trim()
  if (!text) return { flags: [], inputTokens, outputTokens }

  // Strip a possible code-fence wrapper; parse; coerce.
  const stripped = text.replace(/^\s*```[a-zA-Z]*\s*\n?/, '').replace(/\n?\s*```\s*$/, '').trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped)
  } catch {
    return { flags: [], inputTokens, outputTokens }  // malformed response — treat the pass as critique-skipped
  }
  if (!Array.isArray(parsed)) return { flags: [], inputTokens, outputTokens }

  const htmlById = new Map(args.sections.map(s => [s.id, s.html]))
  const out: AiCheckFlag[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const row = item as { sectionId?: unknown; reason?: unknown; quote?: unknown }
    if (typeof row.sectionId !== 'string' || !htmlById.has(row.sectionId)) continue
    // A flag about words the section does not have, or about nothing but the version and drafting date, is a false alarm.
    const quote = typeof row.quote === 'string' ? row.quote.trim() : ''
    if (quote && (!quoteIsInSection(quote, htmlById.get(row.sectionId)!) || args.isOwnVersionDate(quote))) {
      args.log?.info({ sectionId: row.sectionId, quote: quote.slice(0, 200) }, 'ai_validation_pass: false alarm dropped')
      continue
    }
    out.push({
      sectionId: row.sectionId,
      reason:    typeof row.reason === 'string' && row.reason.trim() ? shorten(row.reason.trim(), 600) : 'needs revision',
    })
  }
  return { flags: out, inputTokens, outputTokens }
}

// ────────────────────────────────────────────────────────────────────────
// Batch API submission + polling (cost-optimisation Commit F).
//
// Submits a single-request batch (~50% off), polls every BATCH_POLL_MS up
// to BATCH_MAX_POLL_MS (30 min), then fetches the result. Returns the
// SAME Anthropic Message shape the sync path returns, so the rest of
// runLlmChecks is unchanged. Throws on timeout or batch-level failure —
// the caller logs + treats as critique-skipped (the deterministic checks
// still ran before this function was called).
const BATCH_POLL_MS     = 30_000
const BATCH_MAX_POLL_MS = 30 * 60 * 1000

interface BatchMessageShape {
  content: Array<{ type: string; text?: string }>
  usage?:  { input_tokens?: number | null; output_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null } | null
}
interface AnthropicClientForBatch {
  messages: {
    create: (params: unknown) => Promise<unknown>
    batches: {
      create:   (params: unknown) => Promise<{ id: string; processing_status: string }>
      retrieve: (id: string) => Promise<{ id: string; processing_status: string }>
      results:  (id: string) => Promise<AsyncIterable<BatchResultLine>>
    }
  }
}
interface BatchResultLine {
  custom_id: string
  result:    {
    type:    'succeeded' | 'errored' | 'canceled' | 'expired'
    message?: BatchMessageShape
    error?:   { type: string; message: string }
  }
}

async function submitBatchAndPoll(
  client: unknown,
  params: Record<string, unknown>,
  log?:    { info(obj: object, msg: string): void; warn(obj: object, msg: string): void },
): Promise<BatchMessageShape> {
  const c = client as AnthropicClientForBatch
  const customId = `validation-${Date.now()}`
  const batch = await c.messages.batches.create({
    requests: [{ custom_id: customId, params }],
  })
  log?.info({ batchId: batch.id, customId }, 'ai_validation_pass: batch submitted')

  // Poll until done or cap hit.
  const deadline = Date.now() + BATCH_MAX_POLL_MS
  let status = batch.processing_status
  while (status !== 'ended') {
    if (Date.now() > deadline) {
      throw new Error(`batch_timeout_after_${Math.round(BATCH_MAX_POLL_MS / 60_000)}min`)
    }
    await new Promise(r => setTimeout(r, BATCH_POLL_MS))
    const latest = await c.messages.batches.retrieve(batch.id)
    status = latest.processing_status
  }

  // Pull the single result that matches our custom_id.
  const stream = await c.messages.batches.results(batch.id)
  for await (const line of stream) {
    if (line.custom_id !== customId) continue
    if (line.result.type === 'succeeded' && line.result.message) return line.result.message
    throw new Error(`batch_request_${line.result.type}: ${line.result.error?.message ?? 'no message'}`)
  }
  throw new Error('batch_result_missing_for_custom_id')
}

export const __test__ = { submitBatchAndPoll, BATCH_POLL_MS, BATCH_MAX_POLL_MS, loadSourcePdfsForJob }

/** Section numbers the document's build plan keeps out of AI drafting (main headings, code-built); empty without a plan. */
async function sectionsNotDraftedByAi(
  prisma: Parameters<JobHandler>[1]['prisma'],
  documentId: string,
  docType: string,
  numbers: string[],
): Promise<Set<string>> {
  const doc = await prisma.document.findUnique({ where: { id: documentId }, select: { policyVersionAtCreate: true } }).catch(() => null)
  if (doc?.policyVersionAtCreate == null) return new Set()
  const row = await prisma.documentTypePolicy.findUnique({
    where:  { docType_version: { docType: docType.replace(/-/g, '_'), version: doc.policyVersionAtCreate } },
    select: { buildPlan: true },
  }).catch(() => null)
  const plan = asBuildPlan(row?.buildPlan ?? null)
  if (!plan) return new Set()
  return new Set([...(plan.headings === 'lead_in' ? [] : headingNumbers(numbers)), ...plan.builtByCode.map(s => s.number)])
}
