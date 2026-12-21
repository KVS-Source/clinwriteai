// What the editor does with a section reloaded from the server (web serverCopy.ts): a reload must never put an
// older copy over what the writer is typing — that sent the cursor to the end of the section and lost typing.

import { describe, expect, it } from 'vitest'
import { isOwnOrOlderCopy, savedSectionOf, serverCopyAction } from '../../../../../web/src/screens/clinical-writing/serverCopy.js'

const SAVED = { htmls: ['<p>Hello wor</p>'], editedAt: '2026-12-21T10:00:05.000Z' }

describe('isOwnOrOlderCopy', () => {
  it('our own save, as sent or as the server stored it', () => {
    expect(isOwnOrOlderCopy({ html: '<p>Hello wor</p>', editedAt: SAVED.editedAt }, SAVED)).toBe(true)
    expect(isOwnOrOlderCopy({ html: '<p>Hello&nbsp;wor</p>', editedAt: SAVED.editedAt }, { ...SAVED, htmls: ['<p>Hello wor</p>', '<p>Hello&nbsp;wor</p>'] })).toBe(true)
  })

  it('a copy saved before our last save', () => {
    expect(isOwnOrOlderCopy({ html: '<p>Hello</p>', editedAt: '2026-12-21T10:00:01.000Z' }, SAVED)).toBe(true)
    expect(isOwnOrOlderCopy({ html: '<p>Other</p>', editedAt: SAVED.editedAt }, SAVED)).toBe(true)
  })

  it('a newer copy, or no save of ours yet, is not ours', () => {
    expect(isOwnOrOlderCopy({ html: '<p>Their edit</p>', editedAt: '2026-12-21T10:00:09.000Z' }, SAVED)).toBe(false)
    expect(isOwnOrOlderCopy({ html: '<p>Hello wor</p>', editedAt: SAVED.editedAt }, null)).toBe(false)
    expect(isOwnOrOlderCopy({ html: '<p>Their edit</p>', editedAt: null }, SAVED)).toBe(false)
  })
})

describe('serverCopyAction', () => {
  const local = { shownHtml: '<p>Hello world, more</p>', appliedHtml: '<p>Hello</p>', lastSave: SAVED, unsavedEdits: true }

  it('the reload after an autosave, while the writer kept typing: ignored', () => {
    expect(serverCopyAction({ html: '<p>Hello wor</p>', editedAt: SAVED.editedAt }, local)).toBe('ignore')
  })

  it('a copy already on screen, or applied before: nothing to do', () => {
    expect(serverCopyAction({ html: local.shownHtml, editedAt: SAVED.editedAt }, local)).toBe('same')
    expect(serverCopyAction({ html: '<p>Hello</p>', editedAt: '2026-12-21T09:00:00.000Z' }, { ...local, lastSave: null })).toBe('ignore')
  })

  it('another writer’s change: held back while there are unsaved edits, applied when there are none', () => {
    const theirs = { html: '<p>Their edit</p>', editedAt: '2026-12-21T10:00:09.000Z' }
    expect(serverCopyAction(theirs, local)).toBe('wait')
    expect(serverCopyAction(theirs, { ...local, unsavedEdits: false })).toBe('apply')
  })

  it('our save was refused as a conflict: their copy is shown', () => {
    expect(serverCopyAction({ html: '<p>Their edit</p>', editedAt: '2026-12-21T10:00:09.000Z' }, { ...local, force: true })).toBe('apply')
  })
})

// The section-save PATCH answers with the stored document (sections under currentVersion, keyed by sectionId). Not
// finding the section there left the next save based on the old time, so the server refused it as a conflict with
// the writer's own save, and the editor then put the older copy over the newest typing.
describe('savedSectionOf', () => {
  const at = new Date('2026-12-21T10:00:05.000Z')
  it('reads the save response as the API sends it', () => {
    const raw = { id: 'doc-1', currentVersion: { sections: [
      { id: 'row-a', sectionId: 'm11-9-2', contentHtml: '<p>a</p>', lastEditedAt: null },
      { id: 'row-b', sectionId: 'm11-9-3', contentHtml: '<p>b</p>', lastEditedAt: at.toISOString() },
    ] } }
    expect(savedSectionOf(raw, 'm11-9-3')).toEqual({ html: '<p>b</p>', editedAt: '2026-12-21T10:00:05.000Z' })
    expect(savedSectionOf({ currentVersion: { sections: [{ sectionId: 'm11-9-3', contentHtml: '<p>b</p>', lastEditedAt: at }] } }, 'm11-9-3'))
      .toEqual({ html: '<p>b</p>', editedAt: '2026-12-21T10:00:05.000Z' })
  })
  it('also reads the shaped document', () => {
    expect(savedSectionOf({ sections: [{ id: 'm11-9-3', contentHtml: '<p>b</p>', lastEditedAt: '2026-12-21T10:00:05.000Z' }] }, 'm11-9-3'))
      .toEqual({ html: '<p>b</p>', editedAt: '2026-12-21T10:00:05.000Z' })
  })
  it('nothing to read', () => {
    expect(savedSectionOf(undefined, 'm11-9-3')).toBeNull()
    expect(savedSectionOf({ currentVersion: { sections: [] } }, 'm11-9-3')).toBeNull()
  })
})
