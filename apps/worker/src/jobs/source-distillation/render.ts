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

import { SOURCE_SUMMARY } from '../../token-limits.js'
import type { DistilledRecord } from './validators.js'

// ---------------------------------------------------------------------------
// renderDistilledAsText
// ---------------------------------------------------------------------------

export interface RenderOptions {
  /** Original source file name, shown in the header so a human looking at the
   *  prompt can tell which file this style came from. */
  fileName: string
  /** Soft cap applied PER SHARD (per distilled section), not globally. A
   *  single oversize shard is truncated with a visible marker; neighbouring
   *  shards are unaffected. Default 4 KB per shard. This replaced the former
   *  global cap (2026-12-10) after a GSK run showed late shards — blinding,
   *  safety, AE/SAE, pregnancy — being silently amputated from the tail of
   *  27 KB distilled JSONs when the global cap was 8 KB. */
  maxChars?: number
  /** 'evidence' | 'example' (Commit 3b, 2026-12-10). Evidence rendering emits
   *  "EVIDENCE DIGEST" with per-section summaries + keyFacts (fact-preserving).
   *  Example rendering emits "STYLE REFERENCE ONLY" (fact-stripped). Defaults
   *  to 'example' for backward compat. */
  kind?: 'evidence' | 'example'
}

const PER_SHARD_MAX = SOURCE_SUMMARY.sectionChars
/** Overall safety belt. The validator (validators.ts) already caps section
 *  count + per-field sizes, so this should never fire for well-formed inputs.
 *  Kept as a defence-in-depth guard against a future schema change that lets
 *  a single distillation balloon past ~200 sections worth of 4 KB each. */
const HARD_CEILING = SOURCE_SUMMARY.totalChars

/** Truncate a single string at `max` chars, appending the standard dropped-chars
 *  marker. Used both at per-shard and at HARD_CEILING scope so the marker
 *  format stays consistent. */
function truncateWithMarker(s: string, max: number): string {
  if (s.length <= max) return s
  return s.slice(0, max - 80) + '\n\n[DISTILLATION truncated — ' + (s.length - max + 80) + ' more chars dropped]'
}

/** Turn a DistilledRecord into a Claude-ready text block. The banner + body
 *  shape vary by kind: example reads as a style-only reference, evidence
 *  reads as a per-section fact digest.
 *
 *  Rendering is SHARD-AWARE (2026-12-10): each `sections[i]` is rendered into
 *  its own block, independently capped at `opts.maxChars` (default 4 KB per
 *  shard). A runaway shard is truncated in place; adjacent shards are never
 *  dropped. This is a strict upgrade on the former global-cap semantics,
 *  which silently amputated the tail of large distilled JSONs. */
export function renderDistilledAsText(d: DistilledRecord, opts: RenderOptions): string {
  const perShardMax = opts.maxChars ?? PER_SHARD_MAX
  const kind = opts.kind ?? 'example'

  const headerLines: string[] = []
  if (kind === 'evidence') {
    headerLines.push(`EVIDENCE DIGEST — ${opts.fileName}`)
    headerLines.push(`This block is a distilled per-section summary of an EVIDENCE source for THIS study. Facts are preserved verbatim with page refs where available.`)
    headerLines.push(`Treat its contents as authoritative study facts. When you cite a claim here, cite the file name + page number shown. Do not restate numbers inexactly.`)
  } else {
    headerLines.push(`STYLE REFERENCE ONLY — ${opts.fileName}`)
    headerLines.push(`This block is a distilled structural + style summary of an EXAMPLE document. It carries NO facts.`)
    headerLines.push(`You MUST NOT quote or paraphrase any numeric value, patient count, date, trial ID, drug name, dose, or investigator from this block as if it were about THIS study. Use it only to mirror the shape, voice, and section patterns.`)
  }
  headerLines.push('')
  if (d.wholeDocStyle && d.wholeDocStyle.length > 0) {
    headerLines.push(kind === 'evidence' ? 'WHOLE-DOCUMENT SUMMARY:' : 'WHOLE-DOCUMENT STYLE:')
    for (const s of d.wholeDocStyle) headerLines.push(`  - ${s}`)
    headerLines.push('')
  }
  headerLines.push(`SECTIONS (${d.sections.length}):`)

  // Render each shard independently with its own per-shard cap.
  const shardBlocks: string[] = []
  for (const sec of d.sections) {
    const lines: string[] = []
    // Front-matter sections (title page, TOC, abbreviations) have no section
    // number — render them as just the title with a bullet so the drafter sees
    // them in the outline without an awkward leading `[]`.
    lines.push(sec.number ? `[${sec.number}] ${sec.title}` : `• ${sec.title}`)
    if (kind === 'evidence') {
      if (sec.summary) lines.push(`  summary: ${sec.summary}`)
      if (sec.keyFacts && sec.keyFacts.length > 0) {
        lines.push(`  key facts:`)
        for (const f of sec.keyFacts) {
          lines.push(`    - ${f.claim}${f.page ? ` [p. ${f.page}]` : ''}`)
        }
      }
    } else {
      if (sec.style) lines.push(`  style: ${sec.style}`)
      if (sec.mustMention && sec.mustMention.length > 0) {
        lines.push(`  must mention: ${sec.mustMention.join('; ')}`)
      }
      if (sec.avoid && sec.avoid.length > 0) {
        lines.push(`  avoid: ${sec.avoid.join('; ')}`)
      }
    }
    if (sec.tables && sec.tables.length > 0) {
      for (const t of sec.tables) {
        const hint = t.rowPatternHint ? ` — ${t.rowPatternHint}` : ''
        lines.push(`  table: ${t.headers.join(' | ')}${hint}`)
      }
    }
    shardBlocks.push(truncateWithMarker(lines.join('\n'), perShardMax))
  }

  const out = [headerLines.join('\n'), ...shardBlocks].join('\n')
  // Defence-in-depth only — not expected to fire given validator-side caps.
  return truncateWithMarker(out, HARD_CEILING)
}

// ---------------------------------------------------------------------------
// swapExamplesForDistillations
// ---------------------------------------------------------------------------

/** Minimal shape needed for the swap decision — the real caller's source type
 *  usually carries more fields, but the helper only reads these five. Keeping
 *  the surface narrow avoids type gymnastics at the call site. */
export interface SwapInputSource {
  id:          string
  title:       string
  role:        'evidence' | 'example'
  contentHash: string | null
  /** 2026-12-10 — length of the raw parsed source text currently assigned
   *  to this source's `text` field (migration 134 path). When known, the
   *  swap only replaces it with the distilled block if distillation
   *  meaningfully compresses: `distilled < 0.7 × parsed AND savings > 15 KB`.
   *  Undefined on the legacy PDF path where no parsed text exists — those
   *  always swap when a distillation is present (anything beats a scanned
   *  PDF through the drafter). Prevents the pathology observed on short
   *  DOCX sources where schema overhead inflates the "distilled" output
   *  above the parsed source (GSK: 5 of 7 files, +26% overall). */
  currentTextLength?: number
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
    swappedSourceIds:           string[]    // sources (any role) whose text was replaced
    distillationFiles:          string[]    // original file names of those distillations
    unchangedExampleSourceIds:  string[]    // example sources left as PDFs (no approved distillation)
    evidenceSourceIds:          string[]    // all evidence sources (swapped or not)
    unchangedEvidenceSourceIds?: string[]   // evidence sources left as PDFs (no approved evidence distillation)
    /** 2026-12-10 — sources that HAVE an approved distillation but we
     *  chose NOT to swap because the parsed text was smaller / of
     *  similar size (the threshold rule). The parsed text wins. */
    skippedForSizeSourceIds?:    string[]
  }
}

/** Threshold rule (2026-12-10) for the swap decision when parsed-text length
 *  is known. A distillation only earns the swap if BOTH conditions hold:
 *    ratio < 0.7       — the distillation is at least 30% smaller than parsed
 *    savings > 15 KB   — the absolute win is worth the schema overhead +
 *                        cache-miss cost on the first draft
 *  These are the defaults; token-limits.ts reads them from the environment. Exposed for testability. */
export function shouldSwapForDistillation(
  distilledTextLength: number,
  currentTextLength: number,
): boolean {
  const savings = currentTextLength - distilledTextLength
  const ratio   = currentTextLength === 0 ? 1 : distilledTextLength / currentTextLength
  return ratio < SOURCE_SUMMARY.maxPercent / 100 && savings > SOURCE_SUMMARY.minSavedChars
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
  const patches: SwapPatch[]                   = []
  const swappedSourceIds: string[]             = []
  const distillationFiles: string[]            = []
  const unchangedExampleSourceIds: string[]    = []
  const evidenceSourceIds: string[]            = []
  const unchangedEvidenceSourceIds: string[]   = []
  const skippedForSizeSourceIds: string[]      = []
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
    const rendered = renderDistilledAsText(distilled, { fileName: src.title, kind: src.role })
    // Threshold rule (2026-12-10): when parsed-text length is known, only
    // swap if the distillation is meaningfully smaller. See
    // shouldSwapForDistillation for the exact rule. When
    // currentTextLength is undefined (legacy PDF path), we always swap.
    if (src.currentTextLength !== undefined && !shouldSwapForDistillation(rendered.length, src.currentTextLength)) {
      skippedForSizeSourceIds.push(src.id)
      if (src.role === 'evidence') evidenceSourceIds.push(src.id)
      continue
    }
    swappedSourceIds.push(src.id)
    distillationFiles.push(src.title)
    patches.push({ sourceId: src.id, text: rendered })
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
      skippedForSizeSourceIds,
    },
  }
}

/** The draft log's line about the swap: which files the AI gets as a summary, which in full, and what was cut. */
export function describeSwap({ patches, provenance }: SwapResult): string {
  const evidence = new Set(provenance.evidenceSourceIds)
  const summarised = provenance.swappedSourceIds.filter(id => evidence.has(id)).length
  const styleOnly = provenance.swappedSourceIds.length - summarised
  const full = (provenance.unchangedEvidenceSourceIds?.length ?? 0) +provenance.unchangedExampleSourceIds.length
  const skippedForSize = provenance.skippedForSizeSourceIds?.length ?? 0
  const cut = patches.filter(p => p.text.includes('[DISTILLATION truncated')).length
  const files = (n: number, kind: string) => `${n} ${kind} source${n === 1 ? '' : 's'}`
  return [
    summarised ? `${files(summarised, 'evidence')} sent to the AI as an approved summary (facts kept), not the full file.` : '',
    styleOnly ? `${files(styleOnly, 'example')} sent as a style-only summary (facts removed).` : '',
    full ? `${full} source${full === 1 ? '' : 's'} sent in full (no approved summary).` : '',
    skippedForSize ? `${skippedForSize} source${skippedForSize === 1 ? ' had its' : 's had their'} summary skipped — the original text was similar in size or smaller, and the AI reads it in full for better coverage.` : '',
    cut ? `${cut} summar${cut === 1 ? 'y was' : 'ies were'} too long and partly cut.` : '',
  ].filter(Boolean).join(' ')
}
