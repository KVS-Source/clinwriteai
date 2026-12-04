// The AI provider refusing the account (out of credit, key rejected) is told plainly, with what to do, rather than as
// the provider's raw JSON; the worker and the API keep mirrored copies of the check.

import { describe, expect, it } from 'vitest'
import { providerAccountProblem } from './provider-account-problem.js'
import { providerAccountProblem as workerCopy } from '../../../../../worker/src/jobs/provider-account-problem.js'

const CREDIT = '§9.1 failed: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'

describe('providerAccountProblem', () => {
  it('out of credit: says so and what to do (from the error, or from a stored step message)', () => {
    for (const err of [Object.assign(new Error(CREDIT), { status: 400 }), CREDIT]) {
      expect(providerAccountProblem(err)).toMatch(/run out of credit.*Plans & Billing.*Resume drafting/)
    }
  })
  it('a rejected key, or no permission', () => {
    expect(providerAccountProblem(Object.assign(new Error('401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'), { status: 401 }))).toMatch(/rejected the API key/)
    expect(providerAccountProblem(Object.assign(new Error('403 permission_error'), { status: 403 }))).toMatch(/not allowed/)
  })
  it('nothing for a problem with one call', () => {
    for (const err of [new Error('Request timed out'), Object.assign(new Error('529 overloaded_error'), { status: 529 }), '§3 failed: empty answer', null]) {
      expect(providerAccountProblem(err)).toBeNull()
    }
  })
  it('the worker and the API say the same', () => {
    for (const err of [CREDIT, Object.assign(new Error('x'), { status: 401 }), 'timeout']) expect(workerCopy(err)).toBe(providerAccountProblem(err))
  })
})
