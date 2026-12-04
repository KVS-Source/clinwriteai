// Per-module Claude framings for the unified template distiller
// (migration 124, 2026-12-03). One parser worker reads the shared
// `templates` table and dispatches to the right Claude framing based on
// moduleKey. The framings differ in:
//
//   - persona: the opening sentence of each phase's system prompt
//   - deliverableExamples: the parenthetical listing the kinds of files
//     this module authors ("CSR / IB / Protocol", "manuscript / abstract /
//     poster", etc). Keeps the model grounded in the expected shape.
//   - sectionNamingHint: Phase 1 only — a short bullet reminding the
//     model what typical sections look like for this module (ICH E3
//     backbone, journal manuscript backbone, CTD Module 2 backbone, etc).
//   - formatHint: Phase 2 only — a short bullet reminding the model
//     what formatting dimensions matter for this module (CSR tables vs
//     journal references vs eCTD boilerplate vs ideation call-outs).
//   - auditIntent: the audit action name this module uses for the parse
//     call in the AI cost tracking records.
//
// Everything else (OUTPUT CONTRACT, score rubric, guidance gate) is
// shared across modules — see template-distill-common.ts.

export type ModuleKey = 'A' | 'B' | 'C' | 'D' | 'E'

export interface TemplateFraming {
  moduleKey:           ModuleKey
  moduleLabel:         string   // human name — used in audit + logs
  persona:             {
    outline:           string
    formatRules:       string
    guidance:          string
  }
  deliverableExamples: string   // "(CSR / IB / Protocol)" or "manuscript / abstract / poster"
  sectionNamingHint:   string   // one-line nudge about typical sections
  formatHint:          string   // one-line nudge about format dimensions
  auditIntents:        {
    structure:         string   // AiCallRecord.intent for Phase 1
    formatRules:       string   // AiCallRecord.intent for Phase 2 initial
    formatRefine:      string   // AiCallRecord.intent for Phase 2 refine
    guidance:          string   // AiCallRecord.intent for Phase 3
  }
}

/** The five framings — one per module. Each is distilled from the
 *  legacy per-module distiller worker (apps/worker/src/jobs/
 *  distill-*-template.ts) that ships today. The legacy workers remain
 *  one-release as rollback safety; new parses go through the unified
 *  worker which uses this map. */
export const TEMPLATE_FRAMINGS: Readonly<Record<ModuleKey, TemplateFraming>> = {
  A: {
    moduleKey:   'A',
    moduleLabel: 'Clinical Writing',
    persona: {
      outline:     'You are a regulatory writing template extractor. Read the attached document and extract its structural outline — the section number + title hierarchy — into a strict JSON array.',
      formatRules: 'You are a regulatory writing template extractor. Read the attached exemplar document and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, table, references).',
      guidance:    'You are a regulatory writing template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template document — VERBATIM.',
    },
    deliverableExamples: 'CSR / IB / Protocol / Clinical Development Plan / IND / IMPD',
    sectionNamingHint:   'Typical ICH-E3 CSR sections: Title, Synopsis, Ethics, Investigators, Objectives, Methods, Study Population, Efficacy, Safety, Discussion, Conclusions, References, Appendices. Protocols follow ICH E6(R3) + SPIRIT 2013. Keep numbering hierarchical (1, 1.1, 1.1.1).',
    formatHint:          'ICH E3 tables (header-row shading, cell padding, footnote style) + Vancouver numbered references + figure captions ("Figure N. ...") are the salient dimensions.',
    auditIntents: {
      structure:    'distill_template_structure',
      formatRules:  'distill_template_format_rules',
      formatRefine: 'distill_template_format_refine',
      guidance:     'distill_template_guidance',
    },
  },
  B: {
    moduleKey:   'B',
    moduleLabel: 'Scientific Writing',
    persona: {
      outline:     'You are a scientific publication template extractor. Read the attached exemplar manuscript / abstract / poster and extract its structural outline — the section number + title hierarchy — into a strict JSON array.',
      formatRules: 'You are a scientific publication template extractor. Read the attached exemplar manuscript / abstract / poster and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, table, references, figure callouts).',
      guidance:    'You are a scientific publication template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template or exemplar publication — VERBATIM.',
    },
    deliverableExamples: 'manuscript (original research / systematic review / narrative review / case report) / congress abstract / poster / letter / plain-language summary',
    sectionNamingHint:   'Typical journal manuscript: Title, Abstract, Introduction, Methods, Results, Discussion, Conclusion, References. Case reports omit Methods / Results and add Case Presentation. Reviews have Search Strategy + Evidence Synthesis. Posters are a flat single-level list.',
    formatHint:          'ICMJE / journal style — reference citation format (Vancouver numbered [N] vs author-year), figure callouts ("(Figure 1)" vs "Fig. 1"), table style (editorial journal defaults).',
    auditIntents: {
      structure:    'distill_pub_template_structure',
      formatRules:  'distill_pub_template_format_rules',
      formatRefine: 'distill_pub_template_format_refine',
      guidance:     'distill_pub_template_guidance',
    },
  },
  C: {
    moduleKey:   'C',
    moduleLabel: 'Medical Writing',
    persona: {
      outline:     'You are a medical communications template extractor. Read the attached exemplar deliverable (Patient Information Leaflet / HCP Slide Deck / Medical Information Letter / CME Module / Disease Dossier / Advisory Report) and extract its structural outline — the section heading hierarchy — into a strict JSON array.',
      formatRules: 'You are a medical communications template extractor. Read the attached exemplar deliverable and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, table, figure callouts, references).',
      guidance:    'You are a medical communications template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template or exemplar medical deliverable — VERBATIM.',
    },
    deliverableExamples: 'Patient Information Leaflet / HCP Slide Deck / Medical Information Letter / CME Module / Disease Dossier / Advisory Report',
    sectionNamingHint:   'Medical-communications deliverables vary widely — PILs follow EMA QRD template (About the medicine, Before you use, How to use, Possible side effects, Storage, Package contents). Slide decks have Title, Agenda, Clinical Need, Mechanism, Evidence, Safety, Dosing, Summary. CME modules add Learning Objectives + Post-test.',
    formatHint:          'Readability (patient-facing content needs Flesch-Kincaid gate), accessibility (slide decks need WCAG contrast + alt-text patterns), and citation style vary by sub-type.',
    auditIntents: {
      structure:    'distill_med_template_structure',
      formatRules:  'distill_med_template_format_rules',
      formatRefine: 'distill_med_template_format_refine',
      guidance:     'distill_med_template_guidance',
    },
  },
  D: {
    moduleKey:   'D',
    moduleLabel: 'Regulatory Writing',
    persona: {
      outline:     'You are a regulatory-submission template extractor. Read the attached exemplar deliverable (CTD Module 2.3 / 2.4 / 2.5 / 2.6 / 2.7, cover letter, Health Authority (HA) response narrative, or risk-benefit statement) and extract its structural outline — the section number + title hierarchy — into a strict JSON array.',
      formatRules: 'You are a regulatory-submission template extractor. Read the attached exemplar and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, table, CSR citation style, figure callouts, reference blocks).',
      guidance:    'You are a regulatory-submission template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template or exemplar deliverable — VERBATIM.',
    },
    deliverableExamples: 'CTD Module 2 summaries (2.3 QOS, 2.4 Nonclinical Overview, 2.5 Clinical Overview, 2.6 Nonclinical Summaries, 2.7 Clinical Summaries) / cover letters / HA response narratives / risk-benefit statements',
    sectionNamingHint:   'CTD Module 2 follows ICH M4 numbering (2.5.1 Product Development Rationale, 2.5.2 Overview of Biopharmaceutics, 2.5.3 Overview of Clinical Pharmacology, 2.5.4 Overview of Efficacy, 2.5.5 Overview of Safety, 2.5.6 Benefits and Risks Conclusions). Cover letters follow FDA / EMA regional templates. HA responses are numbered to match the question list.',
    formatHint:          'eCTD boilerplate — consistent cross-reference style ("See Module 5.3.5.1 CSR-001"), table captions above / figure captions below, Vancouver-numbered references for clinical sections.',
    auditIntents: {
      structure:    'distill_reg_template_structure',
      formatRules:  'distill_reg_template_format_rules',
      formatRefine: 'distill_reg_template_format_refine',
      guidance:     'distill_reg_template_guidance',
    },
  },
  E: {
    moduleKey:   'E',
    moduleLabel: 'Ideation & Publishing',
    persona: {
      outline:     'You are an ideation / communications template extractor. Read the attached exemplar deliverable (KOL engagement brief, patient story, press release, congress summary, HCP insight report, medical affairs narrative, disease awareness brief, or scientific exchange note) and extract its structural outline — the section heading hierarchy — into a strict JSON array.',
      formatRules: 'You are an ideation / communications template extractor. Read the attached exemplar and describe how each section is FORMATTED — not what it says, but how it is styled (font, paragraph, list, quote-block, citation style, boxed call-outs, boilerplate placement).',
      guidance:    'You are an ideation / communications template extractor. Your job is to extract per-section writing INSTRUCTIONS and GUIDANCE from a template or exemplar deliverable — VERBATIM.',
    },
    deliverableExamples: 'KOL engagement brief / patient story / press release / congress summary / HCP insight report / medical affairs narrative / disease awareness brief / scientific exchange note',
    sectionNamingHint:   'Ideation deliverables rarely use strict numbering — section titles stand alone (Background, Objectives, Key Messages, Audience, Call-outs, Supporting Evidence, Next Steps). Press releases follow AP style (lead, body, boilerplate, contact). KOL briefs typically have Objective, Background, Discussion Points, Takeaways.',
    formatHint:          'Boxed call-outs + pull-quotes + patient-voice formatting + boilerplate placement (legal + fair balance + contact block) are the salient dimensions.',
    auditIntents: {
      structure:    'distill_ideation_template_structure',
      formatRules:  'distill_ideation_template_format_rules',
      formatRefine: 'distill_ideation_template_format_refine',
      guidance:     'distill_ideation_template_guidance',
    },
  },
} as const

export function framingFor(moduleKey: string): TemplateFraming {
  const key = moduleKey.toUpperCase() as ModuleKey
  const framing = TEMPLATE_FRAMINGS[key]
  if (!framing) throw new Error(`Unknown moduleKey '${moduleKey}' — expected one of A/B/C/D/E`)
  return framing
}
