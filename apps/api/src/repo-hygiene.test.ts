// A merge-conflict marker committed into a source file breaks the web build for everyone until someone notices
// (it happened on 2026-12-21). Fails the test run before it is pushed.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(__dirname, '../../..')
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|json|css|html|ya?ml|prisma|sql)$/
const MARKER = /^(<{7}( |$)|={7}$|>{7}( |$))/m

describe('source files', () => {
  it('contain no merge-conflict markers', () => {
    const files = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n').filter(f => SOURCE.test(f) && !f.endsWith('package-lock.json'))
    const bad = files.filter(f => { try { return MARKER.test(readFileSync(resolve(ROOT, f), 'utf8')) } catch { return false } })
    expect(bad).toEqual([])
  })
})
