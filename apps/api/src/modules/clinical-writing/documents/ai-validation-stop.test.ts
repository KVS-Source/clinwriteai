// When the validation loop stops (worker ai-validation-pass.ts shouldStopLoop): a high overall
// score after the minimum passes isn't enough while any single section is still below target.

import { describe, expect, it } from 'vitest'

const { shouldStopLoop } = await import('../../../../../worker/src/jobs/ai-validation-pass.js')

describe('validation loop stop rule', () => {
  it('keeps going after pass 3 when the average is on target but sections are still below it', () => {
    expect(shouldStopLoop({ iteration: 3, confidenceOverall: 96, failingCount: 10, belowTargetCount: 8 })).toBe(false)
    expect(shouldStopLoop({ iteration: 4, confidenceOverall: 97, failingCount: 6, belowTargetCount: 2 })).toBe(false)
  })

  it('stops after the minimum passes once the average is on target and no section is below it', () => {
    expect(shouldStopLoop({ iteration: 3, confidenceOverall: 96, failingCount: 4, belowTargetCount: 0 })).toBe(true)
  })

  it('never stops before the minimum passes while something is flagged', () => {
    expect(shouldStopLoop({ iteration: 2, confidenceOverall: 99, failingCount: 1, belowTargetCount: 0 })).toBe(false)
  })

  it('stops when nothing is flagged, or at the cap whatever is left', () => {
    expect(shouldStopLoop({ iteration: 1, confidenceOverall: 100, failingCount: 0, belowTargetCount: 0 })).toBe(true)
    expect(shouldStopLoop({ iteration: 5, confidenceOverall: 70, failingCount: 20, belowTargetCount: 15 })).toBe(true)
  })
})
