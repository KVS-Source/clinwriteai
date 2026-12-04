// PublisherProfile admin routes — unified CRUD + lifecycle + two
// ingest paths (PDF upload, URL fetch) for the publisher-formatting
// layer (migration 127, 2026-12-04).
//
// Signed publisher-package import mounts separately at
// /publisher-packages (step 4). The drafter overlay read path lands
// in step 6.
//
// Gates: reads open to authenticated users; writes PM-only (content
// admin pattern). Writes gate on AI readiness — the PDF ingest paths
// enqueue the distiller worker which calls Claude; no key = pointless
// upload.

import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { FastifyPluginAsync, FastifyReply } from 'fastify'
import type { MultipartFile } from '@fastify/multipart'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { generateBlobKey } from '../blob/local-storage.js'
import { resolveAiEngineSettings } from '../config/ai-engine-settings.js'
import {
  PublisherProfileService,
  PublisherServiceError,
  PUBLISHER_KINDS,
  type PublisherModuleKey,
  type PublisherKind,
} from './service.js'

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024    // 10 MB — publisher exemplars are PDFs, not datasets
const URL_FETCH_TIMEOUT_MS = 30_000

const AI_NOT_CONFIGURED = {
  error:     'ai_not_configured',
  message:   'Set up an AI engine (API key) before uploading a publisher profile — the parser needs Claude to extract format rules.',
  setupPath: '/admin',
} as const

// ---- validation shapes --------------------------------------------------

const MODULE_KEY_RE = /^[A-E]$/

const moduleKeySchema    = z.string().regex(MODULE_KEY_RE, "moduleKey must be one of 'A'|'B'|'C'|'D'|'E'")
const publisherKindSchema = z.enum(PUBLISHER_KINDS as [PublisherKind, ...PublisherKind[]])

const ingestMetadataSchema = z.object({
  moduleKey:     moduleKeySchema,
  publisherKind: publisherKindSchema,
  publisherKey:  z.string().min(1).max(80),
  name:          z.string().min(1).max(200),
})
type IngestMetadata = z.infer<typeof ingestMetadataSchema>

const urlFetchSchema = ingestMetadataSchema.extend({
  url: z.string().url().max(2000).refine(
    v => v.startsWith('http://') || v.startsWith('https://'),
    'url must be http:// or https://',
  ),
})

const retireSchema = z.object({ reason: z.string().min(1).max(500) })

// ---- shape helper --------------------------------------------------------

function shapeProfile(row: {
  id: string; moduleKey: string; publisherKind: string; publisherKey: string
  name: string; version: number; status: string
  formatRules: unknown; wordCountCaps: unknown; citationStyle: string | null
  sectionOverrides: unknown; buildPlanDelta: unknown
  sourceUploadId: string | null; sourceUrl: string | null
  sourceContentHash: string | null; importedFromPackage: string | null
  verifierReport: unknown; scrubberReport: unknown
  effectiveDate: Date | null; supersededBy: string | null
  retiredAt: Date | null; retireReason: string | null
  approvedBy: string | null; approvedAt: Date | null
  createdBy: string; updatedBy: string
  createdAt: Date; updatedAt: Date
}) {
  return {
    id:                  row.id,
    moduleKey:           row.moduleKey,
    publisherKind:       row.publisherKind,
    publisherKey:        row.publisherKey,
    name:                row.name,
    version:             row.version,
    status:              row.status,
    formatRules:         row.formatRules       ?? {},
    wordCountCaps:       row.wordCountCaps     ?? {},
    citationStyle:       row.citationStyle,
    sectionOverrides:    row.sectionOverrides  ?? {},
    buildPlanDelta:      row.buildPlanDelta    ?? null,
    sourceUploadId:      row.sourceUploadId,
    sourceUrl:           row.sourceUrl,
    sourceContentHash:   row.sourceContentHash,
    importedFromPackage: row.importedFromPackage,
    verifierReport:      row.verifierReport    ?? null,
    scrubberReport:      row.scrubberReport    ?? null,
    effectiveDate:       row.effectiveDate?.toISOString() ?? null,
    supersededBy:        row.supersededBy,
    retiredAt:           row.retiredAt?.toISOString() ?? null,
    retireReason:        row.retireReason,
    approvedBy:          row.approvedBy,
    approvedAt:          row.approvedAt?.toISOString() ?? null,
    createdBy:           row.createdBy,
    updatedBy:           row.updatedBy,
    createdAt:           row.createdAt.toISOString(),
    updatedAt:           row.updatedAt.toISOString(),
  }
}

function mapServiceError(err: unknown): { code: number; body: Record<string, unknown> } | null {
  if (!(err instanceof PublisherServiceError)) return null
  switch (err.code) {
    case 'not_found':
      return { code: 404, body: { error: 'not_found',              message: err.message } }
    case 'not_a_draft':
      return { code: 409, body: { error: 'not_a_draft',            message: err.message } }
    case 'already_retired':
      return { code: 409, body: { error: 'already_retired',        message: err.message } }
    case 'invalid_parsed_payload':
      return { code: 422, body: { error: 'invalid_parsed_payload', message: err.message, details: err.details } }
    case 'no_source':
      return { code: 400, body: { error: 'no_source',              message: err.message } }
    case 'invalid_moduleKey':
      return { code: 400, body: { error: 'invalid_moduleKey',      message: err.message } }
    case 'invalid_kind':
      return { code: 400, body: { error: 'invalid_kind',           message: err.message } }
  }
}

// ---- SSRF defence for URL fetch -----------------------------------------
//
// Block obvious private + link-local ranges before we fetch. Covers IPv4
// literals in the URL + the resolved address from DNS. Not a full SSRF
// story (no IPv6 private ranges, no redirect-follow re-check) but enough
// to stop a careless PM from targeting an internal host, AWS metadata,
// or loopback. Full hardening sits with WAF rules + egress policies.

const PRIVATE_IPV4_RANGES: Array<[string, number]> = [
  ['10.0.0.0',       8],          // 10.0.0.0/8
  ['127.0.0.0',      8],          // 127.0.0.0/8
  ['169.254.0.0',   16],          // 169.254.0.0/16 — AWS metadata
  ['172.16.0.0',    12],          // 172.16.0.0/12
  ['192.168.0.0',   16],          // 192.168.0.0/16
  ['0.0.0.0',        8],          // 0.0.0.0/8
]

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(p => Number.isNaN(p) || p < 0 || p > 255)) return null
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0
}

function isPrivateIpv4(ip: string): boolean {
  const ipInt = ipv4ToInt(ip)
  if (ipInt === null) return false
  for (const [netIp, mask] of PRIVATE_IPV4_RANGES) {
    const netInt = ipv4ToInt(netIp)!
    const maskInt = mask === 0 ? 0 : (0xffffffff << (32 - mask)) >>> 0
    if ((ipInt & maskInt) === (netInt & maskInt)) return true
  }
  return false
}

async function assertUrlIsPublic(urlString: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  let parsed: URL
  try { parsed = new URL(urlString) }
  catch { return { ok: false, reason: 'invalid_url' } }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_scheme' }
  }
  // Reject a literal private IP in the hostname.
  if (isIP(parsed.hostname) === 4 && isPrivateIpv4(parsed.hostname)) {
    return { ok: false, reason: 'private_ip' }
  }
  if (isIP(parsed.hostname) === 6) {
    return { ok: false, reason: 'ipv6_literal_unsupported' }
  }
  try {
    const { address, family } = await dnsLookup(parsed.hostname)
    if (family === 4 && isPrivateIpv4(address)) return { ok: false, reason: 'resolves_to_private_ip' }
    if (family === 6) return { ok: false, reason: 'ipv6_resolution_unsupported' }
  } catch {
    return { ok: false, reason: 'dns_lookup_failed' }
  }
  return { ok: true }
}

async function fetchPdfFromUrl(url: string): Promise<
  | { ok: true; bytes: Buffer; fileName: string; contentType: string }
  | { ok: false; code: string; message: string }
> {
  const check = await assertUrlIsPublic(url)
  if (!check.ok) return { ok: false, code: check.reason, message: `URL blocked: ${check.reason}` }

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), URL_FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      method:   'GET',
      signal:   ctrl.signal,
      headers:  { 'User-Agent': 'ClinWriteAI/1.0 publisher-profile-ingest' },
      redirect: 'follow',
    })
    if (!res.ok) {
      return { ok: false, code: 'http_error', message: `Fetch failed with HTTP ${res.status}` }
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('application/pdf')) {
      return {
        ok: false,
        code: 'not_pdf',
        message: `URL returned ${contentType || 'unknown content-type'} — expected application/pdf. If this is a login page, download the PDF manually and upload it instead.`,
      }
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_UPLOAD_BYTES) {
      return { ok: false, code: 'too_large', message: `File > ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` }
    }
    const fileName =
      (/filename\*?="?([^";]+)/i.exec(res.headers.get('content-disposition') ?? '')?.[1])
      ?? (url.split('/').pop()?.split('?')[0] ?? 'publisher-exemplar.pdf')
    return { ok: true, bytes: buf, fileName, contentType }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (message === 'The operation was aborted' || message.includes('aborted')) {
      return { ok: false, code: 'timeout', message: `Fetch timed out after ${URL_FETCH_TIMEOUT_MS / 1000}s` }
    }
    return { ok: false, code: 'fetch_failed', message }
  } finally {
    clearTimeout(timer)
  }
}

// ---- plugin --------------------------------------------------------------

export const publisherProfilesRoutes: FastifyPluginAsync = async (app) => {
  const svc = new PublisherProfileService(app.prisma)
  const readGate  = requireAuth({})
  const writeGate = requireAuth({ roles: ['pm'] })

  async function assertAiReady(): Promise<boolean> {
    const engine = await resolveAiEngineSettings(app.prisma)
    return app.aiGateway.isConfigured(engine.default)
  }

  /** Shared post-fetch ingest — write blob → DocumentUpload → draft
   *  PublisherProfile → enqueue distiller. Writes the reply directly
   *  so each caller just returns the awaited call. */
  async function ingestIntoReply(args: {
    reply:       FastifyReply
    bytes:       Buffer
    fileName:    string
    contentType: string
    meta:        IngestMetadata
    sourceUrl:   string | null
    actorId:     string
    ipAddress:   string | null
  }): Promise<FastifyReply> {
    const contentHash = createHash('sha256').update(args.bytes).digest('hex')
    const blobKey = generateBlobKey(`publisher-profiles/${args.meta.moduleKey}/${args.meta.publisherKey}`, 'pdf')
    try {
      await app.blob.put({
        bucket:      'documents',
        key:         blobKey,
        body:        args.bytes,
        contentType: args.contentType,
        metadata: {
          originalFilename: args.fileName,
          publisherKey:     args.meta.publisherKey,
          moduleKey:        args.meta.moduleKey,
          kind:             'publisher_profile',
          uploadedBy:       args.actorId,
          ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
        },
      })
    } catch (err) {
      app.log.warn({ err, publisherKey: args.meta.publisherKey }, 'publisher upload: blob put failed')
      return args.reply.code(503).send({ error: 'storage_failed', message: 'Could not store the PDF. Try again.' })
    }

    const upload = await app.prisma.documentUpload.create({
      data: {
        projectId:       null,
        uploadedBy:      args.actorId,
        blobKey,
        fileName:        args.fileName,
        fileSizeBytes:   args.bytes.length,
        contentType:     args.contentType,
        virusScanStatus: 'passed',
        sourceCategory:  'publisher_profile',
        status:          'confirmed',
        title:           args.fileName,
        contentHash,
      },
    })

    // Draft row with empty parsed payload — distiller worker (step 3) fills it in.
    let profile
    try {
      profile = await svc.createDraft({
        moduleKey:         args.meta.moduleKey as PublisherModuleKey,
        publisherKind:     args.meta.publisherKind,
        publisherKey:      args.meta.publisherKey,
        name:              args.meta.name,
        sourceUploadId:    upload.id,
        sourceUrl:         args.sourceUrl,
        sourceContentHash: contentHash,
      }, args.actorId)
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return args.reply.code(mapped.code).send(mapped.body)
      throw err
    }

    const jobId = `publisher-profile-distill-${profile.id}-${upload.id}`
    try {
      await app.queue.enqueue('publisher_profiles.distill', {
        moduleKey:          args.meta.moduleKey,
        publisherProfileId: profile.id,
        uploadId:           upload.id,
        actorId:            args.actorId,
      }, { jobId })
    } catch (err) {
      // Non-fatal — the draft row is written; admin can re-trigger the
      // distiller once the queue is back up.
      app.log.warn({ err, profileId: profile.id }, 'publisher distill enqueue failed (non-fatal)')
    }

    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    args.actorId,
      action:     args.sourceUrl ? 'publisher_profile.fetched_from_url' : 'publisher_profile.uploaded',
      entityType: 'publisher_profile',
      entityId:   profile.id,
      details:    {
        moduleKey:     profile.moduleKey,
        publisherKind: profile.publisherKind,
        publisherKey:  profile.publisherKey,
        version:       profile.version,
        uploadId:      upload.id,
        contentHash,
        fileSizeBytes: args.bytes.length,
        ...(args.sourceUrl ? { sourceUrl: args.sourceUrl } : {}),
      },
      ipAddress:  args.ipAddress,
    })

    return args.reply.code(202).send({
      jobId,
      profileId:    profile.id,
      version:      profile.version,
      status:       profile.status,
      moduleKey:    profile.moduleKey,
      publisherKey: profile.publisherKey,
      uploadId:     upload.id,
      contentHash,
      fileName:     args.fileName,
      sizeBytes:    args.bytes.length,
    })
  }

  // ---- read routes -------------------------------------------------------

  app.get('/', { preHandler: readGate }, async (request) => {
    const q = request.query as { moduleKey?: string }
    const moduleKey = q.moduleKey && MODULE_KEY_RE.test(q.moduleKey) ? q.moduleKey as PublisherModuleKey : undefined
    const rows = await svc.listAllApproved(moduleKey)
    return { profiles: rows.map(r => shapeProfile(r as Parameters<typeof shapeProfile>[0])) }
  })

  app.get('/:id', { preHandler: readGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const row = await svc.getById(id)
    if (!row) return reply.code(404).send({ error: 'not_found' })
    return shapeProfile(row as Parameters<typeof shapeProfile>[0])
  })

  app.get('/:moduleKey/:publisherKey', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, publisherKey } = request.params as { moduleKey: string; publisherKey: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const row = await svc.getApproved(moduleKey as PublisherModuleKey, publisherKey)
    if (!row) return reply.code(404).send({ error: 'no_approved_profile' })
    return shapeProfile(row as Parameters<typeof shapeProfile>[0])
  })

  app.get('/:moduleKey/:publisherKey/versions', { preHandler: readGate }, async (request, reply) => {
    const { moduleKey, publisherKey } = request.params as { moduleKey: string; publisherKey: string }
    if (!MODULE_KEY_RE.test(moduleKey)) return reply.code(400).send({ error: 'validation', message: 'invalid moduleKey' })
    const rows = await svc.listVersions(moduleKey as PublisherModuleKey, publisherKey)
    return { versions: rows.map(r => shapeProfile(r as Parameters<typeof shapeProfile>[0])) }
  })

  // ---- ingest: PDF upload ------------------------------------------------

  app.post('/upload', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)

    // Collect multipart parts — one file + text fields for metadata.
    let file: MultipartFile | undefined
    const fields: Record<string, string> = {}
    try {
      for await (const part of request.parts()) {
        if (part.type === 'file') file = part as MultipartFile
        else if (part.type === 'field' && typeof part.value === 'string') fields[part.fieldname] = part.value
      }
    } catch (err) {
      app.log.warn({ err }, 'publisher upload: multipart parse failed')
      return reply.code(400).send({ error: 'multipart_parse_failed' })
    }
    if (!file) return reply.code(400).send({ error: 'no_file', message: 'multipart file part is required' })

    const metaParsed = ingestMetadataSchema.safeParse(fields)
    if (!metaParsed.success) {
      return reply.code(400).send({ error: 'validation', issues: metaParsed.error.issues })
    }

    const buf = await file.toBuffer()
    if (buf.length > MAX_UPLOAD_BYTES) {
      return reply.code(413).send({ error: 'too_large', message: `File > ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` })
    }
    if ((file.mimetype ?? '').toLowerCase() !== 'application/pdf') {
      return reply.code(400).send({ error: 'not_pdf', mimetype: file.mimetype, message: 'Publisher parser only accepts application/pdf.' })
    }

    return ingestIntoReply({
      reply,
      bytes:       buf,
      fileName:    file.filename,
      contentType: file.mimetype,
      meta:        metaParsed.data,
      sourceUrl:   null,
      actorId:     request.user!.id,
      ipAddress:   request.ip ?? null,
    })
  })

  // ---- ingest: fetch from URL -------------------------------------------

  app.post('/fetch-from-url', { preHandler: writeGate }, async (request, reply) => {
    if (!(await assertAiReady())) return reply.code(503).send(AI_NOT_CONFIGURED)
    const parsed = urlFetchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const got = await fetchPdfFromUrl(parsed.data.url)
    if (!got.ok) {
      return reply.code(422).send({ error: got.code, message: got.message, url: parsed.data.url })
    }

    return ingestIntoReply({
      reply,
      bytes:       got.bytes,
      fileName:    got.fileName,
      contentType: got.contentType,
      meta:        parsed.data,
      sourceUrl:   parsed.data.url,
      actorId:     request.user!.id,
      ipAddress:   request.ip ?? null,
    })
  })

  // ---- lifecycle --------------------------------------------------------

  app.post('/:id/approve', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    try {
      const { approved, previouslyApproved } = await svc.approve(id, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publisher_profile.approved',
        entityType: 'publisher_profile',
        entityId:   approved.id,
        details:    {
          moduleKey:                 approved.moduleKey,
          publisherKey:              approved.publisherKey,
          version:                   approved.version,
          previouslyApprovedId:      previouslyApproved?.id ?? null,
          previouslyApprovedVersion: previouslyApproved?.version ?? null,
        },
        ipAddress:  request.ip ?? null,
      })
      return shapeProfile(approved as Parameters<typeof shapeProfile>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })

  app.post('/:id/retire', { preHandler: writeGate }, async (request, reply) => {
    const { id } = request.params as { id: string }
    const parsed = retireSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    try {
      const row = await svc.retire(id, parsed.data.reason, request.user!.id)
      await app.audit.append({
        timestamp:  new Date().toISOString(),
        actorId:    request.user!.id,
        action:     'publisher_profile.retired',
        entityType: 'publisher_profile',
        entityId:   row.id,
        details:    { moduleKey: row.moduleKey, publisherKey: row.publisherKey, version: row.version, reason: parsed.data.reason },
        ipAddress:  request.ip ?? null,
      })
      return shapeProfile(row as Parameters<typeof shapeProfile>[0])
    } catch (err) {
      const mapped = mapServiceError(err)
      if (mapped) return reply.code(mapped.code).send(mapped.body)
      throw err
    }
  })
}
