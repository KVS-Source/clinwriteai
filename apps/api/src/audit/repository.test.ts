import { describe, expect, it } from 'vitest'
import { InMemoryAuditRepository } from './repository.js'
import type { AuditEventShape } from './hash.js'

const SECRET = 'test-audit-secret-32-bytes-long-for-vitest'

const makeEvent = (seq: number): AuditEventShape => ({
  timestamp: new Date(2026, 9, 5, 12, seq).toISOString(),
  actorId: `user-${seq}`,
  action: 'test.action',
  entityType: 'test',
  entityId: String(seq),
  details: { seq },
  ipAddress: null,
})

describe('InMemoryAuditRepository', () => {
  it('appends events and chains hashes correctly', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    const r1 = await repo.append(makeEvent(1))
    const r2 = await repo.append(makeEvent(2))
    const r3 = await repo.append(makeEvent(3))

    expect(r1.id).toBe('1')
    expect(r2.id).toBe('2')
    expect(r3.id).toBe('3')

    const verify = await repo.verifyChain()
    expect(verify.intact).toBe(true)
    expect(verify.firstBreakAt).toBe(null)
  })

  it('verifies an empty chain', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    const verify = await repo.verifyChain()
    expect(verify.intact).toBe(true)
  })

  it('filters listForEntity by entityType + entityId', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    await repo.append({ ...makeEvent(1), entityType: 'document', entityId: 'DOC-001' })
    await repo.append({ ...makeEvent(2), entityType: 'document', entityId: 'DOC-002' })
    await repo.append({ ...makeEvent(3), entityType: 'document', entityId: 'DOC-001' })
    await repo.append({ ...makeEvent(4), entityType: 'project',  entityId: 'DOC-001' })

    const forDoc1 = await repo.listForEntity('document', 'DOC-001')
    expect(forDoc1).toHaveLength(2)
    expect(forDoc1.map(e => e.actorId)).toEqual(['user-1', 'user-3'])
  })

  it('pageForEntity returns newest first with the true total, honouring offset and action', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    for (let i = 1; i <= 10; i++) {
      await repo.append({ ...makeEvent(i), action: i % 4 === 0 ? 'review' : 'read', entityType: 'doc', entityId: 'X' })
    }
    await repo.append({ ...makeEvent(99), entityType: 'doc', entityId: 'OTHER' })

    const first = await repo.pageForEntity('doc', 'X', { limit: 3 })
    expect(first.total).toBe(10)
    expect(first.rows.map(e => e.actorId)).toEqual(['user-10', 'user-9', 'user-8'])

    const second = await repo.pageForEntity('doc', 'X', { limit: 3, offset: 3 })
    expect(second.rows.map(e => e.actorId)).toEqual(['user-7', 'user-6', 'user-5'])

    const lastReview = await repo.pageForEntity('doc', 'X', { limit: 1, action: 'review' })
    expect(lastReview.total).toBe(2)
    expect(lastReview.rows.map(e => e.actorId)).toEqual(['user-8'])

    expect((await repo.pageForEntity('doc', 'X', { offset: 50 })).rows).toEqual([])
    expect(await repo.pageForEntity('doc', 'NONE')).toEqual({ rows: [], total: 0 })
  })

  it("pageForDocument reads the document's own entries plus the RACI and library ones that name it", async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    const add = (action: string, entityType: string, entityId: string, details: Record<string, unknown>) =>
      repo.append({ timestamp: new Date().toISOString(), actorId: 'u', action, entityType, entityId, details, ipAddress: null })
    await add('section_edited', 'document', 'D1', {})
    await add('document_raci.completed', 'document_raci', 'r1', { documentId: 'D1' })
    await add('library_pushed', 'library_section', 'l1', { documentId: 'D1' })
    await add('library_document_viewed', 'library_section', 'l1', { libraryVersion: 1 })      // names no document
    await add('document_raci.completed', 'document_raci', 'r2', { documentId: 'D2' })          // another document
    await add('section_edited', 'document', 'D2', {})
    await add('project.state_changed', 'project', 'P1', { documentId: 'D1' })                  // not a linked entity type

    const page = await repo.pageForDocument('D1')
    expect(page.total).toBe(3)
    expect(page.rows.map(r => r.action)).toEqual(['library_pushed', 'document_raci.completed', 'section_edited'])   // newest first

    const filtered = await repo.pageForDocument('D1', { actions: ['document_raci.completed'], limit: 5 })
    expect(filtered.rows.map(r => r.entityId)).toEqual(['r1'])
    expect((await repo.pageForDocument('D1', { excludeActions: ['section_edited'] })).total).toBe(2)
    expect(await repo.pageForDocument('NONE')).toEqual({ rows: [], total: 0 })
  })

  it('pageForEntity narrows to any of several actions, counting only those', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    const actions = ['read', 'sign', 'read', 'cancel', 'read', 'sign']
    for (const [i, action] of actions.entries()) {
      await repo.append({ ...makeEvent(i + 1), action, entityType: 'doc', entityId: 'X' })
    }
    const page = await repo.pageForEntity('doc', 'X', { actions: ['sign', 'cancel'], limit: 2 })
    expect(page.total).toBe(3)
    expect(page.rows.map(e => e.action)).toEqual(['sign', 'cancel'])
    expect((await repo.pageForEntity('doc', 'X', { actions: [] })).total).toBe(0)
  })

  it('pageForEntity leaves out given actions, counting only what is left', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    for (const [i, action] of ['read', 'view', 'read', 'edit', 'view'].entries()) {
      await repo.append({ ...makeEvent(i + 1), action, entityType: 'doc', entityId: 'X' })
    }
    const page = await repo.pageForEntity('doc', 'X', { excludeActions: ['view'] })
    expect(page.total).toBe(3)
    expect(page.rows.map(e => e.action)).toEqual(['edit', 'read', 'read'])
  })

  it('pageForEntity limits events to the date range, counting only those inside it', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    for (let i = 1; i <= 10; i++) {
      // one event per day, 1–10 Oct 2026
      await repo.append({ ...makeEvent(i), timestamp: new Date(Date.UTC(2026, 9, i, 12)).toISOString(), entityType: 'doc', entityId: 'X' })
    }
    const mid = await repo.pageForEntity('doc', 'X', { from: '2026-10-03T00:00:00.000Z', to: '2026-10-06T23:59:59.999Z' })
    expect(mid.total).toBe(4)
    expect(mid.rows.map(e => e.actorId)).toEqual(['user-6', 'user-5', 'user-4', 'user-3'])

    expect((await repo.pageForEntity('doc', 'X', { from: '2026-10-09T00:00:00.000Z' })).total).toBe(2)   // open-ended
    expect((await repo.pageForEntity('doc', 'X', { to: '2026-10-02T23:59:59.999Z' })).total).toBe(2)
    expect((await repo.pageForEntity('doc', 'X', { from: '2027-01-01T00:00:00.000Z' })).rows).toEqual([])
    // boundaries are inclusive
    expect((await repo.pageForEntity('doc', 'X', { from: '2026-10-05T12:00:00.000Z', to: '2026-10-05T12:00:00.000Z' })).total).toBe(1)
  })

  it('respects the limit on listForEntity', async () => {
    const repo = new InMemoryAuditRepository(SECRET)
    for (let i = 1; i <= 10; i++) {
      await repo.append({ ...makeEvent(i), entityType: 'doc', entityId: 'X' })
    }
    const last3 = await repo.listForEntity('doc', 'X', 3)
    expect(last3).toHaveLength(3)
    expect(last3.map(e => e.actorId)).toEqual(['user-8', 'user-9', 'user-10'])
  })
})
