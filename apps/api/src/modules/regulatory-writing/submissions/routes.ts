// Regulatory submissions + eCTD granularity routes — Module D.
//
// Routes landed this batch (API contract §44-§45):
//   GET  /projects/:projectId/reg-submissions
//   POST /projects/:projectId/reg-submissions
//   GET  /reg-submissions/:submissionId
//   PATCH /reg-submissions/:submissionId
//   POST /reg-submissions/:submissionId/advance-stage
//   GET  /reg-submissions/:submissionId/ectd-nodes
//   PATCH /reg-submissions/:submissionId/ectd-nodes/:nodeId
//
// Business rules enforced here:
//   - Create seeds a minimal eCTD granularity set (Modules 1-5 placeholders)
//     with Module 5 marked isReadOnly=true per DD-D-001.
//   - advance-stage gates on business invariants:
//       3→4 : the latest ConsistencyCheckResult must have passed=true AND
//             the CmcReadinessReport must be acknowledged.
//       5→6 : the latest EctdValidationResult must have passed=true.
//   - PATCH on a Module 5 (or any isReadOnly) node → 422 regardless of role.

import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { requireAuth } from '../../../auth/rbac.js'
import { invalidTaBody, resolveTa } from '../../platform/taxonomy/validate.js'
import { hasCurrentPolicy, policyRequiredError } from '../../platform/policies/require-policy.js'
import {
  nextSubmissionStage,
  STAGE_LABELS,
  type SubmissionStage,
} from '../submission-stage.js'

const createSchema = z.object({
  submissionType: z.enum(['ind', 'nda_maa', 'psur_pbrer', 'rmp_rems', 'ha_response', 'cer', 'orphan_drug']),
  sourceModuleAProjectId: z.string().min(1),
  taTag: z.string().min(1),
  targetHas: z.array(z.string()).default([]),
  ectdVersion: z.string().default('3.2.2'),
  validatorEngine: z.enum(['extedo', 'lorenz']).default('extedo'),
  ownerId: z.string().optional(),
})

const patchSchema = z.object({
  taTag: z.string().min(1).optional(),
  targetHas: z.array(z.string()).optional(),
  validatorEngine: z.enum(['extedo', 'lorenz']).optional(),
  ownerId: z.string().optional(),
})

const patchNodeSchema = z.object({
  status: z.enum(['not_started', 'in_authoring', 'in_review', 'signed', 'auto_generated', 'read_only']).optional(),
  documentId: z.string().optional().nullable(),
  aiFootprintPct: z.number().int().min(0).max(100).optional(),
  sectionTitle: z.string().optional(),
})

// Default seed when creating a submission. Mirrors the ICH M4 / CTD
// backbone so the UI's eCTD tree lands with a usable skeleton before
// Module A linking populates specific study reports. Nodes marked
// `readOnly: true` are the Module 5 (clinical study reports) + Module
// 4 (nonclinical reports) sections that DD-D-001 forbids editing here
// — the content flows in from Module A; the tree node exists so the
// ToC + validator can find it.
//
// Expanded 2026-12-04 to the ICH M4 standard tree (~90 nodes) — the
// previous skeleton was 37 nodes and missed most of the leaf-level
// detail a real CTD submission requires (Module 1 regional sections
// 1.6-1.13, Module 3 drug-substance sub-sections 3.2.S.1.*/S.2.*,
// Module 4 toxicology sub-sections 4.2.3.1-7). Study-level nodes
// (one per CSR / IB / per-species tox study) still arrive by linking
// actual Module A deliverables.
//
// References:
//   ICH M4 — Common Technical Document (CTD) organisation
//   FDA Module 1 v3.3 — regional administrative sections 1.1-1.14
const DEFAULT_ECTD_NODES: ReadonlyArray<{ section: string; title: string; readOnly?: boolean; system?: boolean }> = [
  // ---- Module 1 — Administrative (regional; FDA shape) ----
  { section: '1.1',    title: 'Comprehensive Table of Contents',               system: true },
  { section: '1.2',    title: 'Cover Letter',                                                },
  { section: '1.3',    title: 'Administrative Information',                                 },
  { section: '1.3.1',  title: 'Contact / Sponsor Information',                              },
  { section: '1.3.2',  title: 'Debarment Certification',                                    },
  { section: '1.3.3',  title: 'Field Copy Certification',                                   },
  { section: '1.3.4',  title: 'Patent Information',                                         },
  { section: '1.3.5',  title: 'Patent Certification',                                       },
  { section: '1.3.6',  title: 'Financial Information',                                      },
  { section: '1.4',    title: 'References',                                                 },
  { section: '1.5',    title: 'Application Status',                                         },
  { section: '1.6',    title: 'Meeting Information',                                        },
  { section: '1.7',    title: 'Fast Track / Breakthrough Correspondence',                   },
  { section: '1.8',    title: 'Pediatric Administrative Information',                       },
  { section: '1.9',    title: 'Pre-approval Inspection Information',                        },
  { section: '1.10',   title: 'Risk Management Plan',                                       },
  { section: '1.11',   title: 'Information Amendments',                                     },
  { section: '1.12',   title: 'Other Correspondence',                                       },
  { section: '1.13',   title: 'Annual Report',                                              },
  { section: '1.14',   title: 'Labeling',                                                   },
  { section: '1.14.1', title: 'Draft Labeling',                                             },
  { section: '1.14.2', title: 'Final Labeling',                                             },
  { section: '1.14.3', title: 'Listed Drug Labeling',                                       },
  { section: '1.14.4', title: 'Investigator Brochure',                                      },

  // ---- Module 2 — CTD Summaries ----
  { section: '2.1',    title: 'CTD Table of Contents',                         system: true },
  { section: '2.2',    title: 'Introduction',                                  system: true },
  { section: '2.3',    title: 'Quality Overall Summary' },
  { section: '2.3.S',  title: 'QOS — Drug Substance' },
  { section: '2.3.P',  title: 'QOS — Drug Product' },
  { section: '2.4',    title: 'Nonclinical Overview' },
  { section: '2.5',    title: 'Clinical Overview' },
  { section: '2.6',    title: 'Nonclinical Written and Tabulated Summaries' },
  { section: '2.6.1',  title: 'Introduction' },
  { section: '2.6.2',  title: 'Pharmacology Written Summary' },
  { section: '2.6.3',  title: 'Pharmacology Tabulated Summary' },
  { section: '2.6.4',  title: 'Pharmacokinetics Written Summary' },
  { section: '2.6.5',  title: 'Pharmacokinetics Tabulated Summary' },
  { section: '2.6.6',  title: 'Toxicology Written Summary' },
  { section: '2.6.7',  title: 'Toxicology Tabulated Summary' },
  { section: '2.7',    title: 'Clinical Summary' },
  { section: '2.7.1',  title: 'Summary of Biopharmaceutic Studies' },
  { section: '2.7.2',  title: 'Summary of Clinical Pharmacology Studies' },
  { section: '2.7.3',  title: 'Summary of Clinical Efficacy' },
  { section: '2.7.4',  title: 'Summary of Clinical Safety' },
  { section: '2.7.5',  title: 'Literature References' },
  { section: '2.7.6',  title: 'Synopses of Individual Studies' },

  // ---- Module 3 — Quality ----
  { section: '3.1',       title: 'Module 3 Table of Contents',                 system: true },
  { section: '3.2.S.1',   title: 'Drug Substance — General Information' },
  { section: '3.2.S.1.1', title: 'Drug Substance — Nomenclature' },
  { section: '3.2.S.1.2', title: 'Drug Substance — Structure' },
  { section: '3.2.S.1.3', title: 'Drug Substance — General Properties' },
  { section: '3.2.S.2',   title: 'Drug Substance — Manufacture' },
  { section: '3.2.S.2.1', title: 'Drug Substance — Manufacturer(s)' },
  { section: '3.2.S.2.2', title: 'Drug Substance — Description of Manufacturing Process and Process Controls' },
  { section: '3.2.S.2.3', title: 'Drug Substance — Control of Materials' },
  { section: '3.2.S.2.4', title: 'Drug Substance — Controls of Critical Steps and Intermediates' },
  { section: '3.2.S.2.5', title: 'Drug Substance — Process Validation and/or Evaluation' },
  { section: '3.2.S.2.6', title: 'Drug Substance — Manufacturing Process Development' },
  { section: '3.2.S.3',   title: 'Drug Substance — Characterisation' },
  { section: '3.2.S.3.1', title: 'Drug Substance — Elucidation of Structure and other Characteristics' },
  { section: '3.2.S.3.2', title: 'Drug Substance — Impurities' },
  { section: '3.2.S.4',   title: 'Drug Substance — Control of Drug Substance' },
  { section: '3.2.S.4.1', title: 'Drug Substance — Specification' },
  { section: '3.2.S.4.2', title: 'Drug Substance — Analytical Procedures' },
  { section: '3.2.S.4.3', title: 'Drug Substance — Validation of Analytical Procedures' },
  { section: '3.2.S.4.4', title: 'Drug Substance — Batch Analyses' },
  { section: '3.2.S.4.5', title: 'Drug Substance — Justification of Specification' },
  { section: '3.2.S.5',   title: 'Drug Substance — Reference Standards or Materials' },
  { section: '3.2.S.6',   title: 'Drug Substance — Container Closure System' },
  { section: '3.2.S.7',   title: 'Drug Substance — Stability' },
  { section: '3.2.S.7.1', title: 'Drug Substance — Stability Summary and Conclusion' },
  { section: '3.2.S.7.2', title: 'Drug Substance — Post-approval Stability Protocol and Commitment' },
  { section: '3.2.S.7.3', title: 'Drug Substance — Stability Data' },
  { section: '3.2.P.1',   title: 'Drug Product — Description and Composition' },
  { section: '3.2.P.2',   title: 'Drug Product — Pharmaceutical Development' },
  { section: '3.2.P.3',   title: 'Drug Product — Manufacture' },
  { section: '3.2.P.4',   title: 'Drug Product — Control of Excipients' },
  { section: '3.2.P.5',   title: 'Drug Product — Control of Drug Product' },
  { section: '3.2.P.6',   title: 'Drug Product — Reference Standards or Materials' },
  { section: '3.2.P.7',   title: 'Drug Product — Container Closure System' },
  { section: '3.2.P.8',   title: 'Drug Product — Stability' },
  { section: '3.2.P.8.1', title: 'Drug Product — Stability Summary and Conclusion' },
  { section: '3.2.P.8.2', title: 'Drug Product — Post-approval Stability Protocol and Commitment' },
  { section: '3.2.P.8.3', title: 'Drug Product — Stability Data' },
  { section: '3.2.A',     title: 'Appendices' },
  { section: '3.2.A.1',   title: 'Facilities and Equipment' },
  { section: '3.2.A.2',   title: 'Adventitious Agents Safety Evaluation' },
  { section: '3.2.A.3',   title: 'Excipients' },
  { section: '3.2.R',     title: 'Regional Information' },
  { section: '3.3',       title: 'Literature References' },

  // ---- Module 4 — Nonclinical Study Reports (readOnly — Module A sources) ----
  { section: '4.1',     title: 'Module 4 Table of Contents',                   system: true },
  { section: '4.2',     title: 'Study Reports',                                system: true },
  { section: '4.2.1',   title: 'Pharmacology Studies',                         readOnly: true },
  { section: '4.2.1.1', title: 'Primary Pharmacodynamics',                     readOnly: true },
  { section: '4.2.1.2', title: 'Secondary Pharmacodynamics',                   readOnly: true },
  { section: '4.2.1.3', title: 'Safety Pharmacology',                          readOnly: true },
  { section: '4.2.1.4', title: 'Pharmacodynamic Drug Interactions',            readOnly: true },
  { section: '4.2.2',   title: 'Pharmacokinetics Studies',                     readOnly: true },
  { section: '4.2.2.1', title: 'Analytical Methods and Validation Reports',    readOnly: true },
  { section: '4.2.2.2', title: 'Absorption',                                   readOnly: true },
  { section: '4.2.2.3', title: 'Distribution',                                 readOnly: true },
  { section: '4.2.2.4', title: 'Metabolism',                                   readOnly: true },
  { section: '4.2.2.5', title: 'Excretion',                                    readOnly: true },
  { section: '4.2.2.6', title: 'Pharmacokinetic Drug Interactions (Nonclinical)', readOnly: true },
  { section: '4.2.2.7', title: 'Other Pharmacokinetic Studies',                readOnly: true },
  { section: '4.2.3',   title: 'Toxicology Studies',                           readOnly: true },
  { section: '4.2.3.1', title: 'Single-Dose Toxicity',                         readOnly: true },
  { section: '4.2.3.2', title: 'Repeat-Dose Toxicity',                         readOnly: true },
  { section: '4.2.3.3', title: 'Genotoxicity',                                 readOnly: true },
  { section: '4.2.3.4', title: 'Carcinogenicity',                              readOnly: true },
  { section: '4.2.3.5', title: 'Reproductive and Developmental Toxicity',      readOnly: true },
  { section: '4.2.3.6', title: 'Local Tolerance',                              readOnly: true },
  { section: '4.2.3.7', title: 'Other Toxicity Studies',                       readOnly: true },
  { section: '4.3',     title: 'Literature References' },

  // ---- Module 5 — Clinical Study Reports (readOnly — Module A sources) ----
  { section: '5.1',     title: 'Module 5 Table of Contents',                   system: true },
  { section: '5.2',     title: 'Tabular Listing of All Clinical Studies',      system: true },
  { section: '5.3',     title: 'Clinical Study Reports',                       system: true },
  { section: '5.3.1',   title: 'Biopharmaceutic Study Reports',                readOnly: true },
  { section: '5.3.2',   title: 'Human Biomaterial Pharmacokinetic Studies',    readOnly: true },
  { section: '5.3.3',   title: 'Human Pharmacokinetic (PK) Studies',           readOnly: true },
  { section: '5.3.4',   title: 'Human Pharmacodynamic (PD) Studies',           readOnly: true },
  { section: '5.3.5',   title: 'Reports of Efficacy and Safety Studies',       readOnly: true },
  { section: '5.3.5.1', title: 'Study Reports of Controlled Clinical Studies', readOnly: true },
  { section: '5.3.5.2', title: 'Study Reports of Uncontrolled Clinical Studies', readOnly: true },
  { section: '5.3.5.3', title: 'Reports of Analyses of Data from More Than One Study', readOnly: true },
  { section: '5.3.5.4', title: 'Other Clinical Study Reports',                 readOnly: true },
  { section: '5.3.6',   title: 'Reports of Postmarketing Experience',          readOnly: true },
  { section: '5.3.7',   title: 'Case Report Forms and Individual Patient Listings', readOnly: true },
  { section: '5.4',     title: 'Literature References' },
]

// Shape reg-submission rows for the UI's packages/types RegulatorySubmission
// interface. Gaps caught during Phase 2 shape audit (Batch 40):
//   - Prisma `targetHas` → UI `targetHAs` (casing)
//   - Missing title/compound/indication: synthesized from the Module A source
//     project (title = `<srcProjectName> — <submissionType>`, compound +
//     indication fall through to srcProject.indication / srcProject.name)
//   - project? (UI display): resolved from the owning project's name
//   - Optional derived display fields (consistencyFlagged, cmcReadinessPct,
//     etc.) returned as undefined — UI null-checks; dedicated endpoints
//     compute them on demand (/consistency, /cmc-readiness, /canonical-json).
function submissionShape(
  s: { targetHas: string[]; submissionType: string; projectId: string; sourceModuleAProjectId: string } & Record<string, unknown>,
  srcProject: { name: string; indication: string | null } | null,
  owningProject: { name: string } | null,
) {
  const { targetHas, ...rest } = s
  const srcName = srcProject?.name ?? s.sourceModuleAProjectId
  return {
    ...rest,
    targetHAs: targetHas,
    title: `${srcName} — ${s.submissionType.toUpperCase().replace('_', '/')}`,
    compound: srcProject?.indication ?? '',
    indication: srcProject?.indication ?? '',
    project: owningProject?.name ?? s.projectId,
  }
}

async function fetchSrcProjects(prisma: import('@prisma/client').PrismaClient, srcIds: string[]) {
  if (srcIds.length === 0) return new Map<string, { name: string; indication: string | null }>()
  const rows = await prisma.project.findMany({
    where: { id: { in: Array.from(new Set(srcIds)) } },
    select: { id: true, name: true, indication: true },
  })
  return new Map(rows.map(r => [r.id, { name: r.name, indication: r.indication }]))
}

export const regSubmissionsProjectScopedRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:projectId/reg-submissions', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const project = await app.prisma.project.findUnique({ where: { id: projectId }, select: { name: true } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })
    const rows = await app.prisma.regulatorySubmission.findMany({
      where: { projectId },
      orderBy: { updatedAt: 'desc' },
    })
    const srcMap = await fetchSrcProjects(app.prisma, rows.map(r => r.sourceModuleAProjectId))
    return rows.map(r => submissionShape(r, srcMap.get(r.sourceModuleAProjectId) ?? null, project))
  })

  app.post('/:projectId/reg-submissions', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { projectId } = request.params as { projectId: string }
    const parsed = createSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    // Policy required gate (2026-12-07) — see require-policy.ts. RW stores
    // docType as the submission type enum (ind / nda_maa / …), matching what
    // the policy admin stores.
    if (!(await hasCurrentPolicy(app.prisma, 'D', parsed.data.submissionType))) {
      const err = policyRequiredError('D', parsed.data.submissionType)
      return reply.code(err.statusCode).send(err.body)
    }

    const project = await app.prisma.project.findUnique({ where: { id: projectId } })
    if (!project) return reply.code(404).send({ error: 'project_not_found' })

    const srcA = await app.prisma.project.findUnique({ where: { id: parsed.data.sourceModuleAProjectId } })
    if (!srcA) return reply.code(400).send({ error: 'validation', message: 'sourceModuleAProjectId not found' })

    const taTag = await resolveTa(app.prisma, parsed.data.taTag, project.therapeuticArea)
    if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag))

    const created = await app.prisma.$transaction(async (tx) => {
      const sub = await tx.regulatorySubmission.create({
        data: {
          projectId,
          sourceModuleAProjectId: parsed.data.sourceModuleAProjectId,
          submissionType: parsed.data.submissionType,
          taTag,
          targetHas: parsed.data.targetHas,
          ectdVersion: parsed.data.ectdVersion,
          validatorEngine: parsed.data.validatorEngine,
          ownerId: parsed.data.ownerId ?? request.user!.id,
        },
      })
      await tx.ectdGranularityNode.createMany({
        data: DEFAULT_ECTD_NODES.map(n => ({
          submissionId: sub.id,
          moduleSection: n.section,
          sectionTitle: n.title,
          isReadOnly: !!n.readOnly,
          isSystemGenerated: !!n.system,
          status: n.system ? 'auto_generated' : 'not_started',
        })),
      })
      return sub
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'reg_submission_created',
      entityType: 'reg_submission',
      entityId: created.id,
      details: {
        projectId,
        submissionType: created.submissionType,
        targetHas: created.targetHas,
        validatorEngine: created.validatorEngine,
      },
      ipAddress: request.ip ?? null,
    })

    const srcMap = await fetchSrcProjects(app.prisma, [created.sourceModuleAProjectId])
    return reply.code(201).send(submissionShape(created, srcMap.get(created.sourceModuleAProjectId) ?? null, project))
  })
}

export const regSubmissionsRoutes: FastifyPluginAsync = async (app) => {
  app.get('/:submissionId', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const sub = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!sub) return reply.code(404).send({ error: 'not_found' })
    const [srcMap, owning] = await Promise.all([
      fetchSrcProjects(app.prisma, [sub.sourceModuleAProjectId]),
      app.prisma.project.findUnique({ where: { id: sub.projectId }, select: { name: true } }),
    ])
    return submissionShape(sub, srcMap.get(sub.sourceModuleAProjectId) ?? null, owning)
  })

  app.patch('/:submissionId', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const parsed = patchSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const existing = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!existing) return reply.code(404).send({ error: 'not_found' })

    // Only a changed TA is validated; keeping the current one is always fine.
    let taTag = parsed.data.taTag
    if (taTag !== undefined) {
      taTag = await resolveTa(app.prisma, taTag, existing.taTag) ?? undefined
      if (!taTag) return reply.code(400).send(invalidTaBody(parsed.data.taTag!))
    }

    const updated = await app.prisma.regulatorySubmission.update({
      where: { id: submissionId },
      data: { ...parsed.data, taTag },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'reg_submission_updated',
      entityType: 'reg_submission',
      entityId: submissionId,
      details: { changedFields: Object.keys(parsed.data) },
      ipAddress: request.ip ?? null,
    })
    return updated
  })

  app.post('/:submissionId/advance-stage', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const sub = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!sub) return reply.code(404).send({ error: 'not_found' })

    const from = sub.stage as SubmissionStage
    const to = nextSubmissionStage(from)
    if (!to) {
      return reply.code(422).send({
        error: 'terminal',
        message: `Submission is at terminal stage ${from} (${STAGE_LABELS[from]})`,
      })
    }

    // Gate 3→4: latest consistency run passed AND CMC report acknowledged.
    if (from === 3) {
      const latestConsistency = await app.prisma.consistencyCheckResult.findFirst({
        where: { submissionId },
        orderBy: { runAt: 'desc' },
      })
      if (!latestConsistency || !latestConsistency.passed) {
        return reply.code(422).send({
          error: 'consistency_fail',
          message: 'Latest consistency check must pass (no unresolved major contradictions) before advancing from finalisation.',
        })
      }
      const cmc = await app.prisma.cmcReadinessReport.findUnique({ where: { submissionId } })
      if (!cmc || !cmc.acknowledgedBy) {
        return reply.code(422).send({
          error: 'cmc_not_ack',
          message: 'CMC readiness report must be generated and acknowledged before advancing from finalisation.',
        })
      }
    }

    // Gate 5→6: latest validation run passed (critical==0 && major==0).
    if (from === 5) {
      const latestVal = await app.prisma.ectdValidationResult.findFirst({
        where: { submissionId },
        orderBy: { runAt: 'desc' },
      })
      if (!latestVal || !latestVal.passed) {
        return reply.code(422).send({
          error: 'validation_fail',
          message: 'Latest eCTD validation must pass (no critical or major errors) before gateway transmission.',
        })
      }
    }

    const updated = await app.prisma.regulatorySubmission.update({
      where: { id: submissionId },
      data: {
        stage: to,
        status: STAGE_LABELS[to],
      },
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'reg_submission_stage_advanced',
      entityType: 'reg_submission',
      entityId: submissionId,
      details: { from, to, fromLabel: STAGE_LABELS[from], toLabel: STAGE_LABELS[to] },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // --- eCTD granularity nodes ---------------------------------------------

  app.get('/:submissionId/ectd-nodes', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const sub = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!sub) return reply.code(404).send({ error: 'not_found' })
    return app.prisma.ectdGranularityNode.findMany({
      where: { submissionId },
      orderBy: { moduleSection: 'asc' },
    })
  })

  app.patch('/:submissionId/ectd-nodes/:nodeId', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId, nodeId } = request.params as { submissionId: string; nodeId: string }
    const parsed = patchNodeSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })

    const node = await app.prisma.ectdGranularityNode.findFirst({
      where: { id: nodeId, submissionId },
    })
    if (!node) return reply.code(404).send({ error: 'not_found' })

    // DD-D-001: read-only nodes (Module 5 and system-generated) cannot be
    // mutated by any role. Admins who need to force a change should amend
    // the schema's isReadOnly, not shortcut the gate.
    if (node.isReadOnly) {
      return reply.code(422).send({
        error: 'node_read_only',
        message: `eCTD node ${node.moduleSection} is read-only (DD-D-001). Module 5 nodes are populated from Module A source documents and cannot be edited here.`,
      })
    }

    const updated = await app.prisma.ectdGranularityNode.update({
      where: { id: nodeId },
      data: parsed.data,
    })

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'ectd_node_updated',
      entityType: 'reg_submission',
      entityId: submissionId,
      details: { nodeId, moduleSection: node.moduleSection, changedFields: Object.keys(parsed.data) },
      ipAddress: request.ip ?? null,
    })

    return updated
  })

  // --- UI-shorthand aliases -------------------------------------------
  // Web client (apps/web/src/modules/regulatory-writing/api/
  // regulatoryWriting.ts) calls /ectd-map and /ectd-map/:nodeId; API
  // canonical path is /ectd-nodes. Alias so the UI doesn't 404.
  app.get('/:submissionId/ectd-map', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const sub = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!sub) return reply.code(404).send({ error: 'not_found' })
    return app.prisma.ectdGranularityNode.findMany({
      where: { submissionId },
      orderBy: { moduleSection: 'asc' },
    })
  })

  // Package RD-1 — Index Module A source documents for CSR grounding.
  //
  // Enumerates Documents in the submission's `sourceModuleAProjectId`
  // project and enqueues one `regulatory.index_csr_source` job per
  // live Document. The worker writes a CanonicalJsonEntry row per
  // (submission, document) containing the structural identifiers
  // (tables, sections, figures, study IDs, citation markers) extracted
  // from the document's section bodies. The ai-suggest route's
  // buildRegulatoryAttachedContext() reads those entries as the
  // allowedTokens list for citation-grounding checks.
  //
  // Idempotent: the worker deletes any prior entry for the same
  // (submission, document) before inserting the fresh one, so re-runs
  // are safe.
  app.post('/:submissionId/index-sources', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId } = request.params as { submissionId: string }
    const sub = await app.prisma.regulatorySubmission.findUnique({ where: { id: submissionId } })
    if (!sub) return reply.code(404).send({ error: 'not_found' })

    const docs = await app.prisma.document.findMany({
      where:  { projectId: sub.sourceModuleAProjectId, deletedAt: null, currentVersionId: { not: null } },
      select: { id: true, type: true, title: true },
    })

    let enqueued = 0
    const jobIds: string[] = []
    for (const doc of docs) {
      const jobId = `reg-index-csr-${submissionId}-${doc.id}`
      try {
        await app.queue.enqueue('regulatory.index_csr_source', {
          submissionId,
          sourceDocId: doc.id,
          actorId:     request.user!.id,
        }, { jobId })
        jobIds.push(jobId)
        enqueued++
      } catch (err) {
        request.log.warn({ err, submissionId, docId: doc.id }, 'index-sources: enqueue failed for document')
      }
    }

    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'reg_submission_sources_indexed',
      entityType: 'reg_submission',
      entityId: submissionId,
      details: { documentCount: docs.length, enqueued, jobIds },
      ipAddress: request.ip ?? null,
    })

    return reply.code(202).send({
      submissionId,
      documentCount: docs.length,
      enqueued,
      sampleDocuments: docs.slice(0, 10).map(d => ({ id: d.id, type: d.type, title: d.title })),
    })
  })

  app.patch('/:submissionId/ectd-map/:nodeId', { preHandler: requireAuth({ modules: ['D'] }) }, async (request, reply) => {
    const { submissionId, nodeId } = request.params as { submissionId: string; nodeId: string }
    const parsed = patchNodeSchema.safeParse(request.body)
    if (!parsed.success) return reply.code(400).send({ error: 'validation', issues: parsed.error.issues })
    const node = await app.prisma.ectdGranularityNode.findFirst({ where: { id: nodeId, submissionId } })
    if (!node) return reply.code(404).send({ error: 'not_found' })
    if (node.isReadOnly) {
      return reply.code(422).send({ error: 'node_read_only', message: `eCTD node ${node.moduleSection} is read-only (DD-D-001).` })
    }
    const updated = await app.prisma.ectdGranularityNode.update({ where: { id: nodeId }, data: parsed.data })
    await app.audit.append({
      timestamp: new Date().toISOString(),
      actorId: request.user!.id,
      action: 'ectd_node_updated',
      entityType: 'reg_submission',
      entityId: submissionId,
      details: { nodeId, moduleSection: node.moduleSection, changedFields: Object.keys(parsed.data), aliasPath: 'ectd-map' },
      ipAddress: request.ip ?? null,
    })
    return updated
  })
}
