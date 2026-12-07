// usePolicyDocTypes(moduleKey) — Set<string> of docTypes that have a current
// policy in the unified policies table, for one module. Every "New X" wizard
// uses this to disable dropdown options a user can't actually create: an API
// check (require-policy.ts) refuses the POST, so the wizard disables the
// option up front instead of letting the Next button 422.
//
// Returns an empty set while loading or on error (open + safe — API gate
// is authoritative). Keys match what the wizard sends as docType, already
// normalised to the underscored form the Policy row stores.

import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'
import { platformApi, type ModuleKey } from '../platform/api/platformApi'

const normalise = (s: string) => s.replace(/-/g, '_').toLowerCase()

export function usePolicyDocTypes(moduleKey: ModuleKey) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['unified-policies', moduleKey],
    queryFn:  () => platformApi.listUnifiedPolicies({ moduleKey }),
    // A policy an admin authored a moment ago must unblock the wizard on
    // the next open; the dropdown reads this set every render.
    staleTime: 0,
    refetchOnMount: 'always',
    retry: false,
  })

  const docTypes = useMemo(() => {
    if (!data?.policies) return new Set<string>()
    return new Set(data.policies.map(p => normalise(p.docType)))
  }, [data])

  return { docTypes, isLoading, isError, normalise }
}
