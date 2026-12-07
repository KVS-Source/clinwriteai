// Publisher-profile distiller (migration 127, 2026-12-04). Consumes jobs
// enqueued from POST /publisher-profiles/upload and /fetch-from-url (and
// Step 4's signed-package import). Fills the draft row's parsed payload
// in with four fields extracted from the uploaded exemplar:
//
//   formatRules:      per-section natural-language formatting rules
//   wordCountCaps:    per-section integer caps (0 < cap ≤ 100 000)
//   citationStyle:    'numbered' | 'author_year' | 'ama' | ... | null
//   sectionOverrides: per-section renames / inserts / hide flags
//
// Pipeline (one Claude call — the shape is flat enough that we don't
// need the four-phase template pipeline):
//   1. Load profile + upload rows, validate PDF content-type.
//   2. Hash-share: if there's already an APPROVED row for this module
//      with the same sourceContentHash, clone its parsed payload onto
//      this draft (admin still approves — hash-share is a time-saver,
//      not an auto-approval).
//   3. Fetch the PDF bytes, call Claude with the PDF + the publisher
//      framing (publisherKind in the prompt).
//   4. JSON-parse the response via parsePublisherExtractResponse.
//   5. Lenient sanitise via sanitisePublisherExtract (drop-bad-fields,
//      not fail-whole — we just paid tokens, keep what parses).
//   6. Fact-scrub formatRules via scrubPublisherFormatRules (defence-
//      in-depth; publishers describe style, never study content).
//   7. Write parsed payload + reports back to the PublisherProfile row.
//      Row stays in status='draft' — admin reviews + approves.
//
// Non-fatal failures (blob missing, Claude call failed, JSON unparseable)
// leave the row in draft with empty parsed payload. Admin can re-trigger
// the distiller once the problem is resolved.
//
// Idempotency: jobId=`publisher-profile-distill-${profileId}-${uploadId}`
// (set by the route). Retrying re-reads the profile; if its row is no
// longer draft (admin already approved it), the worker aborts to keep
// approved rows immutable.

import type { Prisma, PrismaClient } from '@prisma/client'
import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { ensureClaudeModel } from './claude-model-fallback.js'
import { createClaudeTracker, type ClaudeTracker, type ModuleKey } from './claude-tracked.js'
import type { JobHandler } from './types.js'
import {
  parsePublisherExtractResponse,
  sanitisePublisherExtract,
  scrubPublisherFormatRules,
  type PublisherSanitisedPayload,
} from './publisher-distill-common.js'

const EXTRACT_MAX_OUTPUT_TOKENS = 8_000

type PubModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'
type PublisherKind = 'journal' | 'congress' | 'health_authority' | 'society' | 'press' | 'other'

export interface DistillPublisherProfilePayload {
  moduleKey:          PubModuleKey
  publisherProfileId: string
  uploadId:           string
  actorId:            string
}

interface Report {
  status:              'ok' | 'skipped' | 'failed' | 'hash_shared'
  reason?:             string
  moduleKey?:          PubModuleKey
  formatRuleCount?:    number
  wordCapCount?:       number
  citationStyle?:      string | null
  sectionOverrideCount?: number
  droppedFormatRuleKeys?:      number
  droppedWordCapKeys?:         number
  droppedSectionOverrideKeys?: number
  droppedCitationStyle?:       boolean
  scrubber?:           { totalMatches: number; byPattern: Record<string, number> }
  sharedFromProfileId?: string
}

// ────────────────────────────────────────────────────────────────────────
// Deliverable-kind framing — a short line Claude uses to anchor what
// kind of venue this exemplar is from. Not a big switch like the five
// template framings — publisher extraction is flat.

function publisherKindLabel(kind: PublisherKind): string {
  switch (kind) {
    case 'journal':          return 'peer-reviewed journal (e.g. NEJM, The Lancet, JAMA)'
    case 'congress':         return 'medical congress abstract / poster venue (e.g. ASCO, ESMO, ASH)'
    case 'health_authority': return 'health-authority template (e.g. FDA Form, EMA Scientific Advice)'
    case 'society':          return 'professional-society publication (e.g. ACC, ESC Guidelines)'
    case 'press':            return 'press / news outlet style guide'
    case 'other':            return 'publisher / venue (unspecified)'
  }
}

function moduleContextLabel(moduleKey: PubModuleKey): string {
  switch (moduleKey) {
    case 'A': return 'clinical writing (CSR / protocol / IB)'
    case 'B': return 'scientific publications (manuscript / abstract / poster)'
    case 'C': return 'medical communications (PIL / slide deck / CME / dossier)'
    case 'D': return 'regulatory submissions (CTD / cover letter / HA response)'
    case 'E': return 'ideation / communications (KOL brief / press / congress summary)'
  }
}

// ────────────────────────────────────────────────────────────────────────
// Claude call — single extraction pass.

async function extractPublisherProfileWithClaude(args: {
  pdfBytes:       Buffer
  model:          string
  apiKey:         string
  moduleKey:      PubModuleKey
  publisherKind:  PublisherKind
  publisherName:  string
  tracker?:       ClaudeTracker
  profileId:      string
}): Promise<{ raw: string; latencyMs: number }> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const system = [
    `You are a publisher style-guide extractor for ${moduleContextLabel(args.moduleKey)}. Read the attached exemplar deliverable from ${args.publisherName} (${publisherKindLabel(args.publisherKind)}) and extract ONLY the publisher-specific formatting, word-count, citation, and section-naming rules an author should follow when writing FOR this publisher.`,
    ``,
    `WHAT YOU ARE NOT EXTRACTING`,
    `You are NOT extracting the exemplar's content (study facts, findings, dose levels, patient counts, dates, trial IDs). Those belong to the one study the exemplar describes. You are extracting the PUBLISHER'S style — what EVERY submission to this publisher must look like.`,
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "formatRules": {`,
    `    "<section_key>": "<short NL rules, one rule per line — font, paragraph, list, table, figure, reference style>"`,
    `  },`,
    `  "wordCountCaps": {`,
    `    "<section_key>": <positive integer word cap>`,
    `  },`,
    `  "citationStyle": "<numbered|author_year|ama|vancouver|apa|chicago|null>",`,
    `  "sectionOverrides": {`,
    `    "<section_key>": { "rename": "<new section heading>" }`,
    `  }`,
    `}`,
    ``,
    `KEY CONVENTIONS`,
    `1. section_key is a lowercase snake_case slug you choose per section ("abstract", "methods", "results", "references", "whole_doc" for document-wide rules).`,
    `2. Use "whole_doc" as the key for rules that apply to the document as a whole (font family, line spacing, page margins, page numbering).`,
    `3. Include a section in wordCountCaps only when the exemplar states or implies a word limit (abstract 250, body 3000). OMIT keys when no cap is visible.`,
    `4. Include a section in sectionOverrides only when the publisher CHANGES the standard naming (e.g. "Methods" → "Materials and Methods", or merges "Results" and "Discussion"). Most sections need no override.`,
    `5. citationStyle: pick ONE based on the exemplar's reference list. Return null if the exemplar's references are inconsistent or absent.`,
    `6. formatRules values are short (3–8 lines of concrete rules per section). No prose about WHAT the section contains — only HOW it is formatted.`,
    ``,
    `CRITICAL — ZERO STUDY-CONTENT LEAKAGE`,
    `1. Do NOT copy dose levels, patient counts, trial IDs, dates, or any other study-specific fact into formatRules. Those are content from this one exemplar; the next submission will have different values.`,
    `2. Do NOT invent rules not visible in the exemplar. If a section has no formatting signal, OMIT it.`,
    `3. If you are tempted to write "Methods section should include a CONSORT diagram showing N=250 enrolled patients" — STOP. The CONSORT requirement is a rule; the N=250 is content. Return "Include a CONSORT diagram summarising enrolment and dropouts." instead.`,
  ].join('\n')

  const userPrompt = `Extract the publisher style guide from the attached ${args.publisherName} exemplar. Return the JSON object only.`

  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: EXTRACT_MAX_OUTPUT_TOKENS,
    system,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document' as const, source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: args.pdfBytes.toString('base64') } },
          { type: 'text', text: userPrompt },
        ],
      },
    ],
  })
  const latencyMs = Date.now() - callStart
  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs,
      entity: { type: 'other', id: args.profileId },
      intent: 'distill_publisher_profile',
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (publisher extract)')
  return { raw: text, latencyMs }
}

// ────────────────────────────────────────────────────────────────────────
// Hash-share — if an approved row for this module already distilled the
// same bytes, clone its parsed fields onto this draft.

interface HashShareHit {
  id:               string
  formatRules:      Prisma.JsonValue
  wordCountCaps:    Prisma.JsonValue
  citationStyle:    string | null
  sectionOverrides: Prisma.JsonValue
  buildPlanDelta:   Prisma.JsonValue | null
  verifierReport:   Prisma.JsonValue | null
  scrubberReport:   Prisma.JsonValue | null
}

async function findHashShareDonor(
  prisma: PrismaClient,
  moduleKey: PubModuleKey,
  contentHash: string,
  excludeProfileId: string,
): Promise<HashShareHit | null> {
  const row = await prisma.publisherProfile.findFirst({
    where: {
      moduleKey,
      sourceContentHash: contentHash,
      status: 'approved',
      NOT: { id: excludeProfileId },
    },
    orderBy: { version: 'desc' },
    select: {
      id: true, formatRules: true, wordCountCaps: true, citationStyle: true,
      sectionOverrides: true, buildPlanDelta: true, verifierReport: true, scrubberReport: true,
    },
  })
  return row
}

// ────────────────────────────────────────────────────────────────────────
// Handler.

export const handleDistillPublisherProfile: JobHandler<DistillPublisherProfilePayload, Report> = async (job, { prisma, log }) => {
  const { moduleKey, publisherProfileId, uploadId, actorId } = job.data

  const profile = await prisma.publisherProfile.findUnique({ where: { id: publisherProfileId } })
  if (!profile) {
    log.warn({ publisherProfileId, moduleKey }, 'distill-publisher: profile not found — abort')
    return { status: 'failed', reason: 'profile_not_found' }
  }
  if (profile.status !== 'draft') {
    log.info({ publisherProfileId, status: profile.status }, 'distill-publisher: profile not a draft — skip (already resolved)')
    return { status: 'skipped', reason: 'not_a_draft', moduleKey }
  }
  if (profile.moduleKey !== moduleKey) {
    log.warn({ publisherProfileId, profileModuleKey: profile.moduleKey, payloadModuleKey: moduleKey }, 'distill-publisher: moduleKey mismatch — abort')
    return { status: 'failed', reason: 'module_key_mismatch', moduleKey }
  }

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'distill-publisher: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found', moduleKey }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    return { status: 'failed', reason: 'not_pdf', moduleKey }
  }

  // Hash-share — reuse a prior approved row's parsed payload when the
  // bytes are identical. The admin still reviews + approves; this is a
  // "don't pay tokens twice for the same file" optimisation.
  if (profile.sourceContentHash) {
    const donor = await findHashShareDonor(prisma, moduleKey, profile.sourceContentHash, profile.id)
    if (donor) {
      await prisma.publisherProfile.update({
        where: { id: profile.id },
        data: {
          formatRules:      donor.formatRules      as Prisma.InputJsonValue,
          wordCountCaps:    donor.wordCountCaps    as Prisma.InputJsonValue,
          citationStyle:    donor.citationStyle,
          sectionOverrides: donor.sectionOverrides as Prisma.InputJsonValue,
          ...(donor.buildPlanDelta  !== null ? { buildPlanDelta:  donor.buildPlanDelta  as Prisma.InputJsonValue } : {}),
          ...(donor.verifierReport !== null ? { verifierReport: donor.verifierReport as Prisma.InputJsonValue } : {}),
          ...(donor.scrubberReport !== null ? { scrubberReport: donor.scrubberReport as Prisma.InputJsonValue } : {}),
          updatedBy: actorId,
        },
      })
      log.info({ publisherProfileId, moduleKey, donorId: donor.id }, 'distill-publisher: hash-shared from approved donor')
      return { status: 'hash_shared', moduleKey, sharedFromProfileId: donor.id }
    }
  }

  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'distill-publisher: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed', moduleKey }
  }

  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.warn({ publisherProfileId }, 'distill-publisher: AI not configured (no Anthropic key in AI engine settings) — leaving draft empty')
    return { status: 'failed', reason: 'ai_not_configured', moduleKey }
  }

  const savedModel = await resolveDraftModel(prisma, null)
  const model = ensureClaudeModel(savedModel)
  const tracker = createClaudeTracker({
    prisma, log,
    actorId,
    module: moduleKey as ModuleKey,
    intent: 'distill_publisher_profile',
    tenantId: null,
  })

  let raw: string
  try {
    const got = await extractPublisherProfileWithClaude({
      pdfBytes, model, apiKey,
      moduleKey,
      publisherKind: profile.publisherKind as PublisherKind,
      publisherName: profile.name,
      tracker, profileId: profile.id,
    })
    raw = got.raw
  } catch (err) {
    log.warn({ err, publisherProfileId, moduleKey }, 'distill-publisher: Claude call failed')
    return { status: 'failed', reason: 'ai_call_failed', moduleKey }
  }

  const parsed = parsePublisherExtractResponse(raw)
  if ('fail' in parsed) {
    log.warn({ publisherProfileId, moduleKey, reason: parsed.fail }, 'distill-publisher: response unparseable')
    return { status: 'failed', reason: `parse_failed:${parsed.fail}`, moduleKey }
  }

  const sanitised: PublisherSanitisedPayload = sanitisePublisherExtract(parsed.ok)
  const scrubbed = scrubPublisherFormatRules(sanitised.formatRules)

  const verifierReport = {
    extractedAt:   new Date().toISOString(),
    droppedKeys: {
      formatRules:      sanitised.report.droppedFormatRuleKeys,
      wordCountCaps:    sanitised.report.droppedWordCapKeys,
      sectionOverrides: sanitised.report.droppedSectionOverrideKeys,
      citationStyle:    sanitised.report.droppedCitationStyle,
    },
  }
  const scrubberReport = scrubbed.report.totalMatches > 0
    ? {
        totalMatches: scrubbed.report.totalMatches,
        byPattern:    Object.fromEntries(
          Object.entries(scrubbed.report.byKey).filter(([k]) => k.startsWith('pattern:')).map(([k, v]) => [k.slice('pattern:'.length), v]),
        ),
      }
    : null

  await prisma.publisherProfile.update({
    where: { id: profile.id },
    data: {
      formatRules:      scrubbed.formatRules      as unknown as Prisma.InputJsonValue,
      wordCountCaps:    sanitised.wordCountCaps   as unknown as Prisma.InputJsonValue,
      citationStyle:    sanitised.citationStyle,
      sectionOverrides: sanitised.sectionOverrides as unknown as Prisma.InputJsonValue,
      verifierReport:   verifierReport as unknown as Prisma.InputJsonValue,
      ...(scrubberReport ? { scrubberReport: scrubberReport as unknown as Prisma.InputJsonValue } : {}),
      updatedBy: actorId,
    },
  })

  log.info({
    publisherProfileId, moduleKey, model,
    formatRuleCount:   Object.keys(scrubbed.formatRules).length,
    wordCapCount:      Object.keys(sanitised.wordCountCaps).length,
    citationStyle:     sanitised.citationStyle,
    sectionOverrides:  Object.keys(sanitised.sectionOverrides).length,
    scrubberMatches:   scrubbed.report.totalMatches,
  }, 'distill-publisher: parsed payload written')

  return {
    status: 'ok',
    moduleKey,
    formatRuleCount:   Object.keys(scrubbed.formatRules).length,
    wordCapCount:      Object.keys(sanitised.wordCountCaps).length,
    citationStyle:     sanitised.citationStyle,
    sectionOverrideCount:        Object.keys(sanitised.sectionOverrides).length,
    droppedFormatRuleKeys:       sanitised.report.droppedFormatRuleKeys.length,
    droppedWordCapKeys:          sanitised.report.droppedWordCapKeys.length,
    droppedSectionOverrideKeys:  sanitised.report.droppedSectionOverrideKeys.length,
    droppedCitationStyle:        sanitised.report.droppedCitationStyle,
    ...(scrubberReport ? { scrubber: scrubberReport } : {}),
  }
}
