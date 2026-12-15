// The Source References / Insert citation panel lists the same references as the document's References section
// (web: screens/clinical-writing/panelReferences.ts).

import { describe, expect, it } from 'vitest'
import { panelReferences } from '../../../../../web/src/screens/clinical-writing/panelReferences.js'

const src = (id: string, title: string, fileName: string, extra = {}) => ({ id, title, fileName, state: 'approved', virusScanStatus: 'passed', ...extra })
const FILES = [
  src('a2', 'Study Concept and Project Brief (v2)', '01_Brief_v2.docx'),
  src('c', 'Background Literature Digest', '03_Background.docx'),
  src('a', 'Study Concept and Project Brief', '01_Brief.docx'),
  src('b', 'Statistical Considerations Outline', '05_Stats.docx'),
]
const NUMBERS = new Map([[1, 'a'], [2, 'b'], [3, 'c']])

describe('panelReferences', () => {
  it('lists exactly the References entries: same numbers, order and names, without other versions', () => {
    expect(panelReferences(FILES, NUMBERS).listed.map(r => `${r.n}. ${r.name}`)).toEqual([
      '1. Study Concept and Project Brief', '2. Statistical Considerations Outline', '3. Background Literature Digest',
    ])
  })

  it('offers the other project files apart from the references', () => {
    expect(panelReferences(FILES, NUMBERS).others.map(s => s.id)).toEqual(['a2'])
  })

  it('a rejected source stays in the list when the document references it, but cannot be picked', () => {
    const r = panelReferences([...FILES.slice(0, 3), src('b', 'Stats', '05_Stats.docx', { state: 'rejected' })], NUMBERS)
    expect(r.listed.map(x => x.source.id)).toEqual(['a', 'b', 'c'])
    expect([...r.pickable.map(x => x.source.id), ...r.others.map(x => x.id)]).not.toContain('b')
  })

  it('no numbered References list: every project file, by file name', () => {
    expect(panelReferences(FILES, undefined).listed.map(r => [r.n, r.name])).toEqual([
      [null, '01_Brief_v2.docx'], [null, '01_Brief.docx'], [null, '03_Background.docx'], [null, '05_Stats.docx'],
    ].sort((x, y) => String(x[1]).localeCompare(String(y[1]), undefined, { numeric: true, sensitivity: 'base' })))
  })
})
