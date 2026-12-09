// Source distillations — Master Library tab (migration 114, X-9).
//
// Lists ExampleDistillation rows + opens one in a side panel so an Author
// can approve / reject / re-distill. Backed by GET /source-distillations
// (feature-gated server-side; a 503 feature_off surfaces as a banner so an
// admin knows to flip FEATURE_SOURCE_DISTILLATION).
//
// Author workflow:
//   - Open the queue → anything in 'awaiting_review' is a candidate.
//   - Click a row → side panel shows the distilled JSON + Layer A/B/C
//     reports + the Author-decision buttons.
//   - Approve = row moves to 'approved' and can feed the drafter.
//     Reject  = terminal; only a re-upload (new content hash) revives it.
//     Re-distill = supersede the current row + enqueue a fresh distiller
//                  job. Useful when the Author thinks the first distillation
//                  was wrong + wants a second pass against the same file.
//
// English-only copy for now (same scope as AiPrompts / TemplateLibrary) —
// super-admin / content-admin facing, Phase 1 i18n is UI chrome.

import { MasterLibraryHeading } from '../components/MasterLibraryHeading'
import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError } from '../../api/client'
import { SlidePanel } from '../../components/ui/SlidePanel'
import {
  platformApi,
  type DistillationStatus,
  type SourceDistillationRow,
} from '../api/platformApi'

// Status badge styling. Mirrors emerald/amber/rose used across other
// Master Library screens.
const STATUS_STYLE: Record<DistillationStatus, { bg: string; text: string; label: string }> = {
  distilling:      { bg: 'bg-sky-100',     text: 'text-sky-800',     label: 'Distilling' },
  awaiting_review: { bg: 'bg-amber-100',   text: 'text-amber-800',   label: 'Awaiting review' },
  approved:        { bg: 'bg-emerald-100', text: 'text-emerald-800', label: 'Approved' },
  rejected:        { bg: 'bg-rose-100',    text: 'text-rose-800',    label: 'Rejected' },
  superseded:      { bg: 'bg-slate-100',   text: 'text-slate-600',   label: 'Superseded' },
  failed:          { bg: 'bg-rose-100',    text: 'text-rose-900',    label: 'Failed' },
}

const KIND_STYLE: Record<'evidence' | 'example', { bg: string; text: string; label: string }> = {
  evidence: { bg: 'bg-indigo-100', text: 'text-indigo-800', label: 'Evidence' },
  example:  { bg: 'bg-violet-100', text: 'text-violet-800', label: 'Example' },
}

const FILTERABLE_STATUSES: DistillationStatus[] = ['awaiting_review', 'approved', 'rejected', 'failed', 'distilling', 'superseded']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function formatDay(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : `${String(d.getDate()).padStart(2, '0')} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

function errMessage(err: unknown, fallback = 'Request failed'): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.error === 'feature_off') return 'Source distillation is not enabled on this deployment (FEATURE_SOURCE_DISTILLATION=0).'
    if (body?.message) return body.message
    if (body?.error)   return body.error
    return `${err.status}`
  }
  return err instanceof Error ? err.message : fallback
}

export function SourceDistillations() {
  const qc = useQueryClient()
  const [status, setStatus] = useState<DistillationStatus | 'all'>('awaiting_review')
  const [search, setSearch] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)

  const listQ = useQuery({
    queryKey: ['source-distillations', status],
    queryFn:  () => platformApi.listSourceDistillations(status === 'all' ? {} : { status }),
    retry:    false,
  })

  const rows = useMemo(() => {
    const data = listQ.data?.rows ?? []
    const q = search.trim().toLowerCase()
    if (!q) return data
    return data.filter(r => r.originalFileName.toLowerCase().includes(q) || r.sourceContentHash.toLowerCase().includes(q))
  }, [listQ.data, search])

  const selected = rows.find(r => r.id === openId) ?? null
  const close = () => setOpenId(null)
  const invalidate = () => qc.invalidateQueries({ queryKey: ['source-distillations'] })

  return (
    <div className="bg-slate-50" data-screen="source-distillations">
      <div className="flex flex-col gap-4" style={{ maxWidth: 1600, padding: '20px 24px 48px' }}>
        <MasterLibraryHeading>
          <h1 className="text-[20px] font-semibold text-slate-900">Example-source distillations</h1>
          <p className="mt-0.5 text-[13px] text-slate-500">
            Each example source uploaded to a project is distilled once into a compact
            structural + style record (facts stripped). Review the ones in
            <span className="mx-1 font-mono text-slate-700">awaiting_review</span>
            so the drafter can use them.
          </p>
        </MasterLibraryHeading>

        <div className="flex flex-wrap items-center gap-3" data-filter-panel>
          <select
            value={status}
            onChange={e => { setStatus(e.currentTarget.value as DistillationStatus | 'all'); setOpenId(null) }}
            className="h-10 rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800"
            data-filter="status"
          >
            <option value="all">All statuses</option>
            {FILTERABLE_STATUSES.map(s => <option key={s} value={s}>{STATUS_STYLE[s].label}</option>)}
          </select>
          <input
            type="search"
            value={search}
            onChange={e => setSearch(e.currentTarget.value)}
            placeholder="Search file name or hash"
            aria-label="Search file name or hash"
            className="h-10 min-w-[220px] flex-1 rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800"
            data-filter="search"
          />
        </div>

        {listQ.error && (
          <p className="rounded-md bg-red-50 p-3 text-[12px] text-red-800" role="alert" data-state="error">
            {errMessage(listQ.error, 'Could not load distillations')}
          </p>
        )}

        <section className="overflow-hidden rounded-lg border border-slate-200 bg-white" data-results-list>
          <table className="w-full border-collapse text-[13px]">
            <thead className="border-b border-slate-200 bg-slate-50 font-mono text-[10px] font-semibold text-slate-500">
              <tr>
                <th className="px-4 py-3 text-left uppercase tracking-widest">File</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Kind</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Status</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Hash</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Retries</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Reviewed by</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Updated</th>
              </tr>
            </thead>
            <tbody>
              {listQ.isLoading && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="loading">Loading distillations…</td></tr>
              )}
              {!listQ.isLoading && !listQ.error && rows.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-[12px] text-slate-500" data-state="empty">
                  {status === 'awaiting_review' ? 'No distillations are awaiting review.' : 'No distillations match these filters.'}
                </td></tr>
              )}
              {rows.map(row => {
                const kindStyle = KIND_STYLE[row.kind] ?? KIND_STYLE.example
                return (
                  <tr key={row.id} onClick={() => setOpenId(row.id)} tabIndex={0}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpenId(row.id) } }}
                    data-distillation-id={row.id} data-distillation-active={row.id === openId || undefined} data-panel-trigger
                    className="cursor-pointer border-b border-slate-100 last:border-b-0 hover:bg-slate-50"
                    style={{ backgroundColor: row.id === openId ? '#EFF6FF' : undefined }}
                  >
                    <td className="px-4 py-3 font-semibold text-slate-900">{row.originalFileName}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-widest ${kindStyle.bg} ${kindStyle.text}`}>
                        {kindStyle.label}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-widest ${STATUS_STYLE[row.status].bg} ${STATUS_STYLE[row.status].text}`}>
                        {STATUS_STYLE[row.status].label}
                      </span>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-700">{row.sourceContentHash.slice(0, 12)}…</td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-700">{row.retryCount > 0 ? row.retryCount : '—'}</td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-700">{row.reviewedById ?? '—'}</td>
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-[11px] text-slate-700">{formatDay(row.updatedAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      </div>

      <SlidePanel
        open={!!selected}
        onClose={close}
        title={selected?.originalFileName ?? ''}
        subtitle={selected && (
          <span className="mt-1 block truncate font-mono text-[11px] text-slate-500">
            {selected.sourceContentHash.slice(0, 16)} · {STATUS_STYLE[selected.status].label} · {selected.originalPageCount ?? '?'} pages
          </span>
        )}
        storageKey="distillation-detail"
        defaultWidth={760}
        belowTopBar
        closeOnOutsideClick
      >
        <div className="px-5 py-5">
          {selected && <DistillationDetail row={selected} onChanged={invalidate} onClose={close} />}
        </div>
      </SlidePanel>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Side-panel content: the distilled JSON + Layer reports + action buttons.
// ---------------------------------------------------------------------------

interface DistilledSectionView {
  id:       string
  number:   string
  title:    string
  style?:   string
  mustMention?: string[]
  avoid?:   string[]
  tables?:  Array<{ headers: string[]; rowPatternHint?: string }>
}
interface DistilledJsonView {
  wholeDocStyle?: string[]
  sections:       DistilledSectionView[]
}

function isDistilledJson(v: unknown): v is DistilledJsonView {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && Array.isArray((v as Record<string, unknown>).sections)
}

function DistillationDetail({ row, onChanged, onClose }: { row: SourceDistillationRow; onChanged: () => void; onClose: () => void }) {
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionInfo,  setActionInfo]  = useState<string | null>(null)
  const [rejectReason, setRejectReason] = useState('')
  const [confirmingReject, setConfirmingReject] = useState(false)

  const approve = useMutation({
    mutationFn: () => platformApi.approveSourceDistillation(row.id, {}),
    onSuccess:  () => { setActionInfo('Distillation approved.'); setActionError(null); onChanged() },
    onError:    (err: unknown) => { setActionError(errMessage(err, 'Approve failed')); setActionInfo(null) },
  })
  const reject = useMutation({
    mutationFn: () => platformApi.rejectSourceDistillation(row.id, { reason: rejectReason.trim() }),
    onSuccess:  () => { setActionInfo('Distillation rejected. A fresh upload is needed to revive it.'); setActionError(null); setConfirmingReject(false); setRejectReason(''); onChanged() },
    onError:    (err: unknown) => { setActionError(errMessage(err, 'Reject failed')); setActionInfo(null) },
  })
  const redistill = useMutation({
    mutationFn: () => platformApi.reDistillSource(row.id),
    onSuccess:  () => { setActionInfo('Re-distill enqueued. A new distillation row will open in a few moments.'); setActionError(null); onChanged(); onClose() },
    onError:    (err: unknown) => { setActionError(errMessage(err, 'Re-distill failed')); setActionInfo(null) },
  })

  const canApprove = row.status === 'awaiting_review'
  const canReject  = row.status === 'awaiting_review'
  // Re-distill is useful for any non-active row. Superseded / rejected rows need a reup anyway;
  // approved / awaiting_review need an operator-chosen redo. The server only acts if an upload
  // still carries this hash — otherwise returns 409 no_source_upload, surfaced below.
  const canRedistill = row.status !== 'distilling'

  return (
    <div className="flex flex-col gap-4" data-detail={row.id}>
      <header className="flex items-center justify-end gap-2 border-b border-slate-200 pb-3">
        {canApprove && (
          <button type="button" data-action="approve"
            onClick={() => approve.mutate()}
            disabled={approve.isPending}
            className="rounded-md border border-emerald-600 bg-emerald-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            {approve.isPending ? 'Approving…' : 'Approve'}
          </button>
        )}
        {canReject && (
          <button type="button" data-action="reject"
            onClick={() => setConfirmingReject(true)}
            disabled={reject.isPending}
            className="rounded-md border border-rose-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50">
            Reject
          </button>
        )}
        {canRedistill && (
          <button type="button" data-action="redistill"
            onClick={() => redistill.mutate()}
            disabled={redistill.isPending}
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
            {redistill.isPending ? 'Re-distilling…' : 'Re-distill'}
          </button>
        )}
      </header>

      {actionError && <p className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{actionError}</p>}
      {actionInfo  && <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800">{actionInfo}</p>}

      {confirmingReject && (
        <div className="rounded-md border border-rose-200 bg-rose-50 p-3 text-[12px] text-rose-900" data-confirm="reject">
          <p className="mb-2 font-semibold">Reject this distillation?</p>
          <p className="mb-2">Rejection is terminal — the source must be re-uploaded to revive distillation. Give a brief reason so the uploader knows what to fix.</p>
          <textarea
            value={rejectReason}
            onChange={e => setRejectReason(e.currentTarget.value)}
            rows={3}
            maxLength={500}
            placeholder="e.g. 3 sections look fabricated — not in the source TOC"
            className="w-full rounded border border-rose-300 bg-white px-2 py-1 font-sans text-[12px] text-slate-800"
            data-field="reject-reason"
          />
          <div className="mt-2 flex items-center gap-2">
            <button type="button" onClick={() => { setConfirmingReject(false); setRejectReason('') }} className="rounded border border-slate-300 bg-white px-3 py-1 text-[11px] font-semibold text-slate-700">Cancel</button>
            <button type="button" onClick={() => reject.mutate()} disabled={rejectReason.trim().length === 0 || reject.isPending}
              className="rounded border border-rose-700 bg-rose-700 px-3 py-1 text-[11px] font-semibold text-white hover:bg-rose-800 disabled:opacity-50">
              {reject.isPending ? 'Rejecting…' : 'Reject permanently'}
            </button>
          </div>
        </div>
      )}

      {/* Distilled JSON — pretty-rendered per-section view. The raw JSON is in <details> for the power user. */}
      <section data-section="distilled">
        <h3 className="text-[12px] font-semibold uppercase tracking-widest text-slate-700">Distilled structure</h3>
        {row.distilledJson === null ? (
          <p className="mt-1 text-[12px] text-slate-500">(not yet produced — still distilling)</p>
        ) : isDistilledJson(row.distilledJson) ? (
          <DistilledPretty value={row.distilledJson} />
        ) : (
          <pre className="mt-2 max-h-80 overflow-auto rounded border border-slate-200 bg-slate-50 p-2 font-mono text-[11px] text-slate-800">{JSON.stringify(row.distilledJson, null, 2)}</pre>
        )}
      </section>

      {/* Layer reports — expandable, start collapsed. */}
      <section data-section="layers">
        <h3 className="text-[12px] font-semibold uppercase tracking-widest text-slate-700">Validation layers</h3>
        <LayerBlock title="Layer A — deterministic (schema + numeric strip + TOC anchor)" value={row.layerAResults} />
        <LayerBlock title="Layer B — verifier LLM (second-pass claim check)"                 value={row.layerBResults} />
        <LayerBlock title="Layer C — self-consistency (feature-gated)"                       value={row.layerCResults} />
        <LayerBlock title="Classifier (evidence vs example cross-check)"                     value={row.classifierDecision} />
      </section>

      {(row.rejectionReason || row.reviewerNote) && (
        <section data-section="notes" className="rounded border border-slate-200 bg-slate-50 p-3 text-[12px] text-slate-800">
          {row.rejectionReason && <p><span className="font-semibold">Rejection reason:</span> {row.rejectionReason}</p>}
          {row.reviewerNote    && <p><span className="font-semibold">Reviewer note:</span> {row.reviewerNote}</p>}
        </section>
      )}
    </div>
  )
}

function DistilledPretty({ value }: { value: DistilledJsonView }) {
  return (
    <div className="mt-2 flex flex-col gap-3" data-view="distilled-pretty">
      {value.wholeDocStyle && value.wholeDocStyle.length > 0 && (
        <div>
          <p className="text-[11px] font-semibold text-slate-600">Whole-document style</p>
          <ul className="ml-4 mt-1 list-disc text-[12px] text-slate-700">
            {value.wholeDocStyle.map((s, i) => <li key={i}>{s}</li>)}
          </ul>
        </div>
      )}
      <div>
        <p className="text-[11px] font-semibold text-slate-600">Sections ({value.sections.length})</p>
        <ul className="mt-1 flex flex-col gap-2">
          {value.sections.map(sec => (
            <li key={sec.id} className="rounded border border-slate-200 bg-white p-2 text-[12px] text-slate-800">
              <p className="font-semibold">[{sec.number}] {sec.title}</p>
              {sec.style       && <p className="text-slate-600">style: {sec.style}</p>}
              {sec.mustMention?.length ? <p className="text-slate-600">must mention: {sec.mustMention.join('; ')}</p> : null}
              {sec.avoid?.length        ? <p className="text-slate-600">avoid: {sec.avoid.join('; ')}</p> : null}
              {sec.tables?.length       ? (
                <ul className="ml-4 list-disc text-slate-600">
                  {sec.tables.map((t, i) => <li key={i}>table: {t.headers.join(' | ')}{t.rowPatternHint ? ` — ${t.rowPatternHint}` : ''}</li>)}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      <details className="rounded border border-slate-200">
        <summary className="cursor-pointer px-2 py-1 text-[11px] font-semibold text-slate-600">Raw JSON</summary>
        <pre className="max-h-80 overflow-auto p-2 font-mono text-[11px] text-slate-700">{JSON.stringify(value, null, 2)}</pre>
      </details>
    </div>
  )
}

function LayerBlock({ title, value }: { title: string; value: unknown }) {
  if (value === null || value === undefined) {
    return (
      <details className="mt-2 rounded border border-slate-200">
        <summary className="cursor-pointer px-2 py-1 text-[11px] font-semibold text-slate-500">{title} — not run</summary>
      </details>
    )
  }
  return (
    <details className="mt-2 rounded border border-slate-200">
      <summary className="cursor-pointer px-2 py-1 text-[11px] font-semibold text-slate-700">{title}</summary>
      <pre className="max-h-64 overflow-auto p-2 font-mono text-[11px] text-slate-700">{JSON.stringify(value, null, 2)}</pre>
    </details>
  )
}
