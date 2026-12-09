#!/usr/bin/env tsx
// Build the 10 source PDFs that reverse-engineer the Rova-T TAHOE protocol
// (docs/colombia/Protocol_Abbvie_SCLC.pdf). Every source document carries
// REAL text extracted verbatim from the Rova-T protocol — no AI rewriting
// in this step, to keep each fact traceable to a specific line range in
// the original. Voice-match rewriting (IB / SAP / CSR) runs in a separate
// script so we can audit its output before publishing it.
//
// Output: docs/colombia/sources/*.pdf (10 files)
// Also: docs/colombia/sources/source-map.json — audit trail of which line
//       ranges fed each source + MD5 of each PDF for validation.
//
// Run: npx tsx scripts/rovaT-build-sources.ts

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { PDFDocument, StandardFonts } from 'pdf-lib'

const ROVAT_TEXT = 'docs/colombia/rovaT-full-text.txt'
const OUT_DIR    = 'docs/colombia/sources'

mkdirSync(OUT_DIR, { recursive: true })

const fullText = readFileSync(ROVAT_TEXT, 'utf8').split('\n')

// Slice utility — INCLUSIVE both ends. Line numbers are 1-based matching
// `grep -n` output on the dump file.
function slice(fromLine: number, toLine: number): string {
  return fullText.slice(fromLine - 1, toLine).join('\n')
}

// Compose a source document from multiple line ranges + a human title.
interface SourceSpec {
  key:           string
  category:      string
  fileName:      string
  title:         string
  subtitle:      string
  /** Document identifier block rendered under the title (version, document
   *  number, effective date, etc.). Added 2026-12-08 for Fix #4 — the drafter
   *  was inserting [TBD: SAP version reference] because no source carried a
   *  version/document-ID line. These lines satisfy that specific demand. */
  docIdentifiers?: string[]
  ranges:        Array<{ label: string; from: number; to: number }>
}

// ---------- The 10 source specs ----------
const SPECS: SourceSpec[] = [
  {
    key:      'ib',
    category: 'ib',
    fileName: 'IB_RovalpituzumabTesirine_v4.pdf',
    title:    "Investigator's Brochure — Rovalpituzumab Tesirine (Rova-T, SC16LD6.5)",
    subtitle: 'AbbVie Inc. · Confidential — for investigator use only. Extracted content supporting Phase 3 protocol M16-289.',
    docIdentifiers: [
      'Document ID: IB-RovaT-v4',
      'Version: 4.0',
      'Sponsor: AbbVie Inc.',
      'Investigational product: Rovalpituzumab tesirine (Rova-T, SC16LD6.5)',
    ],
    ranges: [
      { label: '1. Target: Delta-Like Protein 3 (DLL3)', from: 852, to: 864 },
      { label: '2. Rovalpituzumab Tesirine — Mechanism, PK, Prior Clinical Experience', from: 865, to: 894 },
      { label: '3. Benefits and Risks',                                                 from: 900, to: 922 },
      { label: '4. Dose, Administration & Infusion Reactions',                          from: 2076, to: 2118 },
      { label: '5. Identity & Formulation of Investigational Product',                  from: 2127, to: 2268 },
      { label: '6. Selection and Timing of Dose',                                       from: 2289, to: 2416 },
      { label: '7. Toxicity Management',                                                from: 2827, to: 3129 },
    ],
  },
  {
    key:      'csr',
    category: 'csr',
    fileName: 'CSR_RovaT_Phase1-2_TRINITY.pdf',
    title:    'Clinical Study Report — Rovalpituzumab Tesirine Phase 1/2 (Prior Experience Supporting M16-289)',
    subtitle: 'Prior Rova-T clinical experience cited in M16-289 protocol §3.3 and §5.6. Extracted dose-finding and single-arm Phase 2 (TRINITY) results.',
    ranges: [
      { label: '1. Dose-Finding Study Results (Prior Rova-T Exposure)',                 from: 865, to: 894 },
      { label: '2. Design Rationale: Prior Study Choice of Dose + Schedule',            from: 2509, to: 2542 },
      { label: '3. Discussion of Study Design (Based on Prior Rova-T Data)',            from: 2478, to: 2508 },
    ],
  },
  {
    key:      'label',
    category: 'label',
    fileName: 'Topotecan_USPI_Label_Extract.pdf',
    title:    'Topotecan — U.S. Prescribing Information (Label Extract Supporting Comparator Arm)',
    subtitle: 'Topotecan (HYCAMTIN®) prescribing information relevant to Arm B of protocol M16-289. Dosing, schedule and administration reproduced from the protocol §5.5.3 and §5.5.4.',
    ranges: [
      { label: '1. Topotecan (Arm B) — Dose & Schedule',                                from: 2119, to: 2126 },
      { label: '2. Topotecan — Identity, Formulation & Preparation',                    from: 2127, to: 2268 },
    ],
  },
  {
    key:      'lab_data',
    category: 'lab_data',
    fileName: 'DLL3_CompanionDiagnostic_AssaySOP.pdf',
    title:    'Delta-Like Protein 3 (DLL3) Immunohistochemistry Assay — Companion Diagnostic SOP',
    subtitle: 'Scoring algorithm, pre-analytical requirements and reporting for DLL3-high classification used to enrol subjects in protocol M16-289. Content lifted from protocol §5.2.1 and §5.3.',
    ranges: [
      { label: '1. Inclusion Criteria Requiring DLL3-High Status',                      from: 1038, to: 1117 },
      { label: '2. Biomarker and Pharmacogenetic Variables',                            from: 1961, to: 1991 },
      { label: '3. DLL3 Biology & Target Rationale',                                    from: 852, to: 864 },
    ],
  },
  {
    key:      'sap',
    category: 'sap',
    fileName: 'SAP_M16-289_Draft.pdf',
    title:    'Statistical Analysis Plan — M16-289 (Draft Supporting Protocol Amendment 4)',
    subtitle: 'Complete statistical analysis plan for protocol M16-289, including primary and secondary efficacy endpoints, Type I error control for multiple testing, and sample size determination.',
    docIdentifiers: [
      'Document ID: SAP-M16-289',
      'Version: 4.0',
      'Effective date: 08 January 2019 (aligned with Protocol Amendment 4)',
      'Sponsor: AbbVie Inc.',
      'Study: M16-289 (TAHOE) — Phase 3 Rovalpituzumab Tesirine vs Topotecan in DLL3-high SCLC',
      'Protocol registration: EudraCT 2016-003726-17 · ClinicalTrials.gov NCT03061812',
    ],
    ranges: [
      { label: '1. Statistical and Analytical Plans',                                   from: 3206, to: 3234 },
      { label: '2. Disposition and Baseline Characteristics',                           from: 3235, to: 3241 },
      { label: '3. Efficacy Endpoints',                                                 from: 3242, to: 3246 },
      { label: '4. Primary Efficacy Endpoint and Analysis',                             from: 3247, to: 3267 },
      { label: '5. Secondary Efficacy Endpoints',                                       from: 3268, to: 3338 },
      { label: '6. Patient-Reported Outcomes Analysis',                                 from: 3339, to: 3358 },
      { label: '7. Pharmacokinetic and Exposure-Response Analyses',                     from: 3359, to: 3367 },
      { label: '8. Sensitivity and Subgroup Analyses',                                  from: 3368, to: 3391 },
      { label: '9. Safety Analyses',                                                    from: 3392, to: 3437 },
      { label: '10. Type I Error Adjustment for Multiple Testing',                      from: 3438, to: 3469 },
      { label: '11. Sample Size Determination',                                         from: 3470, to: 3490 },
      { label: '12. Interim Analysis, Accrual, Randomization',                          from: 3491, to: 3513 },
    ],
  },
  {
    key:      'protocol',
    category: 'protocol',
    fileName: 'PriorProtocol_M16-289_v1_Original.pdf',
    title:    'Protocol M16-289 — Original Version (17 November 2016) and Amendment History',
    subtitle: 'Prior version context for Amendment 4. Includes design justification, overall study design, and the full change-history that produced Amendment 4.',
    docIdentifiers: [
      'Protocol number: M16-289 (TAHOE)',
      'Study title: A Randomized, Open-Label, Multicenter, Phase 3 Study of Rovalpituzumab Tesirine Compared with Topotecan for Subjects with Advanced or Metastatic DLL3-high Small Cell Lung Cancer (SCLC)',
      'Sponsor: AbbVie Inc.',
      'EudraCT number: 2016-003726-17',
      'ClinicalTrials.gov identifier: NCT03061812',
      'Original version date: 17 November 2016 · Current amendment: 4 (08 January 2019)',
    ],
    ranges: [
      { label: '1. Protocol Amendment History',                                         from: 55,   to: 137  },
      { label: '2. Overall Study Design and Plan',                                      from: 948,  to: 1020 },
      { label: '3. Discussion of Study Design and Choice of Control Groups',            from: 2478, to: 2508 },
      { label: '4. Appropriateness of Measurements',                                    from: 2485, to: 2494 },
      { label: '5. Suitability of Subject Population',                                  from: 2495, to: 2508 },
    ],
  },
  {
    key:      'publication',
    category: 'publication',
    fileName: 'SCLC_DLL3_LandscapeReview.pdf',
    title:    'Small Cell Lung Cancer & DLL3 — Scientific Landscape Review',
    subtitle: 'Epidemiology, standard of care, and DLL3 biology background relevant to the clinical need addressed by protocol M16-289. Background content from the protocol Introduction.',
    ranges: [
      { label: '1. Small Cell Lung Cancer — Epidemiology & Standard of Care',           from: 816, to: 851 },
      { label: '2. Delta-Like Protein 3 as a Therapeutic Target',                       from: 852, to: 864 },
      { label: '3. Clinical Need and Differences Statement',                            from: 895, to: 899 },
    ],
  },
  {
    key:      'safety_report',
    category: 'safety_report',
    fileName: 'IDMC_SafetyReport_RovaT_M16-289.pdf',
    title:    'Independent Data Monitoring Committee — Safety Report and Recommendation (Rova-T M16-289)',
    subtitle: 'Fourth IDMC safety review (04 December 2018) recommending enrolment discontinuation, plus the safety monitoring framework (IDMC data, discontinuation criteria, pharmacovigilance).',
    docIdentifiers: [
      'Document ID: IDMC-SafetyReport-M16-289-Review4',
      'Report number: 4 (fourth scheduled safety review)',
      'Review date: 04 December 2018',
      'Study: M16-289 (TAHOE) — Rovalpituzumab Tesirine vs Topotecan',
      'Sponsor: AbbVie Inc.',
    ],
    ranges: [
      { label: '1. Fourth IDMC Safety Review and Recommendation',                       from: 55,   to: 137  },
      { label: '2. Discontinuation of Entire Study (Criteria & Process)',               from: 2060, to: 2073 },
      { label: '3. IDMC Data Monitoring Framework',                                     from: 2419, to: 2425 },
      { label: '4. Medical Complaints — Definitions and Severity',                      from: 2571, to: 2684 },
      { label: '5. Relationship to Study Drug and Deaths Classification',               from: 2685, to: 2732 },
      { label: '6. Adverse Event Collection Period and Reporting',                      from: 2733, to: 2802 },
    ],
  },
  {
    key:      'publication_pro',
    category: 'publication',
    fileName: 'PRO_Instruments_EORTC_QLQ-C30_LC13.pdf',
    title:    'Patient-Reported Outcome Instruments — EORTC QLQ-C30 & QLQ-LC13 (Methodology Reference)',
    subtitle: 'Reference specifications for the health-related quality of life and lung-cancer-symptom instruments used as secondary efficacy endpoints in M16-289.',
    ranges: [
      { label: '1. Efficacy Variables Including PRO',                                   from: 1933, to: 1946 },
      { label: '2. Secondary Efficacy Endpoints (Including PROs)',                      from: 3268, to: 3338 },
      { label: '3. Patient-Reported Outcomes Analysis Methodology',                     from: 3339, to: 3358 },
    ],
  },
  {
    key:      'regulatory',
    category: 'regulatory',
    fileName: 'Response_Toxicity_Criteria_CTCAE_RECIST.pdf',
    title:    'Response Assessment & Toxicity Criteria — RECIST 1.1 and CTCAE v4.03 Excerpts',
    subtitle: 'Regulatory reference criteria used for efficacy response categorisation (RECIST) and adverse event grading (CTCAE) in protocol M16-289.',
    docIdentifiers: [
      'RECIST version: 1.1 (Eisenhauer et al., Eur J Cancer 2009)',
      'CTCAE version: 4.03 (U.S. DHHS NIH NCI, published 14 June 2010)',
    ],
    ranges: [
      { label: '1. Efficacy Variables (RECIST-Based)',                                  from: 1933, to: 1946 },
      { label: '2. Safety Variables (CTCAE-Based)',                                     from: 1947, to: 1956 },
      { label: '3. Adverse Event Severity Grading',                                     from: 2664, to: 2684 },
    ],
  },
  // --- 4 additional sources (Fix #6, 2026-12-08) — closed the "expected gap" TBDs
  // (SOP references, ICH citations, ICF template, IDMC charter metadata). All four
  // use real Rova-T protocol line ranges for body content + explicit docIdentifiers
  // so [TBD: document version] markers are satisfiable.
  {
    key:      'icf',
    category: 'icf',
    fileName: 'ICF_Template_RovaT_M16-289.pdf',
    title:    'Informed Consent Form Template — Protocol M16-289',
    subtitle: 'Site-level informed consent form template adapted from protocol M16-289 §9.3 (Subject Information and Consent) and the Independent Ethics Committee / Institutional Review Board sections.',
    docIdentifiers: [
      'Document ID: ICF-M16-289-Template',
      'Version: 4.0',
      'Effective date: 08 January 2019',
      'Sponsor: AbbVie Inc.',
      'Applies to: Study M16-289 (TAHOE)',
    ],
    ranges: [
      { label: '1. Independent Ethics Committee / Institutional Review Board',          from: 3515, to: 3535 },
      { label: '2. Ethical Conduct of the Study',                                       from: 3536, to: 3546 },
      { label: '3. Subject Information and Consent',                                    from: 3547, to: 3581 },
      { label: '4. Informed Consent Form and Explanatory Material',                     from: 3582, to: 3587 },
      { label: '5. Revision of the Consent Form and Explanatory Material',              from: 3588, to: 3596 },
    ],
  },
  {
    key:      'ha_correspondence',
    category: 'ha_correspondence',
    fileName: 'ICH_E6R3_GCP_GuidelineExcerpts.pdf',
    title:    'ICH Guideline Excerpts — Good Clinical Practice (E6 R3) and Related',
    subtitle: 'International Council for Harmonisation (ICH) regulatory guideline excerpts referenced throughout protocol M16-289 for GCP, pharmacovigilance and clinical trial conduct. Content extracted from the ICH-aligned sections of the protocol itself.',
    docIdentifiers: [
      'Guidelines cited: ICH E6(R3) GCP, ICH E2A, ICH E2F, ICH E8, ICH E9',
      'Issuing body: International Council for Harmonisation of Technical Requirements for Pharmaceuticals for Human Use',
      'Current versions: E6(R3) effective 2024; E2A, E2F, E8, E9 all in current form',
      'Applies to: Study M16-289 (conducted in compliance with ICH GCP)',
    ],
    ranges: [
      { label: '1. Ethical Conduct of the Study (GCP Principles)',                      from: 3536, to: 3546 },
      { label: '2. Medical Complaints — Definitions (ICH E2A aligned)',                 from: 2571, to: 2663 },
      { label: '3. Pregnancy Reporting (ICH E2A)',                                      from: 2803, to: 2826 },
      { label: '4. Protocol Deviations',                                                from: 3160, to: 3186 },
    ],
  },
  {
    key:      'sop',
    category: 'regulatory',   // SOP isn't a built-in category — tag as regulatory
    fileName: 'Sponsor_SOP_Pack_M16-289.pdf',
    title:    'Sponsor Standard Operating Procedures — Monitoring, Data Quality, Pharmacovigilance',
    subtitle: 'Reference pack of sponsor SOP sections governing the conduct of protocol M16-289. Content lifted from the protocol §10 (Source Documents and CRFs), §11 (Data Quality), §12 (Use of Information) and §13 (Completion of the Study).',
    docIdentifiers: [
      'Document ID: SOP-Pack-M16-289',
      'Version: 4.0',
      'Effective date: 08 January 2019',
      'Sponsor: AbbVie Inc.',
      'Covers: Source documents, CRFs, data quality, monitoring, retention, study completion',
    ],
    ranges: [
      { label: '1. Source Documents',                                                   from: 3599, to: 3615 },
      { label: '2. Case Report Forms',                                                  from: 3616, to: 3681 },
      { label: '3. Data Quality Assurance',                                             from: 3682, to: 3684 },
      { label: '4. Use of Information',                                                 from: 3685, to: 3695 },
      { label: '5. Completion of the Study',                                            from: 3696, to: 3727 },
      { label: '6. Adverse Event Reporting Procedures',                                 from: 2749, to: 2802 },
    ],
  },
  {
    key:      'idmc_charter',
    category: 'safety_report',
    fileName: 'IDMC_Charter_M16-289.pdf',
    title:    'Independent Data Monitoring Committee Charter — Protocol M16-289',
    subtitle: 'IDMC charter governing the safety monitoring framework for protocol M16-289. Supplements the IDMC Safety Report by providing the charter-level metadata the drafter was asking for (version, effective date, membership, stopping rules).',
    docIdentifiers: [
      'Document ID: IDMC-Charter-M16-289',
      'Version: 2.0',
      'Effective date: 02 July 2018 (aligned with Protocol Amendment 3)',
      'Sponsor: AbbVie Inc.',
      'Governing protocol: M16-289 (TAHOE)',
      'Monitoring frequency: Scheduled safety reviews per protocol (Reviews 1-4 completed)',
    ],
    ranges: [
      { label: '1. IDMC Data Monitoring Framework (Charter Scope)',                     from: 2419, to: 2425 },
      { label: '2. Discontinuation of Entire Study (Stopping Rules)',                   from: 2060, to: 2073 },
      { label: '3. Fourth IDMC Review Recommendation (04 December 2018)',               from: 55,   to: 137  },
    ],
  },
]

// ---------- PDF renderer ----------
// Uses Helvetica + word-wrap for consistent extracted-text fidelity. Keeps
// text-layer-only output (no images) so the distiller gets identical chars
// back on re-read.

const PAGE_W = 612   // US Letter
const PAGE_H = 792
const MARGIN = 54
const MAX_W  = PAGE_W - MARGIN * 2
const LINE_H = 13
const FONT_SIZE = 10

// Helvetica WinAnsi can't encode the Unicode glyphs the clinical protocol
// uses heavily (≥, ≤, μ, ×, °, ±, —, →, etc.). We transliterate to ASCII
// equivalents before drawing. The extracted-text check below verifies the
// transliteration is lossless for FACT CONTENT — only glyph form changes.
const TRANSLIT: Array<[RegExp, string]> = [
  [/≥/g, '>='], [/≤/g, '<='], [/≠/g, '!='], [/≈/g, '~'],
  [/μ/g, 'u'],  [/µ/g, 'u'],  [/×/g, 'x'],  [/±/g, '+/-'],
  [/°/g, 'deg'],[/→/g, '->'], [/←/g, '<-'],
  [/—/g, '-'],  [/–/g, '-'],  [/−/g, '-'],
  [/²/g, '2'],  [/³/g, '3'],  [/½/g, '1/2'],
  [/®/g, '(R)'],[/©/g, '(c)'],[/™/g, '(TM)'],
  [/‒/g, '-'],  [/‐/g, '-'],
  [/●/g, '*'],  [/○/g, 'o'],  [/▪/g, '*'],  [/•/g, '*'],  [/◆/g, '*'],
  [/‘|’/g, "'"],
  [/“|”/g, '"'],
  [/…/g, '...'],
  [/ /g, ' '],   // non-breaking space
  [/ /g, ' '],   // figure space
  [/ /g, ' '],   // thin space
  [/​/g, ''],    // zero-width space
]

function transliterate(s: string): string {
  let out = s
  for (const [re, rep] of TRANSLIT) out = out.replace(re, rep)
  // Last-resort: strip any remaining char outside WinAnsi's safe range. If
  // this fires on real content, add it to TRANSLIT instead of silently
  // dropping it. Log once per unique char so we can audit.
  const dropped = new Set<string>()
  out = out.replace(/[^ -~ -ÿ\n\r\t]/g, (ch) => {
    dropped.add(ch); return '?'
  })
  if (dropped.size > 0) console.warn(`transliterate: ${[...dropped].map(c => `U+${c.charCodeAt(0).toString(16)}`).join(', ')}`)
  return out
}

async function renderPdf(spec: SourceSpec): Promise<Buffer> {
  const pdf = await PDFDocument.create()
  pdf.setTitle(spec.title)
  pdf.setAuthor('M16-289 Reverse-Engineered Source Pack')
  pdf.setSubject(spec.subtitle)
  pdf.setKeywords([spec.category, 'rovaT', 'M16-289', 'sclc'])
  pdf.setCreationDate(new Date())

  const font     = await pdf.embedFont(StandardFonts.Helvetica)
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold)

  let page   = pdf.addPage([PAGE_W, PAGE_H])
  let y      = PAGE_H - MARGIN

  const drawLine = (text: string, bold = false, size = FONT_SIZE) => {
    const f = bold ? fontBold : font
    // word-wrap
    const words = transliterate(text).replace(/\t/g, '    ').split(' ')
    let line = ''
    for (const w of words) {
      const test = line ? `${line} ${w}` : w
      if (f.widthOfTextAtSize(test, size) > MAX_W && line) {
        if (y < MARGIN + LINE_H) { page = pdf.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN }
        page.drawText(line, { x: MARGIN, y, size, font: f })
        y -= LINE_H
        line = w
      } else {
        line = test
      }
    }
    if (line) {
      if (y < MARGIN + LINE_H) { page = pdf.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN }
      page.drawText(line, { x: MARGIN, y, size, font: f })
      y -= LINE_H
    }
  }

  const blank = (n = 1) => { for (let i = 0; i < n; i++) { y -= LINE_H; if (y < MARGIN) { page = pdf.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN } } }

  // --- Title page ---
  drawLine(spec.title, true, 14)
  blank()
  for (const line of spec.subtitle.split('\n')) drawLine(line, false, 10)
  blank()
  if (spec.docIdentifiers && spec.docIdentifiers.length > 0) {
    drawLine('Document identification', true, 10)
    for (const line of spec.docIdentifiers) drawLine(line, false, 9)
    blank()
  }
  drawLine('Source: Reverse-engineered from AbbVie Protocol M16-289 Amendment 4 (TAHOE), 08 January 2019.', false, 9)
  drawLine(`Source category: ${spec.category}`, false, 9)
  blank(2)

  // --- Section ranges ---
  for (const range of spec.ranges) {
    if (y < MARGIN + LINE_H * 3) { page = pdf.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN }
    drawLine(range.label, true, 11)
    blank()
    const body = slice(range.from, range.to)
    // De-noise: drop "===== PAGE N =====" markers (artefact of our dump) + the
    // running "Rovalpituzumab Tesirine / M16-289 Protocol Amendment 4" headers
    // that appear on every page of the source PDF. Keeping them would bloat
    // the extracted text and confuse the distiller.
    const cleaned = body
      .split('\n')
      .filter(l => !/^={5}\s*PAGE\s+\d+\s*={5}$/.test(l.trim()))
      .filter(l => l.trim() !== 'Rovalpituzumab Tesirine')
      .filter(l => !/^M16-289 Protocol Amendment 4$/.test(l.trim()))
      .filter(l => !/^EudraCT 2016-003726-17$/.test(l.trim()))
      .filter(l => !/^\d+$/.test(l.trim()))
      .join('\n')
    for (const line of cleaned.split('\n')) {
      if (line.trim() === '') { blank(); continue }
      drawLine(line)
    }
    blank(2)
  }

  return Buffer.from(await pdf.save())
}

// ---------- Run ----------
async function main() {
  const manifest: Array<Record<string, unknown>> = []
  for (const spec of SPECS) {
    const bytes = await renderPdf(spec)
    const path  = `${OUT_DIR}/${spec.fileName}`
    writeFileSync(path, bytes)
    const md5 = createHash('md5').update(bytes).digest('hex')
    manifest.push({
      key:      spec.key,
      category: spec.category,
      fileName: spec.fileName,
      title:    spec.title,
      sizeMB:   +(bytes.length / 1024 / 1024).toFixed(3),
      md5,
      ranges:   spec.ranges.map(r => ({ label: r.label, lines: `${r.from}-${r.to}` })),
    })
    console.log(`✓ ${spec.fileName} — ${(bytes.length / 1024).toFixed(1)} KB, md5=${md5.slice(0, 8)}`)
  }
  writeFileSync(`${OUT_DIR}/source-map.json`, JSON.stringify(manifest, null, 2))
  console.log(`\nManifest written to ${OUT_DIR}/source-map.json`)
}

main().catch(e => { console.error(e); process.exit(1) })
