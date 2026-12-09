import { describe, it, expect } from 'vitest'
import { enforceSeedSignatoryHeadings } from './seed-table-headings.js'

const SEED = '<table><tbody><tr><th><p>Function / signatory</p></th><th><p>Name / title</p></th><th><p>Signature / date</p></th></tr>'
  + '<tr><td><p>Sponsor-authorized approver</p></td><td><p>[To be designated]</p></td><td><p>[Pending]</p></td></tr>'
  + '<tr><td><p>Clinical / medical approver</p></td><td><p>[Per sponsor SOP]</p></td><td><p>[Pending]</p></td></tr>'
  + '<tr><td><p>Biostatistics approver</p></td><td><p>[Per sponsor SOP]</p></td><td><p>[Pending]</p></td></tr></tbody></table>'
  + '<table><tbody><tr><th><p>Version</p></th><th><p>Date</p></th><th><p>Summary of changes</p></th></tr><tr><td>0.1</td><td>[Date]</td><td>Initial draft</td></tr></tbody></table>'

const VERSIONS = '<table><thead><tr><th>Version / Amendment</th><th>Date</th><th>Summary of Changes</th><th>Rationale</th></tr></thead><tbody><tr><td>Original</td><td>17 Nov 2016</td><td>Initial</td><td>Start</td></tr></tbody></table>'
const DRIFTED = '<p>Approvals.</p><table><thead><tr><th>Role</th><th>Name (Print)</th><th>Signature</th><th>Date</th></tr></thead><tbody>'
  + '<tr><td>Sponsor Medical Representative</td><td>[TBD: name]</td><td>[TBD: signature]</td><td>[TBD: approval date]</td></tr>'
  + '<tr><td>Biostatistics approver</td><td>Dr A Rao</td><td>[TBD: signature]</td><td>12 Jan 2019</td></tr></tbody></table>' + VERSIONS

describe('enforceSeedSignatoryHeadings', () => {
  it('puts the template headings back on a drifted signature table and folds Date into Signature / date', () => {
    const r = enforceSeedSignatoryHeadings(SEED, DRIFTED)
    expect(r.fixed).toBe(true)
    expect(r.before).toEqual(['Role', 'Name (Print)', 'Signature', 'Date'])
    expect(r.after).toEqual(['Function / signatory', 'Name / title', 'Signature / date'])
    expect(r.html).toContain('<th><p>Function / signatory</p></th><th><p>Name / title</p></th><th><p>Signature / date</p></th>')
    expect(r.html).toContain('<td>[TBD: signature and date]</td>')
    expect(r.html).toContain('<td>[TBD: signature] / 12 Jan 2019</td>')
    expect(r.html).not.toContain('Name (Print)')
  })

  it('keeps the rows the draft has, and reports the ones that are not the template\'s', () => {
    const r = enforceSeedSignatoryHeadings(SEED, DRIFTED)
    expect(r.extraRows).toEqual(['Sponsor Medical Representative'])
    expect(r.html).toContain('Sponsor Medical Representative')
    expect(r.html).toContain('Dr A Rao')
  })

  it('does not touch the version-history table or the text around the table', () => {
    const r = enforceSeedSignatoryHeadings(SEED, DRIFTED)
    expect(r.html).toContain(VERSIONS)
    expect(r.html.startsWith('<p>Approvals.</p>')).toBe(true)
  })

  it('leaves a table that already has the template headings exactly as it is', () => {
    const ok = SEED.replace('[To be designated]', 'Jane Doe')
    const r = enforceSeedSignatoryHeadings(SEED, ok)
    expect(r.fixed).toBe(false)
    expect(r.html).toBe(ok)
    expect(r.extraRows).toEqual([])
  })

  it('renames the headings of a table with the same number of columns', () => {
    const three = '<table><thead><tr><th>Function</th><th>Name</th><th>Signature and date</th></tr></thead><tbody><tr><td>Biostatistics approver</td><td>X</td><td>[TBD: signature]</td></tr></tbody></table>'
    const r = enforceSeedSignatoryHeadings(SEED, three)
    expect(r.fixed).toBe(true)
    expect(r.after).toEqual(['Function / signatory', 'Name / title', 'Signature / date'])
    expect(r.extraRows).toEqual([])
  })

  it('does nothing without a seed, without a signature table in the seed or in the draft', () => {
    expect(enforceSeedSignatoryHeadings(undefined, DRIFTED).html).toBe(DRIFTED)
    expect(enforceSeedSignatoryHeadings('<p>x</p>', DRIFTED).fixed).toBe(false)
    expect(enforceSeedSignatoryHeadings(SEED, '<p>No table here.</p>').html).toBe('<p>No table here.</p>')
  })

  it('leaves a table of a shape it does not rewrite as drafted', () => {
    const odd = '<table><thead><tr><th>Role</th><th>Name</th><th>Signature</th><th>Date</th><th>Notes</th></tr></thead><tbody><tr><td>A</td><td>B</td><td>C</td><td>D</td><td>E</td></tr></tbody></table>'
    const r = enforceSeedSignatoryHeadings(SEED, odd)
    expect(r.fixed).toBe(false)
    expect(r.skipped).toBe(true)
    expect(r.html).toBe(odd)
  })
})
