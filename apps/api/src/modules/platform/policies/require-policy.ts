// Cross-module "a policy must exist for this doc type" gate. Every
// module's create-document endpoint calls this before persisting a new
// row — without a current `policies` row for (moduleKey, docType) the
// create is refused with a 422 the UI can turn into "Author a policy
// first" with a link to Master Library → Policies.
//
// Policy comes from the unified `policies` table (migration 126); the
// legacy per-module tables (document_type_policies, publication_type_policies,
// …) are not consulted. On migration 126 the admin panel wrote the same
// rows into both the legacy and the unified table, so any organisation
// that had a policy before the switch keeps it; organisations that didn't
// get the uniform "no policy" refusal.
//
// 2026-12-07 — enforcement decision captured in docs/pending-cross-module.md.

import type { PrismaClient } from '@prisma/client'

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'

export interface PolicyRequiredError {
  statusCode: 422
  body: {
    error:     'policy_not_authored'
    message:   string
    moduleKey: ModuleKey
    docType:   string
    setupPath: string
  }
}

const MODULE_LABEL: Record<ModuleKey, string> = {
  A: 'Clinical Writing',
  B: 'Scientific Writing',
  C: 'Medical Writing',
  D: 'Regulatory Writing',
  E: 'Ideation & Publishing',
}

/** Underscores match what the unified Policy table stores — the wizard sends
 *  'csr-full', the admin stores 'csr_full'. Matches service.ts normaliseDocType. */
function normalise(docType: string): string {
  return docType.replace(/-/g, '_')
}

/** True when a current, non-retired policy exists for (moduleKey, docType).
 *  The create route bails with policyRequiredError() when this returns false. */
export async function hasCurrentPolicy(
  prisma: PrismaClient, moduleKey: ModuleKey, docType: string,
): Promise<boolean> {
  const row = await prisma.policy.findFirst({
    where:  { moduleKey, docType: normalise(docType), isCurrent: true, retiredAt: null },
    select: { id: true },
  })
  return !!row
}

/** The 422 shape every create route returns when no policy is authored. The web
 *  wizards look at `error === 'policy_not_authored'` + `moduleKey` to decide
 *  where to deep-link ("Go to Master Library → Policies → Clinical Writing"). */
export function policyRequiredError(moduleKey: ModuleKey, docType: string): PolicyRequiredError {
  return {
    statusCode: 422,
    body: {
      error:     'policy_not_authored',
      message:   `No current policy for ${MODULE_LABEL[moduleKey]} doc type "${docType}". Author one in Master Library → Policies before creating this document.`,
      moduleKey,
      docType,
      setupPath: '/master-library/policies',
    },
  }
}
