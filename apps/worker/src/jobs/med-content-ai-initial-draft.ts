// Med content AI initial-draft worker — Module C analogue of
// publications.ai_initial_draft. Section-by-section Claude call on
// every MedContentSection row of the current version.
//
// Scope:
//   - Load MedContentItem + current version + section rows
//   - Attach source PDFs from ContentUpload rows linked to this item
//     (via upload.contentItemId) — same shape as pub source auto-attach
//   - Compose policy block (SME + compliance track + BP digest + section rules)
//     + SECTION_GROUNDING_RULES + author aiInstructions
//   - Call Claude per section; write results to MedContentSection.contentHtml
//   - On completion: flip aiDraftState → 'validating' and chain to
//     med_content.ai_validation_pass
//
// hcp_slide_deck still uses the existing generate-med-slide worker
// for slide authoring — this worker's "overview" section stays as a
// scaffold on that content type.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import {
  resolveMedPolicyForContent,
  renderMedPolicyPromptBlock,
  SECTION_GROUNDING_RULES,
  type MedPolicyRowForAi,
} from './med-policy-prompt.js'
import { DRAFT_OUTPUT_TOKENS } from '../token-limits.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import { buildCachedPdfBlocks } from './source-blocks.js'
import {
  cleanRedactionMarkers,
  cleanTbdPlaceholders,
  collapsePlaceholderTables,
  collapseZeroEventSection,
  DATE_RULES,
  draftEvidence,
  NOT_APPLICABLE_RULES,
  stripScaffoldingLeaks,
  TABLE_CELL_TBD_RULE,
  LISTING_TABLE_RULE,
} from './draft-rules.js'
import type { JobHandler } from './types.js'

interface MedAiInitialDraftPayload {
  contentItemId:    string
  projectId:        string
  actorId:          string
  targetSectionIds?: string[]
}

interface SectionTemplate {
  id:     string
  number: string
  title:  string
}

interface SourcePdfPayload {
  title: string
  bytes: Buffer
  // Migration 125 / cost-optimisation Commit C — pre-extracted text when
  // the PDF's text is cached on document_uploads.extractedText. When set,
  // the Anthropic request attaches a text document (cheaper + faster)
  // instead of base64 PDF bytes.
  text?: string
}

const MAX_SOURCE_BYTES = 20 * 1024 * 1024
// Env-tunable via AI_MAX_OUTPUT_TOKENS_DRAFT (default 8000, centralised
// 2026-11-27). Was 2000 historically.
const MAX_SECTION_OUTPUT_TOKENS = DRAFT_OUTPUT_TOKENS

function stubAllowed(): boolean { return process.env.AI_ALLOW_STUB === '1' }
// aiConfigured() retired 2026-12-07 — key resolution now happens via
// resolveApiKey (DB only) at the top of the handler.

function escapeHtml(input: string): string {
  return input.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function buildStubDraftHtml(args: { section: SectionTemplate; sourcePdfs: SourcePdfPayload[]; docType: string }): string {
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

async function draftWithClaude(args: {
  section:        SectionTemplate
  sourcePdfs:     SourcePdfPayload[]
  docType:        string
  model:          string
  apiKey:         string
  aiInstructions: string | null
  policy:         MedPolicyRowForAi | null
  sectionTemplateInstructions: string | null
  sectionTemplateGuidance:     string | null
  tracker?:       ClaudeTracker
  contentItemId?: string
}): Promise<string> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const authorBlock = args.aiInstructions
    ? ['', `Author's instructions for this draft (follow these in addition to the rules above):`, args.aiInstructions, ''].join('\n')
    : ''

  const policyBlock = renderMedPolicyPromptBlock(args.policy, args.section.id)
  const policySection = policyBlock ? `\n\n${policyBlock}\n` : ''

  const complianceHint = args.policy?.complianceTrack
    ? `Compliance track: ${args.policy.complianceTrack}. Draft content so it can pass the matching review path (promotional → MLR ad review; non_promotional → scientific review; cme → ACCME; advisory → KOL board summary).`
    : ''

  // Per-section template content guidance (migration 105 Package C-6)
  // — snapshotted from MedContentTemplate at content-create by the API
  // (Package C-3) and read here from the MedContentSection row.
  // Identical block shape Clinical P11 + Publication B-6 use so the
  // first draft and subsequent rewrites answer against the same
  // authored intent.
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

  const system = [
    `You are drafting a single section of a medical-communications deliverable.`,
    `Document type: ${args.docType}.`,
    `Section id: ${args.section.id} — number ${args.section.number} — title ${args.section.title}.`,
    `Write a thorough first-pass draft of this section ONLY based strictly on the attached source documents.`,
    `Return clean HTML with <p>, <ul>/<li>, and <table> as appropriate — no Markdown, no code fences, no commentary before or after the HTML.`,
    `Where the sources do not contain a piece of information this section needs, insert [TBD: what is needed] markers — never fabricate numbers, patient counts, dates, trial identifiers, or citations.`,
    `NEVER write a sentence that explains sources are incomplete — the section must read as document text with [TBD: ...] placeholders in the gaps.`,
    TABLE_CELL_TBD_RULE,
    LISTING_TABLE_RULE,
    DATE_RULES,
    NOT_APPLICABLE_RULES,
    complianceHint,
    '',
    SECTION_GROUNDING_RULES,
    authorBlock,
    policySection,
    templateGuidanceBlock,
  ].filter(Boolean).join('\n')

  // Cache the attached PDFs for 1h (Commit E) so every section call and
  // the validator cache-read the same prefix. Split between PDF-bytes
  // (legacy) and pre-extracted text (migration 118 fast-path, unlocked
  // for MW by migration 125).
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

  const userPrompt = [
    `Draft section ${args.section.number} "${args.section.title}" of a ${args.docType}.`,
    args.sourcePdfs.length === 0
      ? 'No source PDFs attached — write the section structure with [TBD: ...] markers.'
      : `Attached sources:\n${args.sourcePdfs.map(p => `- ${p.title}`).join('\n')}`,
    '',
    'Return HTML only.',
  ].join('\n')

  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_SECTION_OUTPUT_TOKENS,
    system,
    messages: [
      { role: 'user', content: [...pdfBlocks, ...textBlocks, { type: 'text', text: userPrompt }] },
    ],
  })

  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'med_content', id: args.contentItemId ?? null },
      intent: 'draft_med_section',
    })
  }

  const text = message.content
    .map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : ''))
    .join('\n')
    .trim()
  if (!text) throw new Error('Claude returned no text content for med content section draft')
  return stripCodeFence(text)
}

async function draftSection(args: {
  section:        SectionTemplate
  sourcePdfs:     SourcePdfPayload[]
  docType:        string
  model:          string
  aiInstructions: string | null
  policy:         MedPolicyRowForAi | null
  sectionTemplateInstructions: string | null
  sectionTemplateGuidance:     string | null
  tracker?:       ClaudeTracker
  contentItemId?: string
  apiKey:         string
}): Promise<{ contentHtml: string; engine: string }> {
  if (!args.apiKey) {
    if (!stubAllowed()) throw new Error('AI not configured')
    return { contentHtml: buildStubDraftHtml(args), engine: 'stub' }
  }
  const html = await draftWithClaude({ ...args })
  return { contentHtml: html, engine: args.model }
}

interface Report {
  drafted: number
  skipped: number
  errored: Array<{ sectionId: string; error: string }>
}

export const handleAiInitialDraftMedContent: JobHandler<MedAiInitialDraftPayload> = async (
  job, { prisma, log, enqueue },
) => {
  const { contentItemId, targetSectionIds } = job.data

  // DB-only key resolution (Admin -> AI engine). Env fallback retired 2026-12-07.
  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey && !stubAllowed()) {
    log.warn({ contentItemId }, 'med_ai_initial_draft: AI not configured (no Anthropic key in AI engine settings) — sections left empty')
    if (!targetSectionIds || targetSectionIds.length === 0) {
      await prisma.medContentItem.update({
        where: { id: contentItemId },
        data:  { aiDraftState: 'idle' },
      }).catch(() => undefined)
    }
    return { skipped: 'ai_not_configured' }
  }

  if (!targetSectionIds || targetSectionIds.length === 0) {
    await prisma.medContentItem.update({
      where: { id: contentItemId },
      data:  { aiDraftState: 'drafting' },
    }).catch((err: unknown) => {
      log.warn({ err, contentItemId }, 'med_ai_initial_draft: could not set aiDraftState=drafting')
    })
  }

  const item = await prisma.medContentItem.findUnique({
    where: { id: contentItemId },
    select: {
      id: true, type: true, currentVersionId: true, archivedAt: true,
      smePrompt: true,
      medContentTypePolicyVersionAtCreate:   true,
      medContentAiPromptRecordId:            true,
    },
  })
  if (!item || item.archivedAt) {
    log.warn({ contentItemId }, 'med_ai_initial_draft: item not found or archived')
    return { skipped: 'not_found' }
  }
  if (!item.currentVersionId) {
    log.warn({ contentItemId }, 'med_ai_initial_draft: no current version — create flow did not seed v0.1?')
    return { skipped: 'no_current_version' }
  }

  const docType = item.type.toLowerCase().replace(/-/g, '_')

  const project = await prisma.project.findUnique({
    where: { id: job.data.projectId },
    select: { tenantId: true },
  })
  const resolvedModel = await resolveDraftModel(prisma, project?.tenantId ?? null)

  // Cost tracker (migration 117). One tracker shared across every section
  // drafted on this run; each call tags entity 'med_content' + contentItemId
  // so the dashboard totals cost-per-med-deliverable across drafter + validator.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   job.data.actorId,
    module:    'C',
    intent:    'draft_med_section',
    tenantId:  project?.tenantId ?? null,
    projectId: job.data.projectId,
    documentId: contentItemId,
  })

  const policy = await resolveMedPolicyForContent(prisma, {
    docType,
    medContentTypePolicyVersionAtCreate:  item.medContentTypePolicyVersionAtCreate,
    medContentAiPromptRecordId:           item.medContentAiPromptRecordId,
  })
  if (policy) {
    log.info({ contentItemId, policyId: policy.id, policyVersion: policy.version, complianceTrack: policy.complianceTrack }, 'med_ai_initial_draft: policy resolved')
  }

  // Load source PDFs: DocumentUpload rows tagged mwContentItemId.
  // (Migration 125 unified MW uploads into document_uploads — this
  // also unlocks the migration-118 extractedText fast-path: when text
  // is cached on the row, skip the blob read + pdf-parse and attach
  // as a text document instead of base64 PDF. Same shape as every
  // other module's drafter.)
  const sourcePdfs: SourcePdfPayload[] = []
  if (apiKey) {
    const uploads = await prisma.documentUpload.findMany({
      where:  { mwContentItemId: contentItemId },
      select: {
        id: true, fileName: true, blobKey: true, contentType: true,
        extractedText: true, extractedTextChars: true,
      },
    }).catch(() => [])
    const MIN_EXTRACTED_CHARS = 500
    const reader = createBlobReaderFromEnv()
    for (const u of uploads) {
      if ((u.contentType ?? '').toLowerCase() !== 'application/pdf') continue
      // Self-healing re-enqueue (bug G5).
      if (u.extractedText === null) {
        Promise.resolve(enqueue('clinical.extract_upload_text', { uploadId: u.id }, { jobId: `extract-upload-text-${u.id}` }))
          .catch(err => log.warn({ err, uploadId: u.id }, 'med_ai_initial_draft: healing re-enqueue of extract_upload_text failed (non-fatal)'))
      }
      // Cache hit: skip blob read + pdf-parse.
      if (u.extractedText && (u.extractedTextChars ?? 0) >= MIN_EXTRACTED_CHARS) {
        sourcePdfs.push({ title: u.fileName, bytes: Buffer.alloc(0), text: u.extractedText })
        continue
      }
      try {
        const { bytes } = await reader.read('documents', u.blobKey)
        if (bytes.length > MAX_SOURCE_BYTES) {
          log.warn({ contentItemId, uploadId: u.id, size: bytes.length }, 'med_ai_initial_draft: source exceeds cap — dropped')
          continue
        }
        sourcePdfs.push({ title: u.fileName, bytes })
      } catch (err) {
        log.warn({ contentItemId, uploadId: u.id, err: err instanceof Error ? err.message : String(err) }, 'med_ai_initial_draft: blob read failed — dropped')
      }
    }
  }

  const existing = await prisma.medContentSection.findMany({
    where: { medContentVersionId: item.currentVersionId },
    // Package C-6 (migration 105): pull the templateInstructions +
    // templateGuidance snapshotted at content-create (Package C-3)
    // so the drafter prompt gets the authored intent on first pass.
    select: {
      id: true, sectionId: true, sectionNumber: true, sectionTitle: true, contentHtml: true,
      templateInstructions: true, templateGuidance: true,
    },
  })
  const targetSet = targetSectionIds && targetSectionIds.length > 0 ? new Set(targetSectionIds) : null
  const sections = targetSet ? existing.filter(s => targetSet.has(s.sectionId)) : existing

  const report: Report = { drafted: 0, skipped: 0, errored: [] }

  // Only the redaction rule runs here. The date and "Not applicable" rules need to know that every source was read
  // and belongs to this study; the sources here have no evidence/example role, so those two are left to the prompt.
  const evidence = draftEvidence(sourcePdfs, { attached: sourcePdfs.length })

  for (const sec of sections) {
    if (!targetSet && sec.contentHtml && sec.contentHtml.trim().length > 0) {
      report.skipped++
      continue
    }
    const template: SectionTemplate = { id: sec.sectionId, number: sec.sectionNumber, title: sec.sectionTitle }
    try {
      const { contentHtml: rawContentHtml, engine } = await draftSection({
        section:        template,
        sourcePdfs,
        docType,
        model:          resolvedModel,
        apiKey,
        aiInstructions: item.smePrompt?.trim() || null,
        policy,
        sectionTemplateInstructions: sec.templateInstructions ?? null,
        sectionTemplateGuidance:     sec.templateGuidance     ?? null,
        tracker,
        contentItemId,
      })
      // Deterministic post-draft cleanup pipeline — see draft-rules.ts.
      let contentHtml = cleanTbdPlaceholders(rawContentHtml)
      // A table the drafter filled mostly with placeholders keeps its rows and columns: "—" in the cells, ONE marker under it.
      contentHtml = collapsePlaceholderTables(contentHtml)
      contentHtml = cleanRedactionMarkers(contentHtml, evidence)
      contentHtml = stripScaffoldingLeaks(contentHtml)
      contentHtml = collapseZeroEventSection(contentHtml, sec.sectionTitle)
      await prisma.medContentSection.update({
        where: { id: sec.id },
        data:  {
          contentHtml,
          wordCount:    contentHtml.replace(/<[^>]+>/g, ' ').split(/\s+/).filter(Boolean).length,
          aiSpanCount:  1,
          lastEditedBy: job.data.actorId,
          lastEditedAt: new Date(),
        },
      })
      report.drafted++
      log.info({ contentItemId, sectionId: sec.sectionId, engine, length: contentHtml.length }, 'med_ai_initial_draft: section drafted')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error({ contentItemId, sectionId: sec.sectionId, err: message }, 'med_ai_initial_draft: section failed')
      report.errored.push({ sectionId: sec.sectionId, error: message })
    }
  }

  log.info({
    contentItemId,
    sectionsTotal: sections.length,
    drafted: report.drafted,
    skipped: report.skipped,
    errored: report.errored.length,
  }, 'med_ai_initial_draft: complete')

  if (!targetSet && report.drafted === 0 && report.errored.length > 0) {
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'idle' },
    }).catch(() => undefined)
    return { contentItemId, sectionsTotal: sections.length, drafted: 0, skipped: report.skipped, errored: report.errored }
  }

  if (!targetSet) {
    await prisma.medContentItem.update({
      where: { id: contentItemId }, data: { aiDraftState: 'validating' },
    }).catch((err: unknown) => {
      log.warn({ err, contentItemId }, 'med_ai_initial_draft: could not set aiDraftState=validating')
    })
    try {
      await enqueue('med_content.ai_validation_pass', {
        contentItemId,
        versionId:   item.currentVersionId,
        projectId:   job.data.projectId,
        actorId:     job.data.actorId,
        iteration:   1,
      }, { delayMs: 2_000, jobId: `med-ai-validation-${contentItemId}-1` })
    } catch (err) {
      log.warn({ err, contentItemId }, 'med_ai_initial_draft: failed to enqueue validation — draft stands')
      await prisma.medContentItem.update({
        where: { id: contentItemId }, data: { aiDraftState: 'complete' },
      }).catch(() => undefined)
    }
  }

  return { contentItemId, sectionsTotal: sections.length, drafted: report.drafted, skipped: report.skipped, errored: report.errored }
}
