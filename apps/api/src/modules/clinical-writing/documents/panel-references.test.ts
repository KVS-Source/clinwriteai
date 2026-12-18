// The Source References / Insert citation panel lists the same references as the document's References section
// (web: screens/clinical-writing/panelReferences.ts).

import { describe, expect, it } from 'vitest'
import { panelReferences } from '../../../../../web/src/screens/clinical-writing/panelReferences.js'
import { citationTargets, entryKey, entryUrl } from '../../../../../web/src/screens/clinical-writing/referenceEntries.js'

const src = (id: string, title: string, fileName: string, extra = {}) => ({ id, uploadId: id, title, fileName, state: 'approved', virusScanStatus: 'passed', ...extra })
const FILES = [
  src('a2', 'Study Concept and Project Brief (v2)', '01_Brief_v2.docx'),
  src('c', 'Background Literature Digest', '03_Background.docx'),
  src('a', 'Study Concept and Project Brief', '01_Brief.docx'),
  src('b', 'Statistical Considerations Outline', '05_Stats.docx'),
]
const NADLER = 'Nadler SF, Weingand K. The physiologic basis of cryotherapy. Pain Physician 7(3):395-9.'
const entries = ['Study Concept and Project Brief', 'Statistical Considerations Outline', 'Background Literature Digest', NADLER, 'Unlisted A. A paper no source lists.']
  .map((text, i) => ({ n: i + 1, text, key: entryKey(text) }))
const targets = (files = FILES) => citationTargets(entries, files, [{ entry: NADLER, uploadId: 'c', page: null, quote: NADLER }])

describe('panelReferences', () => {
  it('lists exactly the References entries, published works included: same numbers, order and names', () => {
    expect(panelReferences(FILES, entries, targets()).listed.map(r => [r.n, r.name])).toEqual(entries.map(e => [e.n, e.text]))
  })

  it('a published work opens at the source that lists it; one listed nowhere does not open', () => {
    const listed = panelReferences(FILES, entries, targets()).listed
    expect(listed[3]).toMatchObject({ source: null, target: { uploadId: 'c', listedIn: true } })
    // opens the listing file at its start, like a file entry: no page, no highlighted text
    expect(listed[3]!.target).not.toHaveProperty('quote')
    expect(listed[3]!.target).not.toHaveProperty('page')
    expect(listed[4]!.target).toBeNull()
  })

  it('only files can be picked to cite; the other project files are offered apart', () => {
    const r = panelReferences(FILES, entries, targets())
    expect(r.pickable.map(x => x.source.id)).toEqual(['a', 'b', 'c'])
    expect(r.others.map(s => s.id)).toEqual(['a2'])
  })

  it('a rejected source stays in the list when the document references it, but cannot be picked', () => {
    const files = [...FILES.slice(0, 3), src('b', 'Statistical Considerations Outline', '05_Stats.docx', { state: 'rejected' })]
    const r = panelReferences(files, entries, targets(files))
    expect(r.listed[1]!.source?.id).toBe('b')
    expect([...r.pickable.map(x => x.source.id), ...r.others.map(x => x.id)]).not.toContain('b')
  })

  it('no numbered References list: every project file, by file name', () => {
    const r = panelReferences(FILES)
    expect(r.listed.map(x => x.n)).toEqual([null, null, null, null])
    expect(r.listed.map(x => x.name)).toEqual(expect.arrayContaining(['01_Brief.docx', '01_Brief_v2.docx', '03_Background.docx', '05_Stats.docx']))
  })
})

describe('entryUrl — an entry no source lists opens its own address', () => {
  it.each([
    ['Health Canada Monograph. http://webprod.hc-sc.gc.ca/atReq.do?atid=counter — Accessed 2015.', 'http://webprod.hc-sc.gc.ca/atReq.do?atid=counter'],
    ['Smith J. Title. J Pain. 2021. doi:10.1016/j.jpain.2021.01.002.', 'https://doi.org/10.1016/j.jpain.2021.01.002'],
    ['Tripathi KD. Essentials of Medical Pharmacology.', null],
    ['Bad. javascript:alert(1)', null],
  ])('%s', (text, url) => { expect(entryUrl(text)).toBe(url) })
})
