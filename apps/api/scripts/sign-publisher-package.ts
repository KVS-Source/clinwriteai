#!/usr/bin/env tsx
// Signs a publisher-profile package folder into one .cwpub file for the
// tenant admin to import under Admin → Licensing → Import publisher
// package. Parallel to sign-policy-package.ts.
//
// By default signs with the DEVELOPMENT key in licensing/keys.ts: such a
// file only imports on installs without LICENSE_PUBLIC_KEY set (local,
// demo). Real packages are signed by GenBioCa's license generator with
// the production key; pass --key <private-key.pem> to sign with another
// key.
//
// Usage:
//   npx tsx apps/api/scripts/sign-publisher-package.ts --manifest publisher-packages/csr-health-authorities/package.json \
//     [--out csr-health-authorities-v1.cwpub] [--key path/to/private.pem]

import { readFileSync, writeFileSync } from 'node:fs'
import { DEV_PRIVATE_KEY_PEM } from '../src/modules/platform/licensing/keys.js'
import { publisherPackagePayload, signPublisherPayload } from '../src/modules/platform/publisher-packages/sign.js'

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1] ?? '')

const manifest = args.get('--manifest')
if (!manifest) {
  console.error('Usage: sign-publisher-package --manifest <folder>/package.json [--out file.cwpub] [--key private.pem]')
  process.exit(1)
}
const keyPath = args.get('--key')
const payload = publisherPackagePayload(manifest)
const token = signPublisherPayload(payload, keyPath ? readFileSync(keyPath, 'utf8') : DEV_PRIVATE_KEY_PEM)
const out = args.get('--out') ?? `${String(payload.packageId)}-v${String(payload.packageVersion)}.cwpub`
writeFileSync(out, `${token}\n`)
console.error(`Signed ${String(payload.packageId)} v${String(payload.packageVersion)}${keyPath ? '' : ' with the DEVELOPMENT key'} → ${out}`)
