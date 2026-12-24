// Which blocked documents have already opened AI Debug by themselves in this browser, so a blocked document opens
// it once, not on every visit. One saved list, newest last, capped at MAX_REMEMBERED: it used to be one saved key per
// document, never cleared for a document that was deleted while blocked.

export const AUTO_OPEN_KEY = 'ai-debug-auto-opened'
export const MAX_REMEMBERED = 100
const LEGACY_PREFIX = 'ai-debug-auto-opened:'

function read(storage: Storage): string[] {
  try {
    const v = JSON.parse(storage.getItem(AUTO_OPEN_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function write(storage: Storage, ids: string[]): void {
  if (ids.length === 0) storage.removeItem(AUTO_OPEN_KEY)
  else storage.setItem(AUTO_OPEN_KEY, JSON.stringify(ids.slice(-MAX_REMEMBERED)))
}

/** True the first time a blocked document asks (then remembered); false after. Throws if storage is unavailable. */
export function shouldAutoOpen(storage: Storage, documentId: string): boolean {
  const ids = read(storage)
  // A per-document key saved by the previous version counts as already opened; it moves into the list.
  const legacy = storage.getItem(LEGACY_PREFIX + documentId) !== null
  if (legacy) storage.removeItem(LEGACY_PREFIX + documentId)
  if (ids.includes(documentId)) return false
  write(storage, [...ids, documentId])
  return !legacy
}

/** The document is no longer blocked: a later block opens AI Debug again. */
export function forgetAutoOpen(storage: Storage, documentId: string): void {
  storage.removeItem(LEGACY_PREFIX + documentId)
  const ids = read(storage)
  if (ids.includes(documentId)) write(storage, ids.filter(id => id !== documentId))
}
