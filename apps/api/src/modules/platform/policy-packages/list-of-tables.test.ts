// The list of tables, figures and appendices is built by code from the table titles and appendix headings
// (list-of-tables.ts; worker finishing-run.ts buildListOfTables, API list-of-tables-refresh.ts), never drafted by the AI: the AI cannot know the
// final table numbers, and the template's note promised a list the export never made.

import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildListOfTables } from '../../../../../worker/src/jobs/finishing-run.js'
import { listOfTablesHtml, withTableTitles } from '../../clinical-writing/documents/list-of-tables.js'
import { refreshListAfterSave, refreshListOfTables } from '../../clinical-writing/documents/list-of-tables-refresh.js'

const NOTE = '<p>The list of tables, figures and appendices is generated automatically from their captions and headings when the document is exported.</p>'

const SECTIONS = [
  { id: 'toc', number: 'iii', title: 'Table of Contents', html: '<ul><li>1 Protocol Summary</li></ul>' },
  { id: 'lot', number: 'iv', title: 'List of Tables, Figures and Appendices', html: NOTE },
  { id: 's1_2', number: '1.2', title: 'Schema', html: '<table><caption><strong>Figure 1 &nbsp; Study Schema</strong></caption><tr><td>Arm A</td></tr></table>' },
  { id: 's1_3', number: '1.3', title: 'Schedule of Activities', html: '<p>See below.</p><table><caption>Table 1 &nbsp; Schedule of Activities</caption><tr><td>Visit 1</td></tr></table>' },
  { id: 's6_4', number: '6.4', title: 'Dose Modification', html: '<table><caption>Table 6.4-1 Dose &amp; Schedule</caption></table><table><tr><td>no caption</td></tr></table><table><caption>Table 6.4-2 Renal Impairment</caption></table>' },
  { id: 's13', number: '13', title: 'Appendices', html: '<table><caption><strong>Table 13-1 &nbsp; List of Appendices</strong></caption><thead><tr><th>Appendix</th><th>Title</th></tr></thead><tbody><tr><td>A</td><td>ECOG Performance Status</td></tr><tr><td>B</td><td>Contraception Guidance</td></tr></tbody></table>' },
]

describe('listOfTablesHtml', () => {
  it('lists every table and figure in document order with its section, and the appendices', () => {
    const r = listOfTablesHtml(SECTIONS, 'lot')
    expect(r).toMatchObject({ tables: 4, figures: 1, appendices: 2 })
    expect(r.html).toBe(
      '<p><strong>List of Tables</strong></p><ul>'
      + '<li>Table 1.3-1 Schedule of Activities (Section 1.3)</li>'
      + '<li>Table 6.4-1 Dose &amp; Schedule (Section 6.4)</li>'
      + '<li>Table 6.4-3: Dose Modification (Section 6.4)</li>'
      + '<li>Table 6.4-2 Renal Impairment (Section 6.4)</li></ul>'
      + '<p><strong>List of Figures</strong></p><ul><li>Figure 1 Study Schema (Section 1.2)</li></ul>'
      + '<p><strong>List of Appendices</strong></p><ul><li>Appendix A ECOG Performance Status</li><li>Appendix B Contraception Guidance</li></ul>',
    )
  })

  it('prefers appendix sub-sections, then "Appendix" headings, over the appendices table', () => {
    const withSubs = [
      ...SECTIONS,
      { id: 's13_1', number: '13.1', title: 'Appendix A: Laboratory Tests', html: '<p>Text.</p>' },
    ]
    expect(listOfTablesHtml(withSubs, 'lot').html).toContain('<li>13.1 Appendix A: Laboratory Tests</li>')
    const withHeadings = SECTIONS.map(s => s.id === 's13' ? { ...s, html: '<h3>Appendix A Laboratory Tests</h3><p>x</p><h3>Appendix B Pregnancy</h3>' } : s)
    const r = listOfTablesHtml(withHeadings, 'lot')
    expect(r.appendices).toBe(2)
    expect(r.html).toContain('<li>Appendix A Laboratory Tests</li><li>Appendix B Pregnancy</li>')
  })

  it('reads an uncaptioned appendices table whose first header is "Appendix", the title only (2026-12-08)', () => {
    const uncaptioned = SECTIONS.map(s => s.id === 's13' ? { ...s, html:
      '<p>The following appendices form part of this protocol.</p><table><thead><tr><th>Appendix</th><th>Title / Content</th><th>Cross-reference</th></tr></thead><tbody>'
      + '<tr><td><strong>A</strong></td><td><strong>Schedule of Activities</strong><br>Full Schedule of Activities (SoA) table setting out all procedures.</td><td>Section 1.3</td></tr>'
      + '<tr><td><strong>B</strong></td><td><strong>RECIST v1.1</strong> — Selected sections</td><td>Section 7.1</td></tr>'
      + '</tbody></table>' } : s)
    const r = listOfTablesHtml(uncaptioned, 'lot')
    expect(r.appendices).toBe(2)
    expect(r.html).toContain('<li>Appendix A Schedule of Activities</li><li>Appendix B RECIST v1.1</li>')
    // Any other uncaptioned table in the appendices section is not read as the list.
    const other = SECTIONS.map(s => s.id === 's13' ? { ...s, html: '<table><thead><tr><th>Visit</th><th>Day</th></tr></thead><tbody><tr><td>1</td><td>1</td></tr></tbody></table>' } : s)
    expect(listOfTablesHtml(other, 'lot').appendices).toBe(0)
  })

  it('says so when there is nothing to list', () => {
    const r = listOfTablesHtml([{ id: 'lot', number: 'iv', title: 'List of Tables', html: NOTE }, { id: 's1', number: '1', title: 'Intro', html: '<p>x</p>' }], 'lot')
    expect(r.html).toBe(
      '<p><strong>List of Tables</strong></p><p>No tables in this document.</p>'
      + '<p><strong>List of Figures</strong></p><p>No figures in this document.</p>'
      + '<p><strong>List of Appendices</strong></p><p>No appendices in this document.</p>',
    )
  })
})

describe('table titles', () => {
  const T = '<table><tr><th>Visit</th><th>Day</th></tr><tr><td>1</td><td>1</td></tr></table>'
  const one = (html: string, over: Partial<{ number: string; title: string }> = {}) => [{ id: 's', number: '3.2', title: 'Secondary Objectives', html, ...over }]
  const tables = (sections: ReturnType<typeof one>) =>
    [...listOfTablesHtml(sections, 'lot').html.split('<p><strong>List of Figures')[0]!.matchAll(/<li>(.*?)<\/li>/g)].map(m => m[1])
  const written = (sections: ReturnType<typeof one>) => withTableTitles(sections, 'lot').get('s')

  it('uses a title above, below or in the first row of the table, and adds nothing', () => {
    for (const html of [
      `<p>Table 3.2-1: Visits</p>${T}`,
      `<h4>Table 3.2-1: Visits</h4><p></p>${T}`,
      `${T}<p><em>Table 3.2-1: Visits</em> [1].</p>`,
      '<table><tr><td colspan="2">Table 3.2-1: Visits</td></tr><tr><td>1</td><td>1</td></tr></table>',
    ]) {
      expect(tables(one(html))).toEqual(['Table 3.2-1: Visits (Section 3.2)'])
      expect(written(one(html))).toBeUndefined()
    }
  })

  it('ignores a sentence that only mentions a table, and builds a title from the section', () => {
    const html = `<p>Table 1 below summarises the visits.</p>${T}<p>The visits are in Table 7.1-1.</p>`
    expect(tables(one(html))).toEqual(['Table 3.2-1: Secondary Objectives (Section 3.2)'])
    expect(written(one(html))).toBe(html.replace('<table>', '<p><strong>Table 3.2-1: Secondary Objectives</strong></p><table>'))
  })

  it('lists only the title of a line that goes on with the table notes', () => {
    const html = `${T}<p>Table 3.2-1. Schedule of Activities — Visit Matrix. ${'AESI = adverse event of special interest; '.repeat(10)}</p>`
    expect(tables(one(html))).toEqual(['Table 3.2-1. Schedule of Activities — Visit Matrix (Section 3.2)'])
    expect(written(one(html))).toBeUndefined()
  })

  it('gives each of two tables its own title when the titles are below', () => {
    expect(tables(one(`${T}<p>Table 1: A</p>${T}<p>Table 2: B</p>`))).toEqual(['Table 1: A (Section 3.2)', 'Table 2: B (Section 3.2)'])
    expect(tables(one(`<p>Table 1: A</p>${T}<p>Table 2: B</p>${T}`))).toEqual(['Table 1: A (Section 3.2)', 'Table 2: B (Section 3.2)'])
  })

  it('lists the name a writer gives a generated title, and does not add a second one', () => {
    const generated = written(one(T))!
    expect(withTableTitles(one(generated), 'lot').size).toBe(0)
    for (const name of ['Table 3.2-1: Key Endpoints', 'Key Endpoints']) {
      const renamed = one(generated.replace('Table 3.2-1: Secondary Objectives', name))
      expect(tables(renamed)).toEqual([`${name} (Section 3.2)`])
      expect(written(renamed)).toBeUndefined()
    }
  })

  it('does not name the layout tables of the title page, approvals and abbreviations, or the appendix list', () => {
    for (const s of [
      one(T, { number: 'i', title: 'Title Page' }), one(T, { number: 'ii', title: 'Document Approval' }), one(T, { number: 'v', title: 'List of Abbreviations' }),
      one('<table><tr><th>Appendix</th><th>Title</th></tr><tr><td>A</td><td>X</td></tr></table>', { number: '13', title: 'Appendices' }),
    ]) {
      expect(tables(s)).toEqual([])
      expect(written(s)).toBeUndefined()
    }
  })

  it('still finds a caption once the editor has saved it as a first row with empty cells (2026-12-11)', () => {
    const saved = (title: string) => `<table class="tiptap-table"><colgroup><col><col></colgroup><tbody><tr><td><p></p></td><td><p><strong>${title}</strong></p></td></tr>`
      + '<tr><th><p>Phase</p></th><th><p>Visit 1</p></th></tr><tr><td><p>Dose</p></td><td><p>2 g</p></td></tr></tbody></table>'
    expect(tables(one(saved('Table 3.2-1: Visits')))).toEqual(['Table 3.2-1: Visits (Section 3.2)'])
    expect(tables(one(saved('Renamed by the author')))).toEqual(['Renamed by the author (Section 3.2)'])
    const figure = listOfTablesHtml(one(saved('Figure 1. Study Design Schema')), 'lot')
    expect(figure).toMatchObject({ tables: 0, figures: 1 })
    expect(figure.html).toContain('<li>Figure 1. Study Design Schema (Section 3.2)</li>')
    for (const t of ['Table 3.2-1: Visits', 'Renamed by the author', 'Figure 1. Study Design Schema']) expect(written(one(saved(t)))).toBeUndefined()
    // A data row with one filled cell is not a title.
    expect(tables(one('<table><tr><td></td><td>Screening</td></tr><tr><td>1</td><td>2</td></tr></table>'))).toEqual(['Table 3.2-1: Secondary Objectives (Section 3.2)'])
  })

  it('gives a plain "Table 1" its section number, in its title and where the text mentions it', () => {
    const s = (id: string, number: string, title: string, html: string) => ({ id, number, title, html })
    const doc = [
      s('a', '1.3', 'Schedule of Activities', `<p>Table 1 presents the visits; see also Table 1 of the protocol and Table 10.</p><table><caption>Table 1: Schedule of Activities — Study 7</caption><tr><td>1</td><td>2</td></tr></table>`),
      s('b', '2.2', 'Products', `<p>Table 2.2-1: Products</p>${T}`),
      s('c', '6.4', 'Dosing', `<p>Table 6.4-1: Doses</p>${T}`),
      s('d', '7', 'Assessments', '<p>As in Table 1 (Schedule of Activities). Table 1 of the SAP and Table 1 in general stay.</p>'),
    ]
    const fixed = withTableTitles(doc, 'lot')
    expect([...fixed.keys()]).toEqual(['a', 'd'])
    expect(fixed.get('a')).toContain('<p>Table 1.3-1 presents the visits; see also Table 1 of the protocol and Table 10.</p><table><caption>Table 1.3-1: Schedule of Activities — Study 7</caption>')
    expect(fixed.get('d')).toBe('<p>As in Table 1.3-1 (Schedule of Activities). Table 1 of the SAP and Table 1 in general stay.</p>')
    expect(listOfTablesHtml(doc, 'lot').html).toContain('<li>Table 1.3-1: Schedule of Activities — Study 7 (Section 1.3)</li>')
    // Done once: nothing more to change. And a section held back the first time is put right later.
    expect(withTableTitles(doc.map(x => ({ ...x, html: fixed.get(x.id) ?? x.html })), 'lot').size).toBe(0)
    expect([...withTableTitles(doc.map(x => x.id === 'a' ? { ...x, html: fixed.get('a')! } : x), 'lot').keys()]).toEqual(['d'])
  })

  it('leaves the numbers of a document that numbers its tables 1, 2, 3', () => {
    const doc = ['1', '2', '3'].map(n => ({ id: n, number: n, title: `Part ${n}`, html: `<p>Table ${n}: Results</p>${T}` }))
    expect(withTableTitles(doc, 'lot').size).toBe(0)
    expect(listOfTablesHtml(doc, 'lot').html).toContain('<li>Table 2: Results (Section 2)</li>')
  })

  it('is the same code in the API and the worker', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(read('../../clinical-writing/documents/list-of-tables.ts')).toBe(read('../../../../../worker/src/jobs/list-of-tables.ts'))
  })
})

describe('refreshListOfTables (after a save)', () => {
  const T = '<table><tr><td>1</td><td>2</td></tr></table>'
  const BUILT = '<p><strong>List of Tables</strong></p><p>No tables in this document.</p>'
  function setup(o: { list?: string; locked?: string[]; sealed?: boolean } = {}) {
    const row = (sectionId: string, sectionNumber: string, sectionTitle: string, contentHtml: string) => ({ id: `row-${sectionId}`, sectionId, sectionNumber, sectionTitle, contentHtml })
    const rows = [row('b', '2', 'Design', T), row('lot', 'iv', 'List of Tables', o.list ?? BUILT), row('a', '1', 'Synopsis', T)]
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      document: { findUnique: vi.fn(async () => ({ currentVersion: { id: 'v', versionNumber: '0.1', sections: rows } })) },
      signatureRecord: { findFirst: vi.fn(async () => o.sealed ? { id: 'sig' } : null) },
      sectionLock: { findMany: vi.fn(async () => (o.locked ?? []).map(sectionId => ({ sectionId }))) },
      sectionContent: { update: vi.fn(async (a: { where: { id: string }; data: { contentHtml: string } }) => { rows.find(r => r.id === a.where.id)!.contentHtml = a.data.contentHtml }) },
      editHistory: { create: vi.fn(async () => ({})) },
      documentVersion: { update: vi.fn(async () => ({})) },
    }
    const prisma = { $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } as never
    return { tx, prisma, html: (id: string) => rows.find(r => r.sectionId === id)!.contentHtml }
  }
  const args = { documentId: 'd', actorId: 'u', addTitles: true }

  it('rebuilds the list and titles the other sections, never the one just saved', async () => {
    const s = setup()
    expect((await refreshListOfTables(s.prisma, { ...args, savedSectionIds: ['a'] })).sort()).toEqual(['b', 'lot'])
    expect(s.html('a')).toBe(T)
    expect(s.html('b')).toBe(`<p><strong>Table 2-1: Design</strong></p>${T}`)
    expect(s.html('lot')).toContain('<li>Table 1-1: Synopsis (Section 1)</li><li>Table 2-1: Design (Section 2)</li>')
    expect(s.tx.documentVersion.update).toHaveBeenCalledTimes(1)
    // Saving again elsewhere writes the title that was held back, and the list stays the same.
    expect(await refreshListOfTables(s.prisma, { ...args, savedSectionIds: ['b'] })).toEqual(['a'])
    expect(await refreshListOfTables(s.prisma, { ...args, savedSectionIds: ['b'] })).toEqual([])
  })

  it('does not write in a section someone has open, or in any section when only the list is asked for', async () => {
    const open = setup({ locked: ['b'] })
    expect(await refreshListOfTables(open.prisma, { ...args, savedSectionIds: ['a'] })).toEqual(['lot'])
    const listOnly = setup()
    expect(await refreshListOfTables(listOnly.prisma, { ...args, addTitles: false })).toEqual(['lot'])
  })

  it('leaves a signed version, a writer’s own list and a list just saved alone', async () => {
    for (const [s, savedSectionIds] of [[setup({ sealed: true }), ['a']], [setup({ list: '<p>See binder.</p>' }), ['a']], [setup(), ['lot']]] as const) {
      expect(await refreshListOfTables(s.prisma, { ...args, savedSectionIds: [...savedSectionIds] })).toEqual([])
      expect(s.tx.sectionContent.update).not.toHaveBeenCalled()
    }
  })

  it('never fails the save', async () => {
    const warn = vi.fn()
    const app = { prisma: { $transaction: async () => { throw new Error('db') } }, audit: { append: vi.fn() }, log: { warn } } as never
    await expect(refreshListAfterSave(app, { ...args, ipAddress: null })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })
})

describe('buildListOfTables', () => {
  function prismaFor(lotHtml: string, captured: Array<{ id: string; html: unknown }>) {
    const template = SECTIONS.map(s => ({ id: s.id, number: s.number, title: s.title, ...(s.id === 'lot' ? { defaultContentHtml: NOTE } : {}) }))
    const p = {
      documentTemplate: { findFirst: vi.fn(async () => ({ sections: template })) },
      sectionContent: {
        findMany: vi.fn(async () => SECTIONS.map(s => ({ id: `row-${s.id}`, sectionId: s.id, contentHtml: s.id === 'lot' ? lotHtml : s.html }))),
        update: vi.fn(async (a: { where: { id: string }; data: { contentHtml?: unknown } }) => { captured.push({ id: a.where.id, html: a.data.contentHtml }); return {} }),
      },
      editHistory: { create: vi.fn(async () => ({})) },
      documentVersion: { update: vi.fn(async () => ({})) },
      $transaction: async (fn: (tx: unknown) => unknown) => fn(p),
    }
    return p
  }
  const build = (prisma: unknown) => buildListOfTables(
    { prisma: prisma as never, log: { info() {}, warn() {}, error() {} } as never },
    { documentId: 'd', versionId: 'v', docType: 'protocol', actorId: 'u', steps: { emit: async () => {} } },
  )

  it('replaces the template note, and rebuilds a list it built earlier', async () => {
    const captured: Array<{ id: string; html: unknown }> = []
    expect(await build(prismaFor(NOTE, captured))).toEqual({ tables: 4, figures: 1, appendices: 2 })
    // The untitled table in 6.4 gets its title, then the list is written.
    expect(captured.map(c => c.id)).toEqual(['row-s1_3', 'row-s6_4', 'row-lot'])
    expect(String(captured[0]!.html)).toContain('<caption>Table 1.3-1 &nbsp; Schedule of Activities</caption>')
    expect(String(captured[1]!.html)).toContain('<p><strong>Table 6.4-3: Dose Modification</strong></p><table><tr><td>no caption')
    const earlier = '<p><strong>List of Tables</strong></p><ul><li>Table 9 Old (Section 9)</li></ul>'
    await build(prismaFor(earlier, captured))
    expect(captured).toHaveLength(6)
    expect(String(captured[5]!.html)).toContain('Table 6.4-2 Renal Impairment')
  })

  it('leaves a writer’s own list alone', async () => {
    const captured: Array<{ id: string; html: unknown }> = []
    expect(await build(prismaFor('<p>Tables are listed in the appendix binder.</p>', captured))).toBeNull()
    expect(captured).toEqual([])
  })
})
