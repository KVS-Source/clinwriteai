// Publisher Profiles — admin screen (migration 127, 2026-12-04).
//
// One row per (moduleKey, publisherKey, version). Admins upload a
// published exemplar PDF (or fetch it by public URL), the worker
// parses the publisher's formatting rules, and the admin reviews +
// approves the draft. Approved rows overlay the Template + Policy
// during drafting (step 6 wires that read path).
//
// PM-only writes; reads open to any authed user (same gate as other
// Master Library admin screens).

import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MasterLibraryHeading } from '../components/MasterLibraryHeading'
import { ApiError } from '../../api/client'
import { SlidePanel } from '../../components/ui/SlidePanel'
import { SortIcon } from '../../components/ui/SortIcon'
import { useAiReadiness, isAiReady, AiReadinessBanner } from '../ai-readiness'
import {
  platformApi,
  PUBLISHER_KINDS,
  type PublisherProfile,
  type PublisherModuleKey,
  type PublisherKind,
  type PublisherStatus,
} from '../api/platformApi'

function errMessage(err: unknown, fallback = 'Request failed'): string {
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.message) return body.message
    if (body?.error)   return body.error
    return `${err.status}`
  }
  return err instanceof Error ? err.message : fallback
}

const MODULE_LABELS: Record<PublisherModuleKey, string> = {
  A: 'Clinical Writing',
  B: 'Scientific Writing',
  C: 'Medical Writing',
  D: 'Regulatory Writing',
  E: 'Ideation & Publishing',
}

const KIND_LABELS: Record<PublisherKind, string> = {
  journal:          'Journal',
  congress:         'Congress',
  health_authority: 'Health Authority',
  society:          'Society',
  press:            'Press',
  other:            'Other',
}

const STATUS_PILL: Record<PublisherStatus, string> = {
  draft:    'bg-amber-100 text-amber-800',
  approved: 'bg-emerald-100 text-emerald-800',
  retired:  'bg-slate-200 text-slate-600',
}

type SortKey = 'name-asc' | 'name-desc' | 'module-asc' | 'module-desc' | 'version-asc' | 'version-desc' | 'recent'

function formatDay(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: '2-digit', month: 'short', year: 'numeric' })
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/

interface IngestForm {
  moduleKey:     PublisherModuleKey
  publisherKind: PublisherKind
  publisherKey:  string
  name:          string
}

function emptyForm(): IngestForm {
  return { moduleKey: 'B', publisherKind: 'journal', publisherKey: '', name: '' }
}

export function PublisherProfiles() {
  const qc = useQueryClient()
  const { data: readiness } = useAiReadiness()
  const aiReady = isAiReady(readiness)

  const [moduleFilter, setModuleFilter] = useState<PublisherModuleKey | ''>('')
  const [search, setSearch] = useState('')
  const [sort,   setSort]   = useState<SortKey>('module-asc')
  const [openId, setOpenId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)

  const { data, isLoading, error } = useQuery({
    queryKey: ['publisher-profiles', moduleFilter || null],
    queryFn:  () => platformApi.listPublisherProfiles(moduleFilter || undefined),
  })
  const profiles = data?.profiles ?? []

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = profiles.filter(p => {
      if (!q) return true
      return [p.name, p.publisherKey, KIND_LABELS[p.publisherKind], MODULE_LABELS[p.moduleKey]].some(v => (v ?? '').toLowerCase().includes(q))
    })
    const by: Record<SortKey, (x: PublisherProfile, y: PublisherProfile) => number> = {
      'name-asc':     (x, y) => x.name.localeCompare(y.name),
      'name-desc':    (x, y) => y.name.localeCompare(x.name),
      'module-asc':   (x, y) => x.moduleKey.localeCompare(y.moduleKey) || x.name.localeCompare(y.name),
      'module-desc':  (x, y) => y.moduleKey.localeCompare(x.moduleKey) || x.name.localeCompare(y.name),
      'version-asc':  (x, y) => x.version - y.version,
      'version-desc': (x, y) => y.version - x.version,
      'recent':       (x, y) => new Date(y.updatedAt).getTime() - new Date(x.updatedAt).getTime(),
    }
    return [...rows].sort(by[sort])
  }, [profiles, search, sort])

  const selected = profiles.find(p => p.id === openId) ?? null
  const closePanel = () => { setOpenId(null); setCreating(false) }
  const invalidate = () => qc.invalidateQueries({ queryKey: ['publisher-profiles'] })

  const sortFor = (asc: SortKey, desc: SortKey): 'asc' | 'desc' | null => sort === asc ? 'asc' : sort === desc ? 'desc' : null
  const SortHead = ({ label, asc, desc }: { label: string; asc: SortKey; desc: SortKey }) => (
    <th className="px-4 py-3 text-left" aria-sort={sort === asc ? 'ascending' : sort === desc ? 'descending' : 'none'}>
      <button type="button" onClick={() => setSort(sort === asc ? desc : asc)} className="inline-flex items-center gap-1.5 uppercase tracking-widest hover:text-slate-800">
        {label}<SortIcon state={sortFor(asc, desc)} />
      </button>
    </th>
  )

  return (
    <div className="bg-slate-50" data-screen="publisher-profiles">
      <div className="flex flex-col gap-4" style={{ maxWidth: 1600, padding: '20px 24px 48px' }}>
        <MasterLibraryHeading>
          <h1 className="text-[20px] font-semibold text-slate-900">Publishers</h1>
          <p className="mt-0.5 text-[13px] text-slate-500">
            Per-venue formatting layer on top of each module's templates. Upload a published exemplar from the journal / congress / health authority; the parser extracts word counts, section renames, and citation style. Review and approve each draft before it overlays the drafter.
          </p>
        </MasterLibraryHeading>

        <AiReadinessBanner
          readiness={readiness}
          context="Uploading a publisher exemplar is blocked until an AI engine is configured — the parser needs Claude to extract format rules."
        />

        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search" value={search} onChange={e => setSearch(e.currentTarget.value)}
            placeholder="Search publisher profiles" aria-label="Search publisher profiles"
            className="h-10 w-full flex-[2_1_220px] min-w-[220px] rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800"
          />
          <select
            value={moduleFilter}
            onChange={e => setModuleFilter(e.currentTarget.value as PublisherModuleKey | '')}
            aria-label="Module"
            className="h-10 min-w-[180px] flex-[1_1_180px] rounded-md border border-slate-300 bg-white px-2.5 text-[12px] text-slate-800"
          >
            <option value="">All modules</option>
            {(Object.keys(MODULE_LABELS) as PublisherModuleKey[]).map(k => (
              <option key={k} value={k}>{MODULE_LABELS[k]}</option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => setCreating(true)}
            disabled={!aiReady}
            className="h-10 flex-none rounded-md bg-blue-600 px-4 text-[12px] font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            New publisher
          </button>
        </div>

        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-[13px] text-red-800">
            {errMessage(error, 'Could not load publisher profiles.')}
          </div>
        )}

        <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
          <table className="min-w-full divide-y divide-slate-200 text-[13px]">
            <thead className="bg-slate-50 text-[11px] uppercase tracking-widest text-slate-500">
              <tr>
                <SortHead label="Publisher"   asc="name-asc"    desc="name-desc" />
                <SortHead label="Module"      asc="module-asc"  desc="module-desc" />
                <th className="px-4 py-3 text-left uppercase tracking-widest">Kind</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Key</th>
                <SortHead label="Version"     asc="version-asc" desc="version-desc" />
                <th className="px-4 py-3 text-left uppercase tracking-widest">Status</th>
                <th className="px-4 py-3 text-left uppercase tracking-widest">Updated</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {isLoading && (
                <tr><td colSpan={7} className="px-4 py-6 text-center text-slate-500">Loading…</td></tr>
              )}
              {!isLoading && filtered.length === 0 && (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                  No publisher profiles yet. Click <strong>New publisher</strong> to upload a published exemplar.
                </td></tr>
              )}
              {filtered.map(p => (
                <tr
                  key={p.id}
                  onClick={() => setOpenId(p.id)}
                  className="cursor-pointer hover:bg-slate-50"
                  data-row-id={p.id}
                >
                  <td className="px-4 py-3 font-medium text-slate-900">{p.name}</td>
                  <td className="px-4 py-3 text-slate-700">{MODULE_LABELS[p.moduleKey]}</td>
                  <td className="px-4 py-3 text-slate-700">{KIND_LABELS[p.publisherKind]}</td>
                  <td className="px-4 py-3 font-mono text-[12px] text-slate-600">{p.publisherKey}</td>
                  <td className="px-4 py-3 text-slate-700">v{p.version}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_PILL[p.status]}`}>
                      {p.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-500">{formatDay(p.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {creating && (
        <SlidePanel open onClose={closePanel} title="New publisher profile">
          <NewPublisherForm onClose={closePanel} onSuccess={() => { closePanel(); invalidate() }} />
        </SlidePanel>
      )}

      {selected && (
        <SlidePanel open onClose={closePanel} title={`${selected.name} · v${selected.version}`}>
          <PublisherDetail profile={selected} onChange={invalidate} onClose={closePanel} />
        </SlidePanel>
      )}
    </div>
  )
}

// ────────────────────────────────────────────────────────────────────────
// New publisher form — Upload PDF OR fetch from URL.

type IngestMode = 'upload' | 'url'

function NewPublisherForm({ onClose, onSuccess }: { onClose: () => void; onSuccess: () => void }) {
  const [mode, setMode] = useState<IngestMode>('upload')
  const [form, setForm] = useState<IngestForm>(emptyForm())
  const [file, setFile] = useState<File | null>(null)
  const [url,  setUrl]  = useState('')
  const [err,  setErr]  = useState<string | null>(null)

  const upload = useMutation({
    mutationFn: () => {
      if (!file) throw new Error('Select a PDF first.')
      return platformApi.uploadPublisherProfile({ file, ...form })
    },
  })
  const fetchByUrl = useMutation({
    mutationFn: () => platformApi.fetchPublisherProfileFromUrl({ url, ...form }),
  })

  const canSubmit = useMemo(() => {
    if (!form.publisherKey.trim() || !form.name.trim()) return false
    if (!SLUG_RE.test(form.publisherKey.trim())) return false
    if (mode === 'upload') return !!file
    return url.trim().length > 0 && /^https?:\/\//.test(url.trim())
  }, [form, mode, file, url])

  const busy = upload.isPending || fetchByUrl.isPending

  const submit = async () => {
    setErr(null)
    try {
      if (mode === 'upload') await upload.mutateAsync()
      else                   await fetchByUrl.mutateAsync()
      onSuccess()
    } catch (e) {
      setErr(errMessage(e, 'Upload failed'))
    }
  }

  return (
    <div className="flex flex-col gap-4 p-5">
      <div className="inline-flex rounded-md border border-slate-200 p-0.5 self-start">
        <button
          type="button"
          onClick={() => setMode('upload')}
          className={`px-3 py-1.5 text-[12px] font-medium rounded ${mode === 'upload' ? 'bg-blue-600 text-white' : 'text-slate-700'}`}
        >
          Upload PDF
        </button>
        <button
          type="button"
          onClick={() => setMode('url')}
          className={`px-3 py-1.5 text-[12px] font-medium rounded ${mode === 'url' ? 'bg-blue-600 text-white' : 'text-slate-700'}`}
        >
          Fetch from URL
        </button>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Module</span>
          <select
            value={form.moduleKey}
            onChange={e => setForm(f => ({ ...f, moduleKey: e.currentTarget.value as PublisherModuleKey }))}
            className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]"
          >
            {(Object.keys(MODULE_LABELS) as PublisherModuleKey[]).map(k => (
              <option key={k} value={k}>{MODULE_LABELS[k]}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Kind</span>
          <select
            value={form.publisherKind}
            onChange={e => setForm(f => ({ ...f, publisherKind: e.currentTarget.value as PublisherKind }))}
            className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]"
          >
            {PUBLISHER_KINDS.map(k => (
              <option key={k} value={k}>{KIND_LABELS[k]}</option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Display name</span>
          <input
            type="text" value={form.name}
            onChange={e => setForm(f => ({ ...f, name: e.currentTarget.value }))}
            placeholder="New England Journal of Medicine"
            className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]"
          />
        </label>
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Key (slug)</span>
          <input
            type="text" value={form.publisherKey}
            onChange={e => setForm(f => ({ ...f, publisherKey: e.currentTarget.value.toLowerCase() }))}
            placeholder="nejm"
            className="h-9 rounded-md border border-slate-300 bg-white px-2 font-mono text-[12px]"
          />
          {form.publisherKey && !SLUG_RE.test(form.publisherKey) && (
            <span className="text-[11px] text-red-600">Use lowercase letters, numbers, dash, underscore.</span>
          )}
        </label>
      </div>

      {mode === 'upload' ? (
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Exemplar PDF</span>
          <input
            type="file" accept="application/pdf"
            onChange={e => setFile(e.currentTarget.files?.[0] ?? null)}
            className="text-[13px]"
          />
          {file && <span className="text-[11px] text-slate-500">{file.name} · {(file.size / 1024).toFixed(0)} KB</span>}
        </label>
      ) : (
        <label className="flex flex-col gap-1 text-[12px]">
          <span className="text-slate-600">Public URL (PDF)</span>
          <input
            type="url" value={url}
            onChange={e => setUrl(e.currentTarget.value)}
            placeholder="https://www.nejm.org/author-center/formatting-example.pdf"
            className="h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px]"
          />
          <span className="text-[11px] text-slate-500">
            The URL must return application/pdf. Login-walled PDFs won't work — download and upload instead.
          </span>
        </label>
      )}

      {err && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-[12px] text-red-800">{err}</div>
      )}

      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit || busy}
          className="rounded-md bg-blue-600 px-4 py-2 text-[12px] font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Submitting…' : mode === 'upload' ? 'Upload + parse' : 'Fetch + parse'}
        </button>
        <button type="button" onClick={onClose} className="rounded-md px-3 py-2 text-[12px] text-slate-600 hover:bg-slate-100">
          Cancel
        </button>
      </div>

      <p className="text-[11px] text-slate-500">
        The uploaded exemplar creates a <strong>draft</strong> — the parser extracts the publisher's formatting rules in the background. Approve the draft to make it available to the drafter.
      </p>
    </div>
  )
}

// ────────────────────────────────────────────────────────────────────────
// Detail panel — show parsed payload + approve / retire controls.

function PublisherDetail({ profile, onChange, onClose }: { profile: PublisherProfile; onChange: () => void; onClose: () => void }) {
  const [err, setErr] = useState<string | null>(null)
  const [retiring, setRetiring] = useState(false)
  const [retireReason, setRetireReason] = useState('')

  const approve = useMutation({
    mutationFn: () => platformApi.approvePublisherProfile(profile.id),
    onSuccess:  () => { onChange() },
  })
  const retire = useMutation({
    mutationFn: (reason: string) => platformApi.retirePublisherProfile(profile.id, reason),
    onSuccess:  () => { onChange(); setRetiring(false) },
  })

  const canApprove = profile.status === 'draft'
  const canRetire  = profile.status !== 'retired'

  const parsedKeys = {
    formatRules:      Object.keys(profile.formatRules      ?? {}).length,
    wordCountCaps:    Object.keys(profile.wordCountCaps    ?? {}).length,
    sectionOverrides: Object.keys(profile.sectionOverrides ?? {}).length,
  }

  return (
    <div className="flex flex-col gap-4 p-5">
      <div className="grid grid-cols-2 gap-2 text-[12px]">
        <Field label="Module"       value={MODULE_LABELS[profile.moduleKey]} />
        <Field label="Kind"         value={KIND_LABELS[profile.publisherKind]} />
        <Field label="Key"          value={profile.publisherKey} mono />
        <Field label="Version"      value={`v${profile.version}`} />
        <Field label="Status"       value={profile.status} />
        <Field label="Updated"      value={formatDay(profile.updatedAt)} />
        {profile.citationStyle && <Field label="Citation style" value={profile.citationStyle} />}
        {profile.sourceUrl && <Field label="Source URL" value={profile.sourceUrl} />}
        {profile.importedFromPackage && <Field label="From package" value={profile.importedFromPackage} />}
        {profile.sourceContentHash && <Field label="Content hash" value={profile.sourceContentHash.slice(0, 16) + '…'} mono />}
      </div>

      <div className="grid grid-cols-3 gap-2 rounded-md border border-slate-200 bg-slate-50 p-3 text-[12px]">
        <Stat label="Format rules"      count={parsedKeys.formatRules} />
        <Stat label="Word caps"         count={parsedKeys.wordCountCaps} />
        <Stat label="Section overrides" count={parsedKeys.sectionOverrides} />
      </div>

      {profile.status === 'draft' && parsedKeys.formatRules === 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-[12px] text-amber-800">
          Parser hasn't populated this profile yet — the distiller worker runs asynchronously after upload. Refresh in a minute.
        </div>
      )}

      {parsedKeys.formatRules > 0 && (
        <details className="rounded-md border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-slate-700">
            Format rules ({parsedKeys.formatRules})
          </summary>
          <pre className="max-h-[300px] overflow-auto px-3 py-2 text-[11px] text-slate-700">
            {JSON.stringify(profile.formatRules, null, 2)}
          </pre>
        </details>
      )}
      {parsedKeys.wordCountCaps > 0 && (
        <details className="rounded-md border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-slate-700">
            Word count caps ({parsedKeys.wordCountCaps})
          </summary>
          <pre className="max-h-[200px] overflow-auto px-3 py-2 text-[11px] text-slate-700">
            {JSON.stringify(profile.wordCountCaps, null, 2)}
          </pre>
        </details>
      )}
      {parsedKeys.sectionOverrides > 0 && (
        <details className="rounded-md border border-slate-200 bg-white">
          <summary className="cursor-pointer px-3 py-2 text-[12px] font-medium text-slate-700">
            Section overrides ({parsedKeys.sectionOverrides})
          </summary>
          <pre className="max-h-[200px] overflow-auto px-3 py-2 text-[11px] text-slate-700">
            {JSON.stringify(profile.sectionOverrides, null, 2)}
          </pre>
        </details>
      )}

      {err && <div className="rounded-md border border-red-200 bg-red-50 p-3 text-[12px] text-red-800">{err}</div>}

      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          onClick={async () => {
            setErr(null)
            try { await approve.mutateAsync() } catch (e) { setErr(errMessage(e, 'Approve failed')) }
          }}
          disabled={!canApprove || approve.isPending}
          className="rounded-md bg-emerald-600 px-4 py-2 text-[12px] font-medium text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {approve.isPending ? 'Approving…' : 'Approve'}
        </button>
        <button
          type="button"
          onClick={() => setRetiring(true)}
          disabled={!canRetire}
          className="rounded-md border border-slate-300 bg-white px-4 py-2 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Retire
        </button>
        <button type="button" onClick={onClose} className="ml-auto rounded-md px-3 py-2 text-[12px] text-slate-600 hover:bg-slate-100">
          Close
        </button>
      </div>

      {retiring && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30">
          <div className="w-full max-w-md rounded-lg bg-white p-5 shadow-xl">
            <h3 className="text-[15px] font-semibold text-slate-900 mb-2">Retire publisher profile</h3>
            <p className="text-[13px] text-slate-700 mb-3">
              Retire <strong>{profile.name} v{profile.version}</strong>? The drafter will stop using it once retired.
            </p>
            <label className="block text-[12px] text-slate-600 mb-1">Reason</label>
            <input
              type="text" value={retireReason}
              onChange={e => setRetireReason(e.currentTarget.value)}
              placeholder="Publisher updated their style guide"
              className="w-full h-9 rounded-md border border-slate-300 bg-white px-2 text-[13px] mb-4"
            />
            <div className="flex items-center gap-2 justify-end">
              <button type="button" onClick={() => setRetiring(false)} className="rounded-md px-3 py-2 text-[12px] text-slate-600 hover:bg-slate-100">
                Cancel
              </button>
              <button
                type="button"
                onClick={async () => {
                  setErr(null)
                  try { await retire.mutateAsync(retireReason.trim() || 'manual retire') } catch (e) { setErr(errMessage(e, 'Retire failed')) }
                }}
                disabled={retire.isPending}
                className="rounded-md bg-red-600 px-4 py-2 text-[12px] font-medium text-white hover:bg-red-700 disabled:opacity-50"
              >
                {retire.isPending ? 'Retiring…' : 'Retire'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function Field({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-widest text-slate-500">{label}</div>
      <div className={`text-slate-800 ${mono ? 'font-mono text-[11px]' : ''}`}>{value}</div>
    </div>
  )
}

function Stat({ label, count }: { label: string; count: number }) {
  return (
    <div>
      <div className="text-[11px] uppercase tracking-widest text-slate-500">{label}</div>
      <div className="text-[18px] font-semibold text-slate-900">{count}</div>
    </div>
  )
}
