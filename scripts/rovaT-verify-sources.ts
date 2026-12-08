#!/usr/bin/env tsx
// Round-trip fidelity check for the 10 Rova-T source PDFs. For each:
//   1. Parse the PDF back to text with the same pdf-parse the distiller
//      uses (apps/api/src/.../extract-text.ts path).
//   2. Verify the extracted character count passes the current
//      LOW_TEXT_WARN_CHARS=2000 threshold — anything shorter would fire
//      the upload-wizard warning we just added.
//   3. Spot-check that KEY facts from the source-map ranges are present in
//      the extracted text (not lost to WinAnsi transliteration).
//
// Run: npx tsx scripts/rovaT-verify-sources.ts

import { readFileSync } from 'node:fs'

interface ManifestEntry {
  key: string
  category: string
  fileName: string
  title: string
  sizeMB: number
  md5: string
  ranges: Array<{ label: string; lines: string }>
}

// Each source must contain these verbatim strings (post-transliteration)
// in its extracted text. The strings are drawn directly from the Rova-T
// protocol so the check also validates that the right line ranges were
// sliced. Keep each probe short + specific — long multi-line strings get
// broken by wrap.
const FACT_PROBES: Record<string, string[]> = {
  ib: [
    'Rovalpituzumab tesirine',
    'DLL3',
    'SC16LD6.5',
    '0.3 mg/kg',
    'dexamethasone',
  ],
  csr: [
    'Rovalpituzumab tesirine',
    'DLL3',
    'topotecan',
  ],
  label: [
    'Topotecan',
    'Arm B',
    '1.5 mg',   // full "1.5 mg/m²" can cross a wrap boundary; the dose + unit prefix is the stable probe
  ],
  lab_data: [
    'DLL3',
    'immunohistochemistry',
    'inclusion',
  ],
  sap: [
    'overall survival',
    'PFS',                   // source renders as "Progression-free survival (PFS)"
    'Type I Error',
    'Sample Size',
  ],
  protocol: [
    'Amendment',
    'Original',
    'Study Design',
  ],
  publication: [
    'Small Cell Lung Cancer',
    'DLL3',
    'standard',
  ],
  safety_report: [
    'IDMC',
    'enrollment',
    'overall survival',
  ],
  publication_pro: [
    'Patient Reported Outcomes',
    'quality of life',
  ],
  regulatory: [
    'RECIST',
    'CTCAE',
    'adverse event',
  ],
}

async function parsePdf(path: string): Promise<{ pages: number; text: string }> {
  const { PDFParse } = await import('pdf-parse') as unknown as {
    PDFParse: new (opts: { data: Uint8Array }) => {
      getText(opts: { pageJoiner: string }): Promise<{ pages: Array<{ text: string }> }>
      destroy(): Promise<void>
    }
  }
  const buf = readFileSync(path)
  const parser = new PDFParse({ data: new Uint8Array(buf) })
  const r = await parser.getText({ pageJoiner: '\n' }).finally(() => parser.destroy())
  const text = r.pages.map(p => p.text).join('\n')
  return { pages: r.pages.length, text }
}

const LOW_TEXT_WARN_CHARS = 2000   // matches source-inspect.ts

async function main() {
  const manifest = JSON.parse(readFileSync('docs/colombia/sources/source-map.json', 'utf8')) as ManifestEntry[]
  const report: Array<Record<string, unknown>> = []
  let fails = 0

  for (const entry of manifest) {
    const path = `docs/colombia/sources/${entry.fileName}`
    const parsed = await parsePdf(path)
    const probes = FACT_PROBES[entry.key] ?? []
    const missing = probes.filter(p => !parsed.text.toLowerCase().includes(p.toLowerCase()))
    const passesLowText = parsed.text.length >= LOW_TEXT_WARN_CHARS
    const ok = missing.length === 0 && passesLowText
    if (!ok) fails++
    report.push({
      key:        entry.key,
      category:   entry.category,
      fileName:   entry.fileName,
      pdfPages:   parsed.pages,
      pdfChars:   parsed.text.length,
      passesLowTextThreshold: passesLowText,
      missingProbes: missing,
      result: ok ? 'PASS' : 'FAIL',
    })
    const marker = ok ? '✓' : '✗'
    const extra  = missing.length ? ` missing: [${missing.join(', ')}]` : ''
    const warn   = passesLowText ? '' : ` LOW_TEXT (${parsed.text.length} < ${LOW_TEXT_WARN_CHARS})`
    console.log(`${marker} ${entry.fileName} — pages=${parsed.pages} chars=${parsed.text.length}${warn}${extra}`)
  }

  console.log(`\n=== ${fails === 0 ? 'ALL PASS' : `${fails} FAILED`} ===`)
  if (fails > 0) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
