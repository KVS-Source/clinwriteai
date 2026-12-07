#!/usr/bin/env tsx
// Imports a signed .cwplan policy package without going through the admin
// UI. Used on demo + first-run installs where an operator needs to seed the
// shipped Protocol build plan before any PM can create a Clinical Writing
// document (the "policy_not_authored" gate blocks creates without one).
//
// Runs server-side so it uses the install's own Prisma + resolved license
// public key — the HTTP /policy-packages/import route needs an admin session,
// which an unattended seed step doesn't have.
//
// Usage:
//   DATABASE_URL=… npx tsx apps/api/scripts/import-policy-package.ts \
//     --file policy-packages/protocol-build-plan-v5.cwplan \
//     [--actor <userId>]            # defaults to the oldest active admin

import { readFileSync } from 'node:fs'
import { PrismaClient } from '@prisma/client'
import { LicenseService } from '../src/modules/platform/licensing/service.js'
import { resolveLicensePublicKey } from '../src/modules/platform/licensing/keys.js'
import { PolicyPackageService } from '../src/modules/platform/policy-packages/package.js'

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1] ?? '')

const file = args.get('--file')
if (!file) {
  console.error('Usage: import-policy-package --file <path.cwplan> [--actor <userId>]')
  process.exit(1)
}

const prisma = new PrismaClient()

try {
  const token = readFileSync(file, 'utf8').trim()
  if (!token) throw new Error(`Empty package file: ${file}`)

  const license = await new LicenseService(prisma).getActive()
  const key = resolveLicensePublicKey()

  // Actor: either the one passed, or the oldest admin. An audit event names them.
  let actorId = args.get('--actor') ?? ''
  if (!actorId) {
    const admin = await prisma.user.findFirst({
      where: { status: 'active', role: 'admin' },
      orderBy: { createdAt: 'asc' },
      select: { id: true, email: true },
    })
    if (!admin) {
      console.error('No active admin user to attribute the import to. Pass --actor <userId>.')
      process.exit(1)
    }
    actorId = admin.id
    console.error(`Attributing import to admin ${admin.email}`)
  }

  const svc = new PolicyPackageService(prisma, { publicKeyPem: key.pem, installId: license.installId })
  const preview = await svc.preview(token)
  if (!preview.ok) {
    console.error(`Preview failed: ${preview.reason} — ${preview.message}`)
    process.exit(1)
  }
  console.error(`Package ${preview.value.packageId} v${preview.value.packageVersion} — ${preview.value.items.length} item(s):`)
  for (const item of preview.value.items) {
    console.error(`  ${item.docType}: ${item.willCreateVersion ? `v${item.willCreateVersion}` : 'no change'}${item.errors.length ? ` (errors: ${item.errors.join('; ')})` : ''}`)
  }

  const result = await svc.importPackage(token, actorId)
  if (!result.ok || !result.value.ok) {
    console.error(`Import failed: ${JSON.stringify(result, null, 2)}`)
    process.exit(1)
  }
  console.error(`Imported ${result.value.packageId} v${result.value.packageVersion} — applied:`)
  for (const a of result.value.applied) {
    console.error(`  ${a.docType} → policy ${a.policyId} v${a.version}`)
  }

  // No audit event written: audit_events is hash-chained and the proper
  // append path lives in a Fastify-decorated service. A bootstrap CLI should
  // not fabricate a hash. If an audit trail is required, re-import through
  // the admin UI (POST /policy-packages/import) once a session exists.
} finally {
  await prisma.$disconnect()
}
