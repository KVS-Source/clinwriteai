// Resolve the Anthropic API key for an AI call.
//
// DB-only — the ExternalApiCredential row with apiId='anthropic', pasted through Admin Panel -> AI engine. A
// company's own key (tenantId = the company) is used first; without one, the platform key (tenantId null). With
// no company given, only the platform key. ANTHROPIC_API_KEY env var is not read on Module A (Clinical Writing)
// paths. Other engines (OpenAI, Gemini) go through resolveProviderKey in config/ai-providers.ts, same rule.
//
// Returns an empty string when nothing is configured so callers can treat "not set" uniformly. Never throws — the
// drafting job uses the result to flip the document to aiDraftState='not_configured' and show the "not configured"
// toast + Settings link instead of crashing the worker.
//
// Mirrored in apps/worker/src/jobs/resolve-anthropic-key.ts; both files must agree on the lookup or the admin's
// pasted key will work in one place but not the other.

interface PrismaLike {
  externalApiCredential: {
    findFirst(args: { where: { apiId: string; tenantId: string | null }; select: { apiKey: true } }): Promise<{ apiKey: string | null } | null>
  }
}

export async function resolveAnthropicKey(prisma: PrismaLike, tenantId?: string | null): Promise<string> {
  try {
    if (tenantId) {
      const own = await prisma.externalApiCredential.findFirst({ where: { apiId: 'anthropic', tenantId }, select: { apiKey: true } })
      const key = own?.apiKey?.trim()
      if (key) return key
    }
    const platform = await prisma.externalApiCredential.findFirst({ where: { apiId: 'anthropic', tenantId: null }, select: { apiKey: true } })
    return platform?.apiKey?.trim() ?? ''
  } catch {
    // Prisma errors (migration not run yet, table missing) surface as "not configured" — same path as a missing key.
    return ''
  }
}
