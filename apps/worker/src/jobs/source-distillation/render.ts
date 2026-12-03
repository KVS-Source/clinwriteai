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
}

const DEFAULT_MAX = 8 * 1024

/** Turn a DistilledRecord into a Claude-ready text block. Opens with an
 *  explicit "STYLE REFERENCE ONLY" banner so the drafter model is told not
 *  to paraphrase anything out of it as fact. */
export function renderDistilledAsText(d: DistilledRecord, opts: RenderOptions): string {
  const max = opts.maxChars ?? DEFAULT_MAX
  const lines: string[] = []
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
  const out = lines.join('\n')
  if (out.length <= max) return out
  // Over the cap — truncate with a visible marker so the drafter knows some sections were dropped.
  return out.slice(0, max - 80) + '\n\n[STYLE REFERENCE truncated — ' + (out.length - max + 80) + ' more chars dropped]'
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
    swappedSourceIds:          string[]    // example sources whose PDF was replaced
    distillationFiles:         string[]    // original file names of those distillations
    unchangedExampleSourceIds: string[]    // example sources left as PDFs (no approved distillation)
    evidenceSourceIds:         string[]    // evidence sources (full-fidelity, unchanged)
  }
}

/** Per-source: evidence → unchanged; example with approved distillation →
 *  emit a patch setting `text` to the rendered style reference; example
 *  without approved distillation → unchanged (no patch). Pure, no IO. */
export function swapExamplesForDistillations(input: SwapInput): SwapResult {
  const patches: SwapPatch[]               = []
  const swappedSourceIds: string[]         = []
  const distillationFiles: string[]        = []
  const unchangedExampleSourceIds: string[] = []
  const evidenceSourceIds: string[]        = []
  for (const src of input.sources) {
    if (src.role === 'evidence') {
      evidenceSourceIds.push(src.id)
      continue
    }
    // role === 'example' from here on
    const distilled = src.contentHash ? input.distilledByHash.get(src.contentHash) : undefined
    if (!distilled) {
      unchangedExampleSourceIds.push(src.id)
      continue
    }
    swappedSourceIds.push(src.id)
    distillationFiles.push(src.title)
    patches.push({ sourceId: src.id, text: renderDistilledAsText(distilled, { fileName: src.title }) })
  }
  return {
    patches,
    provenance: {
      swappedSourceIds,
      distillationFiles,
      unchangedExampleSourceIds,
      evidenceSourceIds,
    },
  }
}
