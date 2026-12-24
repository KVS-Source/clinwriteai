// The entries of a document's References section, and where each one opens: the uploaded file it names, the source that
// lists it (a published work: found by the API, reference-links.ts), or its own web address. A file opens at its start
// either way, the same for every entry: no jump to the place that lists the work, and no highlight.

export interface CitationTarget {
  uploadId?: string; page?: number | null; quote?: string; url?: string
  /** the entry is a published work listed in this file, not the file itself */
  listedIn?: boolean
}
export interface ReferenceEntry { /** its number in the section's numbered list */ n: number | null; text: string; key: string }

export const entryKey = (s: string) => s.toLowerCase().replace(/\.(pdf|docx?|txt|csv)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/**
 * The section that holds the document's numbered References: "References", "List of References", and the ICH E3 (CSR)
 * name "Reference List", also "Bibliography" and "Literature cited", with or without a leading section number. One rule
 * for every document type (the API has the same one: apps/api .../documents/ai-citations.ts, keep the two in step).
 */
export const isReferenceList = (title: string) => /^(?:§?\s*[\d.]+[.)]?\s+)?(?:(?:list of )?references|reference list|references list|bibliography|literature cited|works cited|cited literature)[\s:.]*$/i.test(title.trim())

/** List items, and paragraphs an author typed outside the list. */
export function entryElements(root: ParentNode): Element[] {
  return [...root.querySelectorAll('li, p')].filter(el =>
    entryKey(el.textContent ?? '') !== '' && (el.tagName === 'LI' ? !el.querySelector('li') : !el.closest('li, table')))
}

export function referenceEntries(sections: ReadonlyArray<{ title: string; contentHtml?: string | null }>): ReferenceEntry[] {
  const lists = sections.filter(s => isReferenceList(s.title) && s.contentHtml)
  const list = lists.find(s => /<ol[\s>]/i.test(s.contentHtml!)) ?? lists[0]
  if (!list) return []
  const doc = new DOMParser().parseFromString(list.contentHtml!, 'text/html')
  const numbered = [...(doc.querySelector('ol')?.children ?? [])]
  return entryElements(doc).map(el => {
    const at = numbered.indexOf(el)
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    return { n: at >= 0 ? at + 1 : null, text, key: entryKey(text) }
  })
}

/** The entry's own address: its first web link, or its DOI. */
export function entryUrl(text: string): string | null {
  const url = /https?:\/\/[^\s<>"]+/i.exec(text)?.[0].replace(/[.,;)\]]+$/, '')
  if (url) return url
  const doi = /\b10\.\d{4,9}\/[^\s<>"]+/.exec(text)?.[0].replace(/[.,;)\]]+$/, '')
  return doi ? `https://doi.org/${doi}` : null
}

/** Entry key → where it opens. An entry with nowhere to open is left out. */
export function citationTargets(
  entries: readonly ReferenceEntry[],
  sources: ReadonlyArray<{ uploadId: string; title: string; fileName: string }>,
  listedIn: ReadonlyArray<{ entry: string; uploadId: string; page: number | null; quote: string }>,
): Map<string, CitationTarget> {
  const byName = new Map<string, string>()
  for (const s of sources) for (const name of [s.title, s.fileName]) if (name && !byName.has(entryKey(name))) byName.set(entryKey(name), s.uploadId)
  const found = new Map(listedIn.map(l => [entryKey(l.entry), l]))
  const out = new Map<string, CitationTarget>()
  for (const e of entries) {
    const file = byName.get(e.key)
    const listed = found.get(e.key)
    const url = entryUrl(e.text)
    if (file) out.set(e.key, { uploadId: file })
    else if (listed) out.set(e.key, { uploadId: listed.uploadId, listedIn: true })
    else if (url) out.set(e.key, { url })
  }
  return out
}
