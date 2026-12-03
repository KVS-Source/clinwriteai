// The organisation's source-document categories, shared by every screen that shows or picks one.

import { useCallback } from 'react'
import { useQuery } from '@tanstack/react-query'
import { documentsApi } from '../../api'
import { SOURCE_CATEGORIES, sourceCategoryLabel, type SourceCategoryOption } from '../../utils/sourceCategories'

export const SOURCE_CATEGORIES_QUERY_KEY = ['source-categories'] as const

const NONE: SourceCategoryOption[] = []

export function useSourceCategories() {
  const { data } = useQuery({
    queryKey: SOURCE_CATEGORIES_QUERY_KEY,
    queryFn: () => documentsApi.listSourceCategories(),
    staleTime: 60_000,
  })
  const added = data?.items ?? NONE
  // The built-ins are offered while the list loads, or if it can't be read.
  const options = data?.items ?? SOURCE_CATEGORIES.map(c => ({ key: c.value, label: '', builtIn: true }))
  const label = useCallback((v: string | null | undefined) => sourceCategoryLabel(v, added), [added])
  return { options, label }
}
