// Mirrored from apps/worker/src/jobs/provider-account-problem.ts; keep the two the same. The status screen uses it to
// say plainly why a draft stopped, also for drafts whose steps still hold the provider's raw error.
/**
 * A problem with the AI provider account, not with one section: out of credit, a rejected API key, or no
 * permission. Every later call fails the same way, so the draft stops at the first one and says what to do,
 * instead of failing each section with the provider's raw JSON ("400 {\"type\":\"error\",...credit balance...}").
 * Null for anything else (a timeout, an overloaded provider, a bad answer for one section).
 */
export function providerAccountProblem(err: unknown): string | null {
  const status = typeof err === 'object' && err !== null ? (err as { status?: unknown }).status : undefined
  const text = err instanceof Error ? err.message : String(err ?? '')
  if (/credit balance is too low/i.test(text)) {
    return 'The AI provider account has run out of credit, so the AI calls were refused. An administrator needs to add credit to the Anthropic account (console.anthropic.com → Plans & Billing), then press Resume drafting.'
  }
  // GPT, Gemini and the added engines (Admin Panel -> AI engine) word it their own way.
  if (status === 402 || /insufficient_quota|exceeded your current quota|insufficient balance|billing.*(not active|required)/i.test(text)) {
    return 'The AI provider account has run out of credit or quota, so the AI calls were refused. An administrator needs to add credit to the account of the engine in Settings › AI engine, then press Resume drafting.'
  }
  if (status === 401 || /authentication_error|invalid x-api-key|invalid api key|incorrect api key|api key not valid/i.test(text)) {
    return 'The AI provider rejected the API key. An administrator needs to check the key in Settings › AI engine, then press Resume drafting.'
  }
  if (status === 403 || /permission_error/i.test(text)) {
    return 'The AI provider account is not allowed to make these calls. An administrator needs to check the Anthropic account and its API key, then press Resume drafting.'
  }
  return null
}
