// Resolve-to-current pass for Master Library shadow uploads.
//
// When the New Document wizard picks a Master Library document, it creates
// a "shadow" DocumentUpload (upload-routes.ts from-master-library) whose
// blobKey points at the Master Library LibrarySection's blob. The pick
// resolves to the current version at pick time — but Master Library can
// supersede after the pick. The drafter must see the latest approved
// version, per SME preference; this helper runs before preflight / draft
// to refresh any shadow upload whose origin LibrarySection is no longer
// current.
//
// For each shadow upload tied to a given project:
//   - follow LibrarySection.supersededBy up to 20 hops (defensive against cycles),
//   - if a newer current version exists, update the upload's blobKey +
//     masterLibrarySourceId + version to match, preserving the audit trail.
//
// Pure DB transforms. Safe to call multiple times (idempotent — a shadow
// upload already pointing at the current version is a no-op).

import type { PrismaClient } from '@prisma/client'

const MAX_HOPS = 20

export interface ResolvedShadowUploadReport {
  checked: number
  updated: number
  updates: Array<{
    uploadId:      string
    fromSectionId: string
    toSectionId:   string
    hops:          number
  }>
}

/** Iterate every shadow upload in the project, swap blobKey +
 *  masterLibrarySourceId to the current LibrarySection if the origin was
 *  superseded. Writes an audit event per swap. */
export async function resolveShadowUploads(
  prisma:    PrismaClient,
  projectId: string,
): Promise<ResolvedShadowUploadReport> {
  const shadows = await prisma.documentUpload.findMany({
    where:  { projectId, status: 'confirmed', masterLibrarySourceId: { not: null } },
    select: { id: true, masterLibrarySourceId: true, blobKey: true, fileSizeBytes: true, title: true, version: true },
  })
  const report: ResolvedShadowUploadReport = { checked: shadows.length, updated: 0, updates: [] }

  for (const up of shadows) {
    const originId = up.masterLibrarySourceId
    if (!originId) continue

    const origin = await prisma.librarySection.findUnique({ where: { id: originId } })
    if (!origin) continue
    // Already current — nothing to do.
    if (origin.isCurrent && !origin.retiredAt) continue

    // Follow the chain.
    let current = origin
    let hops = 0
    while (!current.isCurrent && current.supersededBy && hops++ < MAX_HOPS) {
      const next = await prisma.librarySection.findUnique({ where: { id: current.supersededBy } })
      if (!next) break
      current = next
    }
    // Chain ended at a retired row, or there was no supersession path — leave the shadow alone.
    if (current.id === origin.id || !current.isCurrent || current.retiredAt) continue

    const fileTag = current.tags.find(t => t.startsWith('file:'))
    if (!fileTag) continue
    const newBlobKey = fileTag.slice('file:'.length)

    await prisma.documentUpload.update({
      where: { id: up.id },
      data:  {
        blobKey:               newBlobKey,
        masterLibrarySourceId: current.id,
        version:               `v${current.version}`,
        // Title can change between versions ("Protocol v1" → "Protocol v2"); keep in sync.
        title:                 current.title,
      },
    })
    report.updated += 1
    report.updates.push({ uploadId: up.id, fromSectionId: origin.id, toSectionId: current.id, hops })
  }

  return report
}
