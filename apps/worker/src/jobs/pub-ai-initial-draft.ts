// Publications AI initial-draft worker — Module B analogue of
// clinical.ai_initial_draft. Scope:
//
//   - Load the publication + its currentVersion + section_contents
//   - Attach source PDFs from the linked source document (Publication
//     → sourceDocumentId → DocumentSource → DocumentUpload rows). The
//     publication's own future source-upload table hooks in cleanly
//     when it lands.
//   - For each section the API seeded on v0.1, call Claude with the
//     publication policy block (SME prompt + guideline + BP digest +
//     section rules) + the shared SECTION_GROUNDING_RULES.
//   - Write results to PublicationSectionContent rows + bump the AI
//     span count on the row so the drafter's provenance is visible.
//   - On completion, chain to publications.ai_validation_pass.
//
// Idempotency: enqueued with jobId=`pub-ai-initial-draft-${publicationId}`.
// Writer-edited sections (non-empty contentHtml) are preserved on the
// full-document initial draft; the validation-pass loop's targeted
// re-draft (targetSectionIds set) bypasses this guard because those
// sections failed a check.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import {
  resolvePubPolicyForPublication,
  renderPubPolicyPromptBlock,
  SECTION_GROUNDING_RULES,
  type PubPolicyRowForAi,
} from './pub-policy-prompt.js'
import { DRAFT_OUTPUT_TOKENS } from '../token-limits.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import { buildCachedPdfBlocks } from './source-blocks.js'
import {
  cleanRedactionMarkers,
  cleanTbdPlaceholders,
  collapsePlaceholderTables,
  collapseZeroEventSection,
  stripScaffoldingLeaks,
  DATE_RULES,
  draftEvidence,
  NOT_APPLICABLE_RULES,
  TABLE_CELL_TBD_RULE,
  LISTING_TABLE_RULE,
} from './draft-rules.js'
import { renderDistilledAsText } from './source-distillation/render.js'
import type { DistilledRecord } from './source-distillation/validators.js'
import type { JobHandler } from './types.js'

interface PubAiInitialDraftPayload {
  publicationId:   string
  projectId:       string
  actorId:         string
  targetSectionIds?: string[]              // set by the validation-pass loop
}

interface SectionTemplate {
  id:     string
  number: string
  title:  string
}

interface SourcePdfPayload {
  title: string
  /** Legacy path — raw PDF bytes for publications created before the
   *  wizard change (sourceDocumentId → DocumentUpload). Empty buffer
   *  when the source is served as text (parsed or distilled). */
  bytes: Buffer
  /** New path (wizard) — text block for the drafter. Either a distilled
   *  record (STYLE REFERENCE ONLY for examples / EVIDENCE DIGEST for
   *  evidence) or raw parsed source text (migration 134). When set, the
   *  drafter sends it as a text document block instead of a PDF block;
   *  bytes are ignored. */
  text?: string
  /** 2026-12-10 — the kind of distilled text when `text` is a distilled
   *  record. Lets the drafter's user-prompt label each source correctly
   *  (evidence → cite verbatim with page refs; example → style only, do
   *  not quote values). Undefined when `text` is raw parsed source or
   *  when no text is attached (legacy PDF path). */
  distilledKind?: 'evidence' | 'example'
}

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
// Env-tunable via AI_MAX_OUTPUT_TOKENS_DRAFT (default 8000, centralised
// 2026-11-27). Was 2000 historically — too tight for a full manuscript
// section; raised to the unified default so long sections finish.
const MAX_SECTION_OUTPUT_TOKENS = DRAFT_OUTPUT_TOKENS

function stubAllowed(): boolean {
  return process.env.AI_ALLOW_STUB === '1'
}
// aiConfigured() retired 2026-12-07 — we now resolve the real
// Anthropic key from the DB (Admin -> AI engine) at the top of the
// handler and bail if it's missing (unless stubAllowed()).

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Dev/CI only. Shown only when ANTHROPIC_API_KEY is unset AND AI_ALLOW_STUB=1. */
function buildStubDraftHtml(args: {
  section:  SectionTemplate
  sourcePdfs: SourcePdfPayload[]
  docType:  string
}): string {
  const sourcesList = args.sourcePdfs.length === 0
    ? '<p><em>No source documents attached.</em></p>'
    : `<ul>${args.sourcePdfs.map(p => `<li>${escapeHtml(p.title)}</li>`).join('')}</ul>`
  return [
    `<p><em>[AI-drafted initial content — ANTHROPIC_API_KEY not set, deterministic stub shown instead.]</em></p>`,
    `<p>Section <strong>${escapeHtml(args.section.number)}</strong> &mdash; <strong>${escapeHtml(args.section.title)}</strong> (${escapeHtml(args.docType)})</p>`,
    sourcesList,
  ].join('\n')
}

function stripCodeFence(text: string): string {
  const m = /^\s*```[a-zA-Z]*\s*\n([\s\S]*?)\n?```\s*$/.exec(text)
  return (m ? m[1]! : text).trim()
}

/** PublisherProfile → journalProfile-shape adapter (migration 127,
 *  2026-12-04). The drafter's existing renderJournalBlock takes one NL
 *  blob + a wordCountCaps map, so we flatten the PublisherProfile's
 *  per-section formatRules into that blob. The `whole_doc` key wins when
 *  present (document-wide rules); the per-section entries append under
 *  "per-section:". Citation style surfaces as one concrete rule. */
export function adaptPublisherProfileToJournalProfile(profile: {
  name:          string
  formatRules:   unknown
  wordCountCaps: unknown
  citationStyle: string | null
}): { name: string; formatRules: string; wordCountCaps: unknown } {
  const rules = (profile.formatRules && typeof profile.formatRules === 'object' && !Array.isArray(profile.formatRules))
    ? profile.formatRules as Record<string, string>
    : {}
  const parts: string[] = []
  const whole = rules.whole_doc ?? rules.wholeDoc
  if (whole && typeof whole === 'string' && whole.trim()) parts.push(whole.trim())
  const perSection = Object.entries(rules).filter(([k]) => k !== 'whole_doc' && k !== 'wholeDoc')
  if (perSection.length > 0) {
    const bullets = perSection
      .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
      .map(([k, v]) => `  - ${k}: ${(v as string).trim().replace(/\s+/g, ' ')}`)
    if (bullets.length > 0) parts.push(`Per-section rules:\n${bullets.join('\n')}`)
  }
  if (profile.citationStyle) parts.push(`Citation style: ${profile.citationStyle}.`)
  const formatRules = parts.join('\n')
  return {
    name:          profile.name,
    formatRules,
    wordCountCaps: profile.wordCountCaps,
  }
}

/** Section-aware journal block — surfaces the word cap for the current
 *  section only + the house format rules. Matches section titles loosely
 *  (contains-ignore-case) so 'Abstract'/'Structured Abstract' both pick
 *  up the 'abstract' cap. Keep this short — every char is tokens on
 *  every per-section call. */
function renderJournalBlock(
  profile: { name: string; formatRules: string; wordCountCaps: unknown },
  section: { title: string },
): string {
  const caps = (profile.wordCountCaps && typeof profile.wordCountCaps === 'object')
    ? profile.wordCountCaps as Record<string, number | undefined>
    : {}
  const titleLower = section.title.toLowerCase()
  let cap: number | undefined
  if      (titleLower.includes('abstract'))   cap = caps.abstract
  else if (titleLower.includes('discussion')) cap = caps.discussion
  // No "manuscript" per-section cap — that's a whole-document hint;
  // the per-section call shouldn't enforce it.
  const lines: string[] = [
    ``,
    `JOURNAL HOUSE STYLE — ${profile.name}:`,
    profile.formatRules,
  ]
  if (cap) lines.push(`Word cap for this section: ≤ ${cap} words.`)
  return lines.join('\n')
}

async function draftWithClaude(args: {
  section:        SectionTemplate
  sourcePdfs:     SourcePdfPayload[]
  docType:        string
  model:          string
  apiKey:         string
  aiInstructions: string | null
  policy:         PubPolicyRowForAi | null
  sectionTemplateInstructions: string | null
  sectionTemplateGuidance:     string | null
  /** Journal house style rules (Commit 4 for deferred-items, 2026-12-04).
   *  Pulled from JournalProfile when Publication.journal matches a profile
   *  by case-insensitive name. Null when no profile matched. */
  journalProfile: { name: string; formatRules: string; wordCountCaps: unknown } | null
  tracker?:       ClaudeTracker
  publicationId?: string
}): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const authorBlock = args.aiInstructions
    ? ['', `Author's instructions for this draft (follow these in addition to the rules above):`, args.aiInstructions, ''].join('\n')
    : ''

  const policyBlock = renderPubPolicyPromptBlock(args.policy, args.section.id)
  const policySection = policyBlock ? `\n\n${policyBlock}\n` : ''

  // Multi-value guidelineKeys (migration 122) take precedence; fall back
  // to the legacy single-value field when the array is empty so pre-122
  // policies keep working unchanged.
  const guidelines = args.policy?.guidelineKeys.length
    ? args.policy.guidelineKeys
    : (args.policy?.guidelineKey ? [args.policy.guidelineKey] : [])
  const guidelineHint = guidelines.length > 0
    ? `Reporting ${guidelines.length > 1 ? 'guidelines' : 'guideline'}: ${guidelines.join(', ')}. Draft content so the final document can be mapped onto ${guidelines.length > 1 ? 'those checklists' : 'that checklist'}.`
    : ''

  // Per-section template content guidance (migration 105, Package B-6)
  // — snapshotted from the publication template at pub-create by the
  // API (Package B-4) and read here from the PublicationSectionContent
  // row. Same shape the /ai-suggest route uses (Package B-5), so the
  // first draft and subsequent rewrites answer against identical
  // guidance. Empty when the template carries no explicit guidance
  // for this section.
  const tIns  = (args.sectionTemplateInstructions ?? '').trim()
  const tGuid = (args.sectionTemplateGuidance     ?? '').trim()
  const templateGuidanceBlock = tIns || tGuid
    ? [
        ``,
        `TEMPLATE GUIDANCE for this section (from the template authored for ${args.docType}):`,
        tIns  ? `  Content requirements:\n    ${tIns.replace(/\n/g, '\n    ')}` : '',
        tGuid ? `  Writing guidance:\n    ${tGuid.replace(/\n/g, '\n    ')}` : '',
        `Follow these precisely — they are the template's authored intent for this section.`,
        ``,
      ].filter(Boolean).join('\n')
    : ''

  // Journal house-style block (deferred-item #1). Short + concrete so
  // every per-section call carries it without bloating the prompt. Word
  // caps only surface per-matching-section (abstract cap only on the
  // abstract section, etc.) so the model doesn't see noise.
  const journalBlock = args.journalProfile
    ? renderJournalBlock(args.journalProfile, args.section)
    : ''

  const system = [
    `You are drafting a single section of a scientific-writing deliverable (manuscript, abstract, poster, review, letter, or plain-language summary).`,
    `Document type: ${args.docType}.`,
    `Section id: ${args.section.id} — number ${args.section.number} — title ${args.section.title}.`,
    `Write a thorough first-pass draft of this section ONLY based strictly on the attached source documents.`,
    `Return clean HTML with <p>, <ul>/<li>, and <table> as appropriate — no Markdown, no code fences, no commentary before or after the HTML.`,
    `Where the sources do not contain a piece of information this section needs, insert a bracketed marker like [TBD: what is needed] — never fabricate numbers, patient counts, dates, trial identifiers, or citations.`,
    `NEVER write a sentence that explains the sources are incomplete or that information is missing — the section must read as document text with [TBD: ...] placeholders in the gaps.`,
    TABLE_CELL_TBD_RULE,
    LISTING_TABLE_RULE,
    DATE_RULES,
    NOT_APPLICABLE_RULES,
    guidelineHint,
    '',
    SECTION_GROUNDING_RULES,
    authorBlock,
    policySection,
    templateGuidanceBlock,
    journalBlock,
  ].filter(Boolean).join('\n')

  // Cost-optimisation Commit E — cache the attached PDFs for 1h so every
  // section call and the downstream validator cache-read the same prefix.
  // The source list now carries a mix of PDF-bytes (legacy sourceDocumentId
  // path) and distilled text (new wizard path). Partition here so the
  // Anthropic request keeps the shape: documents (PDFs) first, then text
  // documents (distilled style refs), then the per-section user prompt.
  const pdfOnly  = args.sourcePdfs.filter(p => !p.text)
  const textOnly = args.sourcePdfs.filter(p =>  p.text)
  const pdfBlocks = buildCachedPdfBlocks(pdfOnly, { cacheTtl: '1h' })
  const textBlocks = textOnly.map((p, i, arr) => {
    const block: { type: 'document'; title: string; source: { type: 'text'; media_type: 'text/plain'; data: string }; cache_control?: { type: 'ephemeral'; ttl: '1h' } } = {
      type:   'document',
      title:  p.title,
      source: { type: 'text', media_type: 'text/plain', data: p.text! },
    }
    // Cache marker on the LAST block (whichever list it falls in) — if
    // there are no PDFs, this becomes the whole cached prefix.
    if (pdfBlocks.length === 0 && i === arr.length - 1) {
      block.cache_control = { type: 'ephemeral', ttl: '1h' }
    }
    return block
  })

  // 2026-12-10 — per-source labelling. A single blanket "facts-stripped"
  // sentence was misleading the drafter when evidence sources were swapped
  // to their EVIDENCE DIGEST text block (Commit 3b); evidence digests exist
  // precisely so the drafter can cite verbatim, not so it refuses to quote.
  const labelFor = (p: typeof args.sourcePdfs[number]): string => {
    if (p.distilledKind === 'example')  return ' (STYLE REFERENCE — structure and wording only, do not quote values)'
    if (p.distilledKind === 'evidence') return ' (EVIDENCE DIGEST — cite verbatim with page refs)'
    if (p.text)                         return ' (EVIDENCE — parsed source text, cite verbatim)'
    return ''
  }
  const sourceSummary = args.sourcePdfs.length === 0
    ? 'No sources attached — write the section structure with [TBD: ...] markers.'
    : `Attached sources:\n${args.sourcePdfs.map(p => `- ${p.title}${labelFor(p)}`).join('\n')}`
  const userPrompt = [
    `Draft section ${args.section.number} "${args.section.title}" of a ${args.docType}.`,
    sourceSummary,
    '',
    'Return HTML only.',
  ].join('\n')

  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_SECTION_OUTPUT_TOKENS,
    system,
    messages: [
      {
        role: 'user',
        content: [
          ...pdfBlocks,
          ...textBlocks,
          { type: 'text', text: userPrompt },
        ],
      },
    ],
  })

  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'publication', id: args.publicationId ?? null },
      intent: 'draft_pub_section',
    })
  }

  const text = message.content
    .map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : ''))
    .join('\n')
    .trim()
  if (!text) throw new Error('Claude returned no text content for publication section draft')
  return stripCodeFence(text)
}

async function draftSection(args: {
  section:        SectionTemplate
  sourcePdfs:     SourcePdfPayload[]
  docType:        string
  model:          string
  aiInstructions: string | null
  policy:         PubPolicyRowForAi | null
  sectionTemplateInstructions: string | null
  sectionTemplateGuidance:     string | null
  journalProfile: { name: string; formatRules: string; wordCountCaps: unknown } | null
  tracker?:       ClaudeTracker
  publicationId?: string
  apiKey:         string
}): Promise<{ contentHtml: string; engine: string }> {
  if (!args.apiKey) {
    if (!stubAllowed()) throw new Error('AI not configured')
    return { contentHtml: buildStubDraftHtml(args), engine: 'stub' }
  }
  const apiKey = args.apiKey
  const html = await draftWithClaude({ ...args, apiKey })
  return { contentHtml: html, engine: args.model }
}

interface Report {
  drafted: number
  skipped: number
  errored: Array<{ sectionId: string; error: string }>
}

export const handleAiInitialDraftPublication: JobHandler<PubAiInitialDraftPayload> = async (
  job, { prisma, log, enqueue },
) => {
  const { publicationId, targetSectionIds } = job.data

  // DB-only key resolution (Admin -> AI engine). Env fallback retired
  // 2026-12-07. Stub mode still works for CI / local dev.
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey && !stubAllowed()) {
    log.warn({ publicationId }, 'pub_ai_initial_draft: AI not configured (no Anthropic key in AI engine settings) — sections left empty')
    if (!targetSectionIds || targetSectionIds.length === 0) {
      await prisma.publication.update({
        where: { id: publicationId },
        data:  { aiDraftState: 'idle' },
      }).catch(() => undefined)
    }
    return { skipped: 'ai_not_configured' }
  }

  // Mark publication as drafting — SPA watches aiDraftState for progress.
  if (!targetSectionIds || targetSectionIds.length === 0) {
    await prisma.publication.update({
      where: { id: publicationId },
      data:  { aiDraftState: 'drafting' },
    }).catch((err: unknown) => {
      log.warn({ err, publicationId }, 'pub_ai_initial_draft: could not set aiDraftState=drafting')
    })
  }

  const pub = await prisma.publication.findUnique({
    where: { id: publicationId },
    select: {
      id: true, type: true, subtype: true, sourceDocumentId: true,
      sourceDistillationIds: true, journal: true,
      currentVersionId: true, smePrompt: true,
      pubTypePolicyVersionAtCreate:           true,
      publicationAiPromptRecordId:            true,
      deletedAt: true,
    },
  })
  if (!pub || pub.deletedAt) {
    log.warn({ publicationId }, 'pub_ai_initial_draft: publication not found or deleted')
    return { skipped: 'not_found' }
  }
  if (!pub.currentVersionId) {
    log.warn({ publicationId }, 'pub_ai_initial_draft: no current version — create flow did not seed v0.1?')
    return { skipped: 'no_current_version' }
  }

  // Flat docType slug used by the policy resolver.
  const docType = (pub.subtype ? `${pub.type}_${pub.subtype}` : pub.type).toLowerCase().replace(/-/g, '_')

  const project = await prisma.project.findUnique({
    where: { id: job.data.projectId },
    select: { tenantId: true },
  })
  const resolvedModel = await resolveDraftModel(prisma, project?.tenantId ?? null)

  // Cost tracker (migration 117). One tracker shared across every section
  // drafted on this run; each call tags entity 'publication' + publicationId
  // so the dashboard totals cost-per-publication across the drafter + the
  // downstream validator chained from here.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   job.data.actorId,
    module:    'B',
    intent:    'draft_pub_section',
    tenantId:  project?.tenantId ?? null,
    projectId: job.data.projectId,
    documentId: publicationId,
  })

  const policy = await resolvePubPolicyForPublication(prisma, {
    docType,
    pubTypePolicyVersionAtCreate:     pub.pubTypePolicyVersionAtCreate,
    publicationAiPromptRecordId:      pub.publicationAiPromptRecordId,
  })
  if (policy) {
    log.info({
      publicationId,
      policyId:       policy.id,
      policyVersion:  policy.version,
      guideline:      policy.guidelineKey,
      guidelineKeys:  policy.guidelineKeys,
      referenceStyle: policy.referenceStyle,
    }, 'pub_ai_initial_draft: policy resolved')
  }

  // Load sources — two provenance paths unioned:
  //   NEW (2026-12-04 wizard): pub.sourceDistillationIds → approved
  //     ExampleDistillation rows → rendered as "STYLE REFERENCE ONLY"
  //     text blocks (facts stripped). This is the canonical path going
  //     forward — the wizard's source step picks from the distilled pool.
  //   LEGACY: pub.sourceDocumentId → Module A DocumentSource → PDF bytes.
  //     Kept for publications created before the wizard change. New
  //     publications leave sourceDocumentId null.
  const sourcePdfs: SourcePdfPayload[] = []

  // Distilled sources (the primary path for new publications). Commit 5
  // 2026-12-10: also reads the distillation's kind so renderDistilledAsText
  // picks the right banner (EVIDENCE DIGEST vs STYLE REFERENCE ONLY).
  if (pub.sourceDistillationIds.length > 0) {
    const dists = await prisma.sourceDistillation.findMany({
      where:  { id: { in: pub.sourceDistillationIds }, status: 'approved' },
      select: { id: true, kind: true, originalFileName: true, distilledJson: true },
    })
    for (const d of dists) {
      const record = d.distilledJson as unknown as DistilledRecord | null
      if (!record) {
        log.warn({ publicationId, distillationId: d.id }, 'pub_ai_initial_draft: approved distillation has no distilledJson — skipped')
        continue
      }
      const kind = (d.kind === 'evidence' || d.kind === 'example') ? d.kind : 'example'
      const text = renderDistilledAsText(record, { fileName: d.originalFileName, kind })
      sourcePdfs.push({ title: d.originalFileName, bytes: Buffer.alloc(0), text, distilledKind: kind })
    }
    log.info({ publicationId, distillationCount: dists.length, requested: pub.sourceDistillationIds.length }, 'pub_ai_initial_draft: loaded distilled sources')
  }

  // Legacy PDF path (kept for backwards compat with pre-wizard publications).
  // Picks up the migration 118 reader fast-path (same shape as CW): when
  // extractedText is cached, skip the blob read + pdf-parse and send as text.
  if (apiKey && pub.sourceDocumentId) {
    const links = await prisma.documentSource.findMany({
      where:  { documentId: pub.sourceDocumentId },
      select: { uploadId: true },
    })
    const uploads = links.length === 0
      ? []
      : await prisma.documentUpload.findMany({
          where:  { id: { in: links.map(l => l.uploadId) } },
          select: {
            id: true, title: true, fileName: true, blobKey: true, contentType: true,
            extractedText: true, extractedTextChars: true,
          },
        })
    const MIN_EXTRACTED_CHARS = 500
    const reader = createBlobReaderFromEnv()
    for (const u of uploads) {
      if ((u.contentType ?? '').toLowerCase() !== 'application/pdf') continue
      // Self-healing re-enqueue (bug G5): if the extract-upload-text worker
      // never completed for this upload, this draft falls through to the blob
      // path but the next draft will see the cache.
      if (u.extractedText === null) {
        Promise.resolve(enqueue('clinical.extract_upload_text', { uploadId: u.id }, { jobId: `extract-upload-text-${u.id}` }))
          .catch(err => log.warn({ err, uploadId: u.id }, 'pub_ai_initial_draft: healing re-enqueue of extract_upload_text failed (non-fatal)'))
      }
      // Cache hit: skip blob read + pdf-parse.
      if (u.extractedText && (u.extractedTextChars ?? 0) >= MIN_EXTRACTED_CHARS) {
        sourcePdfs.push({ title: u.title ?? u.fileName, bytes: Buffer.alloc(0), text: u.extractedText })
        continue
      }
      try {
        const { bytes } = await reader.read('documents', u.blobKey)
        if (bytes.length > MAX_SOURCE_BYTES) {
          log.warn({ publicationId, uploadId: u.id, size: bytes.length }, 'pub_ai_initial_draft: source exceeds cap — dropped')
          continue
        }
        sourcePdfs.push({ title: u.title ?? u.fileName, bytes })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        log.warn({ publicationId, uploadId: u.id, err: message }, 'pub_ai_initial_draft: blob read failed — dropped')
      }
    }
  }

  // Load the seeded section rows for the current version.
  //
  // Migration 105 Package B-6: also pull the templateInstructions +
  // templateGuidance snapshotted at pub-create (Package B-4). Without
  // this read the initial draft would only see format rules + policy —
  // same gap Clinical Package 11 closed.
  // Journal house-style profile (migration 120, 2026-12-04). Resolved
  // by case-insensitive name match on Publication.journal. One lookup
  // per job; result is passed into every per-section draftSection call.
  //
  // Lookup order (migration 127 overlay, 2026-12-04):
  //   1. PublisherProfile (moduleKey='B', status='approved', name ILIKE)
  //      — the cross-module overlay with distilled per-section rules.
  //   2. JournalProfile — legacy single-blob fallback. Kept so pre-127
  //      seed rows keep working.
  // Only one is used; PublisherProfile wins when it matches.
  let journalProfile: { name: string; formatRules: string; wordCountCaps: unknown } | null = null
  if (pub.journal && pub.journal.trim().length > 0) {
    const pubProfile = await prisma.publisherProfile.findFirst({
      where: {
        moduleKey: 'B',
        status:    'approved',
        name:      { equals: pub.journal.trim(), mode: 'insensitive' },
      },
      orderBy: { version: 'desc' },
      select: { name: true, formatRules: true, wordCountCaps: true, citationStyle: true },
    }).catch(() => null)
    if (pubProfile) {
      journalProfile = adaptPublisherProfileToJournalProfile(pubProfile)
      log.info({ publicationId, journal: pubProfile.name, source: 'PublisherProfile' }, 'pub_ai_initial_draft: publisher profile matched')
    } else {
      const row = await prisma.journalProfile.findFirst({
        where:  { name: { equals: pub.journal.trim(), mode: 'insensitive' } },
        select: { name: true, formatRules: true, wordCountCaps: true },
      }).catch(() => null)
      if (row) {
        journalProfile = row as unknown as { name: string; formatRules: string; wordCountCaps: unknown }
        log.info({ publicationId, journal: row.name, source: 'JournalProfile' }, 'pub_ai_initial_draft: journal profile matched')
      }
    }
  }

  const existing = await prisma.publicationSectionContent.findMany({
    where: { publicationVersionId: pub.currentVersionId },
    select: {
      id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true,
      templateInstructions: true, templateGuidance: true,
    },
  })
  const targetSet = targetSectionIds && targetSectionIds.length > 0 ? new Set(targetSectionIds) : null
  const sections = targetSet
    ? existing.filter(s => targetSet.has(s.sectionId))
    : existing

  const report: Report = { drafted: 0, skipped: 0, errored: [] }

  // Only the redaction rule runs here. The date and "Not applicable" rules need to know that every source was read
  // and belongs to this study; the sources here can be AI summaries, so those two are left to the prompt.
  const evidence = draftEvidence(sourcePdfs, { attached: sourcePdfs.length })

  for (const sec of sections) {
    // Preserve writer edits on the full-document path.
    if (!targetSet && sec.contentHtml && sec.contentHtml.trim().length > 0) {
      report.skipped++
      continue
    }
    const template: SectionTemplate = {
      id:     sec.sectionId,
      number: sec.sectionNumber,
      title:  sec.sectionTitle,
    }
    try {
      const { contentHtml: rawContentHtml, engine } = await draftSection({
        section:        template,
        sourcePdfs,
        docType,
        model:          resolvedModel,
        apiKey,
        aiInstructions: pub.smePrompt?.trim() || null,
        policy,
        sectionTemplateInstructions: sec.templateInstructions ?? null,
        sectionTemplateGuidance:     sec.templateGuidance     ?? null,
        journalProfile,
        tracker,
        publicationId,
      })
      // Deterministic post-draft cleanup pipeline — see draft-rules.ts.
      let contentHtml = cleanTbdPlaceholders(rawContentHtml)
      // A table the drafter filled mostly with placeholders keeps its rows and columns: "—" in the cells, ONE marker under it.
      contentHtml = collapsePlaceholderTables(contentHtml)
      contentHtml = cleanRedactionMarkers(contentHtml, evidence)
      contentHtml = stripScaffoldingLeaks(contentHtml)
      contentHtml = collapseZeroEventSection(contentHtml, sec.sectionTitle)
      const spanText = contentHtml.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      await prisma.$transaction([
        prisma.publicationSectionContent.update({
          where: { id: sec.id },
          data:  {
            contentHtml,
            wordCount:    contentHtml.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length,
            aiSpanCount:  1,
            lastEditedBy: job.data.actorId,
            lastEditedAt: new Date(),
          },
        }),
        // Part 11 AI footprint (FR-B-009). One row per AI-authored commit.
        // startOffset/endOffset mark the full section as the AI span; the
        // manuscript editor updates these to narrower ranges when the author
        // keeps only part of an AI draft. acceptedBy is the user who
        // triggered the draft — matches the Document.ProvenanceRecord path.
        prisma.aiFootprintSpan.create({
          data: {
            publicationId,
            sectionId:   sec.sectionId,
            startOffset: 0,
            endOffset:   spanText.length,
            model:       engine === 'stub' ? 'stub' : resolvedModel,
            generatedAt: new Date(),
            acceptedBy:  job.data.actorId,
          },
        }),
      ])
      report.drafted++
      log.info({ publicationId, sectionId: sec.sectionId, engine, length: contentHtml.length }, 'pub_ai_initial_draft: section drafted')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error({ publicationId, sectionId: sec.sectionId, err: message }, 'pub_ai_initial_draft: section failed')
      report.errored.push({ sectionId: sec.sectionId, error: message })
    }
  }

  log.info({
    publicationId,
    sectionsTotal: sections.length,
    drafted: report.drafted,
    skipped: report.skipped,
    errored: report.errored.length,
  }, 'pub_ai_initial_draft: complete')

  // All sections errored out mid-draft: stop the chain + surface 'failed'.
  if (!targetSet && report.drafted === 0 && report.errored.length > 0) {
    await prisma.publication.update({
      where: { id: publicationId },
      data:  { aiDraftState: 'idle' },
    }).catch(() => undefined)
    return { publicationId, sectionsTotal: sections.length, drafted: 0, skipped: report.skipped, errored: report.errored }
  }

  if (!targetSet) {
    await prisma.publication.update({
      where: { id: publicationId },
      data:  { aiDraftState: 'validating' },
    }).catch((err: unknown) => {
      log.warn({ err, publicationId }, 'pub_ai_initial_draft: could not set aiDraftState=validating')
    })
    try {
      await enqueue('publications.ai_validation_pass', {
        publicationId,
        versionId:   pub.currentVersionId,
        projectId:   job.data.projectId,
        actorId:     job.data.actorId,
        iteration:   1,
      }, { delayMs: 2_000, jobId: `pub-ai-validation-${publicationId}-1` })
    } catch (err) {
      log.warn({ err, publicationId }, 'pub_ai_initial_draft: failed to enqueue validation — draft stands')
      await prisma.publication.update({
        where: { id: publicationId },
        data:  { aiDraftState: 'complete' },
      }).catch(() => undefined)
    }
  }

  return {
    publicationId,
    sectionsTotal: sections.length,
    drafted:       report.drafted,
    skipped:       report.skipped,
    errored:       report.errored,
  }
}
