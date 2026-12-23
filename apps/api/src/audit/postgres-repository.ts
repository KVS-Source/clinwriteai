// Postgres-backed AuditRepository — the production implementation.
// Per ADR 0002: writes bypass Prisma's query builder for audit_events and go
// through raw SQL so the hash chain stays authoritative.
//
// Concurrency: hash chains are inherently serial. We use a transaction-scoped
// advisory lock (pg_advisory_xact_lock) so concurrent writers queue in Postgres
// rather than racing to compute prev_hash. The lock key is a hash of the
// literal 'audit_events' — same key on every connection in the cluster.

import type { PrismaClient } from '@prisma/client'
import type { AuditEventShape } from './hash.js'
import { DOCUMENT_LINKED_ENTITY_TYPES, type AuditRepository, type EntityPage, type EntityPageOptions, type VerifyChainResult } from './repository.js'
import { computeRowHash, plainShape } from './hash.js'
import { isKnownAuditException, knownExceptionsInRange } from './known-exceptions.js'

// Deterministic 32-bit int derived from CRC32-like fold of 'audit_events'.
// Must stay constant across deploys — rotating this key breaks the ordering
// guarantee between in-flight transactions written against the old vs new key.
const AUDIT_ADVISORY_LOCK_KEY = 7_438_912_041n % 2_147_483_647n  // fits int4

// Rows per round-trip when verifying the chain.
const VERIFY_BATCH_SIZE = 5_000

interface AuditRow {
  id: string
  timestamp: Date
  actor_id: string
  action: string
  entity_type: string
  entity_id: string
  details: Record<string, unknown>
  ip_address: string | null
  prev_hash: string
  row_hash: string
}

export class PostgresAuditRepository implements AuditRepository {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly auditSecret: string,
  ) {}

  async append(event: AuditEventShape): Promise<{ id: string; rowHash: string }> {
    return this.prisma.$transaction(async (tx) => {
      // Serialize concurrent audit writes so prev_hash reads are consistent.
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${AUDIT_ADVISORY_LOCK_KEY})`)

      const lastRows = await tx.$queryRawUnsafe<Array<{ row_hash: string }>>(
        'SELECT row_hash FROM audit_events ORDER BY id DESC LIMIT 1',
      )
      const prevHash = lastRows[0]?.row_hash ?? ''

      const rowHash = computeRowHash(prevHash, event, this.auditSecret)

      const inserted = await tx.$queryRawUnsafe<Array<{ id: bigint }>>(
        `INSERT INTO audit_events
           (actor_id, action, entity_type, entity_id, details, ip_address, prev_hash, row_hash, "timestamp")
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
         RETURNING id`,
        event.actorId,
        event.action,
        event.entityType,
        event.entityId,
        JSON.stringify(event.details),
        event.ipAddress,
        prevHash,
        rowHash,
        new Date(event.timestamp),
      )

      const id = inserted[0]?.id
      if (id === undefined) throw new Error('audit_events INSERT returned no id')
      return { id: String(id), rowHash }
    })
  }

  async listForEntity(
    entityType: string,
    entityId: string,
    limit = 100,
  ): Promise<ReadonlyArray<AuditEventShape & { id: string; prevHash: string; rowHash: string }>> {
    const rows = await this.prisma.$queryRawUnsafe<AuditRow[]>(
      `SELECT id, "timestamp", actor_id, action, entity_type, entity_id, details, ip_address, prev_hash, row_hash
       FROM audit_events
       WHERE entity_type = $1 AND entity_id = $2
       ORDER BY id ASC
       LIMIT $3`,
      entityType,
      entityId,
      limit,
    )
    return rows.map(toShape)
  }

  async pageForEntity(entityType: string, entityId: string, opts: EntityPageOptions = {}): Promise<EntityPage> {
    return this.pageWhere('entity_type = $1 AND entity_id = $2', [entityType, entityId], opts)
  }

  async pageForDocument(documentId: string, opts: EntityPageOptions = {}): Promise<EntityPage> {
    // The linked entity types are matched as a literal list, so the partial index
    // (audit_events_document_link_idx, migration 138) can serve the lookup.
    const linked = DOCUMENT_LINKED_ENTITY_TYPES.map(t => `'${t}'`).join(', ')
    return this.pageWhere(
      `((entity_type = 'document' AND entity_id = $1) OR (entity_type IN (${linked}) AND details->>'documentId' = $1))`,
      [documentId],
      opts,
    )
  }

  // `head` picks the entries and uses $1..$n for headArgs; the filters then take the next placeholders.
  private async pageWhere(head: string, headArgs: readonly string[], opts: EntityPageOptions): Promise<EntityPage> {
    const { limit = 100, offset = 0, action, actions, excludeActions, from, to } = opts
    const n = headArgs.length
    const filter = `${head} AND ($${n + 1}::text IS NULL OR action = $${n + 1}::text)
           AND ($${n + 2}::timestamptz IS NULL OR "timestamp" >= $${n + 2}::timestamptz)
           AND ($${n + 3}::timestamptz IS NULL OR "timestamp" <= $${n + 3}::timestamptz)
           AND ($${n + 4}::text[] IS NULL OR action = ANY($${n + 4}::text[]))
           AND ($${n + 5}::text[] IS NULL OR NOT (action = ANY($${n + 5}::text[])))`
    const filterArgs = [action ?? null, from ?? null, to ?? null, actions ? [...actions] : null, excludeActions ? [...excludeActions] : null]
    const [rows, counts] = await Promise.all([
      this.prisma.$queryRawUnsafe<AuditRow[]>(
        `SELECT id, "timestamp", actor_id, action, entity_type, entity_id, details, ip_address, prev_hash, row_hash
         FROM audit_events
         WHERE ${filter}
         ORDER BY id DESC
         LIMIT $${n + 6} OFFSET $${n + 7}`,
        ...headArgs,
        ...filterArgs,
        limit,
        offset,
      ),
      this.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
        `SELECT COUNT(*) AS n FROM audit_events
         WHERE ${filter}`,
        ...headArgs,
        ...filterArgs,
      ),
    ])
    return { rows: rows.map(toShape), total: Number(counts[0]?.n ?? 0) }
  }

  async verifyChain(fromId?: string, toId?: string): Promise<VerifyChainResult> {
    // Walk the range in fixed-size batches (keyset on id) so memory stays
    // flat as the log grows. The expected prev_hash carries across batches,
    // so the result is identical to checking the whole range in one pass.
    const unexpected: string[] = []
    let afterId: string | null = null
    let expectedPrev: string | null = null
    for (;;) {
      const rows: AuditRow[] = await this.prisma.$queryRawUnsafe<AuditRow[]>(
        `SELECT id, "timestamp", actor_id, action, entity_type, entity_id, details, ip_address, prev_hash, row_hash
         FROM audit_events
         WHERE ($1::bigint IS NULL OR id >= $1::bigint)
           AND ($2::bigint IS NULL OR id <= $2::bigint)
           AND ($3::bigint IS NULL OR id > $3::bigint)
         ORDER BY id ASC
         LIMIT ${VERIFY_BATCH_SIZE}`,
        fromId ?? null,
        toId ?? null,
        afterId,
      )
      if (rows.length === 0) break

      // When starting from the middle of the chain, seed with the actual
      // stored prev_hash of the first row; genesis-anchor only applies at
      // id=1. Walk row-by-row so known-bad entries can be skipped without
      // cascading-flagging every row after them.
      let prev: string = expectedPrev ?? rows[0]!.prev_hash
      for (const r of rows) {
        const shape = toShape(r)
        const prevMismatch = r.prev_hash !== prev
        const expectedRowHash = computeRowHash(prev, plainShape(shape), this.auditSecret)
        const hashMismatch = r.row_hash !== expectedRowHash
        if (prevMismatch || hashMismatch) {
          if (!isKnownAuditException(String(r.id))) {
            unexpected.push(String(r.id))
          }
        }
        // Carry the ACTUAL stored row_hash forward either way: a single bad
        // row (known or unknown) must not poison the verification of every
        // row after it.
        prev = r.row_hash
      }

      const last = rows[rows.length - 1]!
      if (rows.length < VERIFY_BATCH_SIZE) break
      expectedPrev = last.row_hash
      afterId = String(last.id)
    }
    return {
      intact: unexpected.length === 0,
      firstBreakAt: unexpected[0] ?? null,
      unexpectedBreaks: unexpected,
      exceptions: knownExceptionsInRange(fromId, toId),
    }
  }
}

function toShape(row: AuditRow): AuditEventShape & { id: string; prevHash: string; rowHash: string } {
  return {
    id: String(row.id),
    timestamp: row.timestamp.toISOString(),
    actorId: row.actor_id,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    details: row.details,
    ipAddress: row.ip_address,
    prevHash: row.prev_hash,
    rowHash: row.row_hash,
  }
}
