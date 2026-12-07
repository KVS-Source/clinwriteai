// Unified template distiller — one worker for every module's template
// library. Replaces the five parallel per-module distillers (distill-
// template.ts for A, distill-pub-template.ts for B, distill-med-template.ts
// for C, distill-reg-template.ts for D, distill-ideation-template.ts for E)
// once consumers switch over.
//
// Read path: new `templates` table (migration 124). The row carries
// moduleKey which the worker uses to look up its Claude framing in
// template-framings.ts. Everything downstream of the model response
// (parsing, scoring, merging, gating) is shared via
// template-distill-common.ts — identical to how the per-module workers
// already composed their pipelines.
//
// The five legacy distillers stay in place for one release so existing
// queued jobs finish on their original workers. Routes that enqueue new
// parses should point at this worker's queue (`templates.distill`).
//
// Pipeline (3 phases, all gated — Phase 1 persists even if 2/3 fail):
//   1. Structural outline  — section number + title + stable slug id.
//   2. Format rules        — 85% confidence loop; initial + refine passes.
//   3. Content guidance    — single-pass, verbatim-or-null, strict gate.

import { createBlobReaderFromEnv } from '../blob-reader.js'
import { resolveDraftModel } from '../ai-engine-settings.js'
import { resolveApiKey } from './resolve-api-key.js'
import { ensureClaudeModel } from './claude-model-fallback.js'
import { createClaudeTracker, type ClaudeTracker } from './claude-tracked.js'
import type { JobHandler } from './types.js'
import {
  type ParsedSection,
  type ExtractedGuidance,
  type TemplateClaim,
  type VerifierReport,
  scoreFormatRules,
  shouldStopFormatLoop,
  parseSectionsResponse,
  parseFormatRulesResponse,
  parseGuidanceResponse,
  applyGuidanceGate,
  mergeFormatRulesIntoSections,
  mergeGuidanceIntoSections,
  scrubTemplateFacts,
  flattenSectionsToClaims,
  parseVerifierResponse,
  applyVerifierDrops,
  FORMAT_CONFIDENCE_TARGET,
} from './template-distill-common.js'
import { framingFor, type TemplateFraming, type ModuleKey } from './template-framings.js'

// ────────────────────────────────────────────────────────────────────────
// Payload + report shape.

export interface DistillUnifiedTemplatePayload {
  moduleKey:   ModuleKey
  templateId:  string
  uploadId:    string
  actorId:     string
}

interface Report {
  status:        'ok' | 'failed'
  moduleKey?:    ModuleKey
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
  // Phase 3.5 deterministic fact scrubber (2026-12-04) — regex-strips
  // study facts (dates, trial IDs, patient counts, doses) that may have
  // leaked into instructions / guidance. Runs before the verifier so
  // Phase 4 judges the scrubbed text.
  scrubber?: {
    totalMatches: number
    byPattern:    Record<string, number>
  }
  // Phase 4 second-pass verifier (2026-12-03) — mirrors the
  // ExampleDistillation support-ratio gate for template extractions.
  verifier?: {
    claimsTotal:      number
    supportedCount:   number
    unsupportedCount: number
    supportRatio:     number
    fieldsDropped:    number
  }
}

const MAX_OUTPUT_TOKENS          = 6_000
const MAX_FORMAT_OUTPUT_TOKENS   = 8_000
const GUIDANCE_MAX_OUTPUT_TOKENS = 6_000
const VERIFIER_MAX_OUTPUT_TOKENS = 6_000
// Keep Phase 4 batches bounded so the prompt fits comfortably. Templates
// with more than this many NL claims get split into multiple Claude
// calls; the reports are aggregated at the end.
const VERIFIER_CLAIMS_PER_BATCH  = 60

// ────────────────────────────────────────────────────────────────────────
// Module-context resolver — some framings use an extra context line
// (reporting guideline for pub manuscripts, ICH framework for CW, etc).
// Returns the extra CONTEXT line to append to the system prompt; the
// shared format assembler never has to know which module's extras live
// where.

type PrismaLike = Parameters<JobHandler<DistillUnifiedTemplatePayload, Report>>[1]['prisma']

async function resolveContextLine(
  prisma: PrismaLike,
  moduleKey: ModuleKey,
  docType: string,
  moduleSpecific: unknown,
): Promise<string | null> {
  const ms = moduleSpecific && typeof moduleSpecific === 'object' && !Array.isArray(moduleSpecific)
    ? moduleSpecific as Record<string, unknown>
    : {}
  switch (moduleKey) {
    case 'A': {
      // Clinical — framework (e.g. 'ICH E3', 'ICH E6(R3)') lives on
      // moduleSpecific.framework (migrated from DocumentTemplate.framework).
      const framework = typeof ms.framework === 'string' && ms.framework.trim() ? ms.framework : null
      return framework ? `Regulatory framework: ${framework} (follow its section conventions when deciding boundaries).` : null
    }
    case 'B': {
      // Scientific Writing — pull the reporting guideline off the current
      // unified Policy row for this docType (migration 126 cutover,
      // 2026-12-04). guidelineKey lives inside moduleSpecific JSONB.
      try {
        const pol = await prisma.policy.findFirst({
          where:  { moduleKey: 'B', docType, isCurrent: true, retiredAt: null },
          select: { moduleSpecific: true },
        })
        const ms = (pol?.moduleSpecific as Record<string, unknown> | undefined) ?? {}
        const guidelineKey = typeof ms.guidelineKey === 'string' ? ms.guidelineKey : null
        return guidelineKey
          ? `Reporting guideline: ${guidelineKey} (follow its structural recommendations when deciding section boundaries).`
          : 'Reporting guideline: not specified; infer from the headings.'
      } catch {
        return 'Reporting guideline: not specified; infer from the headings.'
      }
    }
    case 'C':
    case 'D':
    case 'E':
      // The remaining modules currently add no extra context line — the
      // framing persona + deliverableExamples are enough. Hook here if a
      // module's framing acquires a context field later.
      return null
  }
}

// ────────────────────────────────────────────────────────────────────────
// Phase 1 — structural outline.

async function parseOutlineWithClaude(args: {
  pdfBytes:   Buffer
  model:      string
  apiKey:     string
  docType:    string
  framing:    TemplateFraming
  contextLine: string | null
  tracker?:   ClaudeTracker
  templateId: string
}): Promise<ParsedSection[]> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => {
    throw new Error('ANTHROPIC_API_KEY set but @anthropic-ai/sdk is not installed in apps/worker.')
  })
  const client = new Anthropic({ apiKey: args.apiKey })

  const system = [
    args.framing.persona.outline,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    `Deliverable examples: ${args.framing.deliverableExamples}.`,
    args.contextLine ?? '',
    ``,
    `OUTPUT CONTRACT`,
    `Return ONLY a JSON object matching this shape — no prose, no markdown fences:`,
    `{`,
    `  "sections": [`,
    `    { "id": "<stable-slug>", "number": "<section number>", "title": "<section title>" }`,
    `  ]`,
    `}`,
    ``,
    `RULES`,
    `1. "number" is the heading's label verbatim ("1", "2.1", "Introduction", "Methods"). If the exemplar uses unnumbered section titles, use the title itself as the number so it stays unique within the array.`,
    `2. "title" is the heading's text (≤ 300 chars). Strip trailing periods but keep acronyms + punctuation inside the title.`,
    `3. "id" is a stable, lowercase, snake-case slug you produce — safe for a URL/DB key. Use the title as the basis (e.g. "methods", "results"). Must be unique across the array.`,
    `4. Extract ONLY structural headings. Do NOT extract figure captions, table titles, author lists, or acknowledgements subheadings as top-level sections.`,
    `5. Keep the order in which sections appear in the deliverable.`,
    `6. ${args.framing.sectionNamingHint}`,
    `7. Do not invent sections not in the deliverable.`,
  ].filter(Boolean).join('\n')

  const userPrompt = `Extract the section outline from the attached ${args.docType} ${args.framing.moduleLabel.toLowerCase()} deliverable. Return the JSON object only.`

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
      intent: args.framing.auditIntents.structure,
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content')
  const parsed = parseSectionsResponse(text)
  if ('fail' in parsed) throw new Error(`template_outline_${parsed.fail}`)
  return parsed.ok
}

// ────────────────────────────────────────────────────────────────────────
// Phase 2 — format rules (initial pass + refine loop, scored via common rubric).

async function extractFormatRulesWithClaude(args: {
  pdfBytes:   Buffer
  sections:   ParsedSection[]
  model:      string
  apiKey:     string
  docType:    string
  framing:    TemplateFraming
  contextLine: string | null
  tracker?:   ClaudeTracker
  templateId: string
}): Promise<Record<string, string>> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })
  const sectionList = args.sections.map(s => `  - id=${s.id}  number=${s.number}  title=${JSON.stringify(s.title)}`).join('\n')
  const system = [
    args.framing.persona.formatRules,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    args.contextLine ?? '',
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
    `1. Write short, concrete rules the AI should follow when drafting / rewriting this section. One rule per line is easiest to read.`,
    `2. Cover (when visible in the exemplar) font (family, size), paragraph (alignment, line-height, indent, space), list / numbering style, table defaults (borders, header row, cell padding), figure / table callout style, and reference citation style.`,
    `3. ${args.framing.formatHint}`,
    `4. Do NOT describe the content of the section — only its formatting.`,
    `5. Use the SAME id for the key as the id supplied above. Do not invent new ids. Omit a section if the exemplar provides no formatting signal for it (don't guess).`,
    `6. Keep each section's rules short — prefer 3–8 lines of concrete rules over long prose. Every character is tokens injected into every AI rewrite call later.`,
  ].filter(Boolean).join('\n')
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
      intent: args.framing.auditIntents.formatRules,
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (format extract)')
  const parsed = parseFormatRulesResponse(text)
  if ('fail' in parsed) throw new Error(`template_format_${parsed.fail}`)
  return parsed.ok
}

async function refineFormatRulesWithClaude(args: {
  pdfBytes:    Buffer
  sections:    ParsedSection[]
  model:       string
  apiKey:      string
  docType:     string
  framing:     TemplateFraming
  weakEntries: Array<{ sectionId: string; flags: string[]; currentRules: string }>
  tracker?:    ClaudeTracker
  templateId:  string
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
    `You already produced per-section formatting rules for this ${args.framing.moduleLabel.toLowerCase()} exemplar. Several sections scored below our quality bar. Rewrite ONLY those sections, re-reading the attached document for the formatting details the first pass missed.`,
    ``,
    `QUALITY BAR`,
    `A good section-rule block covers (where visible in the exemplar): font, paragraph, list / table structure, and references. 3–8 concrete lines. No prose about what the section says — only how it is formatted.`,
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
  const userPrompt = `Rewrite the weak sections listed above by re-reading the attached ${args.docType} deliverable. Return the JSON object only.`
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
      intent: args.framing.auditIntents.formatRefine,
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (format refine)')
  const parsed = parseFormatRulesResponse(text)
  if ('fail' in parsed) throw new Error(`template_format_refine_${parsed.fail}`)
  const allowed = new Set(args.weakEntries.map(w => w.sectionId))
  const filtered: Record<string, string> = {}
  for (const [k, v] of Object.entries(parsed.ok)) if (allowed.has(k)) filtered[k] = v
  return filtered
}

interface FormatLoopResult {
  rules:       Record<string, string>
  iterations:  number
  belowTarget: number
}

async function runFormatValidationLoop(args: {
  pdfBytes:    Buffer
  sections:    ParsedSection[]
  model:       string
  apiKey:      string
  docType:     string
  framing:     TemplateFraming
  contextLine: string | null
  log:         { info(obj: object, msg: string): void }
  tracker?:    ClaudeTracker
  templateId:  string
}): Promise<FormatLoopResult> {
  let rules = await extractFormatRulesWithClaude({
    pdfBytes: args.pdfBytes, sections: args.sections,
    model: args.model, apiKey: args.apiKey, docType: args.docType,
    framing: args.framing, contextLine: args.contextLine,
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
  args.log.info({ iteration, sections: scoresBySection.size, moduleKey: args.framing.moduleKey }, 'template format: initial pass scored')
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
      pdfBytes: args.pdfBytes, sections: args.sections, model: args.model, apiKey: args.apiKey,
      docType: args.docType, framing: args.framing, weakEntries: weak,
      tracker: args.tracker, templateId: args.templateId,
    })
    rules = { ...rules, ...refined }
    applyScores()
    args.log.info({ iteration, refined: Object.keys(refined).length }, 'template format: refine pass scored')
  }
  let belowTarget = 0
  for (const v of scoresBySection.values()) if (v < FORMAT_CONFIDENCE_TARGET) belowTarget += 1
  return { rules, iterations: iteration, belowTarget }
}

// ────────────────────────────────────────────────────────────────────────
// Phase 3 — content-guidance extraction (single-pass, gated).

async function extractGuidanceWithClaude(args: {
  pdfBytes:    Buffer
  sections:    ParsedSection[]
  model:       string
  apiKey:      string
  docType:     string
  framing:     TemplateFraming
  contextLine: string | null
  tracker?:    ClaudeTracker
  templateId:  string
}): Promise<Record<string, ExtractedGuidance>> {
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })
  const sectionList = args.sections.map(s => `  - id=${s.id}  number=${s.number}  title=${JSON.stringify(s.title)}`).join('\n')
  const system = [
    args.framing.persona.guidance,
    ``,
    `CONTEXT`,
    `Deliverable type: ${args.docType}.`,
    args.contextLine ?? '',
    ``,
    `SECTIONS (use these ids as JSON keys; keep them verbatim):`,
    sectionList,
    ``,
    `WHAT YOU ARE EXTRACTING`,
    `- "instructions" = what this section must COVER. Content requirements.`,
    `  Typical template labels: "Purpose:", "Scope:", "Intent:", "Content:",`,
    `  "Instructions:", "This section shall include:", bulleted "must include" lists.`,
    `- "guidance" = HOW to write it. Style, tone, framing, cautions, formatting notes.`,
    `  Typical template labels: "Guidance:", "Note:", "Tip:", "Style notes:",`,
    `  italicised commentary separate from the body text.`,
    ``,
    `CRITICAL RULES — ZERO HALLUCINATION`,
    `1. Extract ONLY text that appears LITERALLY in the template. Do NOT synthesise. Do NOT paraphrase. Do NOT infer what a section "should" cover from your knowledge of the discipline.`,
    `2. If a section has NO explicit instructions, return "instructions": null. Same for guidance. Returning null is the CORRECT answer for the majority of sections — exemplar documents rarely annotate per-section guidance; authored templates do.`,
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
  ].filter(Boolean).join('\n')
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
      intent: args.framing.auditIntents.guidance,
    })
  }
  const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
  if (!text) throw new Error('Claude returned no text content (guidance extract)')
  const parsed = parseGuidanceResponse(text)
  if ('fail' in parsed) throw new Error(`template_guidance_${parsed.fail}`)
  return parsed.ok
}

// ────────────────────────────────────────────────────────────────────────
// Phase 4 — second-pass verifier (2026-12-03). Mirrors the
// ExampleDistillation verifier: re-reads the exemplar + each NL field
// extracted in Phases 2+3, asks whether the claim is supported by the
// source, drops any claim marked unsupported before persistence. Batches
// bounded by VERIFIER_CLAIMS_PER_BATCH so a template with 150+ claims
// still fits in context.

async function verifyExtractedFieldsWithClaude(args: {
  pdfBytes:   Buffer
  claims:     TemplateClaim[]
  model:      string
  apiKey:     string
  docType:    string
  framing:    TemplateFraming
  tracker?:   ClaudeTracker
  templateId: string
}): Promise<VerifierReport> {
  if (args.claims.length === 0) {
    return { claimsTotal: 0, supportedCount: 0, unsupportedCount: 0, supportRatio: 1, unsupported: [] }
  }
  const { default: Anthropic } = await import('@anthropic-ai/sdk').catch(() => { throw new Error('@anthropic-ai/sdk is not installed in apps/worker.') })
  const client = new Anthropic({ apiKey: args.apiKey })

  const batches: TemplateClaim[][] = []
  for (let i = 0; i < args.claims.length; i += VERIFIER_CLAIMS_PER_BATCH) {
    batches.push(args.claims.slice(i, i + VERIFIER_CLAIMS_PER_BATCH))
  }

  const combined: VerifierReport = {
    claimsTotal:      0,
    supportedCount:   0,
    unsupportedCount: 0,
    supportRatio:     1,
    unsupported:      [],
  }

  for (const batch of batches) {
    const numbered = batch.map((c, i) => `  ${i + 1}. [${c.path}] ${c.text}`).join('\n')
    const system = [
      `You are a verifier for the ${args.framing.moduleLabel} template distiller. For each CLAIM below, decide whether it is supported by the attached ${args.docType} exemplar. "Supported" means a careful reader would accept the claim as describing the exemplar — matching its explicit instructions, visible guidance annotations, or on-page formatting. You do NOT need literal quotes.`,
      ``,
      `A claim is NOT supported when:`,
      `  - The exemplar contains no text, callout, or visible styling that matches the claim.`,
      `  - The claim contradicts what the exemplar shows (e.g. "numbered references" but the exemplar uses author-year).`,
      `  - The claim is a generic platitude that could apply to any document ("Write clearly"), i.e. not actually grounded in the exemplar.`,
      ``,
      `Respond with ONLY a JSON array (no markdown fence, no prose), one object per claim in the SAME order:`,
      `[`,
      `  { "n": 1, "supported": true },`,
      `  { "n": 2, "supported": false, "reason": "one short sentence why not" }`,
      `]`,
    ].join('\n')

    const userPrompt = [
      `Verify the following ${batch.length} claim(s) against the attached ${args.docType} exemplar.`,
      ``,
      `CLAIMS (numbered — keep the n in your response):`,
      numbered,
      ``,
      `Return the JSON array only.`,
    ].join('\n')

    const callStart = Date.now()
    const message = await client.messages.create({
      model:      args.model,
      max_tokens: VERIFIER_MAX_OUTPUT_TOKENS,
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
        intent: `${args.framing.auditIntents.structure.replace(/_structure$/, '')}_verifier`,
      })
    }
    const text = message.content.map(b => (b.type === 'text' ? (b as { type: 'text'; text: string }).text : '')).join('\n').trim()
    if (!text) throw new Error('Claude returned no text content (verifier)')
    const parsed = parseVerifierResponse(text, batch)
    if ('fail' in parsed) throw new Error(`template_verifier_${parsed.fail}`)
    combined.claimsTotal      += parsed.ok.claimsTotal
    combined.supportedCount   += parsed.ok.supportedCount
    combined.unsupportedCount += parsed.ok.unsupportedCount
    combined.unsupported.push(...parsed.ok.unsupported)
  }
  combined.supportRatio = combined.claimsTotal === 0 ? 1 : combined.supportedCount / combined.claimsTotal
  return combined
}

// ────────────────────────────────────────────────────────────────────────
// Handler.

export const handleDistillUnifiedTemplate: JobHandler<DistillUnifiedTemplatePayload, Report> = async (job, { prisma, log }) => {
  const { moduleKey, templateId, uploadId, actorId } = job.data

  let framing: TemplateFraming
  try {
    framing = framingFor(moduleKey)
  } catch (err) {
    log.warn({ err, moduleKey, templateId }, 'template parse: unknown moduleKey — abort')
    return { status: 'failed', reason: 'unknown_module_key' }
  }

  const template = await prisma.template.findUnique({ where: { id: templateId } })
  if (!template) {
    log.warn({ templateId, moduleKey }, 'template parse: template not found — abort')
    return { status: 'failed', moduleKey, reason: 'template_not_found' }
  }
  if (template.moduleKey !== moduleKey) {
    log.warn({ templateId, templateModuleKey: template.moduleKey, payloadModuleKey: moduleKey }, 'template parse: moduleKey mismatch — abort')
    return { status: 'failed', moduleKey, reason: 'module_key_mismatch' }
  }

  const upload = await prisma.documentUpload.findUnique({ where: { id: uploadId } })
  if (!upload) {
    log.warn({ uploadId }, 'template parse: upload not found — abort')
    return { status: 'failed', moduleKey, reason: 'upload_not_found' }
  }
  if ((upload.contentType ?? '').toLowerCase() !== 'application/pdf') {
    return { status: 'failed', moduleKey, reason: 'not_pdf' }
  }

  const reader = createBlobReaderFromEnv()
  let pdfBytes: Buffer
  try {
    const got = await reader.read('documents', upload.blobKey)
    pdfBytes = got.bytes
  } catch (err) {
    log.warn({ err, uploadId }, 'template parse: blob read failed')
    return { status: 'failed', moduleKey, reason: 'blob_read_failed' }
  }

  const apiKey = await resolveApiKey(prisma, null, 'anthropic')
  if (!apiKey) {
    log.warn({ templateId, moduleKey }, 'template parse: AI not configured (no Anthropic key in AI engine settings)')
    return { status: 'failed', moduleKey, reason: 'ai_not_configured' }
  }

  const contextLine = await resolveContextLine(prisma, moduleKey, template.docType, template.moduleSpecific)
  // Distillation needs Claude for PDF document support — guard against
  // the tenant default being OpenAI/Gemini (which 404s on Anthropic).
  const savedModel = await resolveDraftModel(prisma, null)
  const model = ensureClaudeModel(savedModel)

  const tracker = createClaudeTracker({
    prisma, log,
    actorId,
    module:   moduleKey,
    intent:   framing.auditIntents.structure.replace(/_structure$/, ''),
    tenantId: null,
  })

  // Phase 1 — structural outline.
  let sections: ParsedSection[]
  try {
    sections = await parseOutlineWithClaude({
      pdfBytes, model, apiKey, docType: template.docType, framing, contextLine,
      tracker, templateId,
    })
  } catch (err) {
    log.warn({ err, templateId, moduleKey }, 'template parse: Claude structural call failed')
    return { status: 'failed', moduleKey, reason: 'ai_call_failed' }
  }

  let sectionsSoFar: ParsedSection[] = sections
  await prisma.template.update({
    where: { id: templateId },
    data:  { sections: sectionsSoFar as unknown as object, updatedBy: actorId },
  })
  log.info({ templateId, moduleKey, sectionCount: sections.length, model, actorId }, 'template parse: sections written')

  // Phase 2 — format rules (non-fatal on failure).
  let formatSummary: Report['formatRules']
  if (sections.length > 0) {
    try {
      const loop = await runFormatValidationLoop({
        pdfBytes, sections, model, apiKey, docType: template.docType, framing, contextLine, log,
        tracker, templateId,
      })
      const { sections: mergedSections, merged } = mergeFormatRulesIntoSections(sections, loop.rules)
      sectionsSoFar = mergedSections
      await prisma.template.update({
        where: { id: templateId },
        data:  { sections: mergedSections as unknown as object, updatedBy: actorId },
      })
      const extracted = Object.values(loop.rules).filter(r => r.trim().length > 0).length
      formatSummary = { extracted, merged, iterations: loop.iterations, belowTarget: loop.belowTarget }
      log.info({ templateId, moduleKey, ...formatSummary }, 'template parse: format rules merged')
    } catch (err) {
      log.warn({ err, templateId, moduleKey }, 'template parse: format-rule extraction failed (non-fatal)')
    }
  }

  // Phase 3 — content guidance (non-fatal).
  let guidanceSummary: Report['guidance']
  if (sections.length > 0) {
    try {
      const raw = await extractGuidanceWithClaude({
        pdfBytes, sections, model, apiKey, docType: template.docType, framing, contextLine,
        tracker, templateId,
      })
      const gated = applyGuidanceGate(raw)
      const { sections: mergedSections, merged } = mergeGuidanceIntoSections(sectionsSoFar, gated.byId)
      sectionsSoFar = mergedSections
      await prisma.template.update({
        where: { id: templateId },
        data:  { sections: mergedSections as unknown as object, updatedBy: actorId },
      })
      guidanceSummary = {
        instructionsExtracted:        gated.instructionsExtracted,
        guidanceExtracted:            gated.guidanceExtracted,
        merged,
        rejectedForHallucinationRisk: gated.rejectedForHallucinationRisk,
      }
      log.info({ templateId, moduleKey, ...guidanceSummary }, 'template parse: guidance merged')
    } catch (err) {
      log.warn({ err, templateId, moduleKey }, 'template parse: guidance extraction failed (non-fatal)')
    }
  }

  // Phase 3.5 — deterministic fact scrubber (2026-12-04). Templates should
  // carry no study facts; any date / trial ID / patient count / dose that
  // leaked into Phase 3 output is a hallucination indicator. Regex replaces
  // matches with safe tokens before the verifier runs. Pure — never
  // throws; if nothing matches, it's a no-op.
  let scrubberSummary: Report['scrubber']
  if (sections.length > 0) {
    const scrubbed = scrubTemplateFacts(sectionsSoFar)
    if (scrubbed.report.totalMatches > 0) {
      sectionsSoFar = scrubbed.sections
      await prisma.template.update({
        where: { id: templateId },
        data:  { sections: sectionsSoFar as unknown as object, updatedBy: actorId },
      })
      const byPattern: Record<string, number> = {}
      for (const [k, v] of Object.entries(scrubbed.report.byKey)) {
        if (k.startsWith('pattern:')) byPattern[k.slice('pattern:'.length)] = v
      }
      scrubberSummary = { totalMatches: scrubbed.report.totalMatches, byPattern }
      log.info({ templateId, moduleKey, ...scrubberSummary }, 'template parse: fact scrubber tokenised matches')
    } else {
      log.info({ templateId, moduleKey }, 'template parse: fact scrubber clean (no matches)')
    }
  }

  // Phase 4 — second-pass verifier (hallucination firewall). Mirrors the
  // ExampleDistillation verifier: re-reads the exemplar + each NL field
  // extracted in Phases 2+3, drops anything the verifier marks unsupported.
  // Non-fatal — if the call fails or Claude returns a malformed response,
  // the template keeps the Phases 1-3 output as-is (previous behaviour).
  let verifierSummary: Report['verifier']
  if (sections.length > 0) {
    const claims = flattenSectionsToClaims(sectionsSoFar)
    if (claims.length === 0) {
      log.info({ templateId, moduleKey }, 'template parse: verifier skipped — no NL claims extracted')
    } else {
      try {
        const report = await verifyExtractedFieldsWithClaude({
          pdfBytes, claims, model, apiKey, docType: template.docType, framing,
          tracker, templateId,
        })
        const { sections: droppedSections, dropped } = applyVerifierDrops(sectionsSoFar, report.unsupported)
        sectionsSoFar = droppedSections
        if (dropped > 0) {
          await prisma.template.update({
            where: { id: templateId },
            data:  { sections: droppedSections as unknown as object, updatedBy: actorId },
          })
        }
        verifierSummary = {
          claimsTotal:      report.claimsTotal,
          supportedCount:   report.supportedCount,
          unsupportedCount: report.unsupportedCount,
          supportRatio:     Math.round(report.supportRatio * 100) / 100,
          fieldsDropped:    dropped,
        }
        log.info({ templateId, moduleKey, ...verifierSummary }, 'template parse: verifier pass complete')
      } catch (err) {
        log.warn({ err, templateId, moduleKey }, 'template parse: verifier pass failed (non-fatal)')
      }
    }
  }

  return { status: 'ok', moduleKey, sectionsIn: sections.length, formatRules: formatSummary, guidance: guidanceSummary, scrubber: scrubberSummary, verifier: verifierSummary }
}
