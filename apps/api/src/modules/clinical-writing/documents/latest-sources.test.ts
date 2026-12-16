// The New Document wizard's source list (apps/web latest-sources.ts): the latest version of each document, once.

import { describe, expect, it } from 'vitest'
import { latestSources } from '../../../../../web/src/screens/clinical-writing/latest-sources.js'

const file = (id: string, title: string, fileName: string, uploadedAt = '2026-12-01', version: string | null = null) => ({ id, title, fileName, uploadedAt, version })
const ids = (...files: Array<ReturnType<typeof file>>) => latestSources(files).map(f => f.id)

describe('latestSources', () => {
  it('a newer version replaces the older one, in any order and spelling', () => {
    const old = file('old', 'Study Brief', '01_Study_Brief_123.docx', '2026-12-09', '1.0')
    const v2 = file('v2', 'Study Brief (v2)', '01_Study_Brief_123_v2.docx', '2026-12-14', 'v2')
    expect(ids(old, v2)).toEqual(['v2'])
    expect(ids(v2, old)).toEqual(['v2'])
    expect(ids(file('a', 'IB version 9', 'IB_v9.pdf'), file('b', 'IB version 10', 'IB_v10.pdf'))).toEqual(['b'])
    expect(ids(file('a', 'SAP', 'SAP v1.2.pdf'), file('b', 'SAP', 'SAP v1.10.pdf'))).toEqual(['b'])
    expect(ids(file('a', 'SAP', 'SAP.pdf', '2026-12-02', '2.0'), file('b', 'SAP', 'SAP.pdf', '2026-12-01', '3.0'))).toEqual(['b'])
  })

  it('a file uploaded twice is listed once: the newest upload', () => {
    expect(ids(file('a', 'CSR', 'CSR.pdf', '2026-12-01'), file('b', 'CSR', 'CSR.pdf', '2026-12-03'))).toEqual(['b'])
  })

  it('different documents all stay', () => {
    expect(ids(
      file('a', 'Protocol', 'Protocol.pdf'), file('b', 'Protocol amendment', 'Protocol_amendment.pdf'),
      file('c', 'Narrative 1', 'scan.pdf'), file('d', 'Narrative 2', 'scan.pdf'),
      file('e', 'Literature', 'smith.pdf'), file('f', 'Literature', 'jones.pdf'),
      file('g', 'Visit 1', 'visit_1.pdf'), file('h', 'Visit 2', 'visit_2.pdf'), file('i', 'v1', 'v1.pdf'), file('j', 'v2', 'v2.pdf'),
    )).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])
  })

  it('evidence and an example of the same name stay apart, and a file picked beforehand is kept', () => {
    const a = file('a', 'Protocol', 'P.pdf', '2026-12-01'), b = file('b', 'Protocol (v2)', 'P_v2.pdf', '2026-12-02')
    expect(latestSources([a, b], f => f.id).map(f => f.id)).toEqual(['a', 'b'])
    expect(latestSources([a, b], () => '', ['a']).map(f => f.id)).toEqual(['a', 'b'])
  })
})
