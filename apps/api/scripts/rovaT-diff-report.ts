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
// Mapped to the ACTUAL template section numbers the drafter uses (migration-53 Protocol
// template), not the Rova-T original's numbering. Each probe lands on the SPECIFIC
// section where that fact belongs — probe-in-intro = false positive, we've been careful
// to put study-identity probes on §1/§1.1 (Protocol Summary / Synopsis), dose probes on
// §6.1 Trial Intervention (not §5 Study Population), etc.
//
// Match rule: the row with the longest sectionNumber matching the actual section wins
// (so §8.1 matches 8.1 but §8 only matches top-level "8").
const FACT_PROBES: Array<{ sectionNumber: string; label: string; probes: string[]; sourceFile: string }> = [
  // Front-matter / summary — drug name + study id + registry numbers + comparator
  { sectionNumber: '1',    label: 'Protocol Summary',
    probes: ['Rovalpituzumab', 'M16-289', 'TAHOE', 'DLL3', 'Phase 3'],
    sourceFile: 'IB + PriorProtocol' },
  { sectionNumber: '1.1',  label: 'Protocol Synopsis',
    probes: ['Rovalpituzumab', 'topotecan', '600', 'overall survival', '2:1'],
    sourceFile: 'PriorProtocol + SAP' },
  { sectionNumber: 'i',    label: 'Title page',
    probes: ['Rovalpituzumab', 'M16-289', 'AbbVie', 'TAHOE'],
    sourceFile: 'PriorProtocol' },

  // Background — SCLC epidemiology, DLL3 biology
  { sectionNumber: '2.1',  label: 'Background',
    probes: ['Small Cell Lung Cancer', 'DLL3'],
    sourceFile: 'SCLC_DLL3_LandscapeReview' },
  { sectionNumber: '2.2',  label: 'Investigational Product Overview',
    probes: ['Rovalpituzumab', 'DLL3', 'antibody-drug conjugate'],
    sourceFile: 'IB' },
  { sectionNumber: '2.3',  label: 'Benefit-Risk Assessment',
    probes: ['benefit', 'risk'],
    sourceFile: 'IB (Benefits and Risks)' },

  // Objectives & endpoints — OS primary + PFS/ORR/CBR/PRO secondary
  { sectionNumber: '3.1',  label: 'Primary Objective & Endpoint',
    probes: ['overall survival'],
    sourceFile: 'SAP' },
  { sectionNumber: '3.2',  label: 'Secondary & Exploratory Objectives',
    probes: ['progression', 'response', 'quality of life'],
    sourceFile: 'SAP + PRO instruments' },

  // Study population — eligibility
  { sectionNumber: '5.1',  label: 'Inclusion Criteria',
    probes: ['18 years', 'SCLC', 'DLL3', 'ANC', 'platelet'],
    sourceFile: 'PriorProtocol + DLL3 assay SOP' },
  { sectionNumber: '5.2',  label: 'Exclusion Criteria',
    probes: ['prior', 'chemotherapy'],
    sourceFile: 'PriorProtocol' },

  // Treatment — Arm A (Rova-T) + Arm B (topotecan) doses live here
  { sectionNumber: '6.1',  label: 'Trial Intervention (Arms + Doses)',
    probes: ['0.3 mg/kg', '1.5 mg', 'dexamethasone', 'Rovalpituzumab', 'topotecan'],
    sourceFile: 'IB (Rova-T) + Topotecan label' },
  { sectionNumber: '6.4',  label: 'Dose Modification and Discontinuation',
    probes: ['dose', 'reduction', 'discontinue'],
    sourceFile: 'IB (Toxicity Management)' },

  // Assessments — RECIST + CTCAE + PK/PD + PRO
  { sectionNumber: '7.1',  label: 'Efficacy Assessments',
    probes: ['RECIST', 'tumor', 'response'],
    sourceFile: 'Response/Toxicity Criteria' },
  { sectionNumber: '7.2',  label: 'Safety Assessments',
    probes: ['CTCAE', 'adverse event'],
    sourceFile: 'Response/Toxicity Criteria + IDMC safety' },
  { sectionNumber: '7.3',  label: 'PK/PD Assessments',
    probes: ['pharmacokinetic', 'Rovalpituzumab'],
    sourceFile: 'IB (PK)' },
  { sectionNumber: '7.4',  label: 'Patient-Reported Outcomes',
    probes: ['EORTC', 'QLQ', 'quality of life'],
    sourceFile: 'PRO instruments' },

  // AE / safety reporting
  { sectionNumber: '8.1',  label: 'AE and SAE Definitions',
    probes: ['adverse event', 'serious'],
    sourceFile: 'IDMC + CTCAE' },
  { sectionNumber: '8.4',  label: 'AESIs, Pregnancy and Overdose',
    probes: ['pregnancy', 'contraception'],
    sourceFile: 'IDMC + PriorProtocol' },
  { sectionNumber: '8.5',  label: 'Safety Oversight and Stopping Rules',
    probes: ['IDMC', 'independent'],
    sourceFile: 'IDMC Charter/Report' },

  // Statistics
  { sectionNumber: '10.1', label: 'Hypotheses and Sample Size',
    probes: ['sample size', '600', 'hazard ratio'],
    sourceFile: 'SAP' },
  { sectionNumber: '10.3', label: 'Primary Analysis',
    probes: ['overall survival', 'stratif'],
    sourceFile: 'SAP' },
  { sectionNumber: '10.4', label: 'Secondary and Exploratory Analyses',
    probes: ['progression', 'response'],
    sourceFile: 'SAP' },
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
    // Exact-section match only — fact probes land on the section that OWNS the fact,
    // not the parent (so §6.1 probes don't fire on §6 Intro). Longest match wins when
    // a subsection has no probe set of its own.
    const clean = s.sectionNumber.replace(/^§/, '')
    const bucket = FACT_PROBES.find(p => p.sectionNumber === clean)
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
