// The Source References panel's lists, kept the same as the document's References section: the same entries, numbers,
// order and names. Other project files (a newer version the document doesn't use, say) are not references of this
// document, so the Reference list leaves them out; the source pickers offer them separately.

import type { CitationTarget, ReferenceEntry } from './referenceEntries'

interface PanelSource { id: string; title: string; fileName: string; state?: string | null; virusScanStatus?: string | null }

export interface PanelReference<S> {
  n: number | null
  name: string
  /** the uploaded file the entry names; null for a published work */
  source: S | null
  /** where the entry opens; null when nowhere */
  target: CitationTarget | null
}

export function panelReferences<S extends PanelSource>(
  all: readonly S[],
  /** the document's References entries, and where each opens (referenceEntries.ts) */
  references: readonly ReferenceEntry[] = [],
  targets: ReadonlyMap<string, CitationTarget> = new Map(),
): { listed: Array<PanelReference<S>>; pickable: Array<{ n: number; name: string; source: S }>; others: S[] } {
  const usable = (s: S) => s.state !== 'rejected' && s.virusScanStatus !== 'failed'
  const files = all.filter(usable)
    .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' }))
  const byId = new Map(all.map(s => [s.id, s]))
  const numbered = references.flatMap(r => {
    if (r.n === null) return []
    const target = targets.get(r.key) ?? null
    // a target with a quote is a published work listed in that file, not the file itself
    const source = target?.uploadId && !target.quote ? byId.get(target.uploadId) ?? null : null
    return [{ n: r.n, name: r.text, source, target }]
  })
  const pickable = numbered.flatMap(r => (r.source && usable(r.source) ? [{ n: r.n, name: r.name, source: r.source }] : []))
  const named = new Set(numbered.flatMap(r => (r.source ? [r.source.id] : [])))
  return {
    // No numbered References list to follow (none yet, or author-year): the project's files by name.
    listed: numbered.length > 0 ? numbered : files.map(source => ({ n: null, name: source.fileName, source, target: { uploadId: source.id } })),
    pickable,
    others: files.filter(s => !named.has(s.id)),
  }
}
