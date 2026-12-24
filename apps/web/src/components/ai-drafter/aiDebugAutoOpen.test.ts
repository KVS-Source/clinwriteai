import { describe, expect, it } from 'vitest'
import { AUTO_OPEN_KEY, MAX_REMEMBERED, forgetAutoOpen, shouldAutoOpen } from './aiDebugAutoOpen'
import { compareSectionNumbers } from './AiDebugPanel'

function memoryStorage(seed: Record<string, string> = {}): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed))
  return {
    data,
    get length() { return data.size },
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v) },
    removeItem: (k: string) => { data.delete(k) },
  }
}

describe('AI Debug auto-open memory', () => {
  it('opens once per blocked document, again after it was unblocked', () => {
    const s = memoryStorage()
    expect(shouldAutoOpen(s, 'd1')).toBe(true)
    expect(shouldAutoOpen(s, 'd1')).toBe(false)
    forgetAutoOpen(s, 'd1')
    expect(shouldAutoOpen(s, 'd1')).toBe(true)
  })

  it('keeps one saved list, capped at the newest MAX_REMEMBERED documents', () => {
    const s = memoryStorage()
    for (let i = 0; i < MAX_REMEMBERED + 25; i++) shouldAutoOpen(s, `d${i}`)
    expect([...s.data.keys()]).toEqual([AUTO_OPEN_KEY])
    const ids = JSON.parse(s.data.get(AUTO_OPEN_KEY)!) as string[]
    expect(ids).toHaveLength(MAX_REMEMBERED)
    expect(ids[0]).toBe('d25')
    expect(ids[ids.length - 1]).toBe(`d${MAX_REMEMBERED + 24}`)
  })

  it('a per-document key from the previous version counts as opened and is moved into the list', () => {
    const s = memoryStorage({ 'ai-debug-auto-opened:old': '1' })
    expect(shouldAutoOpen(s, 'old')).toBe(false)
    expect(s.data.has('ai-debug-auto-opened:old')).toBe(false)
    expect(JSON.parse(s.data.get(AUTO_OPEN_KEY)!)).toEqual(['old'])
    const t = memoryStorage({ 'ai-debug-auto-opened:gone': '1' })
    forgetAutoOpen(t, 'gone')
    expect(t.data.size).toBe(0)
  })

  it('a damaged saved list is treated as empty', () => {
    const s = memoryStorage({ [AUTO_OPEN_KEY]: '{not json' })
    expect(shouldAutoOpen(s, 'd1')).toBe(true)
    expect(JSON.parse(s.data.get(AUTO_OPEN_KEY)!)).toEqual(['d1'])
  })
})

describe('section number order in the per-section trace', () => {
  it('numbers in numeric order, appendices after, "§" ignored', () => {
    const sorted = ['A.2', '§10.1', '2.10', 'A.1', '2.9', '2', '§1', 'B', '10'].sort(compareSectionNumbers)
    expect(sorted).toEqual(['§1', '2', '2.9', '2.10', '10', '§10.1', 'A.1', 'A.2', 'B'])
  })
  it('front matter (i, ii … x) first and by value, so ix comes before x and after v', () => {
    const sorted = ['1', 'x', 'v', 'ix', 'iii', 'A', 'i', 'iv', 'ii'].sort(compareSectionNumbers)
    expect(sorted).toEqual(['i', 'ii', 'iii', 'iv', 'v', 'ix', 'x', '1', 'A'])
  })
})
