// Publications AI validation-pass worker — Module B analogue of
// clinical.ai_validation_pass. Runs after publications.ai_initial_draft
// commits (chained via enqueue on complete). Each pass evaluates every
// section against four check kinds, collects failing sections, and —
// if any fail AND the iteration cap isn't reached — enqueues a
// targeted re-draft of the failing sections, then re-enqueues itself
// for the next pass.
//
// Checks (in order):
//   1. Completeness (deterministic) — stripped HTML ≥ MIN_CONTENT_CHARS.
//   2. ICMJE / authorship (deterministic) — every PublicationAuthor has
//      confirmed all four ICMJE criteria (met=true on PubIcmjeCriterion).
//   3. Disclosure scan (deterministic, Phase M-B.7):
//      a. data-availability statement present somewhere in the body
//      b. funding statement present somewhere in the body
//   4. Guideline compliance (LLM-gated) — Claude checks that items
//      required by the policy's guidelineKey (CONSORT/STROBE/PRISMA/
//      MOOSE/ICMJE/CARE/SPIRIT/ARRIVE) are present across the draft.
//   5. Citation grounding (LLM-gated) — Claude verifies drafted claims
//      against attached source PDFs and flags unsupported assertions.
//
// Loop control (same thresholds as Module A):
//   CONFIDENCE_TARGET = 85, MIN_ITERATIONS = 3, MAX_ITERATIONS = 5.
//
// Rubric mirrors Module A's weights + extends with Module-B-specific
// flag codes:
//   completeness:too_short       = 40
//   ai:guideline_gap             = 30   (new — unmet CONSORT/STROBE/…)
//   ai:unsupported_claim         = 30
//   ai:self_critique             = 30
//   ai:coherence_issue           = 20
//   ai:template_mismatch         = 20
//   icmje:author_incomplete      = 25   (new — ICMJE criteria not acknowledged)
// Everything else → AI_UNKNOWN_WEIGHT = 15.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { resolvePubPolicyForPublication } from './pub-policy-prompt.js'
import { CRITIQUE_OUTPUT_TOKENS } from '../token-limits.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import { buildCachedPdfBlocks } from './source-blocks.js'
import { renderDistilledAsText } from './source-distillation/render.js'
import type { DistilledRecord } from './source-distillation/validators.js'
import type { JobHandler } from './types.js'

// Cost-optimisation Commit F (Publications): same env flag the clinical
// validator honours; read live so tests can flip mid-run. When on, the
// LLM check submits via Anthropic's Batch API (~50% off) + polls up to
// 30 min. See submitBatchAndPoll below for the shape.
function batchValidationEnabled(): boolean {
  const v = (process.env.FEATURE_BATCH_VALIDATION ?? '').trim().toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
}

interface PubAiValidationPassPayload {
  publicationId: string
  versionId:     string
  projectId:     string
  actorId:       string
  iteration:     number
  /** Diff-only validation (2026-12-10). The sections re-drafted in the
   *  preceding redraft, forwarded by the validator's own chain enqueue.
   *  When set and non-empty on iteration > 1, the validator re-evaluates
   *  ONLY these sections — unchanged sections carry their prior-pass
   *  verdict forward. Omit or leave empty on iteration=1. */
  priorRedraftSectionIds?: string[]
}

// ────────────────────────────────────────────────────────────────────────
// Confidence rubric. Keep in sync with Module A's weights where codes
// overlap; Module-B codes (ai:guideline_gap, icmje:author_incomplete)
// are additive.

const FLAG_WEIGHTS: Readonly<Record<string, number>> = {
  'completeness:too_short':   40,
  'ai:self_critique':         30,
  'ai:template_mismatch':     20,
  'ai:coherence_issue':       20,
  'ai:unsupported_claim':     30,
  'ai:guideline_gap':         30,
  'icmje:author_incomplete':  25,
  // Phase M-B.7 — deterministic disclosure checks.
  'disclosure:das_missing':      20,
  'disclosure:funding_missing':  20,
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
// Per-section redraft cap (bug G9). Mirrors the CW cap in ai-validation-pass.ts:
// a section rewritten MAX_REDRAFTS_PER_SECTION times without the critique clearing
// gets an ai:regen_cap_reached flag and is excluded from the next re-draft enqueue.
const MAX_REDRAFTS_PER_SECTION = 3

function shouldStopLoop(a: { iteration: number; confidenceOverall: number; failingCount: number }): boolean {
  if (a.iteration >= MAX_ITERATIONS) return true
  if (a.failingCount === 0) return true
  if (a.iteration >= MIN_ITERATIONS && a.confidenceOverall >= CONFIDENCE_TARGET) return true
  return false
}

// ────────────────────────────────────────────────────────────────────────

const MIN_CONTENT_CHARS = 80
const MAX_SOURCE_BYTES_PER_DOC = 20 * 1024 * 1024
// Env-tunable via AI_MAX_OUTPUT_TOKENS_CRITIQUE (default 8000,
// centralised 2026-11-27). Was 3000 historically.
const MAX_CRITIQUE_OUTPUT_TOKENS = CRITIQUE_OUTPUT_TOKENS

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
}

interface SourcePdfPayload {
  title: string
  bytes: Buffer
  /** Distilled text block OR raw parsed source text (migration 134). When
   *  set, the drafter + validator send this as a text document block
   *  instead of a PDF block. MUST mirror the drafter's loader so the
   *  attached-sources prefix is byte-for-byte identical — that's the
   *  precondition for Anthropic's cache_read to hit (Commit E). */
  text?: string
  /** 2026-12-10 — kind of distilled text when `text` is a distilled
   *  record. Used by the user-prompt legend so the validator treats
   *  evidence digests and style references differently. Undefined when
   *  `text` is raw parsed source or when no text is attached. */
  distilledKind?: 'evidence' | 'example'
}

/** Loads the publication's sources in the SAME order + shape the drafter
 *  uses. Both paths unioned: distilled text (new wizard) + legacy PDF
 *  (pre-wizard sourceDocumentId). Keep the order aligned with
 *  pub-ai-initial-draft.ts so the cached prefix is identical. */
async function loadSourcesForPublication(
  prisma: Parameters<JobHandler>[1]['prisma'],
  pub: { sourceDocumentId: string | null; sourceDistillationIds: string[] },
  log: Parameters<JobHandler>[1]['log'],
): Promise<SourcePdfPayload[]> {
  const out: SourcePdfPayload[] = []

  // Distilled (wizard-era) sources first — matches the drafter's ordering.
  if (pub.sourceDistillationIds.length > 0) {
    const dists = await prisma.sourceDistillation.findMany({
      where:  { id: { in: pub.sourceDistillationIds }, status: 'approved' },
      select: { id: true, kind: true, originalFileName: true, distilledJson: true },
    })
    for (const d of dists) {
      const record = d.distilledJson as unknown as DistilledRecord | null
      if (!record) continue
      const kind = (d.kind === 'evidence' || d.kind === 'example') ? d.kind : 'example'
      out.push({
        title: d.originalFileName,
        bytes: Buffer.alloc(0),
        text:  renderDistilledAsText(record, { fileName: d.originalFileName, kind }),
        distilledKind: kind,
      })
    }
  }

  // Legacy PDF path. Reader fast-path via extractedText mirrors the
  // drafter (so the Commit E cache prefix hits byte-for-byte).
  if (!pub.sourceDocumentId) return out
  const links = await prisma.documentSource.findMany({
    where: { documentId: pub.sourceDocumentId },
    select: { uploadId: true },
  })
  if (links.length === 0) return out
  const uploads = await prisma.documentUpload.findMany({
    where: { id: { in: links.map(l => l.uploadId) } },
    select: {
      id: true, title: true, fileName: true, blobKey: true, contentType: true,
      extractedText: true, extractedTextChars: true,
    },
  })
  const MIN_EXTRACTED_CHARS = 500
  const reader = createBlobReaderFromEnv()
  for (const u of uploads) {
    if (u.contentType !== 'application/pdf') continue
    if (u.extractedText && (u.extractedTextChars ?? 0) >= MIN_EXTRACTED_CHARS) {
      out.push({ title: u.title ?? u.fileName, bytes: Buffer.alloc(0), text: u.extractedText })
      continue
    }
    try {
      const { bytes } = await reader.read('documents', u.blobKey)
      if (bytes.length > MAX_SOURCE_BYTES_PER_DOC) continue
      out.push({ title: u.title ?? u.fileName, bytes })
    } catch (err) {
      log.warn({ uploadId: u.id, err: err instanceof Error ? err.message : String(err) }, 'pub_validation: could not read source blob')
    }
  }
  return out
}

interface AiCheckFlag {
  sectionId: string
  code:      string       // mapped to FLAG_WEIGHTS key
  reason:    string
}

function stripJsonFence(text: string): string {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/i.exec(text.trim())
  return (m ? m[1]! : text).trim()
}

/** One Claude call that runs guideline compliance + citation grounding
 *  + general self-critique. Returns a flat list of { sectionId, code,
 *  reason }. Sections not in the list are clean. JSON parse failure =
 *  no flags (deterministic checks still apply). */
async function runLlmChecks(args: {
  apiKey:        string
  model:         string
  docType:       string
  guidelineKey:  string | null
  /** Multi-value guideline pins (migration 122). When present, takes
   *  precedence over the single-value `guidelineKey` above. */
  guidelineKeys?: string[]
  sections:      Array<{ id: string; number: string; title: string; html: string }>
  sourcePdfs:    SourcePdfPayload[]
  aiInstructions: string | null
  tracker?:       ClaudeTracker
  publicationId?: string
  log?:           { info(obj: object, msg: string): void; warn(obj: object, msg: string): void }
  /** Per-publication override of FEATURE_BATCH_VALIDATION (deferred #3,
   *  2026-12-04). Undefined = use env flag; true/false = force the path. */
  useBatchApi?:   boolean
}): Promise<AiCheckFlag[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY is set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const activeGuidelines = (args.guidelineKeys?.length ?? 0) > 0
    ? args.guidelineKeys!
    : (args.guidelineKey ? [args.guidelineKey] : [])
  const guidelineLine = activeGuidelines.length > 0
    ? `Reporting ${activeGuidelines.length > 1 ? 'guidelines' : 'guideline'} to check: ${activeGuidelines.join(', ')}. Flag any required checklist items that are missing from the drafted sections.`
    : 'No specific reporting guideline configured — skip guideline-compliance flags.'

  const authorBlock = args.aiInstructions
    ? `\nAuthor's style / scope directives (consider when deciding what counts as a template mismatch): ${args.aiInstructions}\n`
    : ''

  const system = [
    `You are the validation reviewer for a scientific-writing deliverable (${args.docType}).`,
    ``,
    `Evaluate the drafted sections below against three checks:`,
    `  (a) GUIDELINE COMPLIANCE — ${guidelineLine}`,
    `  (b) CITATION GROUNDING — Flag any claim (numeric value, named intervention, patient count, effect size, date) that is not supported by the attached source PDFs. "Not supported" means the attached PDFs do not contain the figure or assertion verbatim or near-verbatim.`,
    `  (c) SELF-CRITIQUE — Flag sections with coherence problems, template mismatch (wrong structure for the section id), or obvious fabrication.`,
    authorBlock,
    ``,
    `OUTPUT CONTRACT — return ONLY a JSON array of objects, each shaped:`,
    `  { "sectionId": "<matching section id>", "code": "ai:guideline_gap" | "ai:unsupported_claim" | "ai:coherence_issue" | "ai:template_mismatch" | "ai:self_critique", "reason": "<one sentence>" }`,
    `No prose before or after the JSON. No markdown fences. An empty array means every section passed every LLM check.`,
    ``,
    `Rules:`,
    `  - Report AT MOST one flag per (sectionId, code) combination.`,
    `  - Only flag issues you are confident about. If the sources are silent on a claim, prefer "ai:unsupported_claim" over "ai:self_critique".`,
    `  - Skip ICMJE / authorship checks — those are handled by a separate deterministic check.`,
    `  - Section ids MUST match the ones in the drafted-sections block exactly.`,
  ].join('\n')

  // 1h cache TTL (Commit E) — the attached-sources prefix MUST mirror
  // the drafter's call shape so this validator cache-reads what the
  // drafter cache-wrote. Both sides partition into PDF-bytes and
  // distilled-text blocks in the same order.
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

  // 2026-12-10 — per-source labelling so the validator distinguishes
  // EVIDENCE DIGEST sources (facts preserved, verbatim citations allowed)
  // from STYLE REFERENCE sources (facts stripped, do not treat as truth).
  // The old blanket "facts-stripped" sentence was telling the validator to
  // reject verbatim evidence citations after Commit 3b made evidence
  // distillable.
  const sourceLegend = args.sourcePdfs.length === 0
    ? `No sources attached.`
    : `Attached sources:\n${args.sourcePdfs.map(p => {
        const label =
          p.distilledKind === 'example'  ? ' (STYLE REFERENCE — facts stripped, not evidence)' :
          p.distilledKind === 'evidence' ? ' (EVIDENCE DIGEST — cite verbatim with page refs)' :
          p.text                         ? ' (EVIDENCE — parsed source text)' :
                                           ''
        return `- ${p.title}${label}`
      }).join('\n')}`
  const userPrompt = [
    sourceLegend,
    ``,
    `Drafted sections to evaluate:`,
    draftedBlock,
    ``,
    `Return the JSON array now.`,
  ].join('\n')

  // Per-publication override wins; fall back to the env flag when the
  // publication hasn't set a preference (deferred #3, 2026-12-04).
  const batchEnabled = args.useBatchApi ?? batchValidationEnabled()
  const params = {
    model:      args.model,
    max_tokens: MAX_CRITIQUE_OUTPUT_TOKENS,
    // No temperature — API rejects it (see note in ai-initial-draft.ts).
    // Non-convergence bounded by MAX_REDRAFTS_PER_SECTION (bug G9).
    system,
    messages: [
      {
        role: 'user' as const,
        content: [
          ...pdfBlocks,
          ...textBlocks,
          { type: 'text' as const, text: userPrompt },
        ],
      },
    ],
  }

  const callStart = Date.now()
  const message = batchEnabled
    ? await submitBatchAndPoll(client, params, args.log)
    : await client.messages.create(params)

  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'publication', id: args.publicationId ?? null },
      intent: batchEnabled ? 'pub_validation_pass_batch' : 'pub_validation_pass',
    })
  }

  // Batch path returns a loosely-typed Message; sync path returns the
  // SDK's strictly-typed one. Narrow here so the parse path is shared.
  const content = (message as { content: Array<{ type: string; text?: string }> }).content
  const text = content
    .map(b => (b.type === 'text' ? (b.text ?? '') : ''))
    .join('\n')
    .trim()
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

export const handleAiValidationPassPublication: JobHandler<PubAiValidationPassPayload> = async (
  job, { prisma, log, enqueue },
) => {
  const { publicationId, versionId, iteration } = job.data

  if (iteration > MAX_ITERATIONS) {
    log.warn({ publicationId, iteration }, 'pub_ai_validation_pass: iteration cap reached')
    await prisma.publication.update({
      where: { id: publicationId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'iteration_cap_reached', iteration }
  }

  const rowsRaw = await prisma.publicationSectionContent.findMany({
    where: { publicationVersionId: versionId },
    // Diff-only validation (2026-12-10): aiFlags pulled so unchanged
    // sections can carry forward their prior-pass verdict.
    select: { id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true, aiSpanCount: true, aiFlags: true },
  })
  // Skip non-AI structural sections (bug G8): if the drafter never wrote the
  // section (aiSpanCount=0), validating AI critique over it produces false
  // positives + meaningless confidence scores. Only AI-authored content is
  // evaluated for AI quality.
  const rows = rowsRaw.filter(r => (r.aiSpanCount ?? 0) > 0)
  // Diff-only validation (2026-12-10): on iteration > 1, scope the LLM
  // critique to the re-drafted subset. Unchanged sections carry forward
  // their prior aiFlags. Document-wide confidence is still computed over
  // every row. Template/document-type agnostic.
  const priorRedraft = iteration > 1 && job.data.priorRedraftSectionIds && job.data.priorRedraftSectionIds.length > 0
    ? new Set(job.data.priorRedraftSectionIds)
    : null
  const rowsForCritique = priorRedraft === null ? rows : rows.filter(r => priorRedraft.has(r.sectionId))
  if (rows.length === 0) {
    log.warn({ publicationId, versionId }, 'pub_ai_validation_pass: no section rows — nothing to validate')
    await prisma.publication.update({
      where: { id: publicationId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return { skipped: 'no_sections', iteration }
  }

  const flagsBySection   = new Map<string, string[]>()
  const reasonsBySection = new Map<string, string[]>()
  // Seed carry-forward aiFlags for sections NOT in the re-draft subset
  // (iteration > 1 only). Completeness re-runs below and may add/clear its
  // own flag so we strip that one from the carry set first.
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

  // --- 2. ICMJE authorship / disclosures (deterministic) -----------------
  // Each PublicationAuthor must have all four PubIcmjeCriterion rows
  // with .met=true. Missing confirmations flag the 'disclosures'
  // section if one exists, else the first section (so the failure is
  // visible somewhere).
  const authors = await prisma.publicationAuthor.findMany({
    where:   { publicationId, removedAt: null },
    select:  { id: true, name: true },
  })
  if (authors.length > 0) {
    const criteria = await prisma.pubIcmjeCriterion.findMany({
      where:  { authorId: { in: authors.map(a => a.id) } },
      select: { authorId: true, criterionIndex: true, met: true },
    })
    const metByAuthor = new Map<string, Set<number>>()
    for (const a of authors) metByAuthor.set(a.id, new Set())
    for (const c of criteria) {
      if (c.met) metByAuthor.get(c.authorId)?.add(c.criterionIndex)
    }
    const incomplete = authors.filter(a => (metByAuthor.get(a.id)?.size ?? 0) < 4)
    if (incomplete.length > 0) {
      const target = rows.find(r => r.sectionId === 'disclosures') ?? rows[0]!
      flagsBySection.get(target.sectionId)!.push('icmje:author_incomplete')
      ;(reasonsBySection.get(target.sectionId) ?? reasonsBySection.set(target.sectionId, []).get(target.sectionId)!)
        .push(`${incomplete.length} co-author${incomplete.length === 1 ? '' : 's'} have not confirmed all four ICMJE criteria (${incomplete.map(a => a.name).slice(0, 3).join(', ')}${incomplete.length > 3 ? `, +${incomplete.length - 3}` : ''})`)
    }
  }

  // --- 3. Disclosure scans (deterministic, Phase M-B.7) ------------------
  // Scan the whole-document body for data-availability + funding
  // disclosures. Missing ones flag the 'disclosures' section if one
  // exists, else the first section — same fallback as the ICMJE check.
  // Phrase lists cover common wording; false negatives are acceptable
  // (admin can force-approve) — false positives are the risk to avoid.
  const DAS_PATTERNS = [
    /data\s+availability/i,
    /data\s+sharing\s+statement/i,
    /underlying\s+data/i,
    /supporting\s+data\s+(are|will be|is)\s+available/i,
  ]
  const FUNDING_PATTERNS = [
    /\bfunding\b/i,
    /\bfunded\s+by\b/i,
    /\bsponsored\s+by\b/i,
    /\bgrant\s+(number|no\.|#)/i,
    /\bno\s+external\s+funding\b/i,
  ]
  const wholeDocText = rows.map(r => stripTags(r.contentHtml ?? '')).join('\n\n')
  const disclosureTarget = rows.find(r => r.sectionId === 'disclosures') ?? rows[0]!
  if (wholeDocText.length > 0) {
    if (!DAS_PATTERNS.some(re => re.test(wholeDocText))) {
      flagsBySection.get(disclosureTarget.sectionId)!.push('disclosure:das_missing')
      ;(reasonsBySection.get(disclosureTarget.sectionId) ?? reasonsBySection.set(disclosureTarget.sectionId, []).get(disclosureTarget.sectionId)!)
        .push('No data-availability statement found. Journals (ICMJE, PLoS, Nature family) require one; add a sentence covering where / how the underlying data can be obtained.')
    }
    if (!FUNDING_PATTERNS.some(re => re.test(wholeDocText))) {
      flagsBySection.get(disclosureTarget.sectionId)!.push('disclosure:funding_missing')
      ;(reasonsBySection.get(disclosureTarget.sectionId) ?? reasonsBySection.set(disclosureTarget.sectionId, []).get(disclosureTarget.sectionId)!)
        .push('No funding disclosure found. Add a funding statement (grant numbers + sponsor, or explicitly "No external funding").')
    }
  }

  // --- 4+5. LLM (guideline + citation grounding + self-critique) ---------
  let modelUsed: string | null = null
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  // Diff-only: skip the LLM critique entirely when the re-drafted subset is
  // empty (nothing to re-check this pass). Completeness + carry-forward
  // flags still drive the verdict.
  const hasDraftedContent = rowsForCritique.length > 0
    && rowsForCritique.some(r => stripTags(r.contentHtml ?? '').length >= MIN_CONTENT_CHARS)
  if (apiKey && hasDraftedContent) {
    try {
      const project = await prisma.project.findUnique({
        where: { id: job.data.projectId },
        select: { tenantId: true },
      })
      modelUsed = await resolveDraftModel(prisma, project?.tenantId ?? null)

      const pub = await prisma.publication.findUnique({
        where: { id: publicationId },
        select: {
          type: true, subtype: true, sourceDocumentId: true,
          sourceDistillationIds: true,
          smePrompt: true, useBatchValidation: true,
          pubTypePolicyVersionAtCreate:    true,
          publicationAiPromptRecordId:     true,
        },
      })
      if (pub) {
        const docType = (pub.subtype ? `${pub.type}_${pub.subtype}` : pub.type).toLowerCase().replace(/-/g, '_')
        const policy = await resolvePubPolicyForPublication(prisma, {
          docType,
          pubTypePolicyVersionAtCreate:     pub.pubTypePolicyVersionAtCreate,
          publicationAiPromptRecordId:      pub.publicationAiPromptRecordId,
        })
        const sourcePdfs = await loadSourcesForPublication(prisma, pub, log)

        // Cost tracker (migration 117) for the LLM validation call. Tagged
        // as entity 'publication' + publicationId so the dashboard rolls
        // validator cost into the same publication bucket as the drafter.
        const tracker = createClaudeTracker({
          prisma, log,
          actorId:   job.data.actorId,
          module:    'B',
          intent:    'pub_validation_pass',
          tenantId:  project?.tenantId ?? null,
          projectId: job.data.projectId,
          documentId: publicationId,
        })

        const aiFlagged = await runLlmChecks({
          apiKey,
          model:         modelUsed,
          docType,
          guidelineKey:  policy?.guidelineKey ?? null,
          guidelineKeys: policy?.guidelineKeys ?? [],
          // Diff-only: only the re-drafted subset (or every row on iteration 1)
          // is sent for LLM critique. Unchanged sections carry forward their
          // prior aiFlags via the seed loop above.
          sections:      rowsForCritique.map(r => ({ id: r.sectionId, number: r.sectionNumber, title: r.sectionTitle, html: r.contentHtml ?? '' })),
          sourcePdfs,
          aiInstructions: pub.smePrompt?.trim() || null,
          tracker, publicationId,
          log,
          // Per-publication override (deferred #3, 2026-12-04). Null =
          // fall back to FEATURE_BATCH_VALIDATION env flag at runtime.
          useBatchApi: pub.useBatchValidation ?? undefined,
        })
        for (const flag of aiFlagged) {
          const bucket = flagsBySection.get(flag.sectionId)
          if (!bucket) continue
          // Prevent duplicate (sectionId, code) — LLM may still repeat.
          if (!bucket.includes(flag.code)) bucket.push(flag.code)
          ;(reasonsBySection.get(flag.sectionId) ?? reasonsBySection.set(flag.sectionId, []).get(flag.sectionId)!)
            .push(flag.reason)
        }
        log.info({ publicationId, iteration, aiFlaggedCount: aiFlagged.length }, 'pub_ai_validation_pass: LLM checks applied')
      }
    } catch (err) {
      log.warn({
        publicationId, iteration,
        err: err instanceof Error ? err.message : String(err),
      }, 'pub_ai_validation_pass: LLM checks failed — continuing with deterministic only')
    }
  }

  // Per-section redraft counts (bug G9). No pub-specific trace table, so we count
  // via aiCallRecord where documentId = publicationId and intent = 'draft_section'.
  const traceCounts = new Map<string, number>()
  try {
    const traceGroups = await prisma.aiCallRecord.groupBy({
      by:     ['sectionId'],
      where:  { documentId: publicationId, intent: 'draft_section', sectionId: { not: null } },
      _count: { _all: true },
    })
    for (const g of traceGroups) if (g.sectionId) traceCounts.set(g.sectionId, g._count._all)
  } catch (err) {
    log.warn({ err, publicationId }, 'pub_ai_validation_pass: redraft-cap trace count failed (non-fatal)')
  }

  // --- Compute scores + persist per-section ------------------------------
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
      await tx.publicationSectionContent.update({
        where: { id: row.id },
        data:  { aiConfidence: confidence, aiFlags: flags },
      })
    }
  })

  const confidenceOverall = overallConfidence(perSectionScores)
  const stop = shouldStopLoop({ iteration, confidenceOverall, failingCount: failingIds.length })

  log.info({
    publicationId, iteration,
    sectionsTotal: rows.length,
    failing:       failingIds.length,
    confidenceOverall,
    willStop:      stop,
  }, 'pub_ai_validation_pass: evaluated')

  const nextState: 'validating' | 'complete' = stop ? 'complete' : 'validating'
  await prisma.publication.update({
    where: { id: publicationId },
    data:  { aiDraftState: nextState },
  }).catch(() => undefined)

  if (stop) {
    // Phase M-B.5 — notify all co-authors that the drafting + validation
    // chain finished. Includes the residual-failing count so the author
    // knows whether sections still need manual fixes. Direct Prisma
    // insert (worker can't use app.notifications.send).
    try {
      const pubRow = await prisma.publication.findUnique({
        where:  { id: publicationId },
        select: { title: true, projectId: true },
      })
      const authors = await prisma.publicationAuthor.findMany({
        where:  { publicationId, removedAt: null, userId: { not: null } },
        select: { userId: true },
      })
      const recipientIds = Array.from(new Set(authors.map(a => a.userId!)))
      const severity = failingIds.length === 0 ? 'info' : 'warning'
      const body = failingIds.length === 0
        ? `All sections cleared validation at ${confidenceOverall}% confidence (${iteration} pass${iteration === 1 ? '' : 'es'}).`
        : `${failingIds.length} section${failingIds.length === 1 ? '' : 's'} still failing after ${iteration} pass${iteration === 1 ? '' : 'es'} (${confidenceOverall}% overall).`
      for (const recipientId of recipientIds) {
        await prisma.notification.create({
          data: {
            recipientId,
            kind:        'publication.validation_complete',
            severity,
            title:       `AI validation ${failingIds.length === 0 ? 'complete' : 'complete (with residuals)'} — "${pubRow?.title ?? ''}"`,
            body,
            linkPath:    pubRow ? `/projects/${pubRow.projectId}/scientific-writing/publications/${publicationId}/edit` : null,
            channels:    ['in_app'],
            payload:     { publicationId, iteration, confidenceOverall, failing: failingIds.length },
          },
        }).catch(err => log.warn({ err, recipientId }, 'publication.validation_complete: notification write failed'))
      }
    } catch (err) {
      log.warn({ err, publicationId }, 'publication.validation_complete: fan-out failed')
    }

    return {
      publicationId, iteration,
      passing:           rows.length - failingIds.length,
      failing:           failingIds.length,
      failingIds,
      confidenceOverall,
      status:            failingIds.length === 0 ? 'complete' : 'complete_with_residuals',
    }
  }

  // Sections at the per-section redraft cap (bug G9) are excluded from the enqueue —
  // their ai:regen_cap_reached flag now surfaces so the author handles them manually.
  const toRedraft = failingIds.filter(id => !cappedIds.includes(id))
  if (cappedIds.length > 0) {
    log.info({ publicationId, iteration, cappedCount: cappedIds.length, cappedIds }, 'pub_ai_validation_pass: redraft-cap excluded sections')
  }
  if (toRedraft.length === 0) {
    log.info({ publicationId, iteration }, 'pub_ai_validation_pass: all failing sections at cap — skipping redraft')
    await prisma.publication.update({
      where: { id: publicationId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
    return {
      publicationId, iteration,
      passing:           rows.length - failingIds.length,
      failing:           failingIds.length,
      failingIds,
      cappedIds,
      confidenceOverall,
      status:            'complete_with_residuals',
    }
  }

  try {
    await enqueue('publications.ai_initial_draft', {
      publicationId,
      projectId:        job.data.projectId,
      actorId:          job.data.actorId,
      targetSectionIds: toRedraft,
    }, { delayMs: 1_000, jobId: `pub-ai-redraft-${publicationId}-${iteration}` })

    await enqueue('publications.ai_validation_pass', {
      ...job.data,
      iteration: iteration + 1,
      // Diff-only validation: the next pass critiques only these.
      priorRedraftSectionIds: toRedraft,
    }, { delayMs: 10_000, jobId: `pub-ai-validation-${publicationId}-${iteration + 1}` })
  } catch (err) {
    log.error({ publicationId, iteration, err: err instanceof Error ? err.message : String(err) }, 'pub_ai_validation_pass: enqueue failed — chain breaks')
    await prisma.publication.update({
      where: { id: publicationId }, data: { aiDraftState: 'complete' },
    }).catch(() => undefined)
  }

  return {
    publicationId, iteration,
    passing:           rows.length - failingIds.length,
    failing:           failingIds.length,
    failingIds,
    confidenceOverall,
    status:            'chained',
  }
}

// ────────────────────────────────────────────────────────────────────────
// Batch API submission + polling (cost-optimisation Commit F for
// Publications). Shape + polling cadence mirrors the CW helper in
// apps/worker/src/jobs/ai-validation-pass.ts — kept duplicated here
// rather than extracted because the two modules may diverge on
// quotas / retries / instrumentation and a shared helper would need
// another module boundary this early in the Publications wizard rollout.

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
  const customId = `pub-validation-${Date.now()}`
  const batch = await c.messages.batches.create({
    requests: [{ custom_id: customId, params }],
  })
  log?.info({ batchId: batch.id, customId }, 'pub_ai_validation_pass: batch submitted')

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

  const stream = await c.messages.batches.results(batch.id)
  for await (const line of stream) {
    if (line.custom_id !== customId) continue
    if (line.result.type === 'succeeded' && line.result.message) return line.result.message
    throw new Error(`batch_request_${line.result.type}: ${line.result.error?.message ?? 'no message'}`)
  }
  throw new Error('batch_result_missing_for_custom_id')
}

export const __test__ = { submitBatchAndPoll, BATCH_POLL_MS, BATCH_MAX_POLL_MS, batchValidationEnabled }
