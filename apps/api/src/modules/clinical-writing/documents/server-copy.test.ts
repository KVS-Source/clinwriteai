// What the editor does with a section reloaded from the server (web serverCopy.ts): a reload must never put an
// older copy over what the writer is typing — that sent the cursor to the end of the section and lost typing.

import { describe, expect, it } from 'vitest'
import { isOwnOrOlderCopy, serverCopyAction } from '../../../../../web/src/screens/clinical-writing/serverCopy.js'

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
