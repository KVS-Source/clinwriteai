import { describe, expect, it } from 'vitest'
import { sha256Hex } from '../../../../../worker/src/jobs/source-distillation/content-hash.js'

describe('sha256Hex', () => {
  it('matches the well-known SHA-256 of empty + "abc"', () => {
    expect(sha256Hex(Buffer.from(''))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('is stable: same bytes → same hash across calls', () => {
    const bytes = Buffer.from('any source document bytes')
    expect(sha256Hex(bytes)).toBe(sha256Hex(bytes))
  })

  it('differs for a single-byte change (collision resistance sanity)', () => {
    expect(sha256Hex(Buffer.from('aaa'))).not.toBe(sha256Hex(Buffer.from('aab')))
  })

  it('accepts Uint8Array as well as Buffer', () => {
    const arr = new Uint8Array([0x61, 0x62, 0x63]) // "abc"
    expect(sha256Hex(arr)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })
})
