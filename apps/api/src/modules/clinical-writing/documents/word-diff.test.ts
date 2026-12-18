import { describe, it, expect } from 'vitest'
import { compactChange, wordDiff } from './word-diff.js'

const filler = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')

describe('wordDiff', () => {
  it('finds an edit far past the first 140 characters, with context around it', () => {
    const before = `${filler} the dose is 5 mg daily ${filler}`
    const after  = `${filler} the dose is 10 mg daily ${filler}`
    const d = wordDiff(before, after)
    expect(d.hunks).toHaveLength(1)
    expect(d.added).toBe(1)
    expect(d.removed).toBe(1)
    expect(d.hunks[0]!.before.join(' ')).toBe('word57 word58 word59 the dose is')
    expect(d.hunks[0]!.ops.map(o => `${o.type}:${o.words.join(' ')}`)).toEqual(['del:5', 'ins:10'])
  })

  it('reports no hunks when only spacing differs', () => {
    expect(wordDiff('a  b\nc', 'a b c').hunks).toHaveLength(0)
  })
})

describe('compactChange', () => {
  it('caps a whole-section insert and the number of places', () => {
    const long = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ')
    const c = compactChange('', long)
    expect(c.hunks).toHaveLength(1)
    expect(c.hunks[0]!.ops[0]!.words).toHaveLength(31)
    expect(c.hunks[0]!.ops[0]!.words.at(-1)).toBe('…')
    expect(c.added).toBe(200)

    const before = Array.from({ length: 10 }, (_, i) => `a${i} ${filler}`).join(' ')
    const after  = Array.from({ length: 10 }, (_, i) => `b${i} ${filler}`).join(' ')
    const many = compactChange(before, after)
    expect(many.hunks).toHaveLength(4)
    expect(many.moreHunks).toBe(6)
  })
})
