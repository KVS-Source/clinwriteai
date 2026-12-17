# Clinical Study Report (CSR) — ICH E3 built-in artefacts

This folder is the **source of truth** for the two built-in CSR artefacts that
ship with ClinWrite. Edits here flow straight through the deploy — the seed
loaders in [`apps/api/prisma/seeds/csr-ich-e3.ts`](../../apps/api/prisma/seeds/csr-ich-e3.ts)
read these files on startup and insert / supersede the corresponding rows in
the demo DB.

## Files

| File | What it is | Shape |
|---|---|---|
| [`csr-template-ich-e3.json`](csr-template-ich-e3.json) | Full ICH E3 CSR section skeleton (119 sections, 16 top-level) | Wrapped envelope: `schemaVersion` · `template` · `provenance` · `format` · `sections[]` |
| [`csr-checklist-ich-e3.json`](csr-checklist-ich-e3.json) | ICH E3-aligned CSR authoring + QC + approval checklist (182 items, 21 groups, 3 stages, mixed RACI, 42 auto-complete triggers) | `deliverableType` · `framework` · `version` · `changeReason` · `items[]` |

## Where they go at deploy time

- The template is seeded into `document_templates` with `type='csr_full'`,
  `isCurrent=true`, `framework='ICH E3'`. Client admins can clone, hide or
  rename sections from the Admin → Templates screen once the project is live.
- The checklist is seeded into `checklist_templates` + `checklist_template_items`
  with `deliverableType='csr_full'`, `isCurrent=true`,
  `framework='SME Authoring Checklist'`. Items carry per-row `stage`,
  `ownerRaci` and `autoCompleteOn` so the lifecycle tracker can advance
  items automatically where the trigger matches.

## Scope

**ICH E3 full depth.** Every subsection the 1995 guideline lists is present
in the template, with ~1-3 sentences of drafter instructions per section
condensed from the "What to write" guidance. The sections that need deeper
structure (11.4.2 statistical issues, 12.3.1 deaths/SAEs/significant AEs,
16.x appendices) carry full sub-sub-section depth.

**Covers all three CSR lifecycle phases.** The checklist's 3 stages are:

- **authoring** (132 items, 13 groups) — collect sources, draft every ICH E3
  section, hit all mandatory synopsis sub-items, keep terminology consistent.
- **qc** (30 items, 5 groups) — N-number reconciliation, TLF↔text cross-ref,
  abbreviation and MedDRA consistency, narrative + listing quality, appendix
  completeness.
- **approval** (20 items, 3 groups) — pre-sign-off readiness, biostats /
  medical / regulatory sign-offs, final delivery + archive + submission-ready.

## Mirror / docs convention

Unlike the Protocol template (which keeps its JSON in
`apps/api/prisma/seeds/` and mirrors it to `docs/templates/`), the CSR
artefacts live in this folder (`docs/csr/`) as the single source of truth.
Rationale: these files sit alongside the other GSK 204663 reference material
and are explicitly client-reviewable. The seed loader reads them via
relative path.

## Re-generating or extending

- **Edit sections in-place.** The template `sections[]` array accepts any
  number of new entries; add `parentId`, `level`, `style` and `number` that
  match the hierarchy. The seed loader does not re-key on section id, so a
  rename is safe.
- **Add checklist items.** Append to `items[]` with `sortOrder = maxSortOrder+1`
  (the loader uses the order you give) and a `groupLabel` that either reuses
  an existing group or opens a new one. Set `autoCompleteOn` to one of the
  documented triggers (see below) if the item is auto-verifiable.
- **Supersede.** Bump `version` on the checklist to replace the current
  deployed version; the seed takes care of demoting `isCurrent` on the old
  row.

## Auto-complete triggers used

| Trigger | Fires when |
|---|---|
| `template_selected` | The CSR template is picked in the New Document wizard |
| `sources_uploaded` | Protocol + SAP + TLF + db-lock memo all uploaded + tagged |
| `section_populated:e3-N` | A specific template section is populated with ≥80 visible chars |
| `all_sections_populated` | Every template section has content |
| `tlf_crossref_resolved` | Every TLF referenced in the body text is listed in Section 14 |
| `no_tbd_markers` | No `[TBD]` placeholders remain |
| `abbreviations_defined` | Every abbreviation used in text appears in Section 4 |
| `meddra_consistent` | All AE coding points to the stated MedDRA version |
| `numbers_reconciled` | Body-text N / events / lab counts match TLF totals |
| `signatures_collected` | 16.1.5 signatures table has all required signers |
| `pdf_generated` | Final PDF built from the current document version |
| `audit_trail_complete` | All edits since draft-start logged in the audit trail |

Items whose completion requires human judgment (e.g. "address SME comments",
"discuss benefit-risk") have `autoCompleteOn: null` and are ticked manually.
