// The document's template font (spec.format.fonts) for the Editor, Reviewer View and Final Document. Spread the result
// on the content column: it sets the `doc-template-font` class and the --doc-font-body / --doc-font-heading variables
// that index.css applies to the document's text and headings. Nothing is set while loading, on an error, or when the
// template names no font, so the text keeps its usual font.

import type { CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { documentsApi } from '../../api'

// What the browser falls back to when the reader's computer lacks the template's font: a serif for serif families,
// otherwise a sans-serif.
const SERIF = /times|georgia|cambria|garamond|palatino|book antiqua|baskerville|serif/i
const fallbackFor = (font: string) => (SERIF.test(font) && !/sans/i.test(font) ? "Georgia, 'Times New Roman', serif" : 'Calibri, Arial, sans-serif')
const stack = (font: string) => `"${font}", ${fallbackFor(font)}`

export function useTemplateFont(documentId: string | undefined): { className?: string; style?: CSSProperties } {
  const { data } = useQuery({
    queryKey:  ['document-template-format', documentId],
    queryFn:   () => documentsApi.getTemplateFormat(documentId!),
    enabled:   !!documentId,
    retry:     false,
    staleTime: 5 * 60_000,
  })
  const body = data?.fonts.body ?? null
  const heading = data?.fonts.heading ?? body
  if (!body && !heading) return {}
  return {
    className: 'doc-template-font',
    style: {
      ...(body ? { '--doc-font-body': stack(body) } : {}),
      ...(heading ? { '--doc-font-heading': stack(heading) } : {}),
    } as CSSProperties,
  }
}
