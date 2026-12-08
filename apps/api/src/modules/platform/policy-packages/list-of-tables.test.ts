// The list of tables, figures and appendices is built by code from the captions and appendix headings (worker
// finishing.ts listOfTablesHtml, finishing-run.ts buildListOfTables), never drafted by the AI: the AI cannot know the
// final table numbers, and the template's note promised a list the export never made.

import { describe, expect, it, vi } from 'vitest'
import { buildListOfTables } from '../../../../../worker/src/jobs/finishing-run.js'
import { listOfTablesHtml } from '../../../../../worker/src/jobs/finishing.js'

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
  it('lists every captioned table and figure in document order with its section, and the appendices', () => {
    const r = listOfTablesHtml(SECTIONS, 'lot')
    expect(r).toMatchObject({ tables: 3, figures: 1, appendices: 2 })
    expect(r.html).toBe(
      '<p><strong>List of Tables</strong></p><ul>'
      + '<li>Table 1 Schedule of Activities (Section 1.3)</li>'
      + '<li>Table 6.4-1 Dose &amp; Schedule (Section 6.4)</li>'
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
    expect(await build(prismaFor(NOTE, captured))).toEqual({ tables: 3, figures: 1, appendices: 2 })
    expect(captured).toHaveLength(1)
    expect(captured[0]!.id).toBe('row-lot')
    const earlier = '<p><strong>List of Tables</strong></p><ul><li>Table 9 Old (Section 9)</li></ul>'
    await build(prismaFor(earlier, captured))
    expect(captured).toHaveLength(2)
    expect(String(captured[1]!.html)).toContain('Table 6.4-2 Renal Impairment')
  })

  it('leaves a writer’s own list alone', async () => {
    const captured: Array<{ id: string; html: unknown }> = []
    expect(await build(prismaFor('<p>Tables are listed in the appendix binder.</p>', captured))).toBeNull()
    expect(captured).toEqual([])
  })
})
