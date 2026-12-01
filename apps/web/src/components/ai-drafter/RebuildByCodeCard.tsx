// "Rebuild by code" (AI Debug): runs the build plan's code finishing again on a drafted document, with the document
// type's current plan (API rebuild-by-code.ts → worker finishing-rebuild.ts). The sections the plan builds by code
// (table of contents, abbreviations, references) are rewritten from the document as it is now, and cross-reference
// and reference markers in the text are resolved. Nothing is redrafted by the AI.
//
// After asking, the card waits for the worker's "Finished by code" (or a warning) in the worker activity, then
// refreshes the document so the editor and the section badges show the result.

import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { documentsApi } from '../../api/documents'
import { ApiError } from '../../api/client'

interface Step { kind: string; message: string; timestamp: string }

const WAIT_MS = 3 * 60_000

export function RebuildByCodeCard({ documentId, steps, onPoll }: { documentId: string; steps: Step[] | undefined; onPoll: () => void }) {
  const qc = useQueryClient()
  const info = useQuery({
    queryKey: ['rebuild-by-code', documentId],
    queryFn:  () => documentsApi.rebuildByCodeInfo(documentId),
    retry:    false,
  })
  const [requestedAt, setRequestedAt] = useState<string | null>(null)
  const run = useMutation({
    mutationFn: () => documentsApi.rebuildByCode(documentId),
    onSuccess:  (r) => setRequestedAt(r.requestedAt),
  })

  // The worker's answer to this request: the first finishing message logged after it was made.
  const result = requestedAt
    ? (steps ?? []).find(s => s.timestamp >= requestedAt && /^(Finished by code|Rebuild by code (skipped|failed)|Rebuild by code: )/.test(s.message))
    : undefined
  const waiting = !!requestedAt && !result

  useEffect(() => {
    if (!waiting) return
    const started = Date.now()
    const t = window.setInterval(() => {
      if (Date.now() - started > WAIT_MS) { window.clearInterval(t); return }
      onPoll()
    }, 3_000)
    return () => window.clearInterval(t)
  }, [waiting, onPoll])

  useEffect(() => {
    if (!result) return
    qc.invalidateQueries({ queryKey: ['document', documentId] })
    qc.invalidateQueries({ queryKey: ['ai-draft-status', documentId] })
    qc.invalidateQueries({ queryKey: ['heading-flags', documentId] })
  }, [result, documentId, qc])

  const data = info.data
  if (!data?.available || !data.plan) return null
  const builds = data.plan.builtByCode.map(b => `${b.number} ${b.title}`)
  const blocked = !data.canAct
    ? 'Only the document’s authors and its creator can rebuild it.'
    : data.running ? 'An AI draft is running; it finishes by code itself when it ends.'
    : data.locked
  const errorText = run.error instanceof ApiError
    ? ((run.error.body as { message?: string } | null)?.message ?? `HTTP ${run.error.status}`)
    : run.error ? 'The request did not go through.' : null

  return (
    <section className="rounded-lg border border-slate-200 bg-white p-4 text-[12px]" data-rebuild-by-code>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] font-semibold text-slate-900">Built by code</p>
          <p className="mt-0.5 text-slate-600">
            {builds.length > 0 ? <>Sections: <span className="text-slate-800">{builds.join(' · ')}</span>. </> : null}
            Also resolves cross-references and references in the text. Nothing is redrafted by the AI.
          </p>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Uses the current plan{data.plan.label ? ` (${data.plan.label})` : ''}, so an older document gets what today’s plan builds.
          </p>
        </div>
        <button
          type="button"
          disabled={!!blocked || run.isPending || waiting}
          onClick={() => {
            if (!window.confirm(`Rebuild by code?\n\n${builds.length ? `${builds.join(', ')} will be rewritten from the document as it is now; any hand edits in those sections are replaced. ` : ''}Cross-references and references in the text are resolved again. Nothing is redrafted by the AI.`)) return
            run.mutate()
          }}
          className="flex-none rounded-md border border-blue-600 bg-white px-3 py-1.5 text-[12px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
          data-action="rebuild-by-code"
        >
          {run.isPending || waiting ? 'Rebuilding…' : 'Rebuild by code'}
        </button>
      </div>
      {blocked && <p className="mt-2 text-[11px] text-slate-500">{blocked}</p>}
      {errorText && <p className="mt-2 rounded border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-rose-800" role="alert">{errorText}</p>}
      {waiting && <p className="mt-2 text-slate-600">Queued — the worker usually finishes within a minute.</p>}
      {result && (
        <p className={`mt-2 rounded border px-2.5 py-1.5 ${result.kind === 'warning' && !/^Finished by code/.test(result.message) ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`} data-rebuild-result>
          {result.message}
        </p>
      )}
    </section>
  )
}
