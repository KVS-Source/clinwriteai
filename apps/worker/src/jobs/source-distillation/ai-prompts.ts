// AI prompt builders + response parsers for the source-distillation pipeline.
//
// Three Claude calls across the pipeline. Each has a dedicated builder (what
// Claude sees) and parser (what we accept back). Both are pure — no AI SDK
// imports, no DB, no clock. The worker handlers stitch them together and own
// the IO.
//
//   1. CLASSIFIER — "is this file study evidence or a reference example?"
//      Cheap single call that cross-checks the PM's upload tag against what
//      the content looks like. Writes `classifierDecision` on the upload.
//
//   2. DISTILLATION — "produce a per-section structural/style record,
//      stripped of all facts." Produces the DistilledRecord shape consumed by
//      the drafter at Phase 1.4.
//
//   3. VERIFIER (Layer B) — "for each claim in this distilled JSON, is it
//      supported by the source document?" A second AI call that catches
//      hallucinations the first call slipped in; unsupported claims are
//      dropped before the record is stored.
//
// Keep each prompt short + explicit about the output contract. Claude follows
// JSON contracts reliably when we spell them out.

import type { DistilledRecord } from './validators.js'

// ---------------------------------------------------------------------------
// Shared: strip any ```json ... ``` fence Claude sometimes wraps output in
// ---------------------------------------------------------------------------
export function stripJsonFence(text: string): string {
  const m = /^\s*```(?:json)?\s*\n?([\s\S]*?)\n?\s*```\s*$/i.exec(text.trim())
  return (m ? m[1]! : text).trim()
}

// ===========================================================================
// 1. Classifier
// ===========================================================================

export type ClassifierKind = 'evidence' | 'example' | 'unknown'

export interface ClassifierDecision {
  kind:       ClassifierKind
  confidence: 'low' | 'medium' | 'high'
  reasoning:  string
  /** True when the classifier's `kind` disagrees with the PM's upload tag.
   *  A `true` here routes to the review / warn surface; it does NOT auto-flip
   *  the stored tag (that's a human call). */
  disagreesWithUser: boolean
}

export interface BuildClassifierPromptArgs {
  fileName:          string
  firstPagesText:    string              // text of the first ~5 pages, concatenated
  pageCount:         number | null
  userDeclaredKind:  'evidence' | 'example' | null   // what the PM said at upload
}

/** Short, decisive prompt: Claude outputs a JSON object with the kind +
 *  confidence + a one-sentence reasoning. */
export function buildClassifierPrompt(args: BuildClassifierPromptArgs): string {
  const userLabel = args.userDeclaredKind ?? '(not declared)'
  return `You are classifying an uploaded source document for a clinical-writing platform.

Two possible kinds:
  - "evidence"  — the study's OWN data (CRF, SAP, TLF, batch record, CoA, lab data, investigator brochure for THIS study). Study-specific identifiers like protocol numbers, patient counts, trial IDs, dates.
  - "example"   — a reference / template document (another study's protocol, an ICH guideline, an exemplar CSR, a formatting template). NOT about this study; used as a format reference only.

The uploader marked this as: ${userLabel}

File: ${args.fileName}
Page count: ${args.pageCount ?? '(unknown)'}

First-pages extract (truncated):
<<<
${args.firstPagesText.slice(0, 12000)}
>>>

Respond with ONLY a JSON object, no fence, no prose:
{
  "kind": "evidence" | "example" | "unknown",
  "confidence": "low" | "medium" | "high",
  "reasoning": "one short sentence"
}`
}

/** Strict parse + shape validation of the classifier response. */
export function parseClassifierResponse(
  raw: string,
  userDeclaredKind: 'evidence' | 'example' | null,
): { ok: ClassifierDecision } | { fail: string } {
  const stripped = stripJsonFence(raw)
  let parsed: unknown
  try { parsed = JSON.parse(stripped) } catch (err) {
    return { fail: `json_parse: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { fail: 'shape: expected an object' }
  }
  const obj = parsed as Record<string, unknown>
  const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : ''
  if (kindRaw !== 'evidence' && kindRaw !== 'example' && kindRaw !== 'unknown') {
    return { fail: `shape: kind must be evidence|example|unknown (got ${kindRaw || '<missing>'})` }
  }
  const confRaw = typeof obj.confidence === 'string' ? obj.confidence.trim().toLowerCase() : ''
  if (confRaw !== 'low' && confRaw !== 'medium' && confRaw !== 'high') {
    return { fail: `shape: confidence must be low|medium|high (got ${confRaw || '<missing>'})` }
  }
  const reasoning = typeof obj.reasoning === 'string' ? obj.reasoning.trim().slice(0, 500) : ''
  return {
    ok: {
      kind:             kindRaw as ClassifierKind,
      confidence:       confRaw as 'low' | 'medium' | 'high',
      reasoning,
      disagreesWithUser: userDeclaredKind !== null && kindRaw !== 'unknown' && kindRaw !== userDeclaredKind,
    },
  }
}

// ===========================================================================
// 2. Distillation
// ===========================================================================

export interface BuildDistillationPromptArgs {
  fileName:       string
  // TOC pulled from the source PDF (deterministic — not an AI call). If the
  // PDF has no TOC, pass [] — the distiller still runs, the TOC-anchor check
  // in Layer A will pass through on empty.
  tocEntries:     Array<{ number?: string; title: string }>
  // Some text of the source — a sample so Claude can see the voice/style.
  // Keep bounded; the point is structure not quoting facts.
  sampleText:     string
  // 'evidence' | 'example' (Commit 2c, 2026-12-10). Example distillation is
  // structural + style only (the current default); evidence distillation
  // preserves facts with page refs so the drafter can cite them.
  kind?:          'evidence' | 'example'
}

/** The distillation prompt varies by kind. For examples: structural + style,
 *  strip all facts (belt + braces with Layer A's numeric strip). For evidence:
 *  preserve facts verbatim with page refs — the drafter cites them. */
export function buildDistillationPrompt(args: BuildDistillationPromptArgs): string {
  const kind = args.kind ?? 'example'
  const tocLines = args.tocEntries.slice(0, 200)
    .map(e => `  ${e.number ?? ''} ${e.title}`.trim())
    .join('\n') || '(no TOC extracted from the source)'
  if (kind === 'evidence') {
    // When sampleText is non-empty the caller is on the DOCX/text path — the
    // text IS the source (no PDF attached). When empty, a PDF document block
    // accompanies this prompt (Claude reads the file directly).
    const sourceLabel = args.sampleText.length > 0
      ? `Source text (authoritative — this is the complete text extracted from the source document):`
      : `Source text sample (reference only — the full PDF is attached for the authoritative content):`
    const sourceBody = args.sampleText.length > 0
      ? (args.sampleText.length > 60_000 ? args.sampleText.slice(0, 60_000) + '\n\n[...truncated]' : args.sampleText)
      : `[empty — read the attached PDF]`
    return `You are distilling an EVIDENCE source for a clinical-writing drafter. The drafter will cite the facts in this distillation directly in its output, so accuracy matters more than compression. Every claim you include must be present in the source document.

CRITICAL rules — breaking any of these means the distillation is rejected:
  1. PRESERVE facts verbatim. Numbers, dates, trial IDs, drug names, doses, concentrations, patient counts, enrolment targets — all kept exactly as the source states them.
  2. For each fact, include a page reference where possible (the number from the source page containing the claim).
  3. Produce per-section summaries that tell the drafter what this source says about each topic, not what the writer should do stylistically.
  4. Table structures include column HEADERS and a brief caption; cells are not needed.
  5. Never invent a fact that is not in the source. If a section has no concrete facts, leave keyFacts empty.

Source document: ${args.fileName}

Source TOC (use these section numbers + titles verbatim where present):
${tocLines}

${sourceLabel}
<<<
${sourceBody}
>>>

Produce ONLY a JSON object, no fence, no prose, with this shape:
{
  "wholeDocStyle": ["<= 3 short sentences summarising what this source is and its scope"],
  "sections": [
    {
      "id":          "stable-slug-per-section (lowercase, [a-z0-9_.-])",
      "number":      "the section number from the TOC, verbatim",
      "title":       "the section title from the TOC, verbatim",
      "summary":     "1-3 sentences on what this source says about this section",
      "keyFacts":    [{ "claim": "verbatim fact with units/numbers intact", "page": 12 }],
      "tables":      [{ "headers": ["col1","col2"], "rowPatternHint": "brief caption of what the table conveys" }]
    }
  ]
}`
  }
  // Example (default) — structural + style reference, strip all facts.
  const exampleSourceLabel = args.sampleText.length > 0
    ? `Source text (this is the complete text extracted from the source — do not quote any numeric data from it):`
    : `Source text sample (do not quote any numeric data from this):`
  const exampleSourceBody = args.sampleText.length > 0
    ? (args.sampleText.length > 60_000 ? args.sampleText.slice(0, 60_000) + '\n\n[...truncated]' : args.sampleText)
    : `[empty — read the attached PDF]`
  return `You are distilling an example clinical-writing document into a STRUCTURAL + STYLE reference only. It will NEVER be shown as content in a new document; it is used only to teach a drafter what shape and voice to produce.

CRITICAL rules — breaking any of these means the distillation is rejected:
  1. STRIP all facts. No patient counts. No dates. No trial IDs. No drug names. No investigator names. No numeric values of ANY kind. No country lists. No enrolment numbers. No doses or concentrations.
  2. Keep ONLY structural + stylistic observations. Section titles, hierarchy, typical voice (active/passive), tense, paragraph length pattern, table header patterns, citation style.
  3. Table structures capture column HEADERS only — never cell contents.
  4. For each section, if you cannot describe the style without quoting facts, say "structural guidance only" and skip the style field.

Source document: ${args.fileName}

Source TOC (use these section numbers + titles verbatim where present):
${tocLines}

${exampleSourceLabel}
<<<
${exampleSourceBody}
>>>

Produce ONLY a JSON object, no fence, no prose, with this shape:
{
  "wholeDocStyle": ["<= 3 short sentences capturing doc-wide style, tense, voice"],
  "sections": [
    {
      "id":          "stable-slug-per-section (lowercase, [a-z0-9_.-])",
      "number":      "the section number from the TOC, verbatim",
      "title":       "the section title from the TOC, verbatim",
      "style":       "1-2 sentences on writing style for this section (no facts)",
      "mustMention": ["topics/concepts the section should cover (no numbers)"],
      "avoid":       ["anti-patterns observed"],
      "tables":      [{ "headers": ["col1","col2"], "rowPatternHint": "one row per ..." }]
    }
  ]
}`
}

/** Strict parse of the distillation response. Does NOT do Layer A validation
 *  — that's a separate step on top. Here we only guarantee a well-formed
 *  DistilledRecord-shaped JSON came back. */
export function parseDistillationResponse(raw: string): { ok: unknown } | { fail: string } {
  const stripped = stripJsonFence(raw)
  let parsed: unknown
  try { parsed = JSON.parse(stripped) } catch (err) {
    return { fail: `json_parse: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { fail: 'shape: expected an object with a sections array' }
  }
  return { ok: parsed }
}

// ===========================================================================
// 3. Verifier (Layer B)
// ===========================================================================

export interface VerifierClaim {
  path:      string                     // JSON-like path into the distilled record, e.g. "sections.s1.mustMention[2]"
  text:      string                     // the claim we're asking about
  supported: boolean
  reason?:   string                     // model's one-line justification when supported=false
}

export interface VerifierReport {
  totalClaims:       number
  supportedCount:    number
  unsupportedClaims: VerifierClaim[]    // only the ones to drop
  /** 0-1 score — supported / total. 1.0 means perfect, 0 means total hallucination. */
  supportRatio:      number
}

export interface BuildVerifierPromptArgs {
  distilled:  DistilledRecord
  // The source text the verifier compares claims against. May be the
  // same sampleText used in the distillation call, or a larger slice.
  sourceText: string
}

export function buildVerifierPrompt(args: BuildVerifierPromptArgs): string {
  // Flatten the distilled record into enumerated claims so Claude's response
  // is a 1:1 list. Keeps the JSON parse boring + the drops precise.
  const claims = flattenDistilledToClaims(args.distilled)
  const numbered = claims.map((c, i) => `  ${i + 1}. [${c.path}] ${c.text}`).join('\n')
  // DOCX/text path (Commit 2d 2026-12-10): sourceText is the extracted text.
  // PDF path: sourceText is empty + a document block accompanies the prompt.
  const sourceSection = args.sourceText.length > 0
    ? `SOURCE TEXT:\n<<<\n${args.sourceText.length > 60_000 ? args.sourceText.slice(0, 60_000) + '\n\n[...truncated]' : args.sourceText}\n>>>`
    : `SOURCE: see the attached PDF document.`
  return `You are a verifier. For each CLAIM below, decide whether it is supported by the SOURCE below. "Supported" means a careful reader would accept the claim as describing the source; you do NOT need literal quotes. "Not supported" means the claim is not visible in the source OR contradicts it.

${sourceSection}

CLAIMS:
${numbered}

Respond with ONLY a JSON array (no fence, no prose), one object per claim in the SAME order:
[
  { "n": 1, "supported": true },
  { "n": 2, "supported": false, "reason": "one short sentence why not" }
]`
}

/** Pure helper — turn the DistilledRecord into the enumerated claims list
 *  the verifier prompt uses. Exposed so tests can assert on the flattening
 *  without running an AI call. */
export function flattenDistilledToClaims(d: DistilledRecord): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  for (const [i, s] of (d.wholeDocStyle ?? []).entries()) {
    out.push({ path: `wholeDocStyle[${i}]`, text: s })
  }
  for (const sec of d.sections) {
    if (sec.style) out.push({ path: `sections.${sec.id}.style`, text: sec.style })
    for (const [i, s] of (sec.mustMention ?? []).entries()) {
      out.push({ path: `sections.${sec.id}.mustMention[${i}]`, text: s })
    }
    for (const [i, s] of (sec.avoid ?? []).entries()) {
      out.push({ path: `sections.${sec.id}.avoid[${i}]`, text: s })
    }
  }
  return out
}

export function parseVerifierResponse(
  raw: string,
  claims: Array<{ path: string; text: string }>,
): { ok: VerifierReport } | { fail: string } {
  const stripped = stripJsonFence(raw)
  let parsed: unknown
  try { parsed = JSON.parse(stripped) } catch (err) {
    return { fail: `json_parse: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (!Array.isArray(parsed)) return { fail: 'shape: expected an array' }

  const unsupported: VerifierClaim[] = []
  let supportedCount = 0
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    const n = typeof e.n === 'number' ? e.n : -1
    if (n < 1 || n > claims.length) continue
    const claim = claims[n - 1]!
    const supported = e.supported === true
    if (supported) {
      supportedCount += 1
    } else {
      unsupported.push({
        path:      claim.path,
        text:      claim.text,
        supported: false,
        reason:    typeof e.reason === 'string' ? e.reason.trim().slice(0, 300) : undefined,
      })
    }
  }
  const totalClaims = claims.length
  return {
    ok: {
      totalClaims,
      supportedCount,
      unsupportedClaims: unsupported,
      supportRatio:      totalClaims === 0 ? 1 : supportedCount / totalClaims,
    },
  }
}

/** Mutator-free: returns a new DistilledRecord with the claims listed in
 *  `unsupportedClaims` stripped out. Paths use the `flattenDistilledToClaims`
 *  format. */
export function applyVerifierDrops(d: DistilledRecord, report: VerifierReport): DistilledRecord {
  if (report.unsupportedClaims.length === 0) return d
  const dropped = new Set(report.unsupportedClaims.map(c => c.path))
  return {
    wholeDocStyle: d.wholeDocStyle?.filter((_, i) => !dropped.has(`wholeDocStyle[${i}]`)),
    sections: d.sections.map(sec => {
      const out = { ...sec }
      if (dropped.has(`sections.${sec.id}.style`)) delete out.style
      if (out.mustMention) out.mustMention = out.mustMention.filter((_, i) => !dropped.has(`sections.${sec.id}.mustMention[${i}]`))
      if (out.mustMention?.length === 0) delete out.mustMention
      if (out.avoid)       out.avoid       = out.avoid.filter((_, i) => !dropped.has(`sections.${sec.id}.avoid[${i}]`))
      if (out.avoid?.length === 0) delete out.avoid
      return out
    }),
  }
}
