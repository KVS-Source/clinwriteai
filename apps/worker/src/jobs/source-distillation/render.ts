// Rendering + source-swap helpers for Phase 1.4 — the drafter integration.
//
// When FEATURE_SOURCE_DISTILLATION is on, every attached example source that
// has an approved ExampleDistillation for its contentHash gets its PDF bytes
// swapped out of the drafter's per-section context for a compact, text-only
// "STYLE REFERENCE" block carrying the distilled JSON. Evidence sources are
// left untouched (full fidelity).
//
// Two helpers, both pure:
//   renderDistilledAsText — turn a DistilledRecord into the bounded text
//                           block the drafter feeds to Claude.
//   swapExamplesForDistillations — given the drafter's source list + the
//                                   hash → distilled map, return the new
//                                   source list + a provenance record.
//
// No AI. No DB. The caller (ai-initial-draft.ts) fetches the distilled rows
// and passes them in.

import type { DistilledRecord } from './validators.js'

// ---------------------------------------------------------------------------
// renderDistilledAsText
// ---------------------------------------------------------------------------

export interface RenderOptions {
  /** Original source file name, shown in the header so a human looking at the
   *  prompt can tell which file this style came from. */
  fileName: string
  /** Soft cap on the output size. The drafter wants compact style reference,
   *  not a book. Serialisation truncates once we cross this. Default 8 KB. */
  maxChars?: number
  /** 'evidence' | 'example' (Commit 3b, 2026-12-10). Evidence rendering emits
   *  "EVIDENCE DIGEST" with per-section summaries + keyFacts (fact-preserving).
   *  Example rendering emits "STYLE REFERENCE ONLY" (fact-stripped). Defaults
   *  to 'example' for backward compat. */
  kind?: 'evidence' | 'example'
}

const DEFAULT_MAX = 8 * 1024

/** Turn a DistilledRecord into a Claude-ready text block. The banner + body
 *  shape vary by kind: example reads as a style-only reference, evidence
 *  reads as a per-section fact digest. */
export function renderDistilledAsText(d: DistilledRecord, opts: RenderOptions): string {
  const max = opts.maxChars ?? DEFAULT_MAX
  const kind = opts.kind ?? 'example'
  const lines: string[] = []
  if (kind === 'evidence') {
    lines.push(`EVIDENCE DIGEST — ${opts.fileName}`)
    lines.push(`This block is a distilled per-section summary of an EVIDENCE source for THIS study. Facts are preserved verbatim with page refs where available.`)
    lines.push(`Treat its contents as authoritative study facts. When you cite a claim here, cite the file name + page number shown. Do not restate numbers inexactly.`)
    lines.push('')
    if (d.wholeDocStyle && d.wholeDocStyle.length > 0) {
      lines.push('WHOLE-DOCUMENT SUMMARY:')
      for (const s of d.wholeDocStyle) lines.push(`  - ${s}`)
      lines.push('')
    }
    lines.push(`SECTIONS (${d.sections.length}):`)
    for (const sec of d.sections) {
      lines.push(`[${sec.number}] ${sec.title}`)
      if (sec.summary) lines.push(`  summary: ${sec.summary}`)
      if (sec.keyFacts && sec.keyFacts.length > 0) {
        lines.push(`  key facts:`)
        for (const f of sec.keyFacts) {
          lines.push(`    - ${f.claim}${f.page ? ` [p. ${f.page}]` : ''}`)
        }
      }
      if (sec.tables && sec.tables.length > 0) {
        for (const t of sec.tables) {
          const hint = t.rowPatternHint ? ` — ${t.rowPatternHint}` : ''
          lines.push(`  table: ${t.headers.join(' | ')}${hint}`)
        }
      }
    }
  } else {
    lines.push(`STYLE REFERENCE ONLY — ${opts.fileName}`)
    lines.push(`This block is a distilled structural + style summary of an EXAMPLE document. It carries NO facts.`)
    lines.push(`You MUST NOT quote or paraphrase any numeric value, patient count, date, trial ID, drug name, dose, or investigator from this block as if it were about THIS study. Use it only to mirror the shape, voice, and section patterns.`)
    lines.push('')
    if (d.wholeDocStyle && d.wholeDocStyle.length > 0) {
      lines.push('WHOLE-DOCUMENT STYLE:')
      for (const s of d.wholeDocStyle) lines.push(`  - ${s}`)
      lines.push('')
    }
    lines.push(`SECTIONS (${d.sections.length}):`)
    for (const sec of d.sections) {
      lines.push(`[${sec.number}] ${sec.title}`)
      if (sec.style) lines.push(`  style: ${sec.style}`)
      if (sec.mustMention && sec.mustMention.length > 0) {
        lines.push(`  must mention: ${sec.mustMention.join('; ')}`)
      }
      if (sec.avoid && sec.avoid.length > 0) {
        lines.push(`  avoid: ${sec.avoid.join('; ')}`)
      }
      if (sec.tables && sec.tables.length > 0) {
        for (const t of sec.tables) {
          const hint = t.rowPatternHint ? ` — ${t.rowPatternHint}` : ''
          lines.push(`  table: ${t.headers.join(' | ')}${hint}`)
        }
      }
    }
  }
  const out = lines.join('\n')
  if (out.length <= max) return out
  // Over the cap — truncate with a visible marker so the drafter knows some sections were dropped.
  return out.slice(0, max - 80) + '\n\n[DISTILLATION truncated — ' + (out.length - max + 80) + ' more chars dropped]'
}

// ---------------------------------------------------------------------------
// swapExamplesForDistillations
// ---------------------------------------------------------------------------

/** Minimal shape needed for the swap decision — the real caller's source type
 *  usually carries more fields, but the helper only reads these four. Keeping
 *  the surface narrow avoids type gymnastics at the call site. */
export interface SwapInputSource {
  id:          string
  title:       string
  role:        'evidence' | 'example'
  contentHash: string | null
}

export interface SwapPatch {
  /** `id` of the source whose `text` field the caller should set. */
  sourceId: string
  /** The distilled "STYLE REFERENCE" block to assign to `source.text`. The
   *  caller leaves `bytes` as-is — buildSourceBlocks prefers `text` when
   *  both are present (source-blocks.ts line 97). */
  text:     string
}

export interface SwapInput {
  sources:         SwapInputSource[]
  /** Pre-fetched map, keyed by contentHash, of the distilled record for every
   *  example source hash that the caller found an APPROVED row for. Hashes
   *  not in the map → the source stays a PDF. */
  distilledByHash: Map<string, DistilledRecord>
}

export interface SwapResult {
  /** Mutations to apply to the caller's own source list. Caller iterates and
   *  sets `source.text = patch.text` for each matching `sourceId`. */
  patches:    SwapPatch[]
  /** Breadcrumbs for the draft audit entry and the per-draft log — which
   *  distillations contributed, and how many example sources still carried
   *  raw PDFs (either because no hash, or no approved distillation). */
  provenance: {
    swappedSourceIds:           string[]    // sources (any role) whose PDF was replaced
    distillationFiles:          string[]    // original file names of those distillations
    unchangedExampleSourceIds:  string[]    // example sources left as PDFs (no approved distillation)
    evidenceSourceIds:          string[]    // all evidence sources (swapped or not)
    unchangedEvidenceSourceIds?: string[]   // evidence sources left as PDFs (no approved evidence distillation)
  }
}

/** Per-source: if an approved distillation of the matching kind is present,
 *  emit a patch setting `text` to the rendered distillation block; else
 *  unchanged (caller sends the PDF as usual). Pure, no IO.
 *
 *  Commit 3b (2026-12-10): extended to swap evidence sources too. The
 *  evidence distillation shape preserves facts + page refs so the drafter
 *  gets a per-section fact briefing instead of 100+ pages of PDF text.
 *  Function name kept for backward compat; new behaviour is a strict
 *  superset (examples still work the same way). */
export function swapExamplesForDistillations(input: SwapInput): SwapResult {
  const patches: SwapPatch[]               = []
  const swappedSourceIds: string[]         = []
  const distillationFiles: string[]        = []
  const unchangedExampleSourceIds: string[] = []
  const evidenceSourceIds: string[]        = []
  const unchangedEvidenceSourceIds: string[] = []
  for (const src of input.sources) {
    const distilled = src.contentHash ? input.distilledByHash.get(src.contentHash) : undefined
    if (!distilled) {
      if (src.role === 'evidence') {
        unchangedEvidenceSourceIds.push(src.id)
        evidenceSourceIds.push(src.id)
      } else {
        unchangedExampleSourceIds.push(src.id)
      }
      continue
    }
    swappedSourceIds.push(src.id)
    distillationFiles.push(src.title)
    patches.push({ sourceId: src.id, text: renderDistilledAsText(distilled, { fileName: src.title, kind: src.role }) })
    if (src.role === 'evidence') evidenceSourceIds.push(src.id)
  }
  return {
    patches,
    provenance: {
      swappedSourceIds,
      distillationFiles,
      unchangedExampleSourceIds,
      evidenceSourceIds,
      unchangedEvidenceSourceIds,
    },
  }
}
