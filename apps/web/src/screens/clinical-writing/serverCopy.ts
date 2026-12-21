// What the editor does with a section's text when the document is reloaded from the server (after an autosave,
// the Sync button, the tab regaining focus, the section lock being granted).
//
// A reload must never replace what the writer is typing. The copy that comes back after an autosave is often older
// than the screen (the writer kept typing while the save was in flight); putting it into the editor moved the cursor
// to the end of the section and lost the newest typing. Only a real outside change (another writer, an admin
// force-release, an AI accept saved elsewhere) is put on screen, and only while the writer has no unsaved edits.

export interface ServerCopy {
  html:     string
  /** The section's lastEditedAt on the server. */
  editedAt: string | null
}

/** This writer's last successful save of the section. */
export interface OwnSave {
  /** The HTML sent, and the HTML the server stored (it may tidy it). */
  htmls:    string[]
  editedAt: string | null
}

const time = (iso: string | null) => (iso ? Date.parse(iso) : NaN)

interface SavedRow { id?: string; sectionId?: string; contentHtml?: string | null; lastEditedAt?: string | Date | null }

/**
 * The saved section in a section-save response. The PATCH answers with the stored document as it is in the database
 * (its sections under `currentVersion.sections`, each keyed by `sectionId`), not the shaped document the GET returns
 * (`sections`, keyed by `id`); both are read, so the next save is based on this one.
 */
export function savedSectionOf(result: unknown, sectionId: string): { html: string | null; editedAt: string | null } | null {
  const doc = result as { sections?: SavedRow[]; currentVersion?: { sections?: SavedRow[] } } | null | undefined
  const row = doc?.sections?.find(s => s.id === sectionId)
    ?? doc?.currentVersion?.sections?.find(s => s.sectionId === sectionId || s.id === sectionId)
  if (!row) return null
  const at = row.lastEditedAt
  return { html: row.contentHtml ?? null, editedAt: at == null ? null : at instanceof Date ? at.toISOString() : at }
}

/** Is this server copy just this writer's own last save, or older than it? */
export function isOwnOrOlderCopy(server: ServerCopy, lastSave: OwnSave | null): boolean {
  if (!lastSave) return false
  if (lastSave.htmls.includes(server.html)) return true
  const saved = time(lastSave.editedAt)
  const seen = time(server.editedAt)
  return Number.isFinite(saved) && Number.isFinite(seen) && seen <= saved
}

/**
 * `same`: the screen already shows this copy. `ignore`: an earlier copy (this writer's own save, or one already
 * applied). `wait`: an outside change, but the writer has unsaved edits, so the screen is kept (their next save is
 * refused as a conflict, which shows who changed the section). `apply`: an outside change to put on screen.
 */
export type ServerCopyAction = 'same' | 'ignore' | 'wait' | 'apply'

export function serverCopyAction(server: ServerCopy, local: {
  /** What the editor shows now. */
  shownHtml:    string
  /** The last server copy already put on screen. */
  appliedHtml:  string | null
  lastSave:     OwnSave | null
  unsavedEdits: boolean
  /** Put the server copy on screen regardless (the server refused our save because the section changed). */
  force?:       boolean
}): ServerCopyAction {
  if (server.html === local.shownHtml) return 'same'
  if (local.force) return 'apply'
  if (server.html === local.appliedHtml || isOwnOrOlderCopy(server, local.lastSave)) return 'ignore'
  return local.unsavedEdits ? 'wait' : 'apply'
}
