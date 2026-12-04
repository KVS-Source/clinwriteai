// /publisher-packages — admin imports a signed publisher-profile package
// from GenBioCa. Mirror of /policy-packages scoped to PublisherProfile
// rows (migration 127, 2026-12-04).
//
//   POST /publisher-packages/preview   what importing would change; writes nothing
//   POST /publisher-packages/import    applies it: one new draft per (moduleKey, publisherKey)
//
// Admin only, same gate as /policy-packages. Every import is a draft —
// the admin still reviews + approves each row separately.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { LicenseService } from '../licensing/service.js'
import { resolveLicensePublicKey } from '../licensing/keys.js'
import { PublisherPackageService } from './package.js'

const writeGate = requireAuth({ roles: ['admin'] })
const bodySchema = z.object({ package: z.string().trim().min(20).max(2_000_000) })

export const publisherPackageRoutes: FastifyPluginAsync = async (app) => {
  const service = async () => {
    const license = await new LicenseService(app.prisma).getActive()
    return new PublisherPackageService(app.prisma, { publicKeyPem: resolveLicensePublicKey().pem, installId: license.installId })
  }

  app.post('/preview', { preHandler: writeGate }, async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const result = await (await service()).preview(parsed.data.package)
    if (!result.ok) return reply.code(422).send({ error: result.reason, message: result.message })
    return result.value
  })

  app.post('/import', { preHandler: writeGate }, async (request, reply) => {
    const parsed = bodySchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    let result: Awaited<ReturnType<PublisherPackageService['importPackage']>>
    try {
      result = await (await service()).importPackage(parsed.data.package, request.user!.id)
    } catch (err) {
      if ((err as { code?: string }).code === 'P2002') {
        return reply.code(409).send({ error: 'profile_changed', message: 'A publisher profile version changed while importing. Preview the package again, then import.' })
      }
      throw err
    }

    if (!result.ok || !result.value.ok) {
      const failure = result.ok
        ? { error: 'package_not_importable', message: 'The package can’t be imported as it is. Preview it to see why.', items: result.value.items }
        : { error: result.reason, message: result.message }
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publisher_package.import_failed',
        entityType: 'publisher_package',
        entityId:   result.ok ? result.value.packageId : 'unknown',
        details:    result.ok
          ? { packageVersion: result.value.packageVersion, sha256: result.value.sha256, errors: result.value.items.flatMap(i => i.errors) }
          : { reason: result.reason, message: result.message },
        ipAddress:  request.ip ?? null,
      })
      return reply.code(422).send(failure)
    }

    const v = result.value
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    request.user!.id,
      action:     'publisher_package.imported',
      entityType: 'publisher_package',
      entityId:   v.packageId,
      details:    {
        packageVersion: v.packageVersion,
        sha256:         v.sha256,
        description:    v.description,
        applied:        v.applied,
        warnings:       v.items.flatMap(i => i.warnings.map(w => `${i.moduleKey}/${i.publisherKey}: ${w}`)),
      },
      ipAddress:  request.ip ?? null,
    })
    for (const a of v.applied) {
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publisher_profile.imported',
        entityType: 'publisher_profile',
        entityId:   a.profileId,
        details:    {
          moduleKey:      a.moduleKey,
          publisherKey:   a.publisherKey,
          version:        a.version,
          packageId:      v.packageId,
          packageVersion: v.packageVersion,
          sha256:         v.sha256,
        },
        ipAddress:  request.ip ?? null,
      })
    }
    return v
  })
}
