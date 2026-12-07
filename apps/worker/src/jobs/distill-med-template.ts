// Medical template distiller (Package C-2, migration 105).
//
// Mirror of apps/worker/src/jobs/distill-pub-template.ts for Module C.
// Uploaded exemplar PDF of a medical deliverable (PIL, HCP deck, MI
// letter, CME module, etc.) → 3-phase Claude extraction →
// MedContentTemplate.sections[] JSON is filled with per-section
// formatRules + instructions + guidance.
//
// Why a separate distiller from Clinical / Publication:
//   - Framing differs (ABPI / FDA / ACCME / EMA QRD vs ICH E3 /
//     ICMJE).
//   - Content-type-specific RULES bullets (PIL = plain language QRD;
//     MI letter = formal response + source citations; CME = learning
//     objectives + MCQs; HCP deck = slide layout).
//   - Output schema stays the SAME (ParsedSection) so downstream
//     parsers + merges + gates are shared via template-distill-common.ts.
//
// Pipeline + persistence match the Module B distiller exactly — only
// the Claude prompt framing changes per module.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { ensureClaudeModel } from './claude-model-fallback.js'
import {
  type ParsedSection,
  type ExtractedGuidance,
  scoreFormatRules,
  shouldStopFormatLoop,
  parseSectionsResponse,
  parseFormatRulesResponse,
  parseGuidanceResponse,
  applyGuidanceGate,
  mergeFormatRulesIntoSections,
  mergeGuidanceIntoSections,
  FORMAT_CONFIDENCE_TARGET,
} from './template-distill-common.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import type { JobHandler } from './types.js'

interface DistillMedTemplatePayload {
  templateId: string
  uploadId:   string
  actorId:    string
}

interface Report {
  status:        'ok' | 'failed'
  reason?:       string
  sectionsIn?:   number
  formatRules?: {
    extracted:   number
    merged:      number
    iterations:  number
    belowTarget: number
  }
  guidance?: {
    instructionsExtracted:        number
    guidanceExtracted:            number
    merged:                       number
    rejectedForHallucinationRisk: number
  }
}

const MAX_OUTPUT_TOKENS          = 6_000
const MAX_FORMAT_OUTPUT_TOKENS   = 8_000
const GUIDANCE_MAX_OUTPUT_TOKENS = 6_000

// ────────────────────────────────────────────────────────────────────────
// Phase 1 — structural outline.

async function parseWithClaude(args: {
  pdfBytes: Buffer
  model:    string
  apiKey:   string
  docType:  string
  complianceTrack: string | null
  tracker?: ClaudeTracker
  templateId?: string
}): Promise<ParsedSection[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const system = [
    `You are a medical communications template extractor. Read the attached exemplar deliverable (Patient Information Leaflet / HCP Slide Deck / Medical Information Letter / CME Module / Disease Dossier / Advisory Report) and extract its structural outline — the section heading hierarchy — into a strict JSON array.`,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    args.complianceTrack ? `Compliance track: ${args.complianceTrack} (promotional work follows ABPI / PhRMA fair-balance rules; non-promotional CME follows ACCME; patient-facing follows EMA QRD).` : `Compliance track: unspecified; infer from the content.`,
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "sections": [`,
    `    { "id": "<stable-slug>", "number": "<section number or title>", "title": "<section title>" }`,
    `  ]`,
    `}`,
    ``,
    `RULES`,
    `1. "number" is the heading's label verbatim. For types that don't use numeric headings (PIL, MI letter), use the section title itself as number so it stays unique within the array.`,
    `2. "title" is the heading text (≤ 300 chars). Strip trailing periods but keep acronyms + punctuation inside.`,
    `3. "id" is a stable, lowercase, snake-case slug you produce — safe for a URL/DB key (e.g. "what_is", "how_to_take"). Must be unique across the array.`,
    `4. Extract ONLY structural headings. Do NOT extract figure captions, slide footers, speaker notes, or boilerplate (disclaimer text, approval badges) as top-level sections.`,
    `5. Keep the order headings appear in the exemplar.`,
    `6. Typical shapes by deliverable: PIL = 5 EMA QRD sections (What is / Before taking / How to take / Side effects / Storage); MI letter = greeting + question statement + answer + references + disclaimer; HCP deck = title slide + agenda + content slides (one section per slide); CME = learning objectives + background + content + assessment + references; Disease Dossier = epidemiology + pathophysiology + diagnosis + treatment + unmet needs; Advisory Report = exec summary + sessions + discussion + recommendations.`,
    `7. Do not invent sections not present in the exemplar.`,
  ].join('\n')

  const userPrompt = `Extract the section outline from the attached ${args.docType} exemplar. Return the JSON object only.`

  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_OUTPUT_TOKENS,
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
  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'template', id: args.templateId ?? null },
      intent: 'distill_med_template_structure',
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content')
  const parsed = parseSectionsResponse(text)
  if ('fail' in parsed) throw new Error(`med_template_output_${parsed.fail}`)
  return parsed.ok
}

// ────────────────────────────────────────────────────────────────────────
// Phase 2 — format-rule extraction.

async function extractFormatRulesWithClaude(args: {
  pdfBytes:  Buffer
  sections:  ParsedSection[]
  model:     string
  apiKey:    string
  docType:   string
  complianceTrack: string | null
  tracker?:  ClaudeTracker
  templateId?: string
}): Promise<Record<string, string>> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })
  const sectionList = args.sections.map(s => `  - id=${s.id}  number=${s.number}  title=${JSON.stringify(s.title)}`).join('\n')
  const system = [
    `You are a medical communications template extractor. Read the attached exemplar deliverable and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, table, figure callouts, references).`,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    args.complianceTrack ? `Compliance track: ${args.complianceTrack}.` : `Compliance track: unspecified.`,
    ``,
    `SECTIONS (use these ids as JSON keys; keep them verbatim):`,
    sectionList,
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "rules": {`,
    `    "<section id>": "<short natural-language formatting rules, one rule per line>"`,
    `  }`,
    `}`,
    ``,
    `RULES`,
    `1. Write short, concrete rules the AI should follow when drafting / rewriting this section. One rule per line.`,
    `2. Cover (when visible in the exemplar) font (family, size), paragraph (alignment, line-height, indent, space), list / numbering style (common for PILs + CME learning objectives), table defaults (common for MI letter dose tables), figure / slide-chrome callout style for HCP decks, reference citation style, and any regulatory boilerplate formatting (e.g. "EMA QRD requires a bordered box around warnings").`,
    `3. Do NOT describe the content of the section — only its formatting.`,
    `4. Use the SAME id for the key as the id supplied above. Do not invent new ids. Omit a section if the exemplar provides no formatting signal for it (don't guess).`,
    `5. Keep each section's rules short — prefer 3–8 lines over long prose. Every character is tokens injected into every AI rewrite call later.`,
  ].join('\n')
  const userPrompt = `Extract the per-section formatting rules from the attached ${args.docType} exemplar. Return the JSON object only.`
  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_FORMAT_OUTPUT_TOKENS,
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
  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'template', id: args.templateId ?? null },
      intent: 'distill_med_template_format_rules',
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (format extract)')
  const parsed = parseFormatRulesResponse(text)
  if ('fail' in parsed) throw new Error(`med_format_output_${parsed.fail}`)
  return parsed.ok
}

async function refineFormatRulesWithClaude(args: {
  pdfBytes:  Buffer
  sections:  ParsedSection[]
  model:     string
  apiKey:    string
  docType:   string
  weakEntries: Array<{ sectionId: string; flags: string[]; currentRules: string }>
  tracker?:  ClaudeTracker
  templateId?: string
}): Promise<Record<string, string>> {
  if (args.weakEntries.length === 0) return {}
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })
  const sectionLookup = new Map(args.sections.map(s => [s.id, s]))
  const issuesBlock = args.weakEntries.map(w => {
    const sec = sectionLookup.get(w.sectionId)
    const title = sec ? `${sec.number} — ${sec.title}` : w.sectionId
    const flagList = w.flags.length > 0 ? w.flags.join(', ') : '(no flags — just weak)'
    const current = w.currentRules.trim() || '(empty)'
    return `  * id=${w.sectionId}  title="${title}"  issues=${flagList}\n    current:\n      ${current.replace(/\n/g, '\n      ')}`
  }).join('\n\n')
  const system = [
    `You already produced per-section formatting rules for this medical deliverable exemplar. Several sections scored below our quality bar. Rewrite ONLY those sections, re-reading the attached document for the formatting details the first pass missed.`,
    ``,
    `QUALITY BAR`,
    `A good section-rule block covers (where visible in the exemplar): font, paragraph, list / table structure, figure / slide chrome if applicable, and references. 3–8 concrete lines. No prose about what the section says — only how it is formatted.`,
    ``,
    `SECTIONS NEEDING REWRITE`,
    issuesBlock,
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "rules": {`,
    `    "<section id>": "<rewritten rules — short, concrete, one rule per line>"`,
    `  }`,
    `}`,
    `Include ONLY the ids listed above. Keep the ids verbatim.`,
  ].join('\n')
  const userPrompt = `Rewrite the weak sections listed above by re-reading the attached ${args.docType} exemplar. Return the JSON object only.`
  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: MAX_FORMAT_OUTPUT_TOKENS,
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
  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'template', id: args.templateId ?? null },
      intent: 'distill_med_template_format_refine',
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (format refine)')
  const parsed = parseFormatRulesResponse(text)
  if ('fail' in parsed) throw new Error(`med_format_refine_${parsed.fail}`)
  const allowed = new Set(args.weakEntries.map(w => w.sectionId))
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed.ok)) if (allowed.has(k)) out[k] = v
  return out
}

interface FormatLoopResult {
  rules:       Record<string, string>
  scores:      Record<string, number>
  iterations:  number
  belowTarget: number
}

async function runFormatValidationLoop(args: {
  pdfBytes:  Buffer
  sections:  ParsedSection[]
  model:     string
  apiKey:    string
  docType:   string
  complianceTrack: string | null
  log:       { info(obj: object, msg: string): void }
  tracker?:  ClaudeTracker
  templateId?: string
}): Promise<FormatLoopResult> {
  let rules = await extractFormatRulesWithClaude({
    pdfBytes: args.pdfBytes, sections: args.sections,
    model: args.model, apiKey: args.apiKey, docType: args.docType, complianceTrack: args.complianceTrack,
    tracker: args.tracker, templateId: args.templateId,
  })
  const scoresBySection = new Map<string, number>()
  const flagsBySection  = new Map<string, string[]>()
  const applyScores = () => {
    scoresBySection.clear()
    flagsBySection.clear()
    for (const sec of args.sections) {
      const body = rules[sec.id] ?? ''
      const { score, flags } = scoreFormatRules(body)
      scoresBySection.set(sec.id, score)
      flagsBySection.set(sec.id, flags)
    }
  }
  applyScores()
  let iteration = 1
  args.log.info({ iteration, sections: scoresBySection.size }, 'med template format: initial pass scored')
  while (!shouldStopFormatLoop(iteration, scoresBySection)) {
    iteration += 1
    const weak: Array<{ sectionId: string; flags: string[]; currentRules: string }> = []
    for (const sec of args.sections) {
      const score = scoresBySection.get(sec.id) ?? 0
      if (score < FORMAT_CONFIDENCE_TARGET) {
        weak.push({ sectionId: sec.id, flags: flagsBySection.get(sec.id) ?? [], currentRules: rules[sec.id] ?? '' })
      }
    }
    if (weak.length === 0) {
      for (const sec of args.sections) weak.push({ sectionId: sec.id, flags: [], currentRules: rules[sec.id] ?? '' })
    }
    const refined = await refineFormatRulesWithClaude({
      pdfBytes: args.pdfBytes, sections: args.sections, model: args.model, apiKey: args.apiKey, docType: args.docType, weakEntries: weak,
      tracker: args.tracker, templateId: args.templateId,
    })
    rules = { ...rules, ...refined }
    applyScores()
    args.log.info({ iteration, refined: Object.keys(refined).length }, 'med template format: refine pass scored')
  }
  const scores: Record<string, number> = {}
  let belowTarget = 0
  for (const [k, v] of scoresBySection) { scores[k] = v; if (v < FORMAT_CONFIDENCE_TARGET) belowTarget += 1 }
  return { rules, scores, iterations: iteration, belowTarget }
}

// ────────────────────────────────────────────────────────────────────────
// Phase 3 — content-guidance extraction.

async function extractGuidanceWithClaude(args: {
  pdfBytes:  Buffer
  sections:  ParsedSection[]
  model:     string
  apiKey:    string
  docType:   string
  complianceTrack: string | null
  tracker?:  ClaudeTracker
  templateId?: string
}): Promise<Record<string, ExtractedGuidance>> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })
  const sectionList = args.sections.map(s => `  - id=${s.id}  number=${s.number}  title=${JSON.stringify(s.title)}`).join('\n')
  const system = [
    `You are a medical communications template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template or exemplar medical deliverable — VERBATIM.`,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    args.complianceTrack ? `Compliance track: ${args.complianceTrack}.` : `Compliance track: unspecified.`,
    ``,
    `SECTIONS (use these ids as JSON keys; keep them verbatim):`,
    sectionList,
    ``,
    `WHAT YOU ARE EXTRACTING`,
    `- "instructions" = what this section must COVER. Content requirements.`,
    `  Typical template labels: "Purpose:", "Scope:", "Intent:", "Content:",`,
    `  "Instructions:", "This section shall include:", bulleted "must include" lists,`,
    `  ABPI / ACCME / EMA QRD checklist items quoted inline.`,
    `- "guidance" = HOW to write it. Style, tone, framing, cautions.`,
    `  Typical template labels: "Guidance:", "Note:", "Tip:", "Style notes:",`,
    `  italicised commentary separate from body text, EMA QRD readability notes.`,
    ``,
    `CRITICAL RULES — ZERO HALLUCINATION`,
    `1. Extract ONLY text that appears LITERALLY in the template. Do NOT synthesise. Do NOT paraphrase. Do NOT infer what a section "should" cover based on your knowledge of medical writing conventions.`,
    `2. If a section has NO explicit instructions, return "instructions": null. Same for guidance. Returning null is the CORRECT answer for the majority of sections — exemplar deliverables rarely annotate per-section guidance; authored templates do.`,
    `3. If you are tempted to write "This section should describe X" when the template doesn't literally say that — STOP. Return null.`,
    `4. Verbatim extraction may be lightly cleaned: strip bullet markers, join wrapped lines, remove template placeholders like "[insert X]". Do not reword.`,
    `5. If instructions + guidance are mixed in a single block, split them by role (content requirements → instructions; style/tone → guidance). If they can't be split cleanly, put the whole block in "instructions" and set "guidance" to null.`,
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "sections": {`,
    `    "<section id>": {`,
    `      "instructions": "<verbatim text from template, or null>",`,
    `      "guidance":     "<verbatim text from template, or null>"`,
    `    }`,
    `  }`,
    `}`,
    `Include ONLY ids listed above. Keep ids verbatim. Omit sections you have no guidance for (or set both fields to null).`,
  ].join('\n')
  const userPrompt = `Extract per-section instructions and guidance from the attached ${args.docType} template. Remember: null is the correct answer when the template does not explicitly annotate a section. Return the JSON object only.`
  const callStart = Date.now()
  const message = await client.messages.create({
    model:      args.model,
    max_tokens: GUIDANCE_MAX_OUTPUT_TOKENS,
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
  if (args.tracker) {
    await args.tracker.record({
      model: args.model, message, latencyMs: Date.now() - callStart,
      entity: { type: 'template', id: args.templateId ?? null },
      intent: 'distill_med_template_guidance',
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (guidance extract)')
  const parsed = parseGuidanceResponse(text)
  if ('fail' in parsed) throw new Error(`med_guidance_output_${parsed.fail}`)
  return parsed.ok
}

// ────────────────────────────────────────────────────────────────────────
// Handler.

export const handleDistillMedTemplate: JobHandler<DistillMedTemplatePayload, Report> = async (job, { prisma, log }) => {
  const { templateId, uploadId, actorId } = job.data

  const template = await prisma.medContentTemplate.findUnique({ where: { id: templateId } })
  if (!template) {
    log.warn({ templateId }, 'med template parse: template not found — abort')
    return { status: 'failed', reason: 'template_not_found' }
  }

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'med template parse: upload not found — abort')
    return { status: 'failed', reason: 'upload_not_found' }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    return { status: 'failed', reason: 'not_pdf' }
  }

  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'med template parse: blob read failed')
    return { status: 'failed', reason: 'blob_read_failed' }
  }

  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.warn({ templateId }, 'med template parse: AI not configured (no Anthropic key in AI engine settings)')
    return { status: 'failed', reason: 'ai_not_configured' }
  }

  // Resolve the policy for this docType to fetch the compliance track
  // (promotional / non_promotional / cme / advisory) so the Claude
  // prompts can frame extraction against it.
  let complianceTrack: string | null = null
  try {
    const pol = await prisma.medContentTypePolicy.findFirst({
      where:   { docType: template.docType, isCurrent: true },
      select:  { complianceTrack: true },
    })
    complianceTrack = pol?.complianceTrack ?? null
  } catch { /* missing policy → compliance track stays null */ }

  const savedModel = await resolveDraftModel(prisma, null)
  const model = ensureClaudeModel(savedModel)

  // Cost tracker (migration 117). Records each Claude call this job makes —
  // all 4 phases tag entityType='template' + entityId=templateId so the cost
  // dashboard can total "cost to distill med-content template X" in one query.
  const tracker = createClaudeTracker({
    prisma, log,
    actorId:   actorId,
    module:    'C',
    intent:    'distill_med_template',
    tenantId:  null,
  })

  // Phase 1 — structural outline.
  let sections: ParsedSection[]
  try {
    sections = await parseWithClaude({ pdfBytes, model, apiKey, docType: template.docType, complianceTrack, tracker, templateId })
  } catch (err) {
    log.warn({ err, templateId }, 'med template parse: Claude structural call failed')
    return { status: 'failed', reason: 'ai_call_failed' }
  }

  let sectionsSoFar: ParsedSection[] = sections
  await prisma.medContentTemplate.update({
    where: { id: templateId },
    data:  { sections: sectionsSoFar as unknown as object, updatedBy: actorId },
  })
  log.info({ templateId, sectionCount: sections.length, model, actorId }, 'med template parse: sections written')

  // Phase 2 — format rules.
  let formatSummary: Report['formatRules']
  if (sections.length > 0) {
    try {
      const loop = await runFormatValidationLoop({
        pdfBytes, sections, model, apiKey, docType: template.docType, complianceTrack, log,
        tracker, templateId,
      })
      const { sections: mergedSections, merged } = mergeFormatRulesIntoSections(sections, loop.rules)
      sectionsSoFar = mergedSections
      await prisma.medContentTemplate.update({
        where: { id: templateId },
        data:  { sections: mergedSections as unknown as object, updatedBy: actorId },
      })
      const extracted = Object.values(loop.rules).filter(r => r.trim().length > 0).length
      formatSummary = { extracted, merged, iterations: loop.iterations, belowTarget: loop.belowTarget }
      log.info({ templateId, ...formatSummary }, 'med template parse: format rules merged')
    } catch (err) {
      log.warn({ err, templateId }, 'med template parse: format-rule extraction failed (non-fatal)')
    }
  }

  // Phase 3 — content guidance.
  let guidanceSummary: Report['guidance']
  if (sections.length > 0) {
    try {
      const raw = await extractGuidanceWithClaude({ pdfBytes, sections, model, apiKey, docType: template.docType, complianceTrack, tracker, templateId })
      const gated = applyGuidanceGate(raw)
      const { sections: mergedSections, merged } = mergeGuidanceIntoSections(sectionsSoFar, gated.byId)
      sectionsSoFar = mergedSections
      await prisma.medContentTemplate.update({
        where: { id: templateId },
        data:  { sections: mergedSections as unknown as object, updatedBy: actorId },
      })
      guidanceSummary = {
        instructionsExtracted:        gated.instructionsExtracted,
        guidanceExtracted:            gated.guidanceExtracted,
        merged,
        rejectedForHallucinationRisk: gated.rejectedForHallucinationRisk,
      }
      log.info({ templateId, ...guidanceSummary }, 'med template parse: guidance merged')
    } catch (err) {
      log.warn({ err, templateId }, 'med template parse: guidance extraction failed (non-fatal)')
    }
  }

  return { status: 'ok', sectionsIn: sections.length, formatRules: formatSummary, guidance: guidanceSummary }
}
