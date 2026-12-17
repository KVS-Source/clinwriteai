// Signing a publisher-profile package (see package.ts for the import side).
// Mirror of policy-packages/sign.ts — GenBioCa's license generator does
// this; kept here so the format has one definition, tests + scripts can
// sign with the dev key, and apps/api/scripts/sign-publisher-package.ts
// is a one-liner.

import { createSign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { EXPECTED_ISSUER } from '../licensing/keys.js'
import { PUBLISHER_PACKAGE_FORMAT_VERSION, PUBLISHER_PACKAGE_TYPE } from './package.js'

/** package.json of a publisher-package folder: what it is, who may import
 *  it, and the entry files it carries. Each `entries` file is one
 *  PublisherProfile entry in the shape of entrySchema in package.ts. */
export interface PublisherPackageManifest {
  packageId:      string
  packageVersion: number
  description?:   string
  audience:       { installIds: string[] }
  entries:        string[]
}

/** Read manifest + entry files, assemble the signed payload. The import
 *  side revalidates everything through verifyPublisherPackage; this does
 *  only enough to stop obviously-broken files from being signed. */
export function publisherPackagePayload(manifestPath: string, now = Math.floor(Date.now() / 1000)): Record<string, unknown> {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PublisherPackageManifest
  const dir = dirname(manifestPath)
  const entries = manifest.entries.map(rel => {
    const raw = JSON.parse(readFileSync(resolve(dir, rel), 'utf8')) as Record<string, unknown>
    return raw
  })
  return {
    iss:            EXPECTED_ISSUER,
    typ:            PUBLISHER_PACKAGE_TYPE,
    formatVersion:  PUBLISHER_PACKAGE_FORMAT_VERSION,
    packageId:      manifest.packageId,
    packageVersion: manifest.packageVersion,
    ...(manifest.description ? { description: manifest.description } : {}),
    iat:            now,
    audience:       manifest.audience,
    entries,
  }
}

/** RS256 JWT of the payload (same form as a license key). */
export function signPublisherPayload(payload: Record<string, unknown>, privateKeyPem: string): string {
  const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url')
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const body = b64(JSON.stringify(payload))
  const signer = createSign('sha256')
  signer.update(`${head}.${body}`)
  signer.end()
  return `${head}.${body}.${b64(signer.sign(privateKeyPem))}`
}
