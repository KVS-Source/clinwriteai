// Signed publisher-profile packages (migration 127, 2026-12-04). Mirror
// of policy-packages (docs/policy-packages.md) scoped to PublisherProfile
// rows. A publisher package is one file: an RS256-signed JWT whose payload
// carries one or more publisher-profile entries (NEJM style, ASCO abstract,
// EMA scientific-advice formatting, etc). GenBioCa signs it with the same
// key as the install's license; this app verifies with LICENSE_PUBLIC_KEY.
//
// WHY a separate package type from policy-packages:
//   - A policy package is per-docType content (build plan). A publisher
//     package is per-publisher STYLE. They're orthogonal — a tenant may
//     subscribe to the NEJM publisher pack without importing new
//     Protocol / CSR policy. Keeping the typ distinct lets the preview
//     UI route each file to the right screen.
//
// Import semantics mirror the PM upload path: every import ALWAYS inserts
// a NEW draft row at version = (last for (moduleKey, publisherKey)) + 1
// with status='draft' and importedFromPackage='<packageId>.v<version>'.
// The admin reviews + approves separately. No update-in-place of existing
// rows — approved rows stay as audit snapshots.

import { createHash } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import { z } from 'zod'
import { verifyJwtRS256 } from '../licensing/jwt-verify.js'
import { EXPECTED_ISSUER } from '../licensing/keys.js'
import {
  PublisherProfileService,
  PublisherServiceError,
  type PublisherModuleKey,
  type PublisherKind,
} from '../publisher-profiles/service.js'
import {
  validatePublisherParsedOutput,
} from '../publisher-profiles/validation.js'

// Local tuple of publisher kinds — z.enum requires a mutable string
// tuple, not a `readonly PublisherKind[]`. Kept in lock-step with
// PUBLISHER_KINDS in publisher-profiles/service.ts.
const PUBLISHER_KIND_TUPLE = ['journal', 'congress', 'health_authority', 'society', 'press', 'other'] as const
const PUBLISHER_CITATION_STYLE_TUPLE = ['numbered', 'author_year', 'ama', 'vancouver', 'apa', 'chicago'] as const

export const PUBLISHER_PACKAGE_TYPE = 'clinwrite.publisher-package'
export const PUBLISHER_PACKAGE_FORMAT_VERSION = 1

/** One publisher profile carried by the package. The parsed-payload
 *  fields mirror the row's columns 1:1 so the signer can author this in a
 *  plain JSON + sign it; the app validates every field through
 *  validatePublisherParsedOutput before writing. */
const entrySchema = z.object({
  moduleKey:        z.enum(['A', 'B', 'C', 'D', 'E']),
  publisherKind:    z.enum(PUBLISHER_KIND_TUPLE),
  publisherKey:     z.string().trim().min(1).max(80),
  name:             z.string().trim().min(1).max(200),
  formatRules:      z.record(z.string()).optional(),
  wordCountCaps:    z.record(z.number().int()).optional(),
  citationStyle:    z.enum(PUBLISHER_CITATION_STYLE_TUPLE).nullable().optional(),
  sectionOverrides: z.record(z.unknown()).optional(),
  buildPlanDelta:   z.unknown().optional(),
}).strict()

const packageSchema = z.object({
  iss:            z.literal(EXPECTED_ISSUER),
  typ:            z.literal(PUBLISHER_PACKAGE_TYPE),
  formatVersion:  z.number().int().min(1),
  packageId:      z.string().trim().regex(/^[a-z0-9][a-z0-9._-]*$/).max(80),
  packageVersion: z.number().int().min(1),
  description:    z.string().max(500).optional(),
  iat:            z.number().optional(),
  audience:       z.object({ installIds: z.array(z.string().min(1).max(120)).min(1).max(500) }).strict(),
  entries:        z.array(entrySchema).min(1).max(50),
}).passthrough()

export type PublisherPackage = z.infer<typeof packageSchema>
export type PublisherPackageEntry = z.infer<typeof entrySchema>

export type PublisherPackageFailure =
  | 'malformed' | 'unsupported_algorithm' | 'invalid_signature' | 'expired' | 'not_yet_valid' | 'issuer_mismatch'
  | 'not_a_publisher_package' | 'format_too_new' | 'not_for_this_install'

export interface PreviewItem {
  moduleKey:        PublisherModuleKey
  publisherKind:    PublisherKind
  publisherKey:     string
  name:             string
  currentVersion:   number | null         // highest version currently in the DB (any status) or null
  currentStatus:    'draft' | 'approved' | 'retired' | null
  newVersion:       number                 // version this import would create
  errors:           string[]
  warnings:         string[]
  droppedWordCapKeys: string[]             // surface the sanitiser report
}

export interface PublisherPackagePreview {
  ok:             boolean
  packageId:      string
  packageVersion: number
  description:    string | null
  issuedAt:       string | null
  sha256:         string
  items:          PreviewItem[]
}

export type PublisherPackageResult<T> = { ok: true; value: T } | { ok: false; reason: PublisherPackageFailure; message: string }

/** Verify signature + envelope. Returns the parsed package or a reason
 *  the admin can see. */
export function verifyPublisherPackage(
  token: string,
  publicKeyPem: string,
  installId: string | null,
): PublisherPackageResult<{ pkg: PublisherPackage; sha256: string }> {
  const trimmed = token.trim()
  const verified = verifyJwtRS256<Record<string, unknown>>(trimmed, { publicKeyPem, issuer: EXPECTED_ISSUER })
  if (!verified.ok) return { ok: false, reason: verified.reason, message: verified.message }
  if (verified.payload.typ !== PUBLISHER_PACKAGE_TYPE) {
    return { ok: false, reason: 'not_a_publisher_package', message: 'This file is signed by GenBioCa but is not a publisher-profile package.' }
  }
  const parsed = packageSchema.safeParse(verified.payload)
  if (!parsed.success) {
    return { ok: false, reason: 'malformed', message: `The package is not in the expected form: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 400)}` }
  }
  const pkg = parsed.data
  if (pkg.formatVersion > PUBLISHER_PACKAGE_FORMAT_VERSION) {
    return { ok: false, reason: 'format_too_new', message: `The package needs a newer version of the app (package format ${pkg.formatVersion}; this app reads up to ${PUBLISHER_PACKAGE_FORMAT_VERSION}).` }
  }
  const ids = pkg.audience.installIds
  if (!ids.includes('*') && !(installId && ids.includes(installId))) {
    return { ok: false, reason: 'not_for_this_install', message: `The package was issued for another install${installId ? ` (this install is ${installId})` : ''}.` }
  }
  return { ok: true, value: { pkg, sha256: createHash('sha256').update(trimmed).digest('hex') } }
}

function normalisePublisherKey(k: string): string {
  return k.trim().toLowerCase().replace(/[-\s]+/g, '_')
}

export class PublisherPackageService {
  private readonly svc: PublisherProfileService

  constructor(
    private readonly prisma: PrismaClient,
    private readonly key: { publicKeyPem: string; installId: string | null },
  ) {
    this.svc = new PublisherProfileService(prisma)
  }

  /** What importing would do — no writes. */
  async preview(token: string): Promise<PublisherPackageResult<PublisherPackagePreview>> {
    const verified = verifyPublisherPackage(token, this.key.publicKeyPem, this.key.installId)
    if (!verified.ok) return verified
    const { pkg, sha256 } = verified.value

    const items: PreviewItem[] = []
    const seen = new Set<string>()
    for (const entry of pkg.entries) {
      const errors: string[] = []
      const warnings: string[] = []
      const publisherKey = normalisePublisherKey(entry.publisherKey)
      const pairKey = `${entry.moduleKey}|${publisherKey}`
      if (seen.has(pairKey)) {
        errors.push(`The package covers ${entry.moduleKey}/${publisherKey} more than once.`)
      }
      seen.add(pairKey)

      // Validate parsed-payload shape up front — strict gate (not the
      // lenient worker sanitiser). A signed-package authoring error
      // should block the import, not silently drop fields.
      const parsed = validatePublisherParsedOutput({
        formatRules:      entry.formatRules,
        wordCountCaps:    entry.wordCountCaps,
        citationStyle:    entry.citationStyle,
        sectionOverrides: entry.sectionOverrides,
        buildPlanDelta:   entry.buildPlanDelta,
      })
      let droppedWordCapKeys: string[] = []
      if (!parsed.ok) {
        errors.push(...parsed.errors.map(e => `Parsed payload: ${e}`))
      } else {
        droppedWordCapKeys = parsed.droppedWordCapKeys
        if (droppedWordCapKeys.length > 0) {
          warnings.push(`Dropped word caps outside valid range: ${droppedWordCapKeys.join(', ')}.`)
        }
      }

      // Look up current state for this (moduleKey, publisherKey).
      const [approved, lastAnyStatus] = await Promise.all([
        this.prisma.publisherProfile.findFirst({
          where: { moduleKey: entry.moduleKey, publisherKey, status: 'approved' },
          select: { version: true, status: true },
        }),
        this.prisma.publisherProfile.findFirst({
          where: { moduleKey: entry.moduleKey, publisherKey },
          orderBy: { version: 'desc' },
          select: { version: true, status: true },
        }),
      ])
      const currentVersion = lastAnyStatus?.version ?? null
      const currentStatus  = (lastAnyStatus?.status as PreviewItem['currentStatus']) ?? null
      const newVersion     = (lastAnyStatus?.version ?? 0) + 1

      if (approved && approved.version === currentVersion) {
        warnings.push(`There is already an approved ${entry.moduleKey}/${publisherKey} (v${approved.version}). This import creates a new draft; it does not replace it until you approve.`)
      }

      items.push({
        moduleKey:     entry.moduleKey as PublisherModuleKey,
        publisherKind: entry.publisherKind as PublisherKind,
        publisherKey,
        name:          entry.name,
        currentVersion,
        currentStatus,
        newVersion,
        errors,
        warnings,
        droppedWordCapKeys,
      })
    }

    return {
      ok: true,
      value: {
        ok:             items.every(i => i.errors.length === 0),
        packageId:      pkg.packageId,
        packageVersion: pkg.packageVersion,
        description:    pkg.description ?? null,
        issuedAt:       pkg.iat ? new Date(pkg.iat * 1000).toISOString() : null,
        sha256,
        items,
      },
    }
  }

  /** Import every entry — one new draft row per entry. Atomic per entry
   *  (one createDraft call); if entry N fails mid-way through, entries
   *  < N remain. Preview errors already block the import; the only
   *  runtime failures here are unique-index races. */
  async importPackage(
    token: string,
    actorId: string,
  ): Promise<PublisherPackageResult<PublisherPackagePreview & { applied: Array<{ moduleKey: PublisherModuleKey; publisherKey: string; version: number; profileId: string }> }>> {
    const prev = await this.preview(token)
    if (!prev.ok) return prev
    const view = prev.value
    if (!view.ok) return { ok: true, value: { ...view, applied: [] } }

    const verified = verifyPublisherPackage(token, this.key.publicKeyPem, this.key.installId)
    if (!verified.ok) return verified
    const { pkg } = verified.value

    const applied: Array<{ moduleKey: PublisherModuleKey; publisherKey: string; version: number; profileId: string }> = []
    for (const entry of pkg.entries) {
      try {
        const profile = await this.svc.createDraft({
          moduleKey:          entry.moduleKey as PublisherModuleKey,
          publisherKind:      entry.publisherKind as PublisherKind,
          publisherKey:       entry.publisherKey,
          name:               entry.name,
          formatRules:        entry.formatRules,
          wordCountCaps:      entry.wordCountCaps,
          citationStyle:      entry.citationStyle ?? null,
          sectionOverrides:   entry.sectionOverrides as Record<string, never> | undefined,
          buildPlanDelta:     entry.buildPlanDelta as Record<string, unknown> | null | undefined,
          importedFromPackage: `${pkg.packageId}.v${pkg.packageVersion}`,
        }, actorId)
        applied.push({
          moduleKey:    profile.moduleKey as PublisherModuleKey,
          publisherKey: profile.publisherKey,
          version:      profile.version,
          profileId:    profile.id,
        })
      } catch (err) {
        if (err instanceof PublisherServiceError) {
          // Defensive: preview already caught these. If we hit one here
          // it's a race — surface it so the admin can retry.
          return {
            ok: true,
            value: {
              ...view,
              applied,
              ok: false,
              items: view.items.map(i =>
                i.moduleKey === entry.moduleKey && i.publisherKey === normalisePublisherKey(entry.publisherKey)
                  ? { ...i, errors: [...i.errors, `Import failed: ${err.message}`] }
                  : i,
              ),
            },
          }
        }
        throw err
      }
    }

    return { ok: true, value: { ...view, applied } }
  }
}
