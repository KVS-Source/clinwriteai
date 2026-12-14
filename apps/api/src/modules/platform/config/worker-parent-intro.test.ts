// A main section with subsections writes only its introduction (worker parent-intro.ts). Found on the GSK 204663
// Protocol: §3, §5, §7 and §9 each wrote their subsections' content too, so their [TBD]s appeared twice and §7 reached
// the length limit. (The worker has no test runner of its own.)

import { describe, expect, it } from 'vitest'
import { childSectionsOf, subsectionsBlock, trimSubsectionContent } from '../../../../../worker/src/jobs/parent-intro.js'

const sections = [
  { id: 'm11-7', number: '7', title: 'Study assessments', parentId: null },
  { id: 'm11-7-1', number: '7.1', title: 'Efficacy assessments', parentId: 'm11-7' },
  { id: 'm11-7-2', number: '7.2', title: 'Safety assessments', parentId: 'm11-7' },
  { id: 'm11-7-10', number: '7.10', title: 'Other', parentId: 'm11-7' },
  { id: 'm11-8', number: '8', title: 'Safety reporting', parentId: null },
]
const children = childSectionsOf(sections, sections[0]!)

describe('childSectionsOf', () => {
  it('finds the sections under this one by parentId', () => {
    expect(children.map(c => c.number)).toEqual(['7.1', '7.2', '7.10'])
    expect(childSectionsOf(sections, sections[1]!)).toEqual([])
  })

  it('goes by the numbers when the template has no parentId', () => {
    const flat = sections.map(({ parentId: _p, ...s }) => s)
    expect(childSectionsOf(flat, flat[0]!).map(c => c.number)).toEqual(['7.1', '7.2', '7.10'])
  })
})

describe('subsectionsBlock', () => {
  it('names the subsections and asks for an introduction only', () => {
    const block = subsectionsBlock(children)
    expect(block).toContain('  7.1 Efficacy assessments')
    expect(block).toContain('Write only a short introduction')
    expect(block).toContain('do not write [TBD: ...] markers for their topics')
    expect(subsectionsBlock([])).toBe('')
  })
})

describe('trimSubsectionContent', () => {
  it('keeps the introduction and cuts from the first subsection heading', () => {
    const html = '<p>This section describes the assessments.</p><h2>7.1 Efficacy</h2><p>IRT [TBD: humidity]</p><h3>7.2.3 Labs</h3>'
    expect(trimSubsectionContent(html, children)).toEqual({ html: '<p>This section describes the assessments.</p>', trimmed: true })
  })

  it('cuts at a bold-only paragraph that starts a subsection', () => {
    const html = '<p>Intro.</p><p><strong>7.2 Safety assessments</strong></p><p>AEs.</p>'
    expect(trimSubsectionContent(html, children).html).toBe('<p>Intro.</p>')
  })

  it('leaves a section with no subsection content alone', () => {
    // Its own numbered headings are not subsections of the template; "7.15" is not "7.1".
    const html = '<p>Intro.</p><h3>Assessment schedule</h3><p>Text</p><h3>7.15 Notes</h3>'
    expect(trimSubsectionContent(html, children)).toEqual({ html, trimmed: false })
    // A leaf section keeps its own 7.1.1-style headings.
    expect(trimSubsectionContent('<h3>7.1.1 IRT</h3><p>x</p>', [])).toEqual({ html: '<h3>7.1.1 IRT</h3><p>x</p>', trimmed: false })
  })

  it('writes a one-line introduction when the draft starts straight with a subsection', () => {
    const { html, trimmed } = trimSubsectionContent('<h2>7.1 Efficacy</h2><p>IRT</p>', children)
    expect(trimmed).toBe(true)
    expect(html).toBe('<p>This section is set out in the following subsections: 7.1 Efficacy assessments; 7.2 Safety assessments; 7.10 Other.</p>')
  })
})
