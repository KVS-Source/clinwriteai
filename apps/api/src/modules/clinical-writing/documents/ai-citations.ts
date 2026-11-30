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
const norm = (s: string) => s.toLowerCase().replace(/\.(pdf|docx?|txt|csv)$/, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const isReferenceList = (title: string) => /^(list of )?references$/i.test(title.trim())

/** uploadId → (sectionId → number of citations of that source in the section). */
export function countNumberedCitations(sections: CitingSection[], sources: CitableSource[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>()
  const list = sections.find(s => isReferenceList(s.sectionTitle) && /<ol[\s>]/i.test(s.contentHtml ?? ''))
  if (!list) return out

  const byName = new Map<string, string>()
  for (const s of sources) {
    for (const name of s.names) if (name && !byName.has(norm(name))) byName.set(norm(name), s.uploadId)
  }
  const ordered = /<ol[^>]*>([\s\S]*?)<\/ol>/i.exec(list.contentHtml!)?.[1] ?? ''
  const sourceOf = new Map<number, string>()
  Array.from(ordered.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)).forEach((li, i) => {
    const uploadId = byName.get(norm(plain(li[1]!)))
    if (uploadId) sourceOf.set(i + 1, uploadId)
  })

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
