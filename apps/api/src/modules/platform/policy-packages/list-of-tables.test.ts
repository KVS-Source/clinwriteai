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

  it('uses a title above, below or in the first row of the table, and moves it above as one bold line (2026-12-14)', () => {
    for (const html of [`<p><strong>Table 3.2-1: Visits</strong></p>${T}`, `<h4>Table 3.2-1: Visits</h4><p></p>${T}`]) {
      expect(tables(one(html))).toEqual(['Table 3.2-1: Visits (Section 3.2)'])
      expect(written(one(html))).toBeUndefined()
    }
    // A title above not all in bold is made bold, as one line; bold inside bold is still bold (2026-12-14).
    expect(written(one(`<p>Table 3.2-1: Visits</p>${T}`))).toBe(`<p><strong>Table 3.2-1: Visits</strong></p>${T}`)
    expect(written(one(`<p><strong>Table 3.2-1.</strong> Visits.</p>

${T}`))).toBe(`

<p><strong>Table 3.2-1. Visits.</strong></p>${T}`)
    expect(written(one(`<p><strong><strong>Table 3.2-1:</strong> Visits</strong></p>${T}`))).toBeUndefined()
    for (const [html, moved] of [
      [`${T}<p><em>Table 3.2-1: Visits</em> [1].</p><p>Note a.</p>`, `<p><strong><em>Table 3.2-1: Visits</em> [1].</strong></p>${T}<p>Note a.</p>`],
      ['<table><tr><td colspan="2">Table 3.2-1: Visits</td></tr><tr><td>1</td><td>1</td></tr></table>', '<p><strong>Table 3.2-1: Visits</strong></p><table><tr><td>1</td><td>1</td></tr></table>'],
      [`<table><caption><strong>Table 3.2-1: Visits</strong></caption><thead><tr><th>A</th></tr></thead></table>`, `<p><strong>Table 3.2-1: Visits</strong></p><table><thead><tr><th>A</th></tr></thead></table>`],
      // A bold line the caption repeats is replaced by it, not doubled.
      [`<p><strong>Visits</strong></p><table><caption>Table 3.2-1: Visits</caption><tr><td>1</td></tr></table>`, `<p><strong>Table 3.2-1: Visits</strong></p><table><tr><td>1</td></tr></table>`],
    ] as const) {
      expect(tables(one(html))).toEqual(['Table 3.2-1: Visits (Section 3.2)'])
      expect(written(one(html))).toBe(moved)
      expect(tables(one(moved))).toEqual(['Table 3.2-1: Visits (Section 3.2)'])
      expect(written(one(moved))).toBeUndefined()
    }
    // A different line above stays, and so does the caption; so do the title page's.
    const other = `<p><strong>Arm B</strong></p><table><caption>Table 3.2-1: Visits</caption><tr><td>1</td></tr></table>`
    expect(written(one(other))).toBeUndefined()
    expect(written(one('<table><caption>Signatories</caption><tr><td>1</td></tr></table>', { number: 'ii', title: 'Document Approval' }))).toBeUndefined()
  })

  it('moves the titles of two tables, one below each, above each', () => {
    const moved = written(one(`${T}<p>Table 3.2-1: A</p>${T}<p>Table 3.2-2: B</p>`))
    expect(moved).toBe(`<p><strong>Table 3.2-1: A</strong></p>${T}<p><strong>Table 3.2-2: B</strong></p>${T}`)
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
    // Moved out of the table, above it, and found there next time.
    for (const t of ['Table 3.2-1: Visits', 'Renamed by the author', 'Figure 1. Study Design Schema']) {
      const moved = written(one(saved(t)))!
      expect(moved).toBe(`<p><strong>${t}</strong></p>${saved(t).replace(/<tr><td><p><\/p><\/td><td><p><strong>[^<]*<\/strong><\/p><\/td><\/tr>/, '')}`)
      expect(written(one(moved))).toBeUndefined()
    }
    // A data row with one filled cell is not a title.
    expect(tables(one('<table><tr><td></td><td>Screening</td></tr><tr><td>1</td><td>2</td></tr></table>'))).toEqual(['Table 3.2-1: Secondary Objectives (Section 3.2)'])
  })

  it('gives a plain "Table 1" its section number, in its title and where the text mentions it', () => {
    const s = (id: string, number: string, title: string, html: string) => ({ id, number, title, html })
    const doc = [
      s('a', '1.3', 'Schedule of Activities', `<p>Table 1 presents the visits; see also Table 1 of the protocol and Table 10.</p><table><caption>Table 1: Schedule of Activities — Study 7</caption><tr><td>1</td><td>2</td></tr></table>`),
      s('b', '2.2', 'Products', `<p><strong>Table 2.2-1: Products</strong></p>${T}`),
      s('c', '6.4', 'Dosing', `<p><strong>Table 6.4-1: Doses</strong></p>${T}`),
      s('d', '7', 'Assessments', '<p>As in Table 1 (Schedule of Activities). Table 1 of the SAP and Table 1 in general stay.</p>'),
    ]
    const fixed = withTableTitles(doc, 'lot')
    expect([...fixed.keys()]).toEqual(['a', 'd'])
    expect(fixed.get('a')).toBe('<p>Table 1.3-1 presents the visits; see also Table 1 of the protocol and Table 10.</p><p><strong>Table 1.3-1: Schedule of Activities — Study 7</strong></p><table><tr><td>1</td><td>2</td></tr></table>')
    expect(fixed.get('d')).toBe('<p>As in Table 1.3-1 (Schedule of Activities). Table 1 of the SAP and Table 1 in general stay.</p>')
    expect(listOfTablesHtml(doc, 'lot').html).toContain('<li>Table 1.3-1: Schedule of Activities — Study 7 (Section 1.3)</li>')
    // Done once: nothing more to change. And a section held back the first time is put right later.
    expect(withTableTitles(doc.map(x => ({ ...x, html: fixed.get(x.id) ?? x.html })), 'lot').size).toBe(0)
    expect([...withTableTitles(doc.map(x => x.id === 'a' ? { ...x, html: fixed.get('a')! } : x), 'lot').keys()]).toEqual(['d'])
  })

  it('leaves the numbers of a document that numbers its tables 1, 2, 3', () => {
    const doc = ['1', '2', '3'].map(n => ({ id: n, number: n, title: `Part ${n}`, html: `<p><strong>Table ${n}: Results</strong></p>${T}` }))
    expect(withTableTitles(doc, 'lot').size).toBe(0)
    expect(listOfTablesHtml(doc, 'lot').html).toContain('<li>Table 2: Results (Section 2)</li>')
  })

  describe('figures and appendices (2026-12-11)', () => {
    const list = (heading: string, sections: ReturnType<typeof one>) =>
      [...listOfTablesHtml(sections, 'lot').html.split(`<p><strong>List of ${heading}</strong></p>`)[1]!.split('<p><strong>')[0]!.matchAll(/<li>(.*?)<\/li>/g)].map(m => m[1])
    const schema = { number: '1.2', title: 'Schema' }

    it('lists a figure title on a line of its own, as the original GSK protocol writes them, and not a sentence', () => {
      const html = '<p>Refer Figure 1 for flowchart of study.</p><p>Figure 1 Study flowchart</p><p>Figure 2: Positioning of subject [3].</p>'
        + '<p><strong>Figure 6-a Template placement; 6-b Product application</strong></p><figcaption>Figure 7: Thermographic Camera</figcaption>'
        + '<p>Figure 2 shows the position.</p><p>Figure 3 IRT images are taken twice.</p><p>Figure 4</p><p>[TBD: Figure 5 to be inserted]</p>'
      expect(list('Figures', one(html))).toEqual([
        'Figure 1 Study flowchart (Section 3.2)', 'Figure 2: Positioning of subject (Section 3.2)',
        'Figure 6-a Template placement; 6-b Product application (Section 3.2)', 'Figure 7: Thermographic Camera (Section 3.2)',
      ])
      expect(written(one(html))).toBeUndefined()
    })

    it('lists a figure once when its title is in the table and on a line under it', () => {
      const html = `<table><caption>Figure 1. Study Schema</caption><tr><td>1</td><td>2</td></tr></table><p>Note.</p><p>Figure 1: Study schema</p>`
      expect(list('Figures', one(html))).toEqual(['Figure 1. Study Schema (Section 3.2)'])
    })

    it('titles an untitled schema as the next figure, and the next table in that section as a table', () => {
      const doc = one(`<p>Overview.</p>${T}<p>Features.</p>${T}`, schema)
      expect(list('Figures', doc)).toEqual(['Figure 1: Schema (Section 1.2)'])
      expect(tables(doc)).toEqual(['Table 1.2-1: Schema (Section 1.2)'])
      const titled = written(doc)!
      expect(titled).toBe(`<p>Overview.</p><p><strong>Figure 1: Schema</strong></p>${T}<p>Features.</p><p><strong>Table 1.2-1: Schema</strong></p>${T}`)
      expect(withTableTitles(one(titled, schema), 'lot').size).toBe(0)
      // Renamed without the word "Figure", it is still one.
      expect(list('Figures', one(titled.replace('Figure 1: Schema', 'Cross-over design'), schema))).toEqual(['Cross-over design (Section 1.2)'])
      // Other figures keep their numbers.
      const other = { id: 'x', number: '6.2', title: 'Procedures', html: '<p>Figure 1 Positioning of subject</p>' }
      expect(list('Figures', [...one(T, schema), other])).toEqual(['Figure 2: Schema (Section 1.2)', 'Figure 1 Positioning of subject (Section 6.2)'])
      expect(list('Figures', [...one(T, schema), { ...other, html: '<p>Figure 6.2-1: Positioning</p>' }])[0]).toBe('Figure 1.2-1: Schema (Section 1.2)')
    })

    it('leaves a schema the document calls a table, or titles further down, as it is', () => {
      expect(tables(one(`<p>Table 1.2-1. Study Design Schema</p>${T}`, schema))).toEqual(['Table 1.2-1. Study Design Schema (Section 1.2)'])
      const below = one(`${T}<p>AE = adverse event.</p><p>Figure 1 Study flowchart</p>`, schema)
      expect(list('Figures', below)).toEqual(['Figure 1 Study flowchart (Section 1.2)'])
      expect(tables(below)).toEqual([])
      expect(written(below)).toBeUndefined()
    })

    it('lists appendix headings of any section, once, and the "APPENDIX-II" style', () => {
      const body = { id: 'a', number: '9', title: 'Safety', html: '<h3>Appendix C: Grading Scale</h3><p><strong>Appendix D Contact List</strong></p><p>Appendix E Other</p><h3>Appendix F lists the forms</h3><h3>Appendix A: Synopsis</h3>' }
      const own = (html: string) => [body, { id: 's', number: '13', title: 'Appendices', html }]
      expect(list('Appendices', own('<h2>Appendix A — Synopsis</h2>'))).toEqual(['Appendix C: Grading Scale (Section 9)', 'Appendix D Contact List (Section 9)', 'Appendix A — Synopsis'])
      expect(list('Appendices', one('<h2>APPENDIX-I: SYNOPSIS</h2><h2>APPENDIX-II: ACR CRITERIA</h2>', { number: '17', title: 'Appendices' }))).toEqual(['APPENDIX-I: SYNOPSIS', 'APPENDIX-II: ACR CRITERIA'])
    })
  })

  it('is the same code in the API, the worker and the web app', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    expect(read('../../clinical-writing/documents/list-of-tables.ts')).toBe(read('../../../../../worker/src/jobs/list-of-tables.ts'))
    expect(read('../../clinical-writing/documents/list-of-tables.ts')).toBe(read('../../../../../web/src/screens/clinical-writing/list-of-tables.ts'))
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
    // Every caption is moved above its table, and the untitled table in 6.4 gets its title, then the list is written.
    expect(captured.map(c => c.id)).toEqual(['row-s1_2', 'row-s1_3', 'row-s6_4', 'row-s13', 'row-lot'])
    expect(String(captured[0]!.html)).toBe('<p><strong>Figure 1 &nbsp; Study Schema</strong></p><table><tr><td>Arm A</td></tr></table>')
    expect(String(captured[1]!.html)).toContain('<p><strong>Table 1.3-1 &nbsp; Schedule of Activities</strong></p><table><tr>')
    expect(String(captured[2]!.html)).toBe('<p><strong>Table 6.4-1 Dose &amp; Schedule</strong></p><table></table>'
      + '<p><strong>Table 6.4-3: Dose Modification</strong></p><table><tr><td>no caption</td></tr></table><p><strong>Table 6.4-2 Renal Impairment</strong></p><table></table>')
    expect(String(captured[4]!.html)).toContain('<li>Appendix A ECOG Performance Status</li>')
    const earlier = '<p><strong>List of Tables</strong></p><ul><li>Table 9 Old (Section 9)</li></ul>'
    await build(prismaFor(earlier, captured))
    expect(captured).toHaveLength(10)
    expect(String(captured[9]!.html)).toContain('Table 6.4-2 Renal Impairment')
  })

  it('leaves a writer’s own list alone', async () => {
    const captured: Array<{ id: string; html: unknown }> = []
    expect(await build(prismaFor('<p>Tables are listed in the appendix binder.</p>', captured))).toBeNull()
    expect(captured).toEqual([])
  })
})
