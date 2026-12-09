// Compliance Summary for an output document (FR-A-030, FR-A-001d, AC-A-029, AC-A-013): the
// frameworks the document's checklist applies, the rules (checklist items) applied under each
// with their outcome, the frameworks' references, and every waived or removed Framework
// Mandatory item with who did it, when and why. Read-only: never creates a checklist instance.
// Shared by the Final Document screen and its PDF, so the two cannot disagree.

import type { PrismaClient } from '@prisma/client'
import { ICH_E3_SECTIONS, isIchE3Applicable } from '../ich-e3/catalog.js'

export type ComplianceSummary = Awaited<ReturnType<typeof buildComplianceSummary>>

export async function buildComplianceSummary(prisma: PrismaClient, doc: { id: string; type: string | null }) {
  const documentId = doc.id
  const instance = await prisma.checklistInstance.findUnique({
    where:  { documentId },
    select: { templateVersion: true, items: { orderBy: { sortOrder: 'asc' } } },
  })
  const allItems = instance?.items ?? []
  // Removed items are not "rules applied" — they are disclosed separately.
  const items = allItems.filter(i => i.status !== 'removed')

  // ICH E3 section waivers (full CSRs only) are Framework Mandatory
  // waivers too, so they are disclosed alongside the checklist ones.
  const ichWaivers = isIchE3Applicable(doc.type ?? '')
    ? await prisma.ichSectionWaiver.findMany({
        where:   { documentId },
        orderBy: { waivedAt: 'asc' },
        select:  { sectionCode: true, waivedBy: true, waivedAt: true, reason: true },
      })
    : []

  const userIds = [...new Set([
    ...allItems.flatMap(i => [i.waivedBy, i.completedBy]),
    ...ichWaivers.map(w => w.waivedBy),
  ].filter((v): v is string => !!v))]
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
    : []
  const nameOf = (id: string | null) => (id ? users.find(u => u.id === id)?.name ?? id : null)

  // The ICH guidelines picked on the document type's policy (the version the document
  // was created under, else the current one) apply too, even with no checklist rule.
  const policyFrameworks = await policyIchFrameworks(prisma, documentId, doc.type)

  const checklistNames = [...new Set(items.map(i => i.framework))]
  const lookupNames = [...new Set([...checklistNames, ...policyFrameworks])]
  const registry = lookupNames.length
    ? await prisma.regulatoryFramework.findMany({
        where: { OR: lookupNames.flatMap(n => [{ name: n }, { name: { startsWith: `${n}(` } }]) },
      })
    : []
  const registryFor = (name: string) => matchRegistry(registry, name)

  // A policy pick already covered by a checklist framework (same name or same registry entry) is not repeated.
  const coveredRegistry = new Set(checklistNames.map(n => registryFor(n)?.name).filter(Boolean))
  const extraPolicyNames = policyFrameworks.filter(n => {
    if (checklistNames.includes(n)) return false
    const reg = registryFor(n)
    return !(reg && coveredRegistry.has(reg.name))
  })
  const frameworkNames = [...checklistNames, ...extraPolicyNames]

  // A label matched to a revised registry entry ("ICH E6" → "ICH E6(R3)") is shown by the
  // registry's exact name, so the appendix says which revision applies.
  const displayName = (name: string) => registryFor(name)?.name ?? name

  const frameworks = frameworkNames.map(name => {
    const reg = registryFor(name)
    const rules = items.filter(i => i.framework === name)
    return {
      name:          displayName(name),
      version:       reg?.version ?? null,
      jurisdiction:  reg?.jurisdiction ?? null,
      description:   reg?.description ?? null,
      sourceUrl:     reg?.sourceUrl ?? null,
      inRegistry:    !!reg,
      rules: rules.map(i => ({
        text:      withNumber(i),
        mandatory: i.frameworkMandatory,
        status:    i.status,
        group:     i.groupLabel ?? null,
      })),
    }
  })

  const sectionTitle = (code: string) => {
    const def = ICH_E3_SECTIONS.find(s => s.code === code)
    return def ? `${def.code} ${def.title}` : code
  }
  const waivedMandatory = [
    ...items
      .filter(i => i.status === 'waived' && i.frameworkMandatory)
      .map(i => ({
        text:      withNumber(i),
        framework: displayName(i.framework),
        waivedBy:  nameOf(i.waivedBy),
        waivedAt:  i.waivedAt?.toISOString() ?? null,
        reason:    i.waiverReason ?? null,
      })),
    ...ichWaivers.map(w => ({
      text:      sectionTitle(w.sectionCode),
      framework: 'ICH E3',
      waivedBy:  nameOf(w.waivedBy),
      waivedAt:  w.waivedAt?.toISOString() ?? null,
      reason:    w.reason ?? null,
    })),
  ]

  // FR-A-001d: removing a Framework Mandatory item is disclosed too.
  const removedMandatory = allItems
    .filter(i => i.status === 'removed' && i.frameworkMandatory)
    .map(i => ({
      text:      withNumber(i),
      framework: displayName(i.framework),
      removedBy: nameOf(i.waivedBy),
      removedAt: i.waivedAt?.toISOString() ?? null,
      reason:    i.waiverReason ?? null,
    }))

  return {
    documentId,
    checklistTemplateVersion: instance?.templateVersion ?? null,
    generatedAt: new Date().toISOString(),
    frameworks,
    waivedMandatory,
    removedMandatory,
  }
}

// The registry entry for a framework label: the exact name, else the same name with a revision
// suffix ("ICH E6" → "ICH E6(R3)"); the shortest such name wins, so an annex is never picked over
// the guideline itself.
function matchRegistry<T extends { name: string }>(registry: T[], name: string): T | null {
  const exact = registry.find(r => r.name === name)
  if (exact) return exact
  const revised = registry
    .filter(r => r.name.startsWith(`${name}(`))
    .sort((a, b) => a.name.length - b.name.length)
  return revised[0] ?? null
}

// ICH guidelines selected on the document type's policy: the policy version the document was
// created under, else the current policy. The deprecated single pin is the fallback.
async function policyIchFrameworks(prisma: PrismaClient, documentId: string, type: string | null): Promise<string[]> {
  if (!type) return []
  const docType = type.replace(/-/g, '_')
  const row = await prisma.document.findUnique({ where: { id: documentId }, select: { policyVersionAtCreate: true } })
  const select = { ichFrameworkNames: true, ichFramework: true } as const
  const policy = (row?.policyVersionAtCreate != null
    ? await prisma.documentTypePolicy.findUnique({ where: { docType_version: { docType, version: row.policyVersionAtCreate } }, select })
    : null)
    ?? await prisma.documentTypePolicy.findFirst({ where: { docType, isCurrent: true }, orderBy: { version: 'desc' }, select })
  if (!policy) return []
  const names = policy.ichFrameworkNames.length > 0 ? policy.ichFrameworkNames : (policy.ichFramework ? [policy.ichFramework] : [])
  return [...new Set(names.map(n => n.trim()).filter(Boolean))]
}

// A check with an SME number reads "1.1 Create the protocol authoring project…".
function withNumber(i: { text: string; itemNumber: string | null }): string {
  return i.itemNumber ? `${i.itemNumber} ${i.text}` : i.text
}
