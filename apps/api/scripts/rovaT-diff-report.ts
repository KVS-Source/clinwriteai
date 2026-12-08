#!/usr/bin/env tsx
// After the Rova-T drafter + validator have completed on the test document
// created by rovaT-setup.ts, pull the generated sections and compare them
// against the original Rova-T protocol. Emit a per-section gap report with:
//   - total chars + TBD-marker count per section
//   - presence of key Rova-T fact probes (drug name, dose, endpoints, etc.)
//   - a provenance pointer (which source doc should have supplied the content)
//   - classification: OK | THIN | MISSING_FACT | TBD | EMPTY
//
// Run on demo: npx tsx apps/api/scripts/rovaT-diff-report.ts --document <id>

import { writeFileSync } from 'node:fs'
import { PrismaClient } from '@prisma/client'

const args = new Map<string, string>()
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!, process.argv[i + 1] ?? '')

const documentId = args.get('--document')
if (!documentId) { console.error('Usage: rovaT-diff-report --document <id>'); process.exit(1) }

const prisma = new PrismaClient()

// Facts the original protocol contains that a well-drafted reproduction should also contain.
// Keyed by section number prefix so each probe lands on the section that owns it.
const FACT_PROBES: Array<{ sectionPrefix: string; label: string; probes: string[]; sourceFile: string }> = [
  { sectionPrefix: '1', label: 'Title / Synopsis',
    probes: ['Rovalpituzumab', 'TAHOE', 'M16-289', 'DLL3', 'topotecan', 'Phase 3'],
    sourceFile: 'IB_RovalpituzumabTesirine_v4.pdf + PriorProtocol_M16-289_v1_Original.pdf' },
  { sectionPrefix: '3', label: 'Background / Rationale',
    probes: ['Small Cell Lung Cancer', 'DLL3', 'standard of care'],
    sourceFile: 'SCLC_DLL3_LandscapeReview.pdf' },
  { sectionPrefix: '4', label: 'Objectives',
    probes: ['overall survival', 'progression', 'response', 'quality of life'],
    sourceFile: 'SAP_M16-289_Draft.pdf' },
  { sectionPrefix: '5', label: 'Study Design / Treatments',
    probes: ['randomi', '2:1', '0.3 mg/kg', '1.5 mg', 'dexamethasone', 'cycle'],
    sourceFile: 'IB_RovalpituzumabTesirine_v4.pdf + Topotecan_USPI_Label_Extract.pdf' },
  { sectionPrefix: '6', label: 'Safety / Complaints',
    probes: ['adverse event', 'serious', 'CTCAE', 'pregnancy'],
    sourceFile: 'IDMC_SafetyReport_RovaT_M16-289.pdf + Response_Toxicity_Criteria_CTCAE_RECIST.pdf' },
  { sectionPrefix: '8', label: 'Statistical Methods',
    probes: ['overall survival', 'PFS', 'sample size', 'Type I', 'hazard ratio'],
    sourceFile: 'SAP_M16-289_Draft.pdf' },
]

function countTbds(html: string): number {
  const m = html.match(/\[TBD/g)
  return m?.length ?? 0
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim()
}

interface Row {
  sectionNumber: string
  sectionTitle:  string
  chars:         number
  words:         number
  tbds:          number
  aiConfidence:  number | null
  aiFlags:       string[]
  probeHits:     string[]
  probeMisses:   string[]
  expectedSource: string
  classification: 'OK' | 'THIN' | 'MISSING_FACT' | 'TBD' | 'EMPTY'
}

async function main() {
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { id: true, type: true, title: true, aiDraftState: true, aiLastPassNumber: true, aiConfidenceOverall: true, currentVersionId: true, useBatchValidation: true, createdAt: true },
  })
  if (!doc) throw new Error(`Document ${documentId} not found`)
  console.log(`Document: ${doc.title}`)
  console.log(`State:    ${doc.aiDraftState} · last pass: ${doc.aiLastPassNumber ?? 'none'} · confidence: ${doc.aiConfidenceOverall ?? 'none'}`)
  console.log(`Batch:    ${doc.useBatchValidation}`)
  console.log('')

  const sections = await prisma.sectionContent.findMany({
    where:   { documentVersionId: doc.currentVersionId! },
    orderBy: { sectionNumber: 'asc' },
    select:  { sectionNumber: true, sectionTitle: true, contentHtml: true, aiConfidence: true, aiFlags: true },
  })

  const rows: Row[] = []
  let totalTbds = 0
  let totalChars = 0
  const classify = (plain: string, tbds: number, hits: number, total: number): Row['classification'] => {
    if (plain.length < 50) return 'EMPTY'
    if (tbds > 0) return 'TBD'
    if (total > 0 && hits / total < 0.5) return 'MISSING_FACT'
    if (plain.length < 200) return 'THIN'
    return 'OK'
  }

  for (const s of sections) {
    const plain = stripHtml(s.contentHtml)
    const tbds = countTbds(s.contentHtml)
    totalTbds += tbds
    totalChars += plain.length
    // pick the probe set whose sectionPrefix matches the start of sectionNumber
    const bucket = FACT_PROBES.find(p =>
      s.sectionNumber === p.sectionPrefix ||
      s.sectionNumber.startsWith(`${p.sectionPrefix}.`) ||
      s.sectionNumber.startsWith(`§${p.sectionPrefix}.`) ||
      s.sectionNumber.replace(/^§/, '').startsWith(`${p.sectionPrefix}.`))
    const probes = bucket?.probes ?? []
    const probeHits:   string[] = []
    const probeMisses: string[] = []
    for (const p of probes) {
      if (plain.toLowerCase().includes(p.toLowerCase())) probeHits.push(p); else probeMisses.push(p)
    }
    rows.push({
      sectionNumber:  s.sectionNumber,
      sectionTitle:   s.sectionTitle,
      chars:          plain.length,
      words:          plain.split(/\s+/).filter(Boolean).length,
      tbds,
      aiConfidence:   s.aiConfidence,
      aiFlags:        s.aiFlags,
      probeHits,
      probeMisses,
      expectedSource: bucket?.sourceFile ?? '—',
      classification: classify(plain, tbds, probeHits.length, probes.length),
    })
  }

  // Report summary
  const by: Record<Row['classification'], number> = { OK: 0, THIN: 0, MISSING_FACT: 0, TBD: 0, EMPTY: 0 }
  for (const r of rows) by[r.classification]++

  console.log('--- Section tally ---')
  console.log(`Total sections:        ${rows.length}`)
  console.log(`Total chars drafted:   ${totalChars.toLocaleString()}`)
  console.log(`Total [TBD markers:   ${totalTbds}`)
  console.log('')
  console.log('--- Classification ---')
  for (const [k, v] of Object.entries(by)) console.log(`  ${k.padEnd(14)} ${String(v).padStart(3)}`)
  console.log('')

  console.log('--- Per-section ---')
  for (const r of rows) {
    const m = `${r.sectionNumber.padEnd(8)} ${r.sectionTitle.slice(0, 50).padEnd(50)} chars=${String(r.chars).padStart(5)}  tbds=${String(r.tbds).padStart(2)}  conf=${String(r.aiConfidence ?? '-').padStart(3)}  [${r.classification}]`
    console.log(m)
    if (r.probeMisses.length > 0) console.log(`         missing facts: ${r.probeMisses.join(', ')}  (expected source: ${r.expectedSource})`)
    if (r.aiFlags.length > 0) console.log(`         ai flags: ${r.aiFlags.join(', ')}`)
  }

  // JSON dump for later tooling
  writeFileSync('/tmp/rovaT-diff-report.json', JSON.stringify({
    documentId: doc.id,
    state:      doc.aiDraftState,
    lastPass:   doc.aiLastPassNumber,
    confidence: doc.aiConfidenceOverall,
    batch:      doc.useBatchValidation,
    totalTbds,
    totalChars,
    classification: by,
    rows,
  }, null, 2))
  console.log('\nFull JSON written to /tmp/rovaT-diff-report.json')
}

main().catch(e => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
