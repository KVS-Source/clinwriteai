// Platform-level document templates — one per Clinical Writing deliverable
// type, pre-loaded with the ICH-aligned section skeleton + the source
// categories that type is typically written from. Shipped in code (not an
// admin screen) so the canonical structure can't be mutated mid-flight by
// accident; a future Admin UI will allow forking + custom templates.
//
// Idempotency rules:
//   - A current template is DocumentTemplate with isCurrent=TRUE.
//   - On re-run, we upsert by (type, isCurrent=TRUE). The migration-level
//     partial unique index enforces at most one current row per type.
//   - If a row with the same type already exists AND its sections or
//     requiredSourceCategories differ from the seed, we leave it alone
//     (do not clobber local edits). Future "force refresh" tooling can
//     bump version + supersede the current row.
//
// Scope (2026-11-27): Protocol-only. The seed previously shipped 10
// templates (CSR Full / Synopsis, DSUR, End-of-Study Summary, ICF, IB,
// Patient Narrative, Protocol, Protocol Amendment, Safety Narrative).
// Removing a template via the admin UI didn't stick because the next
// deploy re-created it — the seed only checks "does a current row
// exist?" If no, create. So admin deletions were silently undone.
// Ship-list trimmed to Protocol only; new templates come in via the
// admin "+ New template" flow + are persisted in the DB only (not
// re-created by the seed).
//
// Called from prisma/seed.ts after the baseline tenant + users exist.

import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'

export interface TemplateSectionSeed {
  id:      string
  number:  string
  title:   string
  usOnly?: boolean
  // The ICH M11 Protocol template also carries level, parentId, instructions, formatRules, defaultContentHtml, …
  [extra: string]: unknown
}

export interface TemplateSeed {
  type:                     string
  label:                    string
  description:              string
  framework:                string
  sections:                 TemplateSectionSeed[]
  /** Everything about the template that is not its section list (page layout, styles, front matter, …). */
  spec?:                    Record<string, unknown>
  requiredSourceCategories: string[]
}

// ---------- The Protocol template ----------
//
// The ICH M11 Protocol template: 67 sections (five front-matter pages — title page, approval and version history
// with the signature table, table of contents, list of tables, abbreviations — and the numbered sections), each
// with its formatting rules, instructions and starter content. It is read from a file shipped in the repo, so a
// re-created or reset database gets the full template back, not a bare outline. The same file is kept at
// docs/templates/protocol-ich-m11.template.json; a test keeps the two identical.

interface ProtocolTemplateFile {
  template: { type: string; label: string; description: string; framework: string }
  sections: TemplateSectionSeed[]
  [rest: string]: unknown
}

export function loadProtocolTemplateSeed(): TemplateSeed {
  const file = JSON.parse(readFileSync(new URL('./protocol-ich-m11.template.json', import.meta.url), 'utf8')) as ProtocolTemplateFile
  const { sections, template, ...rest } = file
  return {
    type:                     template.type,
    label:                    template.label,
    description:              template.description,
    framework:                template.framework,
    sections,
    spec:                     { ...rest, template },
    requiredSourceCategories: ['protocol', 'ib', 'csr', 'regulatory'],
  }
}

// ---------- The CSR template ----------
//
// The ICH E3 CSR template: 119 sections across 16 top-level groups (title page, synopsis, TOC,
// abbreviations, then the ICH E3 body + appendices with full subsection depth). Lives in docs/csr/
// so the client-reviewable source and the deployed seed are the same file.

import { loadCsrTemplateSeed } from './csr-ich-e3.js'

// ---------- Full template seeds (type → everything) ----------

export const DOCUMENT_TEMPLATE_SEEDS: TemplateSeed[] = [
  loadProtocolTemplateSeed(),
  loadCsrTemplateSeed(),
]

/**
 * The 18-section Protocol outline this seed used to ship (ids p1…p18, no spec). A current row that is still exactly
 * that was never edited or replaced by anyone, so it is safe to supersede with the full template. Anything else —
 * an edited template, a parsed one, the full one already — is left alone.
 */
export function isUntouchedLegacyProtocol(row: { sections: unknown; spec: unknown }): boolean {
  if (row.spec != null || !Array.isArray(row.sections) || row.sections.length !== 18) return false
  return row.sections.every((s, i) => !!s && typeof s === 'object' && (s as { id?: unknown }).id === `p${i + 1}` && !('formatRules' in s))
}

export interface SeedReport {
  inserted: number
  upgraded: number   // an untouched legacy Protocol outline replaced by the full template
  skipped:  number   // existed with same type + isCurrent=true, left alone
  errors:   Array<{ type: string; error: string }>
}

/**
 * Idempotent seed. Writes any missing document templates (keyed by
 * `type` with `isCurrent=TRUE`) and leaves existing current rows
 * untouched — operators can edit a template without worrying about the
 * next seed run clobbering them. The one exception is the old built-in 18-section Protocol
 * outline, which is superseded (kept as a retired row) by the full template.
 */
export async function seedDocumentTemplates(prisma: PrismaClient, actorId: string): Promise<SeedReport> {
  const report: SeedReport = { inserted: 0, upgraded: 0, skipped: 0, errors: [] }

  for (const seed of DOCUMENT_TEMPLATE_SEEDS) {
    try {
      const existing = await prisma.documentTemplate.findFirst({
        where: { type: seed.type, isCurrent: true },
        select: { id: true, version: true, sections: true, spec: true },
      })
      const data = {
        type:                     seed.type,
        label:                    seed.label,
        description:              seed.description,
        framework:                seed.framework,
        sections:                 seed.sections as unknown as object,
        ...(seed.spec ? { spec: seed.spec as unknown as object } : {}),
        requiredSourceCategories: seed.requiredSourceCategories,
        createdBy:                actorId,
      }
      if (!existing) {
        await prisma.documentTemplate.create({ data })
        report.inserted++
        continue
      }
      if (seed.type === 'protocol' && isUntouchedLegacyProtocol(existing)) {
        const newId = 'c' + randomBytes(12).toString('hex')
        // Retire first: at most one current row per type.
        await prisma.$transaction([
          prisma.documentTemplate.update({ where: { id: existing.id }, data: { isCurrent: false, retiredAt: new Date(), supersededBy: newId } }),
          prisma.documentTemplate.create({ data: { ...data, id: newId, version: existing.version + 1 } }),
        ])
        report.upgraded++
        continue
      }
      report.skipped++
    } catch (err) {
      report.errors.push({ type: seed.type, error: err instanceof Error ? err.message : String(err) })
    }
  }

  return report
}
