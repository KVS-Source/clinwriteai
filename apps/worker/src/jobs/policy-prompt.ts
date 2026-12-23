// DocumentTypePolicy → system-prompt block, worker-side mirror.
//
// This is a copy of apps/api/src/modules/platform/document-type-policy/
// resolve.ts (the worker is its own package and imports nothing from
// apps/api; the parity test at policy-prompt-parity.test.ts asserts
// the render output matches character-for-character). Keep the two
// files in lock-step — drift here means the initial-draft worker's
// system prompt disagrees with the per-section rewrite's prompt on
// the same document.
//
// Scope — pure. No DB, no clock, no provider SDK. The caller fetches
// the policy row and hands the structured value in.

export interface PolicyPrinciple {
  scope:    string
  severity: 'must' | 'should' | 'nice'
  text:     string
}

export interface PolicyDigest {
  principles: PolicyPrinciple[]
}

export interface PolicySectionRule {
  severity: 'must' | 'should' | 'nice'
  text:     string
}

export type PolicySectionRules = Record<string, PolicySectionRule[]>

export interface PolicyRowForAi {
  id:                 string
  docType:            string
  version:            number
  smePrompt:          string                              // fallback when crossCuttingRules empty (legacy row)
  sectionRules:       PolicySectionRules
  // Cross-cutting rules extracted from smePrompt (migration 95). When
  // non-empty, the renderer emits GENERAL RULES in place of the full
  // SME prompt dump on every per-section AI call.
  crossCuttingRules:  PolicySectionRule[]
}

// --- resolver ------------------------------------------------------------

interface PrismaLike {
  documentTypePolicy: {
    findUnique(args: { where: { docType_version: { docType: string; version: number } } }): Promise<unknown>
    findFirst(args: { where: { docType: string; isCurrent: boolean; retiredAt: null } }): Promise<unknown>
  }
  aiPromptRecord: {
    findUnique(args: { where: { id: string } }): Promise<unknown>
    findFirst(args: { where: { docType: string; status: 'approved' }; orderBy: { version: 'desc' } }): Promise<unknown>
  }
}

/** Mirror of apps/api resolveForDocument.
 *
 *  Resolution precedence (per source entity):
 *
 *  SME prompt + section rules (AiPromptRecord — Phase 1):
 *    1. Document has aiPromptRecordId pinned → load THAT exact row.
 *    2. Latest approved AiPromptRecord for this docType.
 *    3. Legacy fallback → DocumentTypePolicy.smePrompt + .sectionRules.
 *
 *  Best Practice DIGEST removed by migration 131 (2026-12-09) — BPs are
 *  Library-only author guidance, never AI steering. See
 *  docs/architecture/drafter-inputs.md for the complete list of drafter
 *  inputs. */
export async function resolveForDocument(
  prisma: PrismaLike,
  args:   {
    docType:                string
    policyVersionAtCreate:  number | null
    aiPromptRecordId?:      string | null
  },
): Promise<PolicyRowForAi | null> {
  const docType = args.docType.replace(/-/g, '_')

  const promptRaw = args.aiPromptRecordId
    ? await prisma.aiPromptRecord.findUnique({ where: { id: args.aiPromptRecordId } })
    : await prisma.aiPromptRecord.findFirst({
        where:   { docType, status: 'approved' },
        orderBy: { version: 'desc' },
      })
  const promptRow = promptRaw ? (promptRaw as Record<string, unknown>) : null

  const policyRaw = args.policyVersionAtCreate !== null
    ? await prisma.documentTypePolicy.findUnique({
        where: { docType_version: { docType, version: args.policyVersionAtCreate } },
      })
    : await prisma.documentTypePolicy.findFirst({
        where: { docType, isCurrent: true, retiredAt: null },
      })
  const policyRow = policyRaw ? (policyRaw as Record<string, unknown>) : null

  if (!promptRow && !policyRow) return null

  const crossCuttingRaw = promptRow?.crossCuttingRules
  const crossCuttingRules: PolicySectionRule[] = Array.isArray(crossCuttingRaw)
    ? (crossCuttingRaw as Array<{ severity?: unknown; text?: unknown }>)
        .filter(r => r && typeof r === 'object' && typeof r.text === 'string' && r.text.length > 0)
        .map(r => {
          const sev: 'must' | 'should' | 'nice' =
            r.severity === 'must' || r.severity === 'should' || r.severity === 'nice'
              ? r.severity
              : 'should'
          return { severity: sev, text: String(r.text) }
        })
    : []

  return {
    id:                 String(promptRow?.id        ?? policyRow!.id),
    docType:            String(promptRow?.docType   ?? policyRow!.docType),
    version:            Number(promptRow?.version   ?? policyRow!.version),
    smePrompt:          String(promptRow?.body ?? policyRow?.body ?? ''),
    sectionRules:       ((promptRow?.sectionRules ?? policyRow?.sectionRules) as PolicySectionRules) ?? {},
    crossCuttingRules,
  }
}

// --- renderers (parity with apps/api schema.ts render helpers) ----------

function sevOrder(s: 'must' | 'should' | 'nice'): number {
  return s === 'must' ? 0 : s === 'should' ? 1 : 2
}

// renderWholeDocPrinciples removed by migration 131 (2026-12-09) — BPs are
// Library-only now. The caller (renderPolicyPromptBlock) emits "" in its place.

export function renderSectionRules(
  sectionKey: string,
  rules:      PolicySectionRules,
): string {
  const fromRules = rules[sectionKey] ?? []
  if (fromRules.length === 0) return ''
  const ordered = [...fromRules].sort((a, b) => sevOrder(a.severity) - sevOrder(b.severity))
  return ordered.map(r => `[${r.severity.toUpperCase()}] ${r.text}`).join('\n')
}

/** Render the cross-cutting rules as the GENERAL RULES block. Mirror of
 *  apps/api renderCrossCuttingRules. */
export function renderCrossCuttingRules(rules: PolicySectionRule[]): string {
  if (!rules || rules.length === 0) return ''
  const ordered = [...rules].sort((a, b) => sevOrder(a.severity) - sevOrder(b.severity))
  return ordered.map(r => `[${r.severity.toUpperCase()}] ${r.text}`).join('\n')
}

/** Mirror of apps/api renderPolicyPromptBlock. */
export function renderPolicyPromptBlock(
  policy:                     PolicyRowForAi | null,
  sectionKey:                 string | null = null,
  sectionTemplateFormatRules: string | null = null,
): string {
  if (!policy && !sectionTemplateFormatRules) return ''
  const parts: string[] = []
  if (policy) {
    // Migration 95: prefer the compact GENERAL RULES block over the
    // verbatim SME prompt dump. Falls back to the raw text when
    // crossCuttingRules is empty (row hasn't been re-extracted yet).
    const general = renderCrossCuttingRules(policy.crossCuttingRules)
    if (general) {
      parts.push(`GENERAL RULES (policy v${policy.version}) — apply to every section`, general)
    } else if (policy.smePrompt.trim().length > 0) {
      parts.push(`SME PROMPT (policy v${policy.version})`, policy.smePrompt.trim())
    }
  }
  if (policy && sectionKey) {
    const sec = renderSectionRules(sectionKey, policy.sectionRules)
    if (sec) parts.push('', `SECTION RULES (${sectionKey})`, sec)
  }
  if (sectionKey && sectionTemplateFormatRules) {
    const tpl = renderSectionTemplateNL(sectionTemplateFormatRules, sectionKey)
    if (tpl) parts.push('', tpl)
  }
  return parts.join('\n')
}

// --- SectionTemplate renderer (migration 90, flipped to NL in 91) -------
//
/** A template's format rules as the AI gets them: without fonts, sizes, colours, spacing and table styling. The AI
 *  writes only the text, headings, lists and tables; how they look comes from the template's fonts (Template Library)
 *  and the screens, and the editor drops any styling the AI writes anyway. So "Body text: Aptos 9 pt…" lines,
 *  "(Aptos Display 13 pt, bold, colour …)" after a heading, "Format it with table style …" and the like are left
 *  out; what to write, structure, markers and table columns stay. (2026-12-23)
 *  Keep in lock-step with the API copy in apps/api/src/modules/platform/document-type-policy/resolve.ts (parity-tested). */
export function withoutVisualFormatting(rules: string): string {
  return rules
    .split('\n')
    .filter(line => !/^\s*Body text:/i.test(line))
    .map(line => line
      // "… Format it with table style "Light Shading Accent 1": centred, …" (to the end of the line)
      .replace(/\s*(?:Table\b[^:\n]*:\s*)?format it with table style\b[^\n]*/i, '')
      // "(Aptos Display 13 pt, bold, colour #14466E, 24 pt space before, …)"
      .replace(/\s*\([^()\n]*\b\d+(?:\.\d+)?\s*pt\b[^()\n]*\)/gi, '')
      // ", with a thin bottom border in #4F81BD"
      .replace(/,?\s*with (?:a )?(?:thin )?(?:top |bottom )?border in #[0-9a-f]{6}/gi, '')
      // "in Aptos 9 pt, "
      .replace(/\bin [A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)* \d+(?:\.\d+)?\s*pt,?\s*/g, ''))
    .filter(line => line.trim() !== '')
    .join('\n')
}

// Worker-side mirror of apps/api/src/modules/platform/document-type-policy/
// resolve.ts renderSectionTemplateNL. Parity test asserts identical output.

export function renderSectionTemplateNL(
  rules:      string,
  sectionKey: string,
): string {
  const trimmed = withoutVisualFormatting(rules).trim()
  if (!trimmed) return ''
  return `SECTION TEMPLATE (${sectionKey}) — follow these formatting rules\n${trimmed}`
}

/** Fixed product-level grounding rules for every single-section AI call.
 *  Mirror of apps/api resolve.ts SECTION_GROUNDING_RULES. Keep in
 *  lock-step — parity test fails on drift. */
export const SECTION_GROUNDING_RULES = [
  'SECTION GROUNDING RULES (product guardrails — always applied)',
  '- The attached source documents are the authoritative primary references for every fact, figure, date, numeric value, name, and citation in this section. Prefer verbatim quote or close paraphrase from the attachments over anything you can derive on your own.',
  '- When the attached sources genuinely do not contain information the section needs, insert a bracketed placeholder — [TBD: what is needed] — rather than fabricating. Never invent numbers, patient counts, dates, trial identifiers, or citations.',
  '- You are rewriting a single section only. Do not rewrite other sections or expand this one beyond its scope. Any "Additional context" below is reference material, not an edit target.',
  '- Preserve existing reference markers (superscripts, [1], §9.4 Table 3, etc.) unless the instruction says otherwise. A new claim that cites an attached source needs a visible reference.',
  '- This document\'s version history, current version and version date record only THIS document\'s own versions. A new document starts at v0.1, dated the day it is drafted. Never copy an Original / Amendment N list, or amendment numbers, dates or summaries, from a source as this document\'s versions, and do not add [TBD] rows for them. If a source describes a prior protocol\'s amendments, leave them out of the version history, the title page version line and any amendment table.',
].join('\n')
