// Where each published work in a document's References section is listed in the document's own sources.
//
// An entry that names an uploaded file is linked by its title (web citationLinks.ts). A published work ("Nadler SF, …")
// has no file of its own, but drafting took it from a source's reference list; this finds that source, so the entry
// and its citations can open it there. Nothing is stored: it is worked out from the entry's text, so it also covers
// documents already drafted and entries an author adds or edits later.

export interface LinkableSource {
  uploadId: string
  contentType: string
  /** document_uploads.parsed_content */
  parsedContent: unknown
  /** document_uploads.extracted_text — for an upload with no stored parse */
  extractedText: string | null
}
export interface ReferenceLink { entry: string; uploadId: string; /** PDFs only */ page: number | null; /** the part of the entry found there */ quote: string }

/** Letters and digits only: line breaks, italics, "Medicine ," / "Medicine," and quote styles don't matter. */
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const PREFIX = 60
const MIN_MATCH = 25

/** The entry's texts to look for, the most exact first. */
function probes(entry: string): string[][] {
  const prefix = squash(entry).length > PREFIX ? [entry.slice(0, cutAt(entry, PREFIX))] : []
  // "Nadler SF et al. The physiologic basis … pain practitioner. Pain Physician 2004": its longest part is the title.
  const title = entry.replace(/https?:\/\/\S+/gi, '. ').split(/[.?!;:]\s+|\*/).sort((a, b) => squash(b).length - squash(a).length)[0] ?? ''
  const long = (s: string) => squash(s).length >= MIN_MATCH && s.trim().split(/\s+/).length >= 4
  return [[entry].filter(e => squash(e).length >= MIN_MATCH), prefix, long(title) ? [title.trim()] : []].filter(p => p.length > 0)
}

/** Index in `s` after its first `n` letters and digits. */
function cutAt(s: string, n: number): number {
  let seen = 0
  for (let i = 0; i < s.length; i++) if (/[\p{L}\p{N}]/u.test(s[i]!) && ++seen === n) return i + 1
  return s.length
}

function pagesOf(s: LinkableSource): Array<{ page: number | null; text: string }> {
  const isPdf = s.contentType.toLowerCase().startsWith('application/pdf')
  const pages = (s.parsedContent as { pages?: unknown } | null)?.pages
  if (Array.isArray(pages) && pages.length > 0) {
    return (pages as Array<{ pageNumber?: number; text?: string }>).map(p => ({ page: isPdf ? p.pageNumber ?? null : null, text: squash(p.text ?? '') }))
  }
  return s.extractedText ? [{ page: null, text: squash(s.extractedText) }] : []
}

/** The entries found in a source. An exact match in any source wins over a partial one in an earlier source. */
export function linkReferences(entries: string[], sources: LinkableSource[]): ReferenceLink[] {
  const texts = sources.map(s => ({ uploadId: s.uploadId, pages: pagesOf(s) }))
  return [...new Set(entries)].flatMap(entry => {
    for (const quotes of probes(entry)) for (const quote of quotes) {
      const needle = squash(quote)
      for (const s of texts) {
        // A reference list is at the end of a file: the last page with the text, not an earlier mention.
        const hit = [...s.pages].reverse().find(p => p.text.includes(needle))
        if (hit) return [{ entry, uploadId: s.uploadId, page: hit.page, quote }]
      }
    }
    return []
  })
}
