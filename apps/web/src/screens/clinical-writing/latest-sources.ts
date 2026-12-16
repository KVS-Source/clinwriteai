// Which of a project's source files the New Document wizard offers: the latest version of each document, once.
//
// Two files are the same document when both their title and their file name match once a version at the end is left
// off ("Study Brief (v2)" / "Study_Brief_v2.docx" and "Study Brief" / "Study_Brief.docx"). A file uploaded twice is the
// plain case of that. If only one of the two matches, both files are offered: better one too many than a document hidden.
//
// The latest is the highest version; between equal versions, the newest upload. Nothing is deleted: every file stays in
// the project's Source Documents.

interface SourceFile {
  id: string
  title: string
  fileName: string
  version: string | null
  uploadedAt: string
}

/** A version at the end of a name: " (v2)", "_v2", " version 1.1", "-rev 3". */
const VERSION_AT_END = /[\s_\-.]*(?<![\p{L}\p{N}])[([]?\s*(?:v|ver|version|rev|revision)[\s_.]*(\d+(?:\.\d+)*)\s*[)\]]?\s*$/iu

const split = (name: string): { base: string; version: string | null } => {
  const m = VERSION_AT_END.exec(name)
  const base = (m ? name.slice(0, m.index) : name).toLowerCase().replace(/[\s_-]+/g, ' ').trim()
  // A name that is only a version ("v2") is its own name.
  return base ? { base, version: m?.[1] ?? null } : { base: name.toLowerCase().trim(), version: null }
}
const withoutExtension = (name: string) => name.replace(/\.[a-z0-9]{2,5}$/i, '')

const compareVersions = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** The latest version of each document, in the order given. `groupOf` keeps files apart that serve a different purpose
 *  (evidence / example); files in `keep` are always offered (picked before the wizard opened). */
export function latestSources<T extends SourceFile>(files: ReadonlyArray<T>, groupOf: (f: T) => string = () => '', keep: ReadonlyArray<string> = []): T[] {
  const best = new Map<string, { file: T; version: number[] }>()
  for (const file of files) {
    const title = split(withoutExtension(file.title))
    const name = split(withoutExtension(file.fileName))
    const key = [groupOf(file), title.base, name.base].join('\n')
    const stated = title.version ?? name.version ?? /\d+(?:\.\d+)*/.exec(file.version ?? '')?.[0] ?? '1'
    const version = stated.split('.').map(Number)
    const current = best.get(key)
    const newer = !current || compareVersions(version, current.version) > 0
      || (compareVersions(version, current.version) === 0 && file.uploadedAt > current.file.uploadedAt)
    if (newer) best.set(key, { file, version })
  }
  const offered = new Set([...[...best.values()].map(b => b.file.id), ...keep])
  return files.filter(f => offered.has(f.id))
}
