// Whether the AI drafter reads an upload from its stored parse (document_uploads.parsed_content) instead of the
// file itself. The AI Debug panel needs this to say truthfully which sources the drafter drops: the drafter's
// 20 MB per-file limit only applies when it has to read the file, so a large source with a usable stored parse
// is read in full and is not "dropped".
//
// Same rule as the worker's parsedSourceText (apps/worker/src/jobs/parsed-source-text.ts) returning text: a parse in
// the current format (schemaVersion >= 2), without an error, with pages, and at least 500 characters in all.
// stored-source-text.test.ts checks the two agree.

const PARSED_CONTENT_VERSION = 2
const MIN_PARSED_CHARS = 500

export function readsFromStoredText(parsedContent: unknown): boolean {
  const p = parsedContent as { schemaVersion?: unknown; parseError?: unknown; pages?: unknown } | null
  if (!p || typeof p.schemaVersion !== 'number' || p.schemaVersion < PARSED_CONTENT_VERSION) return false
  if (p.parseError || !Array.isArray(p.pages) || p.pages.length === 0) return false
  const chars = (p.pages as Array<{ text?: unknown }>).reduce((n, pg) => n + (typeof pg?.text === 'string' ? pg.text.length : 0), 0)
  return chars >= MIN_PARSED_CHARS
}
