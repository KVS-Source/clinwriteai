// The confidence numbers live in three packages that can't import each other: the worker's checking loops, the API and
// the web. They must be the same, or a section shown as fine is still being redrafted, or the other way round.

import { describe, expect, it } from 'vitest'
import * as api from './ai-confidence.js'
import * as worker from '../../../../../worker/src/jobs/confidence.js'
import { FLAG_WEIGHTS as clinicalFlags } from '../../../../../worker/src/jobs/ai-validation-pass.js'
import * as web from '../../../../../web/src/utils/confidence.js'
import { isAtLimit, validationCutOff, type DebugStepLike } from '../../../../../web/src/components/ai-drafter/aiDebugSteps.js'

describe('confidence numbers', () => {
  it('are the same in the worker, the API and the web', () => {
    expect(api.CONFIDENCE_TARGET).toBe(worker.CONFIDENCE_TARGET)
    expect(web.CONFIDENCE_TARGET).toBe(worker.CONFIDENCE_TARGET)
    expect(api.MIN_ITERATIONS).toBe(worker.MIN_ITERATIONS)
    expect(api.MAX_ITERATIONS).toBe(worker.MAX_ITERATIONS)
    expect(api.FLAG_WEIGHTS).toEqual({ ...worker.COMMON_FLAG_WEIGHTS, ...clinicalFlags })
    for (const flags of [[], ['x'], ['ai:self_critique', 'completeness:too_short'], Array(9).fill('ai:self_critique')]) {
      expect(worker.sectionScorer(api.FLAG_WEIGHTS)(flags)).toBe(api.scoreSection(flags))
    }
    for (const scores of [[], [100, 85, 70]]) expect(worker.overallConfidence(scores)).toBe(api.overallConfidence(scores))
  })

  it('give the same level on every screen', () => {
    expect([100, 85, 84, 60, 59, 0].map(web.confidenceLevel)).toEqual(['green', 'green', 'amber', 'amber', 'rose', 'rose'])
  })
})

describe('an answer that filled its output limit (AI Debug)', () => {
  const step = (details: Record<string, unknown>, kind = 'section_response'): DebugStepLike => ({ id: '1', kind, message: '', sectionId: 's', details, timestamp: '' })
  it('is judged by the limit the worker recorded; older steps by the limit of their time', () => {
    expect(isAtLimit(step({ outputTokens: 16_000, outputLimit: 16_000 }))).toBe(true)
    expect(isAtLimit(step({ outputTokens: 8000, outputLimit: 16_000 }))).toBe(false)
    expect(isAtLimit(step({ outputTokens: 8000 }))).toBe(true)
    expect(isAtLimit(step({ outputTokens: 7999 }))).toBe(false)
    expect(validationCutOff([step({ outputTokens: 4000, outputLimit: 4000, sectionsFlagged: 0 }, 'section_ai_call')])).toBe(true)
  })
})
