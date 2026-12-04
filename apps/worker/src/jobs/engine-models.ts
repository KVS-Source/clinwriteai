// Model ids of the AI engines (Admin Panel -> AI engine): which engine a model id belongs to, and the model name the
// engine itself knows. Mirrors providerOf / splitModel in apps/api/src/modules/platform/config/ai-providers.ts.

const MODEL_SEP = '::'
const ADDED_ENGINE_ID = /^ai-[a-z0-9][a-z0-9-]{0,39}$/

/** The engine of a model id: an added engine's 'ai-…::' prefix, else its name; null when no engine claims it. */
export function engineOfModel(model: string): string | null {
  const raw = model.trim()
  const at = raw.indexOf(MODEL_SEP)
  if (at > 0) {
    const engine = raw.slice(0, at)
    return ADDED_ENGINE_ID.test(engine) && raw.length > at + MODEL_SEP.length ? engine : null
  }
  const m = raw.toLowerCase()
  if (m.startsWith('claude-')) return 'anthropic'
  if (/^(gpt-|chatgpt-|o\d)/.test(m)) return 'openai'
  if (m.startsWith('gemini-')) return 'gemini'
  return null
}

/** The model name the engine itself knows (without an added engine's prefix). */
export const apiModelName = (model: string): string => (model.includes(MODEL_SEP) ? model.slice(model.indexOf(MODEL_SEP) + MODEL_SEP.length) : model)
