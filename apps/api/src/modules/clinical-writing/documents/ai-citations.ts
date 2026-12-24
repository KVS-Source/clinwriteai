// Which attached sources the document's numbered citations point at.
//
// AI drafting writes a citation as plain text, "[4]", and the finishing pass writes the References section as a
// numbered list; for a source cited directly, the entry is the source file's own title. So the Sources list can
// count these citations from the current text, without any stored record: it follows the author's later edits and
// works for documents already drafted. Not counted: author-year documents, and a published work cited from a
// source's reference list (its entry names the work, not the file).

export interface CitingSection { sectionId: string; sectionTitle: string; contentHtml: string | null }
export interface CitableSource { uploadId: string; names: Array<string | null | undefined> }

const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
export const norm = (s: string) => s.toLowerCase().replace(/\.(pdf|docx?|txt|csv)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
/** The section that holds the numbered References: "References", "List of References", the ICH E3 (CSR) "Reference List",
 *  "Bibliography", "Literature cited", with or without a leading section number. Web: referenceEntries.ts has the same rule. */
export const isReferenceList = (title: string) => /^(?:§?\s*[\d.]+[.)]?\s+)?(?:(?:list of )?references|reference list|references list|bibliography|literature cited|works cited|cited literature)[\s:.]*$/i.test(title.trim())

const referenceList = <T extends Pick<CitingSection, 'sectionTitle' | 'contentHtml'>>(sections: T[]): T | undefined =>
  sections.find(s => isReferenceList(s.sectionTitle) && /<ol[\s>]/i.test(s.contentHtml ?? ''))

/** The References section's numbered entries as plain text: entry 1 first. Empty when the document has no such list. */
export function referenceEntries(sections: Array<Pick<CitingSection, 'sectionTitle' | 'contentHtml'>>): string[] {
  const ordered = /<ol[^>]*>([\s\S]*?)<\/ol>/i.exec(referenceList(sections)?.contentHtml ?? '')?.[1] ?? ''
  return [...ordered.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map(li => plain(li[1]!).replace(/\s+/g, ' ').trim())
}

/** Reference number → the source file that entry names. */
export function numberedSources(entries: string[], sources: CitableSource[]): Map<number, string> {
  const byName = new Map<string, string>()
  for (const s of sources) for (const name of s.names) if (name && !byName.has(norm(name))) byName.set(norm(name), s.uploadId)
  return new Map(entries.flatMap((e, i) => { const id = byName.get(norm(e)); return id ? [[i + 1, id] as [number, string]] : [] }))
}

/** The reference numbers cited in a section's text: "[4]", "[1, 4]" and "[2-4]". */
export function citedNumbers(html: string | null | undefined): number[] {
  const out = new Set<number>()
  for (const m of plain(html ?? '').matchAll(/\[\s*(\d{1,3}(?:\s*[,–-]\s*\d{1,3})*)\s*\]/g)) {
    for (const part of m[1]!.split(',')) {
      const [a, b] = part.split(/[–-]/).map(Number)
      for (let n = a!; n <= Math.min(b ?? a!, a! + 50); n++) out.add(n)
    }
  }
  return [...out].sort((x, y) => x - y)
}

/** uploadId → (sectionId → number of citations of that source in the section). */
export function countNumberedCitations(sections: CitingSection[], sources: CitableSource[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  const list = referenceList(sections)
  if (!list) return out

  const sourceOf = numberedSources(referenceEntries(sections), sources)

  for (const s of sections) {
    if (s === list) continue
    // "[4]" and "[1, 4]"; "[TBD: …]" and other bracketed text don't match.
    for (const m of plain(s.contentHtml ?? '').matchAll(/\[\s*(\d{1,3}(?:\s*,\s*\d{1,3})*)\s*\]/g)) {
      for (const n of m[1]!.split(',')) {
        const uploadId = sourceOf.get(Number(n))
        if (!uploadId) continue
        const counts = out.get(uploadId) ?? new Map<string, number>()
        counts.set(s.sectionId, (counts.get(s.sectionId) ?? 0) + 1)
        out.set(uploadId, counts)
      }
    }
  }
  return out
}
