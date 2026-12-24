// readsFromStoredText (the AI Debug panel's "is this source read from its stored parse?") must agree with the
// worker's parsedSourceText, which decides it for the drafter. If they drift, the panel again reports large
// sources as dropped that the drafter read, or the other way round.

import { describe, expect, it } from 'vitest'
import { readsFromStoredText } from './stored-source-text.js'
import { parsedSourceText } from '../../../../../worker/src/jobs/parsed-source-text.js'

const page = (text: string, n = 1) => ({ pageNumber: n, text, isScanned: false })
const CASES: Array<[string, unknown]> = [
  ['no parse', null],
  ['older format', { schemaVersion: 1, pages: [page('x'.repeat(600))] }],
  ['current, long', { schemaVersion: 2, contentType: 'application/pdf', pages: [page('x'.repeat(300)), page('y'.repeat(300), 2)] }],
  ['newer format', { schemaVersion: 3, pages: [page('x'.repeat(800))] }],
  ['too short (a scan)', { schemaVersion: 2, pages: [page('x'.repeat(499))] }],
  ['exactly the minimum', { schemaVersion: 2, pages: [page('x'.repeat(500))] }],
  ['parse failed', { schemaVersion: 2, parseError: 'boom', pages: [page('x'.repeat(800))] }],
  ['no pages', { schemaVersion: 2, pages: [] }],
]

describe('readsFromStoredText', () => {
  for (const [name, parsed] of CASES) {
    it(`agrees with the worker: ${name}`, () => {
      for (const kind of ['pdf', 'word', 'text'] as const) {
        expect(readsFromStoredText(parsed)).toBe(parsedSourceText(parsed, kind) !== null)
      }
    })
  }
})
