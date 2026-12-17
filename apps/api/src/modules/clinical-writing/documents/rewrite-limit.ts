// How much the AI may write in one section answer (the output-token limit).
//
// The limit follows the text being rewritten: its length in characters (HTML tags included, the AI writes those too)
// turned into tokens, plus room to grow. It is a ceiling, not a target: only what the AI writes is paid for, so a
// generous limit costs nothing and a tight one cuts the end off. Limits for the first draft live in the worker
// (token-limits.ts).
//
// Operators can tune the numbers (whole numbers; anything else keeps the default):
//   AI_REWRITE_MIN_TOKENS_SELECTION  smallest limit for a highlighted passage   2000
//   AI_REWRITE_MIN_TOKENS_SECTION    smallest limit for a whole section         4096
//   AI_REWRITE_MIN_TOKENS_EMPTY      an empty section: nothing to measure       8000
//   AI_REWRITE_MAX_TOKENS            largest limit                              16000
//   AI_REWRITE_GROWTH_PERCENT        room for the text to grow                  50
//   AI_REWRITE_EXTRA_TOKENS          fixed room on top, e.g. for a small table  1000

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name] || NaN)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

/** Real section rewrites ran at 3.6-4.2 characters a token; a little lower is the safe side. */
const CHARS_PER_TOKEN = 3.5

export const rewriteLimits = () => ({
  minSelection: envInt('AI_REWRITE_MIN_TOKENS_SELECTION', 2_000),
  minSection:   envInt('AI_REWRITE_MIN_TOKENS_SECTION', 4_096),
  minEmpty:     envInt('AI_REWRITE_MIN_TOKENS_EMPTY', 8_000),
  max:          envInt('AI_REWRITE_MAX_TOKENS', 16_000),
  growth:       envInt('AI_REWRITE_GROWTH_PERCENT', 50) / 100,
  extra:        envInt('AI_REWRITE_EXTRA_TOKENS', 1_000),
})

export const tokensFor = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN)

/** The limit for rewriting this text: the highlighted passage, or the whole section. */
export function outputLimit(text: string, kind: 'selection' | 'section'): number {
  const l = rewriteLimits()
  const chars = text.trim().length
  const min = chars === 0 ? l.minEmpty : kind === 'selection' ? l.minSelection : l.minSection
  return Math.min(l.max, Math.max(min, Math.ceil(tokensFor(chars) * (1 + l.growth)) + l.extra))
}

/** Too long to come back in one answer, even with little room to grow. */
export const tooLongToRewrite = (text: string) => tokensFor(text.trim().length) * 1.2 > rewriteLimits().max

/** The limit for a second try after a cut-off answer, or null when there is no more room. */
export function higherLimit(limit: number): number | null {
  const { max } = rewriteLimits()
  return limit < max ? Math.min(max, limit * 2) : null
}

/** The web server stops waiting for an answer after 300 s (infra/standalone/nginx/platform.conf). */
const REQUEST_BUDGET_MS = 270_000

/** Whether a second try with a higher limit can finish before the browser's request is given up. */
export const timeForRetry = (elapsedMs: number, limit: number, higher: number) =>
  elapsedMs + elapsedMs * (higher / limit) < REQUEST_BUDGET_MS
