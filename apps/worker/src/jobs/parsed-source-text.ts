// A source's text for the AI, taken from its stored parse (document_uploads.parsed_content, written at upload by
// extract-upload-text.ts) so the file is not read and parsed again on every draft.
//
// Used the same way by the drafter and the checking pass: both must send byte-identical source text, in the same
// order, or the checking pass can't reuse the drafter's cached sources.
//
//   PDF    page by page, "[Page N]" before each page (the same labels buildSourceBlocks gives a long PDF), so a
//          claim can be traced to its page. A page with no text is named as such. Not capped.
//   Word   the parse's text, tables one row per line ("| Procedure | Visit 1 | Visit 2 |", "—" for an empty cell).
//   Text   as it is.
//
// No text from the parse (the caller reads the file instead) when: there is no parse, it is in an older format
// (its Word tables lost their columns), it failed, or it has under MIN_PARSED_CHARS characters (a scanned PDF:
// read as a PDF, the AI can still see its pages).
//
// The flat extractedText column is not used here: it is capped at 100,000 characters and has no page labels.

import { isCurrentParse, PARSED_CONTENT_VERSION } from './extract-upload-text.js'

export const MIN_PARSED_CHARS = 500
const NO_TEXT_PAGE = '(no text on this page: a scan, a figure or a blank page)'

export function parsedSourceText(parsedContent: unknown, kind: 'pdf' | 'word' | 'text'): string | null {
  if (!isCurrentParse(parsedContent) || parsedContent.parseError || parsedContent.pages.length === 0) return null
  const pages = parsedContent.pages
  if (pages.reduce((n, p) => n + p.text.length, 0) < MIN_PARSED_CHARS) return null
  if (kind === 'pdf') return pages.map(p => `[Page ${p.pageNumber}]\n${p.isScanned ? NO_TEXT_PAGE : p.text}`).join('\n\n')
  return pages.map(p => p.text).join('\n\n').trim()
}

/** The upload has no parse in the current format: queue one, so the next draft can use it. */
export const needsParse = (parsedContent: unknown): boolean => !isCurrentParse(parsedContent)

/** The parse job's id. It carries the format version: the queue silently drops a job whose id it already holds (it
 *  keeps finished jobs a day), so re-parsing an older-format upload under the old id would never run. */
export const parseJobId = (uploadId: string) => `extract-upload-text-${uploadId}-v${PARSED_CONTENT_VERSION}`
