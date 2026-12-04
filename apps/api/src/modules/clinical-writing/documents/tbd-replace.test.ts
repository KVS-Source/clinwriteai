import { describe, expect, it } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { DocumentService, hashSections } from './service.js'

const TBD = '[TBD: sponsor name]'
type Row = Record<string, unknown> & { id: string }

// A document held in memory: enough of Prisma for replaceAcrossSections / undoReplace.
function fake(sealed = false) {
  const sections = [
    { sectionId: 's1', sectionNumber: '1', contentHtml: `<p>${TBD} and ${TBD} and ${TBD}</p>` },
    { sectionId: 's2', sectionNumber: '2', contentHtml: `<p>By ${TBD}.</p>` },
  ]
  const history: Row[] = []
  const locks: Array<{ sectionId: string; userId: string; lastHeartbeatAt: Date }> = []
  let contentHash = ''
  const tx = {
    $executeRaw: async () => 1,
    document: {
      findUnique: async () => ({ id: 'D', status: 'in_authoring', currentVersion: { id: 'V', versionNumber: 'v0.1', sections: sections.map(s => ({ ...s })) } }),
      update: async () => ({}),
    },
    sectionLock: {
      findMany: async ({ where }: { where: { sectionId: { in: string[] }; userId: { not: string }; lastHeartbeatAt: { gt: Date } } }) =>
        locks.filter(l => where.sectionId.in.includes(l.sectionId) && l.userId !== where.userId.not && l.lastHeartbeatAt > where.lastHeartbeatAt.gt),
    },
    signatureRecord: { findFirst: async () => (sealed ? { id: 'sig' } : null) },
    sectionContent: {
      update: async ({ where, data }: { where: { documentVersionId_sectionId: { sectionId: string } }; data: { contentHtml: string } }) => {
        sections.find(s => s.sectionId === where.documentVersionId_sectionId.sectionId)!.contentHtml = data.contentHtml
        return {}
      },
    },
    editHistory: {
      create: async ({ data }: { data: Record<string, unknown> }) => { const row = { id: `h${history.length + 1}`, ...data }; history.push(row); return row },
      findMany: async ({ where }: { where: { id: { in: string[] }; actorId: string; origin: string } }) =>
        history.filter(h => where.id.in.includes(h.id) && h.actorId === where.actorId && h.origin === where.origin && h.beforeHtml != null),
    },
    documentVersion: { update: async ({ data }: { data: { contentHash: string } }) => { contentHash = data.contentHash; return {} } },
  }
  const svc = new DocumentService({ $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) } as unknown as PrismaClient)
  const html = () => sections.map(s => s.contentHtml)
  return { svc, sections, history, locks, html, hash: () => contentHash }
}

const base = { documentId: 'D', find: TBD, replace: 'Acme', editorUserId: 'u1' }

describe('replaceAcrossSections', () => {
  it('replaces every section by default and keeps the content hash in step', async () => {
    const f = fake()
    const r = await f.svc.replaceAcrossSections(base)
    expect(f.html()).toEqual(['<p>Acme and Acme and Acme</p>', '<p>By Acme.</p>'])
    expect(r.updated.map(u => u.occurrences)).toEqual([3, 1])
    expect(f.hash()).toBe(hashSections(f.sections))
  })

  it('replaces one section only', async () => {
    const f = fake()
    await f.svc.replaceAcrossSections({ ...base, sectionId: 's2', expected: 1 })
    expect(f.html()).toEqual([`<p>${TBD} and ${TBD} and ${TBD}</p>`, '<p>By Acme.</p>'])
  })

  it('replaces just the chosen occurrence', async () => {
    const f = fake()
    const r = await f.svc.replaceAcrossSections({ ...base, sectionId: 's1', occurrence: 1, expected: 3 })
    expect(f.html()[0]).toBe(`<p>${TBD} and Acme and ${TBD}</p>`)
    expect(r.updated).toEqual([{ sectionId: 's1', occurrences: 1, historyId: 'h1' }])
  })

  it('refuses when the section no longer matches what the writer saw', async () => {
    const f = fake()
    await expect(f.svc.replaceAcrossSections({ ...base, sectionId: 's1', occurrence: 0, expected: 2 })).rejects.toThrow('content_changed')
    await expect(f.svc.replaceAcrossSections({ ...base, sectionId: 's1', occurrence: 3 })).rejects.toThrow('content_changed')
    expect(f.history).toHaveLength(0)
  })

  it('treats the value as plain text, not markup', async () => {
    const f = fake()
    await f.svc.replaceAcrossSections({ ...base, replace: '<LLOQ & <img src=x onerror=alert(1)> $&', sectionId: 's2' })
    expect(f.html()[1]).toBe('<p>By &lt;LLOQ &amp; &lt;img src=x onerror=alert(1)&gt; $&amp;.</p>')
  })

  it('leaves a signed version alone', async () => {
    const f = fake(true)
    await expect(f.svc.replaceAcrossSections(base)).rejects.toThrow('version_sealed')
  })
})

describe('which placeholders count as the same', () => {
  const variants = '<p>[TBD: sponsor name] [TBD: Sponsor Name] [tbd:  sponsor  name ] [TBD:&nbsp;sponsor\u00a0name]</p>'
  const others   = '<p>[TBD: sponsor name or contact] [TBD: sponsorname] [TBD: sponsor]</p>'
  const withVariants = () => { const f = fake(); f.sections[0]!.contentHtml = variants + others; return f }

  it('replaces every spelling the TBD panel groups together, and nothing else', async () => {
    const f = withVariants()
    const r = await f.svc.replaceAcrossSections({ ...base, sectionId: 's1', expected: 4 })
    expect(r.updated[0]!.occurrences).toBe(4)
    expect(f.html()[0]).toBe('<p>Acme Acme Acme Acme</p>' + others)
  })

  it('counts them in order when replacing just one', async () => {
    const f = withVariants()
    await f.svc.replaceAcrossSections({ ...base, sectionId: 's1', occurrence: 2, expected: 4 })
    expect(f.html()[0]).toBe(variants.replace('[tbd:  sponsor  name ]', 'Acme') + others)
  })

  it('still matches other text exactly', async () => {
    const f = fake()
    f.sections[0]!.contentHtml = '<p>Dose (mg) dose (mg) Dose  (mg)</p>'
    await f.svc.replaceAcrossSections({ ...base, find: 'Dose (mg)', replace: 'X', sectionId: 's1' })
    expect(f.html()[0]).toBe('<p>X dose (mg) Dose  (mg)</p>')
  })
})

describe('Search tab text replace (match: text)', () => {
  const withTable = () => {
    const f = fake()
    f.sections[0]!.contentHtml = '<table><tr><td><strong>Protocol</strong> protocol</td></tr></table>'
    f.sections[1]!.contentHtml = '<p>The protocol &amp; the td.</p>'
    return f
  }
  const search = { documentId: 'D', editorUserId: 'u1', match: 'text' as const }

  it('changes only visible text, never the table or formatting tags', async () => {
    const f = withTable()
    const r = await f.svc.replaceAcrossSections({ ...search, find: 'td', replace: 'TD', expected: 1 })
    expect(f.html()).toEqual(['<table><tr><td><strong>Protocol</strong> protocol</td></tr></table>', '<p>The protocol &amp; the TD.</p>'])
    expect(r.updated).toEqual([{ sectionId: 's2', occurrences: 1, historyId: 'h1' }])
    expect(f.hash()).toBe(hashSections(f.sections))
  })

  it('follows the Case setting', async () => {
    const f = withTable()
    await f.svc.replaceAcrossSections({ ...search, find: 'protocol', replace: 'study', caseSensitive: true, expected: 2 })
    expect(f.html()[0]).toBe('<table><tr><td><strong>Protocol</strong> study</td></tr></table>')
    const g = withTable()
    const r = await g.svc.replaceAcrossSections({ ...search, find: 'protocol', replace: 'study', expected: 3 })
    expect(r.updated.map(u => u.occurrences)).toEqual([2, 1])
    expect(g.html()[0]).toBe('<table><tr><td><strong>study</strong> study</td></tr></table>')
  })

  it('limits to one section when asked', async () => {
    const f = withTable()
    await f.svc.replaceAcrossSections({ ...search, find: 'protocol', replace: 'study', sectionId: 's2', expected: 1 })
    expect(f.html()).toEqual(['<table><tr><td><strong>Protocol</strong> protocol</td></tr></table>', '<p>The study &amp; the td.</p>'])
  })

  it('refuses when the total is not what the writer saw', async () => {
    const f = withTable()
    await expect(f.svc.replaceAcrossSections({ ...search, find: 'protocol', replace: 'study', expected: 5 })).rejects.toThrow('content_changed')
    expect(f.history).toHaveLength(0)
  })

  it('can be undone like any other replace', async () => {
    const f = withTable()
    const before = f.html()
    const r = await f.svc.replaceAcrossSections({ ...search, find: 'protocol', replace: 'study' })
    await f.svc.undoReplace({ documentId: 'D', historyIds: r.updated.map(u => u.historyId!), editorUserId: 'u1' })
    expect(f.html()).toEqual(before)
  })
})

describe('someone else editing', () => {
  const lock = (userId: string, ageSeconds = 0) => ({ sectionId: 's2', userId, lastHeartbeatAt: new Date(Date.now() - ageSeconds * 1000) })

  it('refuses the whole replace, naming the section', async () => {
    const f = fake()
    f.locks.push(lock('u2'))
    const before = f.html()
    await expect(f.svc.replaceAcrossSections(base)).rejects.toMatchObject({ sections: [{ sectionNumber: '2', userId: 'u2' }] })
    expect(f.html()).toEqual(before)
  })

  it('does not block other sections, your own lock, or a lapsed one', async () => {
    const f = fake()
    f.locks.push(lock('u2'))
    await f.svc.replaceAcrossSections({ ...base, sectionId: 's1' })
    f.locks.splice(0, 1, lock('u1'), lock('u2', 200))
    await f.svc.replaceAcrossSections({ ...base, sectionId: 's2' })
    expect(f.html()[1]).toBe('<p>By Acme.</p>')
  })

  it('refuses an undo too', async () => {
    const f = fake()
    const r = await f.svc.replaceAcrossSections(base)
    f.locks.push(lock('u2'))
    const now = f.html()
    await expect(f.svc.undoReplace({ documentId: 'D', historyIds: r.updated.map(u => u.historyId!), editorUserId: 'u1' })).rejects.toThrow('sections_being_edited')
    expect(f.html()).toEqual(now)
  })
})

describe('undoReplace', () => {
  const run = async () => {
    const f = fake()
    const before = f.html()
    const r = await f.svc.replaceAcrossSections(base)
    return { f, before, historyIds: r.updated.map(u => u.historyId!) }
  }

  it('puts every section back', async () => {
    const { f, before, historyIds } = await run()
    const r = await f.svc.undoReplace({ documentId: 'D', historyIds, editorUserId: 'u1' })
    expect(f.html()).toEqual(before)
    expect(r.sectionIds).toEqual(['s1', 's2'])
    expect(f.hash()).toBe(hashSections(f.sections))
    expect(f.history.slice(2).map(h => h.origin)).toEqual(['undo', 'undo'])
  })

  it('changes nothing if any of the sections was edited since', async () => {
    const { f, historyIds } = await run()
    f.sections[1]!.contentHtml = '<p>Edited later.</p>'
    const now = f.html()
    await expect(f.svc.undoReplace({ documentId: 'D', historyIds, editorUserId: 'u1' })).rejects.toThrow('sections_changed:2')
    expect(f.html()).toEqual(now)
  })

  it('is only open to whoever made the replace, and only once', async () => {
    const { f, historyIds } = await run()
    await expect(f.svc.undoReplace({ documentId: 'D', historyIds, editorUserId: 'u2' })).rejects.toThrow('undo_unavailable')
    await f.svc.undoReplace({ documentId: 'D', historyIds, editorUserId: 'u1' })
    await expect(f.svc.undoReplace({ documentId: 'D', historyIds, editorUserId: 'u1' })).rejects.toThrow('sections_changed')
  })
})
