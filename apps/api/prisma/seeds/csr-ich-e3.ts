// Loaders for the ICH E3 CSR template + checklist.
//
// Single source of truth lives in docs/csr/:
//   docs/csr/csr-template-ich-e3.json   — wrapped envelope + 119 sections
//   docs/csr/csr-checklist-ich-e3.json  — 182 items across 21 groups (authoring/qc/approval)
//
// These loaders read the docs files so edits to the authoritative docs (which
// clients may also review) flow through to the deploy without a second copy
// to keep in sync. See protocol-ich-m11.template.json for the equivalent
// protocol pattern (which keeps its JSON inside this directory; the CSR
// variant points to docs/csr/ so the files are reviewable alongside the other
// GSK/ICH E3 artefacts already under docs/).
//
// Companion seed wiring:
//   - loadCsrTemplateSeed() is registered in document-templates.ts DOCUMENT_TEMPLATE_SEEDS.
//   - loadCsrSmeChecklist() is called from checklist-baseline.ts' seedProtocolSmeChecklist equivalent.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { SmeChecklistItem } from './protocol-sme-checklist.js'
import type { TemplateSeed, TemplateSectionSeed } from './document-templates.js'

// This file sits at apps/api/prisma/seeds/, so repo root is 4 levels up:
//   seeds ← prisma ← api ← apps ← <repo>
// Prisma reads these seed files via tsx directly (see apps/api package.json
// db:seed script), so there is no dist/ layer to account for.
const SEED_DIR  = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(SEED_DIR, '..', '..', '..', '..')
const DOCS_CSR  = resolve(REPO_ROOT, 'docs', 'csr')

interface CsrTemplateFile {
  schemaVersion: number
  template:      { type: string; label: string; description: string; framework: string; documentStatusBanner?: string }
  sections:      TemplateSectionSeed[]
  [rest: string]: unknown
}

export function loadCsrTemplateSeed(): TemplateSeed {
  const file = JSON.parse(readFileSync(resolve(DOCS_CSR, 'csr-template-ich-e3.json'), 'utf8')) as CsrTemplateFile
  const { sections, template, ...rest } = file
  return {
    type:                     template.type,
    label:                    template.label,
    description:              template.description,
    framework:                template.framework,
    sections,
    spec:                     { ...rest, template },
    // Primary sources a CSR is written from. Protocol + its amendments + SAP + CSR-adjacent
    // results (TLFs — currently categorised as `tlf`) + prior regulatory correspondence.
    requiredSourceCategories: ['protocol', 'sap', 'tlf', 'csr', 'regulatory'],
  }
}

// ---------- Checklist ----------

interface CsrChecklistFile {
  deliverableType: string
  framework:       string
  version:         number
  changeReason:    string
  items: Array<{
    itemNumber:        string
    groupLabel:        string
    stage:             string
    framework:         string
    frameworkMandatory: boolean
    ownerRaci:         string
    text:              string
    autoCompleteOn:    string | null
    sortOrder:         number
  }>
}

export const CSR_SME_CHECKLIST_REASON = 'SME CSR Authoring Checklist (182 checks, 21 groups, ICH E3-aligned)'

/** Richer per-item shape than the protocol SME checklist: the CSR checklist's items vary in
 *  stage (authoring / qc / approval), RACI role (R / A / C / I), and whether they can auto-
 *  complete on a mechanical signal. Preserving those on load means the seed can write them
 *  straight to checklist_template_items. */
export interface CsrChecklistItem {
  group:          string                                         // "5. Study objectives and plan"
  number:         string                                         // "5.3"
  text:           string
  framework:      string
  mandatory:      boolean
  stage:          'authoring' | 'qc' | 'approval'
  ownerRaci:      'R' | 'A' | 'C' | 'I'
  autoCompleteOn: string | null
}

/** Loads the CSR SME checklist from docs/csr/csr-checklist-ich-e3.json preserving every
 *  per-item field (stage, RACI, autoCompleteOn trigger). Consumed by seedCsrSmeChecklist
 *  in checklist-baseline.ts. */
export function loadCsrSmeChecklist(): CsrChecklistItem[] {
  const file = JSON.parse(readFileSync(resolve(DOCS_CSR, 'csr-checklist-ich-e3.json'), 'utf8')) as CsrChecklistFile
  return file.items.map(i => ({
    group:          i.groupLabel,
    number:         i.itemNumber,
    text:           i.text,
    framework:      i.framework,
    mandatory:      i.frameworkMandatory,
    stage:          i.stage as CsrChecklistItem['stage'],
    ownerRaci:      i.ownerRaci as CsrChecklistItem['ownerRaci'],
    autoCompleteOn: i.autoCompleteOn,
  }))
}

// Also provide a protocol-shaped view for compatibility with any caller that only wants
// the SmeChecklistItem fields (used nowhere today; exported for symmetry with the protocol
// loader + for quick ad-hoc introspection).
export function loadCsrSmeChecklistProtocolShape(): SmeChecklistItem[] {
  return loadCsrSmeChecklist().map(({ stage, ownerRaci, autoCompleteOn, ...rest }) => rest)
}

// ---------- AI Prompt ----------
//
// The CSR AI drafter prompt. Parallels the Protocol prompt seeded by migration 73
// (docType='protocol', status='approved'), but shipped via a TS loader so the prompt
// body is reviewable alongside the other CSR artefacts under docs/csr/. Mirrors the
// Protocol prompt's 10-section layout (0 Role … 10 Final Instructions), with CSR-
// specific adaptations: ICH E3 primary + CORE Reference supplementary, results-
// fabrication guards (§2B'), TLF cross-references (§3B), MedDRA + N-reconciliation
// QC (§6), eCTD module 5.3.5 placement + CTD module cross-refs (§8), 7 SME
// categories in Deliverable 3, and a CSR-specific [TLF Required] flag.

export const CSR_AI_PROMPT_VERSION = 1

export interface CsrAiPromptSeed {
  docType:            string
  version:            number
  status:             string
  body:               string
  sectionRules:       Record<string, unknown>
  crossCuttingRules:  unknown[]
}

/** Load the CSR AI prompt body from docs/csr/csr-ai-prompt-ich-e3.md. The body text is
 *  the single source of truth and sits alongside the template + checklist; the seed
 *  function in checklist-baseline.ts writes it to ai_prompt_records on first deploy. */
export function loadCsrAiPrompt(): CsrAiPromptSeed {
  const body = readFileSync(resolve(DOCS_CSR, 'csr-ai-prompt-ich-e3.md'), 'utf8')
  return {
    docType:           'csr_full',
    version:           CSR_AI_PROMPT_VERSION,
    status:            'approved',
    body,
    // sectionRules is the per-section override map; CSR v1 ships empty — the body
    // already contains all guidance. Admins can add per-section overrides later via
    // the Admin → AI Prompts screen.
    sectionRules:      {},
    // crossCuttingRules is the rules-everywhere array; CSR v1 ships empty to match
    // the Protocol prompt's v2 state. Future product rules (e.g. a sponsor-wide
    // style note) go here.
    crossCuttingRules: [],
  }
}
