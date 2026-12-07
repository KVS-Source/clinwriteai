// Template + source distillers call the Anthropic SDK directly because
// they need Claude's native PDF document-type support. If the tenant /
// platform AI-engine default is set to an OpenAI or Gemini model,
// sending that model id to Anthropic produces a 404 ("model not
// found") and the distillation silently fails.
//
// This helper guards against that: given the saved default model id,
// return a Claude model if it's already Claude, otherwise return the
// fixed Claude Sonnet default that distillers can use with confidence.
// Pure. One caller per distiller.

import { engineOfModel } from './engine-models.js'

const CLAUDE_FALLBACK = 'claude-sonnet-4-6'

/** Returns the model id to hand to the Anthropic SDK. Falls back to a
 *  known Claude model when the saved default isn't Anthropic. */
export function ensureClaudeModel(savedModel: string | null | undefined): string {
  const s = (savedModel ?? '').trim()
  if (!s) return CLAUDE_FALLBACK
  return engineOfModel(s) === 'anthropic' ? s : CLAUDE_FALLBACK
}
