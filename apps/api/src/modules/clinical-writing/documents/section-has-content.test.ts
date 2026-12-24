// The drafter (worker) and AI Debug (API) decide "this section is empty" the same way, so the panel's count of
// empty sections is the set a "Draft the empty sections" run drafts.

import { describe, expect, it } from 'vitest'
import { sectionHasContent as api } from './section-has-content.js'
import { sectionHasContent as worker } from '../../../../../worker/src/jobs/section-has-content.js'

const CASES: Array<[string | null | undefined, boolean]> = [
  [null, false],
  [undefined, false],
  ['', false],
  ['   ', false],
  ['<p></p>', false],                                    // a section cleared in the editor
  ['<p><br></p>', false],
  ['<p>&nbsp;</p><p> </p>', false],
  ['<h3></h3><p>\u200b</p>', false],
  ['<p>Text.</p>', true],
  ['<p>x</p>', true],
  ['<table><tr><td></td></tr></table>', true],           // an empty table is still the writer's layout
  ['<p><img src="figure.png"></p>', true],
  ['<hr>', true],
]

describe('sectionHasContent', () => {
  it.each(CASES)('%j → %s', (html, expected) => {
    expect(worker(html)).toBe(expected)
    expect(api(html)).toBe(expected)
  })
  it('the two copies are the same code', async () => {
    const { readFileSync } = await import('node:fs')
    const { fileURLToPath } = await import('node:url')
    const body = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
      .replace(/\r\n/g, '\n').split('\n').filter(l => !l.startsWith('//')).join('\n').trim()
    expect(body('./section-has-content.ts')).toBe(body('../../../../../worker/src/jobs/section-has-content.ts'))
  })
})
