// Where each citation and References entry of a document opens (citationLinks.ts): the uploaded file an entry names,
// the source that lists a published work (looked up by the API), or the entry's own web address. Shared by the editor
// and the Reviewer View, so a citation is a link in both.

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { documentsApi, type DocumentSourceLink } from '../../api/documents'
import { citationTargets, referenceEntries, type CitationTarget } from './referenceEntries'

export function useCitationTargets(
  documentId: string | undefined,
  sections: ReadonlyArray<{ title: string; contentHtml?: string | null }> | undefined,
  /** the document's sources; undefined while they load or when the user may not see them */
  linkedSources: { items: DocumentSourceLink[] } | undefined,
  canViewSources: boolean | undefined,
) {
  // Published works are looked up in the document's sources — again whenever the list or the sources change, so new
  // entries link too.
  const references = useMemo(() => referenceEntries(sections ?? []), [sections])
  const linkedNames = useMemo(() => citationTargets(references, linkedSources?.items ?? [], []), [references, linkedSources])
  const publishedWorks = useMemo(() => [...new Set(references.filter(r => !linkedNames.get(r.key)?.uploadId).map(r => r.text.slice(0, 2000)))].slice(0, 500), [references, linkedNames])
  const { data: referenceLinks } = useQuery({
    queryKey: ['reference-links', documentId, (linkedSources?.items ?? []).map(s => s.uploadId), publishedWorks],
    queryFn:  () => documentsApi.findReferenceLinks(documentId!, publishedWorks),
    enabled:  !!documentId && canViewSources === true && !!linkedSources?.items.length && publishedWorks.length > 0,
    placeholderData: prev => prev,   // keep the links while an edited list is looked up again
    staleTime: 5 * 60_000,
    retry:    false,
  })
  const citationMap = useMemo(
    () => canViewSources === true ? citationTargets(references, linkedSources?.items ?? [], referenceLinks?.items ?? []) : new Map<string, CitationTarget>(),
    [canViewSources, references, linkedSources, referenceLinks],
  )
  return { references, citationMap }
}
