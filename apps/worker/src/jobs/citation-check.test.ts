import { describe, expect, it } from 'vitest'
import { checkCitations } from './citation-check.js'
import { finishDocument } from './finishing.js'
import type { IndexedSource } from './fact-sheet.js'

const source = (no: number, text: string, extra: Partial<IndexedSource> = {}): IndexedSource =>
  ({ no, id: `s${no}`, title: `Source ${no}`, example: false, pages: [text], ...extra })
const sources = [
  source(1, 'Participants aged 35 to 65 years attend three visits. D0 is the inclusion visit.'),
  source(2, 'The balm contains menthol and eucalyptus oil. A dose of 2g is applied.'),
  source(3, 'Cosmetics, vasoactive medicines and therapies altering cutaneous blood flow are discouraged before thermography imaging.'),
]
const check = (html: string, list = sources) => checkCitations([{ number: '2.4', html }], list)

describe('checkCitations', () => {
  it('reports a figure the cited source does not have, and names the source that does', () => {
    const r = check('<p>Participants aged 35 to 65 years are eligible. [REF: source | 2]</p>')
    expect(r.concerns).toMatchObject([{ section: '2.4', kind: 'number', missing: ['35', '65'], suggest: { no: 1 } }])
  })

  it('reads differently written figures as the same', () => {
    const r = check('<p>Day 0 is the inclusion visit of 3 visits. [REF: source | 1]</p><p>Apply 2 g of the balm&#174;, see Section 6.3. [REF: source | 2]</p>')
    expect(r).toMatchObject({ checked: 2, numbers: 0, wording: 0 })
  })

  it('reports a statement that reads much closer to another source', () => {
    const r = check('<p>Cosmetics, vasoactive medicines and therapies altering cutaneous blood flow are discouraged. [REF: source | 2]</p>')
    expect(r.concerns).toMatchObject([{ kind: 'wording', suggest: { no: 3 } }])
  })

  it('suggests no source for something said not to exist', () => {
    const r = check('<p>No monitoring committee has been established for the 35 participants. [REF: source | 2]</p>')
    expect(r.concerns[0]).toMatchObject({ kind: 'number' })
    expect(r.concerns[0]!.suggest).toBeUndefined()
  })

  it('does not judge a source with scanned pages or no text', () => {
    const r = check('<p>Participants aged 35 to 65 years. [REF: source | 4] [REF: source | 5]</p>', [...sources, source(4, 'x', { blank: [2] }), source(5, '')])
    expect(r).toMatchObject({ checked: 0, notChecked: 1, concerns: [] })
  })

  it('leaves the text finishing writes unchanged', () => {
    const r = finishDocument({
      sections: [{ id: 'a', number: '1', title: 'A', html: '<p>Participants aged 35 to 65 years. [REF: source | 2]</p>' }],
      sources, referenceStyle: 'numbered', factSheet: null, builtByCode: [], options: { references: true },
    })
    expect(r.html.get('a')).toBe('<p>Participants aged 35 to 65 years. [1]</p>')
    expect(r.flags.size).toBe(0)
    expect(r.report.citationCheck).toMatchObject({ numbers: 1 })
  })
})
