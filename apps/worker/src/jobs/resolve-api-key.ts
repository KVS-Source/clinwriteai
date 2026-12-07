// Unified API-key resolver — DB only. Replaces the per-engine env-var
// reads that used to live across the worker (and the API).
//
// Resolution order:
//   1. Tenant-specific key for the engine (ExternalApiCredential where
//      tenantId = <tenant>, apiId = <engine>).
//   2. Platform key for the engine (tenantId = null).
//   3. Empty string -> caller surfaces "ai_not_configured".
//
// No env-var fallback. Env vars (ANTHROPIC_API_KEY, OPENAI_API_KEY,
// GOOGLE_API_KEY, GEMINI_API_KEY) are deliberately ignored. Keys live
// only in the AI-engine-settings DB row, set via Admin -> AI engine.
// This removes the "key in two places" bug where the ingest screen
// could see the key (DB) but the worker couldn't (env).

export type AiEngine = 'anthropic' | 'openai' | 'gemini'

interface PrismaLike {
  externalApiCredential: {
    findFirst(args: {
      where:  { apiId: string; tenantId: string | null }
      select: { apiKey: true }
    }): Promise<{ apiKey: string | null } | null>
  }
}

const ENGINE_TO_API_ID: Record<AiEngine, string> = {
  anthropic: 'anthropic',
  openai:    'openai',
  gemini:    'gemini',
}

/** Resolve an API key for the given engine. DB-only; never falls back
 *  to env vars. Returns '' when nothing is configured. */
export async function resolveApiKey(
  prisma: PrismaLike,
  tenantId: string | null | undefined,
  engine:  AiEngine,
): Promise<string> {
  const apiId = ENGINE_TO_API_ID[engine]
  try {
    if (tenantId) {
      const own = await prisma.externalApiCredential.findFirst({
        where:  { apiId, tenantId },
        select: { apiKey: true },
      })
      const key = own?.apiKey?.trim()
      if (key) return key
    }
    const platform = await prisma.externalApiCredential.findFirst({
      where:  { apiId, tenantId: null },
      select: { apiKey: true },
    })
    return platform?.apiKey?.trim() ?? ''
  } catch {
    // Prisma errors (migration not run, table missing) surface as
    // "not configured" — never crash the worker over a missing key.
    return ''
  }
}

/** Convenience shim — old callers used this name for Anthropic. */
export async function resolveAnthropicKey(
  prisma: PrismaLike,
  tenantId?: string | null,
): Promise<string> {
  return resolveApiKey(prisma, tenantId, 'anthropic')
}
