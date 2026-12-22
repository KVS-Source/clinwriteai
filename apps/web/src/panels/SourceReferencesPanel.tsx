import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { documentsApi, type SourceDocument, type SourceReference } from '../api/documents'
import { ApiError } from '../api/client'
import { useCanEditDocument } from '../hooks/useCanEditDocument'
import type { DocumentStatus } from '@platform/types'
import { useEditorStore } from '../store'
import { normalizeSpan, spansOverlap } from '../screens/clinical-writing/referenceHighlights'
import { dateLocale } from '../utils/formatDate'
import { ProtectedPdfViewer } from '../components/library/ProtectedPdfViewer'
import { panelReferences } from '../screens/clinical-writing/panelReferences'
import type { CitationTarget, ReferenceEntry } from '../screens/clinical-writing/referenceEntries'
import { isCitationText } from '../screens/clinical-writing/citationNumber'
import { markReferenceTarget, TARGET_ID } from '../screens/clinical-writing/sourceTarget'

// Source references panel (FR-A-022). Two views in the right-hand panel:
//   list   — reference links for the active section + "add a reference" from selected text
//            (or, opened from the toolbar's "Insert citation", the citation form: pick a source and
//            its number in the References section, "[4]", goes in at the cursor, saved as a reference
//            on exactly that text. The page and section stay in the reference, not in the text. A file
//            not in the References section yet is added to it by the API)
//   viewer — the linked source document, opened where the reference points: a PDF at the cited page, a Word file
//            at the section / table the reference names (or its quoted text), highlighted (sourceTarget.ts)
// "Already linked" is per text range, not per section: when the selected text overlaps a
// linked range the panel points at that reference (View source / Remove) instead of the add
// form; any other selection can be linked, so a section can hold many references. Removing
// keeps the original record (the API appends a removal and audits it).

/** A citation just put in the section's text. */
export interface PlacedCitation {
  /** where it landed in the section's text */
  span: { start: number; end: number } | null
  /** its reference is recorded: save the section */
  saved: (referenceId: string) => Promise<void>
  /** take it out again */
  revert: () => void
}

interface Props {
  documentId: string
  projectId: string
  sectionId: string | null
  sectionLabel?: string
  /** document status — references can't change while it's in review, awaiting signature or signed */
  documentStatus?: DocumentStatus
  /** a closed project is read-only whatever the document's status */
  projectClosed?: boolean
  /** the section is open for editing by this user, so a citation can go in */
  canInsertCitation?: boolean
  /** why a citation can't go in at the moment: the author hasn't clicked in the text yet, or this is the References section itself */
  citationBlocked?: 'no_cursor' | 'references_section' | null
  /** the source's number in the References section (or the next free one); null when the document has no numbered list */
  citationNumberOf?: (source: SourceDocument) => { n: number; listed: boolean } | null
  /** the document's own sources: the only files Insert citation offers (undefined while they load) */
  citableIds?: ReadonlySet<string>
  /** puts the citation text in at the cursor */
  onInsertCitation?: (text: string) => PlacedCitation | null
  /** takes a reference's citation out of the text; false when it can't be told which one it is */
  onRemoveCitation?: (ref: SourceReference) => boolean
  /** The document's References entries and where each opens (referenceEntries.ts): the panel's Reference list is the same */
  references?: readonly ReferenceEntry[]
  referenceTargets?: ReadonlyMap<string, CitationTarget>
}

// The citation couldn't be put in the section (cursor not in text, editing ended).
class CitationPlacementError extends Error {}

const LOCKED_NOTE_KEYS: Partial<Record<DocumentStatus, string>> = {
  'in-review':         'page.source_references_panel.locked_note_in_review',
  'in-qc':             'page.source_references_panel.locked_note_in_qc',
  'qc-released':       'page.source_references_panel.locked_note_qc_released',
  'pending-signature': 'page.source_references_panel.locked_note_pending_signature',
  'signed':            'page.source_references_panel.locked_note_signed',
}

const excerpt = (s: string, n = 90) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s)

function reason(err: unknown, t: TFunction): string {
  if (err instanceof CitationPlacementError) return t('page.source_references_panel.citation_insert_failed')
  if (err instanceof ApiError) {
    const body = err.body as { message?: string; error?: string } | null
    if (body?.message) return body.message
    if (err.status === 404) return t('page.source_references_panel.file_not_found')
  }
  return t('page.source_references_panel.something_went_wrong')
}

// ---------------------------------------------------------------- viewer

export function SourceViewer({ projectId, documentId, source, page, locator, quote, onBack, backLabel, backIcon = false, allowDownload = true }: {
  projectId: string
  /** opened from this document — the view/download is logged on its audit trail */
  documentId?: string
  source: Pick<SourceDocument, 'id' | 'fileName' | 'contentType' | 'previewable'> | null
  page: number | null
  /** the reference's "Section / table" — a Word file opens there */
  locator?: string | null
  quote?: string
  onBack: () => void
  backLabel?: string
  /** true: a left arrow before the Back label (the editor's Sources panel) */
  backIcon?: boolean
  /** false: view only, no Download button, and PDFs without the browser's toolbar (the editor's Sources and Source References panels, the Source Documents side panel) */
  allowDownload?: boolean
}) {
  const { t } = useTranslation()
  const resolvedBackLabel = backLabel ?? t('page.source_references_panel.back_to_references')
  const uploadId = source?.id ?? ''
  const previewable = source?.previewable ?? false
  const [pageJump, setPageJump] = useState<number | null>(page)
  useEffect(() => setPageJump(page), [page, uploadId])

  const file = useQuery({
    queryKey: ['source-preview', projectId, uploadId, documentId ?? null],
    queryFn: () => documentsApi.previewSource(projectId, uploadId, documentId),
    enabled: !!uploadId && previewable,
    staleTime: 5 * 60_000,
    retry: false,
  })

  // Object URL tied to the fetched blob; revoked when it changes or the viewer closes. A Word file (served as HTML)
  // opened from a reference gets the cited block marked, and opens at it (#TARGET_ID).
  const [url, setUrl] = useState<string | null>(null)
  const [target, setTarget] = useState<'found' | 'missing' | null>(null)
  useEffect(() => {
    setTarget(null)
    if (!file.data) { setUrl(null); return }
    const blob = file.data.blob
    let u: string | null = null
    let cancelled = false
    const show = (b: Blob, hash = '') => { u = URL.createObjectURL(b); setUrl(u + hash) }
    if (blob.type.startsWith('text/html') && (locator?.trim() || quote?.trim())) {
      void blob.text().then(html => {
        if (cancelled) return
        const marked = markReferenceTarget(html, { locator, quote })
        setTarget(marked.found ? 'found' : locator?.trim() ? 'missing' : null)
        if (marked.found) show(new Blob([marked.html], { type: blob.type }), `#${TARGET_ID}`)
        else show(blob)
      }, () => { if (!cancelled) show(blob) })
    } else show(blob)
    return () => { cancelled = true; if (u) URL.revokeObjectURL(u) }
  }, [file.data, locator, quote])

  const isPdf = (source?.contentType ?? '').toLowerCase().startsWith('application/pdf')
  // The API converts docx to HTML and serves text files as text/plain; the returned type tells us which.
  const servedType = file.data?.blob.type ?? ''
  const isFramed = servedType.startsWith('text/')
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const download = async () => {
    setDownloadError(null)
    try {
      const { blob, filename } = await documentsApi.downloadSource(projectId, uploadId, documentId)
      const a = window.document.createElement('a')
      const href = URL.createObjectURL(blob)
      a.href = href
      a.download = filename ?? source?.fileName ?? 'source-document'
      window.document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(href), 1000)
    } catch (e) { setDownloadError(reason(e, t)) }
  }

  const fallbackName = t('page.source_references_panel.source_document')

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-source-viewer>
      <div className="flex flex-none items-center gap-2 border-b border-slate-200 px-4 py-2">
        <button type="button" onClick={onBack} data-action="viewer-back"
          className="inline-flex flex-none items-center gap-1 rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
          {backIcon && (
            <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 7H2.5M6.5 3l-4 4 4 4" />
            </svg>
          )}
          {resolvedBackLabel}
        </button>
        <p className="min-w-0 flex-1 truncate text-xs font-semibold text-slate-800" title={source?.fileName}>{source?.fileName ?? fallbackName}</p>
        {allowDownload && (
          <button type="button" onClick={download} data-action="viewer-download"
            className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
            {t('button.download')}
          </button>
        )}
      </div>

      {quote && (
        <p className="flex-none border-b border-blue-100 bg-blue-50 px-4 py-2 text-xs text-blue-900" data-viewer-quote>
          <span className="font-semibold">{t('page.source_references_panel.cited_text_label')} </span>“{excerpt(quote, 160)}”
        </p>
      )}
      {target === 'missing' && (
        <p className="flex-none border-b border-amber-100 bg-amber-50 px-4 py-2 text-xs text-amber-900" data-viewer-target-missing>
          {t('page.source_references_panel.locator_not_found', { locator: locator?.trim() })}
        </p>
      )}
      {isPdf && previewable && (
        <div className="flex flex-none items-center gap-2 border-b border-slate-200 px-4 py-1.5 text-xs text-slate-600">
          <label htmlFor="viewer-page">{t('page.source_references_panel.go_to_page')}</label>
          <input id="viewer-page" type="number" min={1} value={pageJump ?? ''} data-viewer-page
            onChange={e => setPageJump(e.target.value ? Math.max(1, Number(e.target.value)) : null)}
            className="w-16 rounded border border-slate-300 px-1.5 py-0.5 text-xs" />
        </div>
      )}
      {downloadError && <p role="alert" className="flex-none bg-red-50 px-4 py-2 text-xs text-red-700">{downloadError}</p>}

      <div className="min-h-0 flex-1 overflow-auto bg-slate-100">
        {!source && <p className="p-4 text-sm text-slate-500" data-viewer-state="unknown">{t('page.source_references_panel.source_unavailable')}</p>}
        {source && !previewable && (
          <p className="p-4 text-sm text-slate-600" data-viewer-state="not-previewable">
            {t('page.source_references_panel.not_previewable')}
          </p>
        )}
        {source && previewable && file.isLoading && <p className="p-4 text-sm text-slate-500" data-viewer-state="loading">{t('status.loading')}</p>}
        {source && previewable && file.isError && (
          <p className="p-4 text-sm text-red-700" role="alert" data-viewer-state="error">{reason(file.error, t)}</p>
        )}
        {/* View-only: pages drawn by our own viewer, so no browser's PDF toolbar (print, save, draw, download) appears. */}
        {file.data && isPdf && !allowDownload && (
          <ProtectedPdfViewer file={file.data.blob} title={source?.fileName ?? fallbackName} page={pageJump} blockShortcuts={false} />
        )}
        {url && isPdf && allowDownload && (
          <iframe key={`${url}#${pageJump ?? ''}`} title={source?.fileName ?? fallbackName} src={pageJump ? `${url}#page=${pageJump}` : url}
            className="h-full w-full border-0 bg-white" data-viewer-frame />
        )}
        {url && isFramed && (
          // docx (converted to HTML) and text files: sandboxed with no permissions, so nothing in the file can run.
          <iframe key={url} title={source?.fileName ?? fallbackName} src={url} sandbox=""
            className="h-full w-full border-0 bg-white" data-viewer-frame data-viewer-converted />
        )}
        {url && !isPdf && !isFramed && (
          <img src={url} alt={source?.fileName ?? fallbackName} className="mx-auto max-w-full p-3" data-viewer-image />
        )}
      </div>
    </div>
  )
}

// Only a PDF has pages to open at: a Word or text file is shown as one long page, opened at its "Section / table".
const hasPages = (s: Pick<SourceDocument, 'contentType' | 'fileName'> | undefined) =>
  !s || (s.contentType ?? '').toLowerCase().startsWith('application/pdf') || /\.pdf$/i.test(s.fileName)
const validPage = (page: string) => page === '' || (/^\d+$/.test(page) && Number(page) >= 1 && Number(page) <= 100_000)

function PlaceFields({ id, fieldPrefix, pages, page, setPage, locator, setLocator }: {
  id: string; fieldPrefix: string; pages: boolean
  page: string; setPage: (v: string) => void; locator: string; setLocator: (v: string) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="mt-3 flex gap-2">
        <div className="w-20">
          <label className="block text-xs font-semibold text-slate-700" htmlFor={`${id}-page`}>{t('page.source_references_panel.page_label')}</label>
          <input id={`${id}-page`} type="number" min={1} step={1} value={pages ? page : ''} disabled={!pages} onChange={e => setPage(e.target.value)} data-field={`${fieldPrefix}page`}
            className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-xs disabled:cursor-not-allowed disabled:bg-slate-100" />
        </div>
        <div className="min-w-0 flex-1">
          <label className="block text-xs font-semibold text-slate-700" htmlFor={`${id}-locator`}>{t('page.source_references_panel.locator_label')} <span className="font-normal text-slate-400">{t('page.source_references_panel.optional_suffix')}</span></label>
          <input id={`${id}-locator`} maxLength={200} value={locator} onChange={e => setLocator(e.target.value)} placeholder={t('page.source_references_panel.locator_placeholder')} data-field={`${fieldPrefix}locator`}
            className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1.5 text-xs" />
        </div>
      </div>
      {!pages && <p className="mt-1 text-[11px] text-slate-500" data-no-pages>{t('page.source_references_panel.no_pages_hint')}</p>}
      {pages && !validPage(page) && <p role="alert" className="mt-1 text-[11px] text-red-700" data-page-invalid>{t('page.source_references_panel.page_invalid')}</p>}
    </>
  )
}

// ------------------------------------------------------------------ list

export function SourceReferencesPanel({ documentId, projectId, sectionId, sectionLabel, documentStatus, projectClosed, canInsertCitation, citationBlocked, citationNumberOf, citableIds, onInsertCitation, onRemoveCitation, references, referenceTargets }: Props) {
  const canEditDocument = useCanEditDocument(documentId)
  const { t } = useTranslation()
  const qc = useQueryClient()
  const selected = useEditorStore(s => s.traceabilityTarget)
  const setSelected = useEditorStore(s => s.setTraceabilityTarget)
  const selectedSpan = useEditorStore(s => s.traceabilityRange)
  const linkedSpans = useEditorStore(s => s.linkedSpans)
  const viewer = useEditorStore(s => s.sourceViewer)
  const setViewer = useEditorStore(s => s.setSourceViewer)

  const refsQ = useQuery({
    queryKey: ['references', documentId],
    queryFn: () => documentsApi.listReferences(documentId),
    enabled: !!documentId,
  })
  const sourcesQ = useQuery({
    queryKey: ['source-picker', projectId],
    queryFn: () => documentsApi.listSources(projectId, { pageSize: 100, sort: 'title', dir: 'asc' }),
    enabled: !!projectId,
    staleTime: 30_000,
  })
  // The Reference list and the source pickers follow the document's References section (panelReferences.ts).
  const { listed, pickable, others } = useMemo(() => panelReferences(sourcesQ.data?.items ?? [], references, referenceTargets), [sourcesQ.data, references, referenceTargets])
  const hasSources = pickable.length + others.length > 0
  const sourceOptions = pickable.length === 0
    ? others.map(s => <option key={s.id} value={s.id}>{s.fileName}</option>)
    : <>
        <optgroup label={t('page.source_references_panel.project_source_documents')}>
          {pickable.map(({ source: s, n, name }) => <option key={`${n}-${s.id}`} value={s.id} title={s.fileName}>{`${n}. ${name}`}</option>)}
        </optgroup>
        {others.length > 0 && (
          <optgroup label={t('page.source_references_panel.other_project_files')}>
            {others.map(s => <option key={s.id} value={s.id}>{s.fileName}</option>)}
          </optgroup>
        )}
      </>
  // Insert citation: the document's own sources only, so the References section never gains another file (an older
  // version, say). Those already listed come first, by number; the rest by name.
  const citable = (s: SourceDocument) => !!citableIds?.has(s.id)
  const citePickable = pickable.filter(r => citable(r.source))
  const citeOthers = others.filter(citable)
  const citationOptions = <>
    {citePickable.length > 0 && (
      <optgroup label={t('page.source_references_panel.project_source_documents')}>
        {citePickable.map(({ source: s, n, name }) => <option key={`${n}-${s.id}`} value={s.id} title={s.fileName}>{`${n}. ${name}`}</option>)}
      </optgroup>
    )}
    {citeOthers.length > 0 && (
      <optgroup label={t('page.source_references_panel.not_in_references_yet')}>
        {citeOthers.map(s => <option key={s.id} value={s.id} title={s.fileName}>{s.title?.trim() || s.fileName}</option>)}
      </optgroup>
    )}
  </>
  const hasCitable = citePickable.length + citeOthers.length > 0
  const sourceById = useMemo(() => new Map((sourcesQ.data?.items ?? []).map(s => [s.id, s])), [sourcesQ.data])

  const inSection = (refsQ.data?.items ?? []).filter(r => r.sectionId === sectionId)
  const otherCount = (refsQ.data?.items.length ?? 0) - inSection.length

  const [uploadId, setUploadId] = useState('')
  const [page, setPage] = useState('')
  const [locator, setLocator] = useState('')
  const pickedSource = sourceById.get(uploadId)
  const pages = hasPages(pickedSource)
  const place = {
    ...(pages && page ? { page: Number(page) } : {}),
    ...(locator.trim() ? { locator: locator.trim() } : {}),
  }

  const create = useMutation({
    mutationFn: () => documentsApi.createReference(documentId, {
      sectionId: sectionId!,
      spanText: normalizeSpan(selected ?? ''),
      uploadId,
      ...(selectedSpan ? { startOffset: selectedSpan.start, endOffset: selectedSpan.end } : {}),
      ...place,
    }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['references', documentId] })
      setSelected(null); setPage(''); setLocator('')
    },
  })

  const canAdd = !!sectionId && !!selected && !!uploadId && (!pages || validPage(page))

  // Insert citation: the text goes in first (so its position is known), then the reference is
  // saved on it; if saving fails the text comes out again. It is the document's own style, "[4]"; a document
  // without a numbered References list gets the source's name.
  const citationMode = useEditorStore(s => s.citationMode)
  const setCitationMode = useEditorStore(s => s.setCitationMode)
  const citationSource = pickedSource
  const cite = citationSource ? citationNumberOf?.(citationSource) ?? null : null
  const citationName = citationSource ? citationSource.title?.trim() || citationSource.fileName : ''
  const citationText = !citationSource ? '' : cite ? `[${cite.n}]` : `(${citationName})`
  const reloadDocument = () => {
    for (const key of ['document', 'versions', 'document-sources']) void qc.invalidateQueries({ queryKey: [key, documentId] })
  }
  const insert = useMutation({
    mutationFn: async () => {
      const placed = onInsertCitation?.(citationText)
      if (!placed) throw new CitationPlacementError()
      try {
        const reference = await documentsApi.createReference(documentId, {
          sectionId: sectionId!,
          spanText: normalizeSpan(citationText),
          uploadId,
          ...(placed.span ? { startOffset: placed.span.start, endOffset: placed.span.end } : {}),
          ...(cite ? { citeNumber: cite.n } : {}),
          ...place,
        })
        return { placed, reference }
      } catch (e) {
        placed.revert()
        throw e
      }
    },
    onSuccess: ({ placed, reference }) => {
      void qc.invalidateQueries({ queryKey: ['references', documentId] })
      setPage(''); setLocator(''); setCitationMode(false)
      // The API may have added the source to the References section, and the section's citations are counted per source.
      void placed.saved(reference.id).finally(reloadDocument)
    },
    // The References section may have changed since it was loaded: show it as it is now, so a retry uses the right number.
    onError: err => { if (err instanceof ApiError && err.status === 409) reloadDocument() },
  })
  const canInsert = !!citationSource && citable(citationSource) && !!sectionId && !!canInsertCitation && !citationBlocked && !!onInsertCitation && !!citationSource && (!pages || validPage(page))

  // Remove: inline confirm with an optional reason (kept on the audit trail).
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [removeReason, setRemoveReason] = useState('')
  const [removeText, setRemoveText] = useState(true)         // take the citation out of the text too
  const [textLeft, setTextLeft] = useState<string | null>(null)   // a removed reference's citation that is still in the text
  useEffect(() => { setConfirmingId(null); setRemoveReason(''); setTextLeft(null) }, [sectionId])
  const isCitation = (r: SourceReference) => isCitationText(r.spanText, { fileName: r.fileName, title: sourceById.get(r.uploadId)?.title })
  const remove = useMutation({
    mutationFn: (r: SourceReference) => documentsApi.removeReference(documentId, r.id, removeReason.trim() || undefined),
    onSuccess: (_removed, r) => {
      if (removeText && canInsertCitation && isCitation(r) && !onRemoveCitation?.(r)) setTextLeft(r.spanText)
      void qc.invalidateQueries({ queryKey: ['references', documentId] })
      void qc.invalidateQueries({ queryKey: ['document-sources', documentId] })
      setConfirmingId(null); setRemoveReason(''); setUploadId(''); setPage(''); setLocator('')
    },
  })
  // references whose marked text the current selection overlaps
  const selectionRefIds = new Set(selected && selectedSpan
    ? inSection.filter(r => linkedSpans[r.id] && spansOverlap(selectedSpan, linkedSpans[r.id]!)).map(r => r.id)
    : [])
  const linked = selectionRefIds.size > 0
  const lockedNoteKey = projectClosed
    ? 'page.source_references_panel.locked_note_project_closed'
    : (documentStatus ? LOCKED_NOTE_KEYS[documentStatus] : undefined)
      ?? (canEditDocument === false ? 'page.source_references_panel.locked_note_view_only' : undefined)
  const lockedNote = lockedNoteKey ? t(lockedNoteKey) : undefined

  if (viewer) {
    const src = sourceById.get(viewer.uploadId) ?? null
    return (
      <SourceViewer projectId={projectId} documentId={documentId} source={src} page={viewer.page ?? null} locator={viewer.locator} quote={viewer.spanText} onBack={() => setViewer(null)} allowDownload={false} />
    )
  }

  const openReference = (target: CitationTarget) => {
    if (target.uploadId) setViewer({ uploadId: target.uploadId, page: target.page, spanText: target.quote })
    else if (target.url) window.open(target.url, '_blank', 'noopener,noreferrer')
  }
  const open = (r: SourceReference) => setViewer({ uploadId: r.uploadId, page: r.page, locator: r.locator, spanText: r.spanText })

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-panel="source-references">
      {lockedNote ? (
        <section className="border-b border-slate-200 p-4" data-reference-locked>
          <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">{sectionLabel ? t('page.source_references_panel.references_locked_with_section', { section: sectionLabel }) : t('page.source_references_panel.references_locked')}</h4>
          <p className="mt-1 text-xs text-slate-500">{lockedNote}</p>
        </section>
      ) : citationMode ? (
        <section className="border-b border-slate-200 p-4" data-citation-form>
          <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">{sectionLabel ? t('page.source_references_panel.insert_citation_title_with_section', { section: sectionLabel }) : t('page.source_references_panel.insert_citation_title')}</h4>
          <p className="mt-1 text-xs text-slate-500">{canInsertCitation ? t('page.source_references_panel.insert_citation_hint') : t('page.source_references_panel.citation_needs_editing')}</p>
          {canInsertCitation && citationBlocked && (
            <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900" data-citation-blocked={citationBlocked}>{t(`page.source_references_panel.citation_blocked_${citationBlocked}`)}</p>
          )}

          <label className="mt-3 block text-xs font-semibold text-slate-700" htmlFor="cite-source">{t('page.source_references_panel.source_document_label')}</label>
          <select id="cite-source" value={uploadId} onChange={e => setUploadId(e.target.value)} data-field="citation-source"
            className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs">
            <option value="">{sourcesQ.isLoading || !citableIds ? t('status.loading') : hasCitable ? t('page.source_references_panel.select_source_option') : t('page.source_references_panel.no_document_sources')}</option>
            {citationOptions}
          </select>

          <PlaceFields id="cite" fieldPrefix="citation-" pages={pages} page={page} setPage={setPage} locator={locator} setLocator={setLocator} />

          {citationText && (
            <div className="mt-3 break-words rounded-md border border-slate-200 bg-white p-2 text-xs text-slate-800" data-citation-preview>
              <p><span className="font-semibold text-slate-500">{t('page.source_references_panel.citation_preview_label')}: </span>{citationText}</p>
              {cite && <p className="mt-1 text-[11px] text-slate-500">{t(cite.listed ? 'page.source_references_panel.citation_listed' : 'page.source_references_panel.citation_will_be_listed', { n: cite.n, name: citationName })}</p>}
              {(place.page || place.locator) && <p className="mt-1 text-[11px] text-slate-500" data-citation-place>{t('page.source_references_panel.citation_place_note')}</p>}
            </div>
          )}

          <div className="mt-3 flex gap-2">
            <button type="button" disabled={!canInsert || insert.isPending} onClick={() => insert.mutate()} data-action="confirm-insert-citation"
              className="flex-1 rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
              {insert.isPending ? t('page.source_references_panel.inserting_citation') : t('page.source_references_panel.insert_citation_button')}
            </button>
            <button type="button" disabled={insert.isPending} onClick={() => { setCitationMode(false); insert.reset() }} data-action="cancel-insert-citation"
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
              {t('button.cancel')}
            </button>
          </div>
          {insert.isError && <p role="alert" className="mt-2 text-xs text-red-700" data-citation-error>{reason(insert.error, t)}</p>}
          <p className="mt-2 text-[11px] text-slate-400">{t('page.source_references_panel.audit_trail_hint')}</p>
        </section>
      ) : linked ? (
        <section className="border-b border-slate-200 p-4" data-reference-linked>
          <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">{sectionLabel ? t('page.source_references_panel.source_linked_with_section', { section: sectionLabel }) : t('page.source_references_panel.source_linked')}</h4>
          <p className="mt-1 text-xs text-slate-500">{t('page.source_references_panel.text_already_linked')}</p>
          <button type="button" onClick={() => setSelected(null)} data-action="clear-selection" className="mt-1 text-[11px] font-semibold text-blue-700 hover:underline">{t('page.source_references_panel.clear_selection')}</button>
        </section>
      ) : (
      <section className="border-b border-slate-200 p-4" data-reference-form>
        <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">{sectionLabel ? t('page.source_references_panel.add_reference_with_section', { section: sectionLabel }) : t('page.source_references_panel.add_reference')}</h4>
        <p className="mt-1 text-xs text-slate-500">{t('page.source_references_panel.add_reference_hint')}</p>

        <div className="mt-3 rounded-md border border-slate-200 bg-white p-2 text-xs" data-selected-text>
          {selected
            ? <><p className="break-words text-slate-800">“{excerpt(selected, 220)}”</p>
                <button type="button" onClick={() => setSelected(null)} data-action="clear-selection" className="mt-1 text-[11px] font-semibold text-blue-700 hover:underline">{t('button.clear')}</button></>
            : <p className="italic text-slate-400" data-selected-empty>{t('page.source_references_panel.no_text_selected')}</p>}
        </div>

        <label className="mt-3 block text-xs font-semibold text-slate-700" htmlFor="ref-source">{t('page.source_references_panel.source_document_label')}</label>
        <select id="ref-source" value={uploadId} onChange={e => setUploadId(e.target.value)} data-field="source"
          className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-xs">
          <option value="">{sourcesQ.isLoading ? t('status.loading') : hasSources ? t('page.source_references_panel.select_source_option') : t('page.source_references_panel.no_sources_in_project')}</option>
          {sourceOptions}
        </select>

        <PlaceFields id="ref" fieldPrefix="" pages={pages} page={page} setPage={setPage} locator={locator} setLocator={setLocator} />

        <button type="button" disabled={!canAdd || create.isPending} onClick={() => create.mutate()} data-action="add-reference"
          className="mt-3 w-full rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
          {create.isPending ? t('page.source_references_panel.adding') : t('page.source_references_panel.add_reference_button')}
        </button>
        {create.isError && <p role="alert" className="mt-2 text-xs text-red-700" data-reference-error>{reason(create.error, t)}</p>}
        <p className="mt-2 text-[11px] text-slate-400">{t('page.source_references_panel.audit_trail_hint')}</p>
      </section>
      )}

      {textLeft && (
        <p role="status" className="border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900" data-citation-text-left>
          {t('page.source_references_panel.citation_text_left', { citation: excerpt(textLeft, 40) })}
        </p>
      )}

      {/* The section's reference links (View source / Remove) — shown only when it has some (or while they load / fail
          to load): an empty "References in this section 0" block was noise above the Reference list. */}
      {(refsQ.isLoading || refsQ.isError || inSection.length > 0) && (
      <section className="p-4" data-references-in-section>
        <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">
          {t('page.source_references_panel.references_in_section')} <span data-reference-count>{inSection.length}</span>
        </h4>
        {refsQ.isLoading && <p className="mt-2 text-xs text-slate-500">{t('status.loading')}</p>}
        {refsQ.isError && <p role="alert" className="mt-2 text-xs text-red-700">{t('page.source_references_panel.load_references_failed')}</p>}
        <ul className="mt-2 space-y-2">
          {inSection.map(r => (
            <li key={r.id} data-reference={r.id} data-selected={selectionRefIds.has(r.id) || undefined}
              className={`rounded-md border bg-white p-3 ${selectionRefIds.has(r.id) ? 'border-blue-400 ring-2 ring-blue-100' : 'border-slate-200'}`}>
              <p className="break-words text-xs italic text-slate-700">“{excerpt(r.spanText)}”</p>
              <p className="mt-1.5 break-words text-xs font-semibold text-slate-900">{r.fileName ?? t('page.source_references_panel.source_no_longer_available')}</p>
              <p className="break-words text-[11px] text-slate-500">
                {[r.page ? t('page.source_references_panel.page_short', { page: r.page }) : null, r.locator].filter(Boolean).join(' · ') || t('page.source_references_panel.no_page_or_section')}
                {' · '}{r.createdBy.name ?? t('page.source_references_panel.unknown_user')} · {new Date(r.createdAt).toLocaleDateString(dateLocale(), { day: '2-digit', month: 'short', year: 'numeric' })}
              </p>
              {confirmingId === r.id ? (
                <div className="mt-2 rounded-md border border-red-200 bg-red-50 p-2" data-remove-confirm>
                  <p className="text-xs font-semibold text-red-800">{t('page.source_references_panel.remove_confirm_title')}</p>
                  <input value={removeReason} onChange={e => setRemoveReason(e.target.value)} maxLength={500} placeholder={t('page.source_references_panel.reason_optional_placeholder')} data-field="remove-reason"
                    className="mt-1.5 w-full rounded border border-red-200 bg-white px-2 py-1 text-xs" />
                  {isCitation(r) && (canInsertCitation ? (
                    <label className="mt-1.5 flex items-start gap-1.5 text-xs text-slate-800">
                      <input type="checkbox" checked={removeText} onChange={e => setRemoveText(e.target.checked)} data-field="remove-citation-text" className="mt-0.5" />
                      <span className="min-w-0 break-words">{t('page.source_references_panel.remove_citation_text', { citation: excerpt(r.spanText, 40) })}</span>
                    </label>
                  ) : <p className="mt-1.5 text-xs text-slate-700" data-citation-text-stays>{t('page.source_references_panel.citation_text_stays')}</p>)}
                  <div className="mt-2 flex gap-2">
                    <button type="button" disabled={remove.isPending} onClick={() => remove.mutate(r)} data-action="confirm-remove-reference"
                      className="rounded-md bg-red-600 px-2 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-60">
                      {remove.isPending ? t('page.source_references_panel.removing') : t('button.remove')}
                    </button>
                    <button type="button" disabled={remove.isPending} onClick={() => { setConfirmingId(null); setRemoveReason(''); remove.reset() }} data-action="cancel-remove-reference"
                      className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                      {t('button.cancel')}
                    </button>
                  </div>
                  {remove.isError && <p role="alert" className="mt-1.5 text-xs text-red-700" data-remove-error>{reason(remove.error, t)}</p>}
                </div>
              ) : (
                <div className="mt-2 flex gap-2">
                  <button type="button" onClick={() => open(r)} data-action="open-source"
                    className="rounded-md border border-blue-200 bg-blue-50 px-2 py-1 text-xs font-semibold text-blue-700 hover:bg-blue-100">
                    {t('page.source_references_panel.view_source')}
                  </button>
                  {!lockedNote && (
                    <button type="button" onClick={() => { setConfirmingId(r.id); setRemoveReason(''); setRemoveText(true); setTextLeft(null); remove.reset() }} data-action="remove-reference"
                      className="rounded-md border border-red-200 bg-white px-2 py-1 text-xs font-semibold text-red-700 hover:bg-red-50">
                      {t('button.remove')}
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
        {otherCount > 0 && <p className="mt-3 text-[11px] text-slate-400">{t('page.source_references_panel.more_in_other_sections', { count: otherCount })}</p>}
      </section>
      )}

      {listed.length > 0 && (
        <section className="border-t border-slate-200 p-4">
          <h4 className="text-xs font-bold uppercase tracking-wide text-slate-500">{t('page.source_references_panel.project_source_documents')}</h4>
          <ul className="mt-2 space-y-1">
            {listed.map(({ source: s, n, name, target }) => (
              <li key={n ?? s?.id} className="flex items-center gap-2 text-xs" data-source-item={s?.id} data-reference-number={n ?? undefined}>
                <span className="w-5 flex-none text-right tabular-nums text-slate-500" aria-hidden={n === null}>{n !== null ? `${n}.` : ''}</span>
                {/* The name opens it too, like an entry of the References list (blue, underlined) */}
                {target ? (
                  <button type="button" onClick={() => openReference(target)} title={s?.fileName ?? name} data-action="open-project-source-name"
                    className="min-w-0 flex-1 truncate text-left text-blue-700 underline decoration-blue-600 underline-offset-[3px] hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
                    {name}
                  </button>
                ) : <span className="min-w-0 flex-1 truncate text-slate-700" title={name}>{name}</span>}
                {target && (
                  <button type="button" onClick={() => openReference(target)} data-action="open-project-source"
                    className="flex-none rounded border border-slate-300 bg-white px-2 py-0.5 font-semibold text-slate-700 hover:bg-slate-50">
                    {t('button.open')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
