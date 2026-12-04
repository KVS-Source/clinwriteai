// Worker mirror of apps/api/src/modules/platform/ai-gateway/resolve-anthropic-key.ts. The API handles admin PUTs
// that populate the row; the worker consumes it here when it needs to call Claude. DB-only: the company's own key
// (tenantId = the company) first, else the platform key (tenantId null); with no company given, the platform key.
// Admin pastes via Admin Panel -> AI engine, or drafting runs the 'not_configured' path.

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
    // Prisma errors (migration not run yet, table missing) surface as "not configured" — never crash the worker over a missing key.
    return ''
  }
}
