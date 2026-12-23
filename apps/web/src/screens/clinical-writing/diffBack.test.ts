import { describe, expect, it } from 'vitest'
import { tabAccessForLetters } from '../../hooks/useDocumentTabAccess'
import { diffBackSuffix, diffBackTarget } from './diffBack'

const back = (letters: string[], opts: Parameters<typeof tabAccessForLetters>[1] = {}) =>
  diffBackTarget(tabAccessForLetters(new Set(letters), opts))

describe('Version Diff back button', () => {
  it('Author and PM go back to the Editor', () => {
    expect(back(['R'])).toBe('editor')
    expect(back([], { pm: true })).toBe('editor')
    expect(back(['A'], { pm: true })).toBe('editor')   // a PM working on a document as Approver keeps the Editor
  })
  it('Reviewer and QC go back to the Reviewer View', () => {
    expect(back(['C'])).toBe('reviewer-view')
    expect(back(['Q'])).toBe('reviewer-view')
    expect(back(['C', 'Q'])).toBe('reviewer-view')
  })
  it('an Approver goes back to the Approver View', () => {
    expect(back(['A'])).toBe('approver-view')
  })
  it('Reviewer + Approver: Reviewer View until their review is done and the document awaits signature, then Approver View', () => {
    expect(back(['C', 'A'])).toBe('reviewer-view')
    expect(back(['C', 'A'], { reviewDone: true })).toBe('approver-view')
  })
  it('Author + Approver (multi-role): Editor until the document awaits signature, then Approver View', () => {
    expect(back(['R', 'A'])).toBe('editor')
    expect(back(['R', 'A'], { awaitingSignature: true })).toBe('approver-view')
  })
  it('the Editor is assumed until the access is known; the review-side views are at /review', () => {
    expect(diffBackTarget(undefined)).toBe('editor')
    expect(diffBackSuffix('editor')).toBe('')
    expect(diffBackSuffix('reviewer-view')).toBe('/review')
    expect(diffBackSuffix('approver-view')).toBe('/review')
  })
})
