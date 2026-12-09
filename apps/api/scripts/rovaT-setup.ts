#!/usr/bin/env tsx
// End-to-end bootstrap for the Rova-T reverse-engineering test:
//   1. Creates a fresh project "AbbVie SCLC TAHOE Test" on demo.
//   2. Reads the 10 source PDFs from /tmp/rovaT-sources (transferred via scp).
//   3. For each: writes bytes to blob storage, parses text locally, inserts
//      document_uploads with sourceCategory fixed from source-map.json
//      (skips the AI classifier — we already know what each file is).
//   4. Creates a Protocol document with useBatchValidation=true + policy
//      pins pulled from the current Policy row.
//   5. Seeds section skeleton from the Protocol template.
//   6. Links every upload to the document via document_sources.
//   7. Enqueues clinical.ai_initial_draft via the project queue.
//
// Run on demo:
//   cd /opt/platform/repo/apps/api
//   set -a; . /run/platform/api.env; set +a
//   npx tsx scripts/rovaT-setup.ts --sources /tmp/rovaT-sources --actor user-admin

import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import { PrismaClient } from '@prisma/client'
import { BullMqProducer, createRedisConnection } from '../src/modules/platform/queue/bullmq-producer.js'

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1] ?? '')

const SOURCES_DIR = args.get('--sources')
if (!SOURCES_DIR) { console.error('Usage: rovaT-setup --sources <dir> [--actor <id>]'); process.exit(1) }

const prisma = new PrismaClient()

interface ManifestEntry { key: string; category: string; fileName: string; title: string; md5: string }

// Blob root mirrors the standalone deploy layout — same env var the blob
// reader reads at runtime so paths stay in sync.
const BLOB_ROOT = process.env.BLOB_LOCAL_ROOT_DIR ?? process.env.BLOB_LOCAL_ROOT ?? '/opt/platform/data/blob'

function blobKey(bucket: string, scope: string, ext: string): string {
  const id = randomUUID().replace(/-/g, '').slice(0, 24)
  return `${scope}/${id}.${ext}`
}

function writeBlob(bucket: string, key: string, bytes: Buffer): void {
  const path = `${BLOB_ROOT}/${bucket}/${key}`
  mkdirSync(path.substring(0, path.lastIndexOf('/')), { recursive: true })
  writeFileSync(path, bytes)
}

async function parsePdf(buf: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse') as unknown as {
    PDFParse: new (opts: { data: Uint8Array }) => {
      getText(opts: { pageJoiner: string }): Promise<{ pages: Array<{ text: string }> }>
      destroy(): Promise<void>
    }
  }
  const parser = new PDFParse({ data: new Uint8Array(buf) })
  const r = await parser.getText({ pageJoiner: '\n' }).finally(() => parser.destroy())
  return r.pages.map(p => p.text).join('\n')
}

async function main() {
  // Actor — the admin user (role=tenant-admin on demo).
  let actorId = args.get('--actor') ?? ''
  if (!actorId) {
    const u = await prisma.user.findFirst({ where: { status: 'active', role: 'tenant-admin' }, orderBy: { createdAt: 'asc' }, select: { id: true, email: true, tenantId: true } })
    if (!u) throw new Error('No tenant-admin — pass --actor')
    actorId = u.id
    console.error(`actor: ${u.email} (${actorId}), tenantId=${u.tenantId}`)
  }
  const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { tenantId: true } })
  if (!actor) throw new Error(`User ${actorId} not found`)

  // --- 1. Create project ---
  const projectId = 'PROJ-ABBVIE-SCLC-TAHOE-TEST'
  const existing = await prisma.project.findUnique({ where: { id: projectId } })
  if (existing) { console.error(`Project ${projectId} already exists — delete it first if you want a fresh run.`); process.exit(1) }

  const project = await prisma.project.create({
    data: {
      id:              projectId,
      name:            'AbbVie SCLC TAHOE — Reverse-engineering Test',
      shortTitle:      'TAHOE Rova-T Test',
      client:          'AbbVie Inc.',
      therapeuticArea: 'Oncology',
      indication:      'Advanced or Metastatic DLL3-high Small Cell Lung Cancer',
      phase:           '3',
      status:          'ongoing',
      startDate:       new Date(),
      tenantId:        actor.tenantId,
    },
  })
  console.error(`✓ Project created: ${project.id}`)

  // Project member (so the admin can see it). projectRole must match the
  // literal string the visibility layer compares against — see
  // apps/api/src/modules/projects/visibility.ts PM_PROJECT_ROLE = 'Project Manager'.
  // A short code like 'PM' is accepted by the DB but hides the project from the sidebar.
  await prisma.projectMember.create({
    data: { projectId: project.id, userId: actorId, projectRole: 'Project Manager', addedBy: actorId },
  }).catch(err => console.warn(`project_member insert: ${err instanceof Error ? err.message : String(err)}`))

  // --- 2. Upload sources ---
  const manifest = JSON.parse(readFileSync(`${SOURCES_DIR}/source-map.json`, 'utf8')) as ManifestEntry[]
  const uploadIds: string[] = []
  for (const entry of manifest) {
    const path = `${SOURCES_DIR}/${entry.fileName}`
    const bytes = readFileSync(path)
    const md5 = createHash('md5').update(bytes).digest('hex')
    if (md5 !== entry.md5) { console.error(`✗ ${entry.fileName}: md5 mismatch (expected ${entry.md5}, got ${md5})`); continue }

    const key = blobKey('documents', `uploads/${projectId}/${new Date().toISOString().slice(0, 10)}`, 'pdf')
    writeBlob('documents', key, bytes)

    const text = await parsePdf(bytes)

    const upload = await prisma.documentUpload.create({
      data: {
        projectId:          projectId,
        uploadedBy:         actorId,
        blobKey:            key,
        fileName:           entry.fileName,
        title:              entry.title,
        fileSizeBytes:      bytes.length,
        contentType:        'application/pdf',
        virusScanStatus:    'passed',
        sourceCategory:     entry.category,
        sourceKind:         'evidence',
        status:             'confirmed',
        extractedText:      text,
        extractedTextChars: text.length,
      },
    })
    uploadIds.push(upload.id)
    console.error(`  ✓ uploaded ${entry.fileName} (${(bytes.length / 1024).toFixed(1)} KB, extracted ${text.length} chars) → ${upload.id}`)
  }

  // --- 3. Resolve the Protocol policy pin ---
  const policy = await prisma.policy.findFirst({
    where:  { moduleKey: 'A', docType: 'protocol', isCurrent: true, retiredAt: null },
    select: { id: true, version: true },
  })
  if (!policy) { console.error('No current Protocol policy — import protocol-build-plan-v5.cwplan first'); process.exit(1) }

  // Resolve the current approved AI Prompt pin (Part 11: documents stay nailed to the
  // prompt version that was approved at create time, regardless of later approvals).
  const aiPrompt = await prisma.aiPromptRecord.findFirst({
    where:   { docType: 'protocol', status: 'approved' },
    orderBy: { version: 'desc' },
    select:  { id: true, version: true },
  })

  // Resolve the current Protocol template (section skeleton source of truth).
  const template = await prisma.documentTemplate.findFirst({
    where:  { type: 'protocol', isCurrent: true, retiredAt: null },
    select: { id: true, sections: true },
  })
  if (!template) { console.error('No current Protocol template'); process.exit(1) }

  // --- 4. Create the Protocol document ---
  const document = await prisma.document.create({
    data: {
      projectId:                projectId,
      type:                     'protocol',
      title:                    'Protocol M16-289 — Reverse-engineered from source documents',
      therapeuticArea:          project.therapeuticArea,
      assigneeId:               actorId,
      templateId:               template.id,
      createdBy:                actorId,
      aiDraftState:             'pending',
      useBatchValidation:       true,                                // BATCH MODE ON
      policyVersionAtCreate:    policy.version,
      aiPromptRecordId:         aiPrompt?.id ?? null,
      aiPromptVersionAtCreate:  aiPrompt?.version ?? null,
      smePrompt:                'Draft a complete Phase 3 oncology protocol using the attached source documents. The study compares an investigational antibody-drug conjugate targeting DLL3 against topotecan in SCLC. Follow ICH E6(R3) GCP. Preserve exact numbers, dates, assay thresholds, and endpoint definitions from the sources — do not round or paraphrase quantitative facts.',
    },
  })
  console.error(`✓ Document created: ${document.id} (batch validation ON)`)

  // --- 5. Seed v0.1 sections from template ---
  const templateSections = (template.sections as unknown as Array<{ id: string; number: string; title: string }>) ?? []
  const version = await prisma.documentVersion.create({
    data: {
      documentId:    document.id,
      versionNumber: 'v0.1',
      label:         'Draft',
      contentHash:   createHash('sha256').update('').digest('hex'),
      isCurrent:     true,
      createdBy:     actorId,
    },
  })
  await prisma.document.update({ where: { id: document.id }, data: { currentVersionId: version.id } })

  const sectionData = templateSections.map(s => ({
    documentVersionId: version.id,
    sectionId:         s.id,
    sectionNumber:     s.number,
    sectionTitle:      s.title,
    contentHtml:       '',
    wordCount:         0,
    aiSpanCount:       0,
  }))
  if (sectionData.length > 0) {
    await prisma.sectionContent.createMany({ data: sectionData })
  }
  console.error(`✓ Seeded ${sectionData.length} section rows on v0.1`)

  // --- 6. Link sources to the document ---
  await prisma.documentSource.createMany({
    data: uploadIds.map(uploadId => ({
      documentId: document.id,
      uploadId,
      role:       'evidence',
      linkedBy:   actorId,
    })),
  })
  console.error(`✓ Linked ${uploadIds.length} sources to document`)

  // --- 7. Enqueue the drafter directly via BullMQ ---
  const redisUrl = process.env.REDIS_URL ?? process.env.QUEUE_REDIS_URL
  if (!redisUrl) {
    console.error('REDIS_URL / QUEUE_REDIS_URL not set — skipping enqueue. Draft was NOT started.')
  } else {
    const redis = createRedisConnection(redisUrl)
    const queue = new BullMqProducer(redis)
    const run = Date.now().toString()
    const { jobId } = await queue.enqueue('clinical.ai_initial_draft', {
      documentId:      document.id,
      versionId:       version.id,
      projectId,
      type:            'protocol',
      sourceUploadIds: uploadIds,
      assigneeId:      actorId,
      actorId,
      run,
    }, { jobId: `ai-initial-draft-${document.id}-${run}` })
    console.error(`✓ Enqueued clinical.ai_initial_draft — jobId=${jobId}, run=${run}`)
    await queue.close()
    redis.disconnect()
  }

  console.error('')
  console.error(JSON.stringify({ projectId: project.id, documentId: document.id, versionId: version.id, uploadIds }, null, 2))
}

main().catch(e => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
