// Signing as each person's work finishes (SME decision, 2026-12-01) — the 'as_work_finishes' chain.
//
//   - Each Author (R) signs when they Submit for review; the first submit opens the chain.
//   - Each Reviewer (C) signs when they Mark review done. QC (Q) and Informed (I) never sign.
//   - Each Approver (A) approves and signs in one step once every Author and Reviewer on the document has
//     signed, the document awaits signature and no CRM meeting is open.
//   - The last required signature makes the document signed.
//   - Any return to authoring cancels the chain (return-to-authoring.ts); the next submit opens a new one and
//     everyone signs again.
//
// Records are added as people sign — nothing is queued in advance — so who has to sign is always the
// document's RACI as it is now (requiredSigners). The mandatory checklist blocks no signature in this flow.
// An Author signs the content as it is at their submit, while other Authors may still be writing, so the
// signed-content check at export leaves Author signatures out (documents/routes.ts).
//
// Chains started before this flow (approvers_first and older) are untouched and finish on their own rules.

import type { FastifyInstance } from 'fastify'
import type { Prisma, PrismaClient } from '@prisma/client'
import { createHash } from 'node:crypto'
import { onlyRolesIn, type AuthenticatedUser } from '../../../auth/rbac.js'
import { canonicalRole } from '../../../auth/role-combos.js'
import { verifyPassword } from '../../../auth/password.js'
import { hashSections } from '../documents/service.js'
import { requiredSigners, type SignatureMeaning } from './access.js'

export const WORKFLOW_CHAIN_TYPE = 'as_work_finishes'

/**
 * Whether Authors sign at Submit for review and Reviewers sign at Mark review done. OFF since 2026-12-18: only
 * Approvers e-sign (Approve & E-sign). Submitting and marking a review done are still recorded (submittedAt /
 * reviewedAt, audit trail); they just ask for no password and add no signature. The Approvers' gate becomes "every
 * Author has submitted and every Reviewer has finished" (workflowSigningState). Turning this back on restores the
 * sign-at-each-step flow described at the top of this file. Set AUTHOR_REVIEWER_ESIGN_ENABLED=true to turn it back on; the web build
 * needs VITE_AUTHOR_REVIEWER_ESIGN=true with it (apps/web/src/config/esign.ts hides the password boxes) — the two
 * must move together.
 */
export const authorReviewerEsignEnabled = (): boolean => process.env.AUTHOR_REVIEWER_ESIGN_ENABLED === 'true'

export const SIGNING_AUTH_METHOD = 'Login session + password re-entered at signing'
export const SIGNING_TIME_SOURCE = 'Server clock (UTC)'

// Postgres advisory-lock key serialising signature-id allocation (same key as start-chain.ts).
const SIGNATURE_ID_LOCK_KEY = 7301001

const MEANING_ROLE: Record<string, string> = { authored: 'Author', reviewed: 'Reviewer', approved: 'Approver' }

/** What a signer sends with the action that signs: their login password, plus their own context. */
export interface SignInput { password: string; localTime: string; deviceInfo?: string }

type Refusal = { ok: false; status: number; body: Record<string, unknown> }

/** The document's running chain in this flow, or null (none yet, or an older chain type). */
export async function activeWorkflowChain(prisma: Pick<PrismaClient, 'signatureChain'>, documentId: string) {
  return prisma.signatureChain.findFirst({
    where:   { documentId, chainType: WORKFLOW_CHAIN_TYPE, status: { in: ['initiated', 'in_progress'] } },
    include: { records: { orderBy: { step: 'asc' } } },
  })
}

/** Whether the document has an older (pre-2026-12-01) chain still running — it finishes on its own rules. */
export async function legacyChainActive(prisma: Pick<PrismaClient, 'signatureChain'>, documentId: string): Promise<boolean> {
  const chain = await prisma.signatureChain.findFirst({
    where:  { documentId, chainType: { not: WORKFLOW_CHAIN_TYPE }, status: { in: ['initiated', 'in_progress'] } },
    select: { id: true },
  })
  return chain !== null
}

/**
 * Checks the signer may sign now: not while working as Project Manager when they hold another role, a
 * password on file, and the right password (a wrong one is audited). Returns the stored hash to fingerprint.
 */
export async function checkSignerCredential(app: FastifyInstance, args: {
  actor: AuthenticatedUser
  documentId: string
  password: string | undefined
  ipAddress: string | null
}): Promise<{ ok: true; passwordHash: string } | Refusal> {
  const { actor } = args
  if (onlyRolesIn(actor, ['pm'])) {
    const held = await app.prisma.user.findUnique({ where: { id: actor.id }, select: { role: true, additionalRoles: true } })
    if (held && [held.role, ...(held.additionalRoles ?? [])].some(r => canonicalRole(r) !== 'pm')) {
      return { ok: false, status: 409, body: {
        error:   'switch_role_to_sign',
        message: "You're working as Project Manager. Switch to your Contributor role to sign this document.",
      } }
    }
  }
  if (!args.password) {
    return { ok: false, status: 400, body: { error: 'password_required', message: 'Enter your password to sign.' } }
  }
  const signer = await app.prisma.user.findUnique({ where: { id: actor.id }, select: { passwordHash: true } })
  if (!signer?.passwordHash) {
    return { ok: false, status: 409, body: {
      error:   'no_password_on_file',
      message: 'Your account has no password set, so you cannot sign yet. Set a password from the sign-in page first.',
    } }
  }
  if (!(await verifyPassword(args.password, signer.passwordHash))) {
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    actor.id,
      action:     'signature_password_failed',
      entityType: 'document',
      entityId:   args.documentId,
      details:    { workflow: WORKFLOW_CHAIN_TYPE },
      ipAddress:  args.ipAddress,
    })
    return { ok: false, status: 422, body: { error: 'wrong_password', message: 'That password is not correct. Please try again.' } }
  }
  return { ok: true, passwordHash: signer.passwordHash }
}

/** Whether this person has already signed with this meaning in the chain. */
export function hasSigned(records: ReadonlyArray<{ signerId: string; meaning: string; status: string }>, userId: string, meaning: SignatureMeaning): boolean {
  return records.some(r => r.signerId === userId && r.meaning === meaning && r.status === 'signed')
}

/**
 * Records one signature in the document's running chain, opening the chain when there is none. The signature
 * is bound to the document's current content (§11.70). Audited as signature_recorded (and signature_initiated
 * when the chain was opened here).
 */
export async function recordWorkflowSignature(app: FastifyInstance, args: {
  documentId: string
  actorId: string
  meaning: SignatureMeaning
  passwordHash: string
  input: SignInput
  ipAddress: string | null
}) {
  const { documentId, actorId, meaning, input } = args
  const doc = await app.prisma.document.findUnique({
    where:   { id: documentId },
    include: { currentVersion: { include: { sections: { select: { sectionId: true, contentHtml: true } } } } },
  })
  if (!doc?.currentVersion) throw new Error(`document ${documentId} has no current version to sign`)
  const documentHash = hashSections(doc.currentVersion.sections)
  const versionAtSigning = doc.currentVersion.versionNumber
  const signer = await app.prisma.user.findUnique({ where: { id: actorId }, select: { name: true } })
  const credentialHash = createHash('sha256').update(`password-credential:${args.passwordHash}`, 'utf8').digest('hex')
  const now = new Date()

  const { chain, record, opened } = await app.prisma.$transaction(async (tx) => {
    // One lock for both the chain and the signature id, so two signatures at the same moment neither open
    // two chains nor take the same id.
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${SIGNATURE_ID_LOCK_KEY})`)
    const running = await activeWorkflowChain(tx, documentId)
    const opened = running === null
    const chain = running ?? { ...(await tx.signatureChain.create({
      data: { documentId, chainType: WORKFLOW_CHAIN_TYPE, status: 'in_progress', initiatedBy: actorId },
    })), records: [] as NonNullable<typeof running>['records'] }
    const step = chain.records.reduce((m, r) => Math.max(m, r.step), 0) + 1
    const id = await nextRecordId(tx, chain.records[0]?.id ?? null, step)
    const record = await tx.signatureRecord.create({
      data: {
        id,
        chainId:          chain.id,
        signerId:         actorId,
        signerName:       signer?.name ?? actorId,
        signerRole:       MEANING_ROLE[meaning] ?? meaning,
        step,
        meaning,
        status:           'signed',
        scopeSections:    [],
        documentHash,
        versionAtSigning,
        credentialHash,
        timestampUtc:     now,
        localTime:        input.localTime,
        timeSource:       SIGNING_TIME_SOURCE,
        authMethod:       SIGNING_AUTH_METHOD,
        deviceInfo:       input.deviceInfo ?? null,
        networkInfo:      args.ipAddress,
      },
    })
    return { chain, record, opened }
  })

  if (opened) {
    await app.audit.append({
      timestamp:  now.toISOString(),
      actorId,
      action:     'signature_initiated',
      entityType: 'document',
      entityId:   documentId,
      details:    { chainId: chain.id, chainType: WORKFLOW_CHAIN_TYPE, automatic: true },
      ipAddress:  args.ipAddress,
    })
  }
  return { chain, record, documentHash, versionAtSigning, timestamp: now }
}

/** The audit entry for a recorded signature (written by the caller once the rest of its action is saved). */
export function signatureAuditEntry(args: {
  documentId: string; actorId: string; ipAddress: string | null; complete: boolean
  record: { id: string; chainId: string; step: number; meaning: string }
  documentHash: string; versionAtSigning: string; extra?: Record<string, unknown>
}) {
  return {
    timestamp:  new Date().toISOString(),
    actorId:    args.actorId,
    action:     args.complete ? 'document_signed' : 'signature_recorded',
    entityType: 'document',
    entityId:   args.documentId,
    details: {
      chainId: args.record.chainId, recordId: args.record.id, step: args.record.step, meaning: args.record.meaning,
      documentHash: args.documentHash, versionAtSigning: args.versionAtSigning, authMethod: SIGNING_AUTH_METHOD,
      chainType: WORKFLOW_CHAIN_TYPE, ...args.extra,
    },
    ipAddress: args.ipAddress,
  }
}

export interface PendingSigner { userId: string; name: string; meaning: SignatureMeaning }

/**
 * Who still has to sign, by the document's RACI as it is now, and whether the Authors and Reviewers are done.
 * Someone added after their own step has passed this round (an Author once the document is in review, a Reviewer once
 * it awaits signature) takes part from the next round (SME decision, 2026-12-03): they are not waited for now. A return
 * to authoring starts that round (resetRaciRound), and they sign in it like everyone else.
 */
export async function workflowSigningState(
  prisma: PrismaClient,
  doc: { id: string; projectId: string; status?: string },
  records: ReadonlyArray<{ signerId: string; meaning: string; status: string }>,
): Promise<{ pending: PendingSigner[]; authorsAndReviewersDone: boolean; complete: boolean; hasApprover: boolean }> {
  const named = await requiredSigners(prisma, doc)
  const nextRound = doc.status ? await nextRoundSigners(prisma, doc.id, doc.status) : new Set<string>()
  const pending: PendingSigner[] = []
  let hasApprover = false
  for (const n of named) {
    for (const meaning of n.meanings) {
      if (nextRound.has(`${n.userId}:${meaning}`)) continue
      if (meaning === 'approved') hasApprover = true
      // Authors and Reviewers don't sign while that is switched off: nothing to wait for from them as signers.
      if (!authorReviewerEsignEnabled() && meaning !== 'approved') continue
      if (!hasSigned(records, n.userId, meaning)) pending.push({ userId: n.userId, name: n.name, meaning })
    }
  }
  const authorsAndReviewersDone = authorReviewerEsignEnabled()
    ? pending.every(p => p.meaning === 'approved')
    : await authorsSubmittedAndReviewersDone(prisma, doc.id, nextRound)
  return { pending, authorsAndReviewersDone, hasApprover, complete: hasApprover && pending.length === 0 }
}

/**
 * The Approvers' gate with Author / Reviewer signing off: every active Author (R) has submitted their part and every
 * active Reviewer (C) has marked their review done. Someone who takes part from the next round is not waited for.
 */
async function authorsSubmittedAndReviewersDone(prisma: PrismaClient, documentId: string, nextRound: ReadonlySet<string>): Promise<boolean> {
  const rows = await prisma.documentRaci.findMany({
    where:  { documentId, removedAt: null, letter: { in: ['R', 'C'] } },
    select: { userId: true, letter: true, submittedAt: true, reviewedAt: true },
  })
  return rows.every(r => {
    if (nextRound.has(`${r.userId}:${r.letter === 'R' ? 'authored' : 'reviewed'}`)) return true
    return r.letter === 'R' ? Boolean(r.submittedAt) : Boolean(r.reviewedAt)
  })
}

/**
 * Opens the document's running chain with no signature in it, once it awaits signature. With Author / Reviewer
 * signing off nobody's signature opens it, yet the E-Signature tab, the Approvers' pending list and the finish all
 * hang off a running chain. Does nothing when one is already running.
 */
export async function openWorkflowChain(app: FastifyInstance, args: { documentId: string; actorId: string; ipAddress: string | null }) {
  const created = await app.prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${SIGNATURE_ID_LOCK_KEY})`)
    if (await activeWorkflowChain(tx, args.documentId)) return null
    return tx.signatureChain.create({
      data: { documentId: args.documentId, chainType: WORKFLOW_CHAIN_TYPE, status: 'in_progress', initiatedBy: args.actorId },
    })
  })
  if (created) {
    await app.audit.append({
      timestamp:  new Date().toISOString(),
      actorId:    args.actorId,
      action:     'signature_initiated',
      entityType: 'document',
      entityId:   args.documentId,
      details:    { chainId: created.id, chainType: WORKFLOW_CHAIN_TYPE, automatic: true },
      ipAddress:  args.ipAddress,
    })
  }
  return created
}

// The statuses past each letter's own step: an Author's ends at Submit for review, a Reviewer's at the move to
// QC (in_qc, qc_released) and on. Approvers act last, so they are never added "too late" before the document is signed.
const AUTHOR_STEP_PASSED = new Set(['in_review', 'in_qc', 'qc_released', 'crm_in_progress', 'pending_signature', 'signed'])
const REVIEWER_STEP_PASSED = new Set(['in_qc', 'qc_released', 'pending_signature', 'signed'])

/**
 * "userId:meaning" for each signer who takes part from the next round: every part they hold for that meaning was
 * added after its step had passed and isn't finished. The document only moves past a step once everyone then on it
 * has finished it (or been removed), so an unfinished part past its step is one added afterwards.
 */
export async function nextRoundSigners(prisma: PrismaClient, documentId: string, status: string): Promise<Set<string>> {
  const authorsLate = AUTHOR_STEP_PASSED.has(status)
  const reviewersLate = REVIEWER_STEP_PASSED.has(status)
  if (!authorsLate && !reviewersLate) return new Set()
  const rows = await prisma.documentRaci.findMany({
    where:  { documentId, removedAt: null, letter: { in: ['R', 'C'] } },
    select: { userId: true, letter: true, submittedAt: true, reviewedAt: true, rejectedAt: true },
  })
  const late = new Map<string, boolean>()   // "userId:meaning" → every part is late
  for (const r of rows) {
    const meaning = r.letter === 'R' ? 'authored' : 'reviewed'
    const isLate = r.letter === 'R'
      ? authorsLate && !r.submittedAt && !r.rejectedAt
      : reviewersLate && !r.reviewedAt && !r.rejectedAt
    const key = `${r.userId}:${meaning}`
    late.set(key, (late.get(key) ?? true) && isLate)
  }
  return new Set([...late].filter(([, isLate]) => isLate).map(([key]) => key))
}

/** A CRM meeting for the document that is scheduled or running — Approvers wait until it is closed. */
export async function openCrmMeeting(prisma: PrismaClient, documentId: string) {
  return prisma.crmMeeting.findFirst({
    where:  { documentId, status: { in: ['scheduled', 'in_progress'] } },
    select: { id: true, meetingRef: true, status: true },
  })
}

// SIG-####-XY: the chain's number, then a suffix from the step (A0…A9, B0…). A chain's later signatures keep
// the number its first one got; the first one takes the next free number.
async function nextRecordId(tx: Prisma.TransactionClient, firstRecordId: string | null, step: number): Promise<string> {
  let seq: string
  if (firstRecordId) {
    seq = firstRecordId.replace('SIG-', '').split('-')[0]!
  } else {
    const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      "SELECT \"id\" FROM signature_records WHERE \"id\" LIKE 'SIG-%' ORDER BY \"id\" DESC LIMIT 1",
    )
    const latest = rows[0]?.id
    seq = String(latest ? Number(latest.replace('SIG-', '').split('-')[0]) + 1 : 1).padStart(4, '0')
  }
  const i = step - 1
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  return `SIG-${seq}-${alphabet[Math.floor(i / 10) % 26]}${i % 10}`
}

/** Tells each Approver who hasn't decided yet that the document is ready for Approve & E-sign. Never throws. */
export async function notifyApproversReady(app: FastifyInstance, documentId: string, actorId: string): Promise<void> {
  if (!app.hasDecorator('notifications')) return
  try {
    const doc = await app.prisma.document.findUnique({ where: { id: documentId }, select: { title: true, projectId: true } })
    if (!doc) return
    const rows = await app.prisma.documentRaci.findMany({
      where:  { documentId, letter: 'A', removedAt: null, rejectedAt: null, documentApprovedAt: null },
      select: { userId: true },
    })
    const base = `/projects/${doc.projectId}/clinical-writing/documents/${documentId}`
    for (const recipientId of new Set(rows.map(r => r.userId))) {
      try {
        await app.notifications.send({
          recipientId,
          kind:     'signature_requested',
          title:    `Your approval is needed on "${doc.title}"`,
          body:     authorReviewerEsignEnabled()
            ? 'Every Author and Reviewer has signed. Open the document to read it and use Approve & E-sign.'
            : 'Every Author has submitted and every Reviewer has finished. Open the document to read it and use Approve & E-sign.',
          linkPath: `${base}/review`,
          payload:  { documentId, projectId: doc.projectId, startedBy: actorId },
        })
      } catch (err) {
        app.log.warn({ err, documentId, recipientId }, 'approver-ready notification failed')
      }
    }
  } catch (err) {
    app.log.warn({ err, documentId }, 'approver-ready notifications failed')
  }
}
