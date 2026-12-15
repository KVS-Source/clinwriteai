// The Source References panel's lists, kept the same as the document's References section: the same entries, numbers,
// order and names. Other project files (a newer version the document doesn't use, say) are not references of this
// document, so the Reference list leaves them out; the source pickers offer them separately.

interface PanelSource { id: string; title: string; fileName: string; state?: string | null; virusScanStatus?: string | null }

export interface PanelReference<S> { source: S; n: number | null; name: string }

export function panelReferences<S extends PanelSource>(
  all: readonly S[],
  /** citation number → uploadId (citationLinks.citationTargets) */
  referenceNumbers: ReadonlyMap<number, string> | undefined,
): { listed: Array<PanelReference<S>>; pickable: Array<PanelReference<S>>; others: S[] } {
  const usable = (s: S) => s.state !== 'rejected' && s.virusScanStatus !== 'failed'
  const files = all.filter(usable)
    .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true, sensitivity: 'base' }))
  const byId = new Map(all.map(s => [s.id, s]))
  const numbered = [...(referenceNumbers ?? new Map<number, string>())]
    .sort(([a], [b]) => a - b)
    .flatMap(([n, id]) => { const source = byId.get(id); return source ? [{ source, n, name: source.title || source.fileName }] : [] })
  // No References list to follow (none yet, author-year, or only published works): the project's files by name.
  if (numbered.length === 0) return { listed: files.map(source => ({ source, n: null, name: source.fileName })), pickable: [], others: files }
  const inList = new Set(numbered.map(r => r.source.id))
  return { listed: numbered, pickable: numbered.filter(r => usable(r.source)), others: files.filter(s => !inList.has(s.id)) }
}
