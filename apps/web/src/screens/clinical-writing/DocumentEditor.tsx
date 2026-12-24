import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { DocumentStatus, PanelMode } from '@platform/types'
import { documentsApi, projectsApi } from '../../api'
import { useCanEditDocument } from '../../hooks/useCanEditDocument'
import { ApplyTemplateSections } from './ApplyTemplateSections'
import { useSourceAccess } from '../../hooks/useSourceAccess'
import { useCanViewVersions } from '../../hooks/useCanViewVersions'
import { useCanViewChecklist } from '../../hooks/useCanViewChecklist'
import { raciApi } from '../../api/raci'
import { useDocumentPresence } from '../../hooks/usePresence'
import { useCurrentUser } from '../../hooks/useCurrentUser'
import { useResizablePanel } from '../../hooks/useResizablePanel'
import { useSectionLock } from '../../hooks/useSectionLock'
import { useAutosave }     from '../../hooks/useAutosave'
import { useDocumentSocket } from '../../hooks/useDocumentSocket'
import { SectionAutosaveStatus } from './SectionAutosaveStatus'
import { useProjectPeople } from '../../hooks/useProjectPeople'
import { StatusPill } from '../../components/ui'
import { useDocumentStore, useProjectStore, useEditorStore } from '../../store'
import { replacePassage } from './AiAnswer'
import { SectionAIPrompt } from './SectionAIPrompt'
import { SourceReferencesPanel, type PlacedCitation } from '../../panels/SourceReferencesPanel'
import {
  applyReferenceHighlights, buildTextIndex, clearReferenceHighlights, normalizeSpan, rangeFromSpan, referenceAtPoint, spanOfRange, type LinkedRange,
  clearFocusHighlight, findTextRangesAnyCase, showFocusHighlight,
} from './referenceHighlights'
import { applyCitationHighlights, citationTargetOf } from './citationLinks'
import { useCitationTargets } from './useCitationTargets'
import { citationNumber, citationSpot, isCitationText } from './citationNumber'
import { applySectionLinkHighlights, documentItems } from './sectionLinkHighlights'
import { isReferenceList } from './referenceEntries'
import { SectionNavigator } from './SectionNavigator'
import { DocumentSourcesPanel } from './DocumentSourcesPanel'
import { useAiDraftStatus } from '../../hooks/useAiDraftStatus'
import { AiConfidenceChip } from '../../components/ai-drafter/AiConfidenceChip'
import { AiDraftingProgressToast } from '../../components/ai-drafter/AiDraftingProgressToast'
import { AiDebugPanel } from '../../components/ai-drafter/AiDebugPanel'
import { forgetAutoOpen, shouldAutoOpen } from '../../components/ai-drafter/aiDebugAutoOpen'
import { AiDebugLayoutProvider, useAiDebugLayout } from '../../components/ai-drafter/AiDebugLayoutContext'
import { PresenceStack, avatarColor } from './PresenceStack'
import { MyRaciRole, documentRaciKey } from './MyRaciRole'
import { EditorToolbar }    from './EditorToolbar'
import { EditorContent, useRichTextEditor } from './RichTextEditor'
import type { EditorEvents } from '@tiptap/react'
import { savedSectionOf, serverCopyAction, type OwnSave } from './serverCopy'
import { useCollabProvider } from './useCollabProvider'
import { VoiceNotePanel }         from '../../panels/VoiceNotePanel'
import { ChecklistHub }           from '../../panels/ChecklistHub'
import { RaciEditor }             from '../../components/raci/RaciEditor'
import { QcStepActions, isLeadAuthor } from './QcStepActions'
import { useTemplateFont } from './useTemplateFont'
import { AuditTrailPanel }        from '../../panels/AuditTrailPanel'
import { ReviewAssignmentPanel }  from '../../panels/ReviewAssignmentPanel'
import { MedDRAPanel }            from '../../panels/MedDRAPanel'
import { CommentsPanel }          from '../../panels/CommentsPanel'
import { cleanSectionRef, withSectionMark } from '../../panels/CommentComposer'
import { AIChatPanel }            from '../../panels/AIChatPanel'
import { SectionHistoryPanel }    from '../../panels/SectionHistoryPanel'
import { AIPromptHelpPanel }      from '../../panels/AIPromptHelpPanel'
import { TlfPanel }               from '../../panels/TlfPanel'
import { AiDraftingReportPanel }  from '../../panels/AiDraftingReportPanel'
import { ProtocolMetadataPanel }  from '../../panels/ProtocolMetadataPanel'
import { AiInstructionsPanel }    from '../../panels/AiInstructionsPanel'
import { HeadingRedraftPanel }    from '../../panels/HeadingRedraftPanel'

// Panel title translation keys (page.document_editor.panel_title_*). Resolved
// at render time via t() so language changes don't need a re-mount.
const PANEL_TITLE_KEYS: Record<NonNullable<PanelMode>, string> = {
  'ai':                'panel_title_ai',
  'ai-help':           'panel_title_ai_help',
  'history':           'panel_title_history',
  'traceability':      'panel_title_traceability',
  'voice':             'panel_title_voice',
  'checklist':         'panel_title_checklist',
  'audit':             'panel_title_audit',
  'comments':          'panel_title_comments',
  'sources':           'panel_title_sources',
  'review-assignment': 'panel_title_review_assignment',
  'crm-resolution':    'panel_title_crm_resolution',
  'ich-e3':            'panel_title_ich_e3',
  'meddra':            'panel_title_meddra',
  'tlf':               'panel_title_tlf',
  'raci':              'panel_title_raci',
  'ai-drafting-report': 'panel_title_ai_drafting_report',
  'protocol-metadata':  'panel_title_protocol_metadata',
  'heading-redraft':    'panel_title_heading_redraft',
  'ai-instructions':    'panel_title_ai_instructions',
}

// Keys to the authoring-lock copy (short label + explanatory note). Mirrors
// the API's AUTHORING_LOCKED_STATUSES
// (apps/api/src/modules/clinical-writing/document-status.ts). Not started,
// In authoring and CRM in progress stay editable; a closed project locks
// every document whatever its status. Translated at render time via t().
const AUTHORING_LOCK_KEYS: Partial<Record<DocumentStatus, { shortKey: string; noteKey: string }>> = {
  'in-review':         { shortKey: 'lock_short_in_review',          noteKey: 'lock_note_in_review' },
  'in-qc':             { shortKey: 'lock_short_in_qc',              noteKey: 'lock_note_in_qc' },
  'qc-released':       { shortKey: 'lock_short_qc_released',        noteKey: 'lock_note_qc_released' },
  'pending-signature': { shortKey: 'lock_short_pending_signature',  noteKey: 'lock_note_pending_signature' },
  'signed':            { shortKey: 'lock_short_signed',             noteKey: 'lock_note_signed' },
}
const PROJECT_CLOSED_LOCK_KEYS = { shortKey: 'lock_short_project_closed', noteKey: 'lock_note_project_closed' }
// Everyone but the document's authors (PMs, admins, reviewers, approvers…) views it read-only.
const VIEW_ONLY_LOCK_KEYS = { shortKey: 'lock_short_view_only', noteKey: 'lock_note_view_only' }
// An author who has submitted their part waits for the others (or the review) without editing.
const PART_SUBMITTED_LOCK_KEYS = { shortKey: 'lock_short_part_submitted', noteKey: 'lock_note_part_submitted' }

/** A citation inserted while its section is open: where it is now, and the reference saved for it. */
interface TrackedCitation {
  referenceId: string | null
  text: string
  /** the citation with the words before it, to recognise it if it has moved */
  context: string
  from: number
  undone: boolean
}

export function DocumentEditor() {
  return (
    <AiDebugLayoutProvider>
      <DocumentEditorInner />
    </AiDebugLayoutProvider>
  )
}

function DocumentEditorInner() {
  const { t } = useTranslation()
  const { projectId, documentId } = useParams()
  const navigate                  = useNavigate()
  const setActiveProject          = useProjectStore(s => s.setActiveProject)

  const activeSection        = useDocumentStore(s => s.activeSection)
  const activePanel          = useDocumentStore(s => s.activePanel)
  const setActiveDocument    = useDocumentStore(s => s.setActiveDocument)
  const setActiveSection     = useDocumentStore(s => s.setActiveSection)
  const setActivePanel       = useDocumentStore(s => s.setActivePanel)
  const toggleDiffMode       = useDocumentStore(s => s.toggleDiffMode)
  const setVersions          = useDocumentStore(s => s.setVersions)

  const { data: document, dataUpdatedAt, refetch: refetchDocument, isFetching: isRefetching } = useQuery({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId!),
    enabled:  !!documentId,
  })

  // AI drafter status — polls while the worker chain is in flight, settles
  // once state is complete / failed. Feeds the header chip, the section
  // badges, and the floating progress toast. See useAiDraftStatus.
  const aiDraft = useAiDraftStatus(documentId)
  // AI Debug panel open state lives in the shared layout context so the
  // editor shell can shift its main content left (the panel docks on
  // the right) and the drafting toast can hide itself (the panel
  // renders its own status footer when open).
  const { isOpen: aiDebugOpen, setOpen: setAiDebugOpen, collapsed: aiDebugCollapsed } = useAiDebugLayout()
  const aiState = aiDraft.data?.state ?? null

  // Auto-open the AI Debug panel the first time we see a 'blocked' state
  // for this document. The panel renders the Blockers card with a
  // Continue button, replacing the old modal-error flow for missing
  // policy / checklist / sources / AI config. We only trigger on the
  // first blocked observation (tracked by a ref-like flag in state) so
  // the writer can close the panel mid-fix without us re-opening it.
  // Remembered in the browser per document: kept only in component state, it reset on every visit, so a blocked
  // document opened AI Debug each time anyone opened it. Cleared once the document is no longer blocked, so a
  // later block opens it again. One saved list for all documents, capped (aiDebugAutoOpen.ts).
  useEffect(() => {
    if (!documentId || !aiState) return
    try {
      if (aiState === 'blocked') {
        if (shouldAutoOpen(window.localStorage, documentId)) setAiDebugOpen(true)
      } else {
        forgetAutoOpen(window.localStorage, documentId)
      }
    } catch {
      if (aiState === 'blocked') setAiDebugOpen(true)   // localStorage disabled: the old behaviour
    }
  }, [aiState, documentId, setAiDebugOpen])
  // Main headings whose introduction is missing or older than their sub-sections (API documents/heading-intro.ts).
  // Re-read after every save and whenever the AI draft changes state; nothing is flagged while it runs.
  const headingFlagsQuery = useQuery({
    queryKey: ['heading-flags', documentId],
    queryFn:  () => documentsApi.headingFlags(documentId!),
    enabled:  !!documentId,
  })
  const headingFlagMap = useMemo(
    () => new Map((headingFlagsQuery.data?.flags ?? []).map(f => [f.sectionId, f.reason] as const)),
    [headingFlagsQuery.data],
  )
  const [headingPanelSection, setHeadingPanelSection] = useState<string | null>(null)

  const aiSectionsByKey = useMemo(() => {
    const map = new Map<string, { confidence: number | null; flags: string[] }>()
    for (const s of aiDraft.data?.sections ?? []) {
      map.set(s.sectionId, { confidence: s.confidence, flags: s.flags })
    }
    return map
  }, [aiDraft.data])

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn:  () => projectsApi.get(projectId!),
    enabled:  !!projectId,
  })

  // Reviewers, approvers and Informed don't get version history; the header then just shows the document's version.
  const canViewVersions = useCanViewVersions(documentId)
  const canViewChecklist = useCanViewChecklist(documentId)
  const { data: versions = [] } = useQuery({
    queryKey: ['versions', documentId],
    queryFn:  () => documentsApi.getVersions(documentId!),
    enabled:  !!documentId && canViewVersions === true,
  })

  // The session's user (/auth/me) — the legacy auth store is only filled by the old
  // sign-in screen, so it can be empty or a different person than the one signed in.
  const { data: currentUser } = useCurrentUser()

  // AI Chat, the inline section AI prompt and voice notes are for this document's authors only.
  // Close the panel if it was left open (e.g. from another document or persona).
  const canEditDocument = useCanEditDocument(documentId)
  // AI instructions: the authors can change them, and so can a PM or admin (PMs start drafts for their
  // writers). Mirrors PATCH /documents/:id/ai-instructions, which has the final say.
  const canEditAiInstructions = canEditDocument === true
    || ['pm', 'admin', 'tenant-admin'].includes(currentUser?.role ?? '')
  // Links into the editor from the AI drafting blockers (Fix →): #purpose opens the AI instructions,
  // #sources the document's sources. The hash is then dropped, so the same link works again.
  const location = useLocation()
  useEffect(() => {
    const target = location.hash === '#purpose' ? 'ai-instructions' : location.hash === '#sources' ? 'sources' : null
    if (!target) return
    setActivePanel(target)
    navigate({ pathname: location.pathname, search: location.search }, { replace: true })
  }, [location.hash, location.pathname, location.search, navigate, setActivePanel])
  const aiChatAllowed = canEditDocument === true

  // With several authors the document stays In Authoring until every one has submitted, but each
  // author's own part is theirs: once mine is in, the button says so (and waits for the others).
  const { data: raciRows } = useQuery({
    queryKey: documentRaciKey(documentId!),
    queryFn:  () => raciApi.list(documentId!),
    enabled:  !!documentId,
    retry:    false,
  })
  const myAuthorRows = (raciRows ?? []).filter(r => r.letter === 'R' && r.userId === currentUser?.id && !r.removedAt && !r.rejectedAt)
  const iSubmittedMyPart = myAuthorRows.length > 0 && myAuthorRows.every(r => r.submittedAt !== null)
  const otherAuthorsPending = (raciRows ?? []).filter(r => r.letter === 'R' && r.userId !== currentUser?.id && !r.removedAt && !r.rejectedAt && r.submittedAt === null)
    .map(r => r.userName ?? r.userId)
  useEffect(() => {
    if (canEditDocument === false && (activePanel === 'ai' || activePanel === 'voice')) setActivePanel(null)
  }, [canEditDocument, activePanel, setActivePanel])

  // Resolve user id → PlatformUser so avatars can show initials + full
  // name tooltip without the presence payload having to carry them.
  const { usersById } = useProjectPeople(projectId)

  // ------- Section draft + save (Arc A3-mvp) -------
  // Local draft content for the active section. Hydrated from the
  // loaded document; dirty when the user types; cleared on save or
  // when the active section changes.
  const qc = useQueryClient()
  // Heading flags follow the AI draft: re-read whenever its state changes.
  useEffect(() => {
    if (documentId) void qc.invalidateQueries({ queryKey: ['heading-flags', documentId] })
  }, [aiState, documentId, qc])
  // The section text follows the AI draft too: each newly drafted section, each finished validation pass (its rework
  // rewrites sections) and each change of state re-reads the document, so the section list's completeness badges
  // and the open section show the drafter's text without a page refresh.
  const aiProgressKey = `${aiState ?? ''}|${aiDraft.data?.draftedSections ?? ''}|${aiDraft.data?.lastPassAt ?? ''}`
  const lastAiProgressKey = useRef<string | null>(null)
  useEffect(() => {
    if (!documentId || !aiDraft.data) return
    const first = lastAiProgressKey.current === null
    if (lastAiProgressKey.current === aiProgressKey) return
    lastAiProgressKey.current = aiProgressKey
    if (!first) void qc.invalidateQueries({ queryKey: ['document', documentId] })
  }, [aiProgressKey, aiDraft.data, documentId, qc])
  const activeSectionData = useMemo(
    () => (document && activeSection ? document.sections.find(s => s.id === activeSection) ?? null : null),
    [document, activeSection],
  )
  const [draftContent, setDraftContent] = useState<string>('')
  // Set when an AI edit from the prompt box was accepted into the draft — the save is then
  // recorded as AI-drafted with this model (Part 11 provenance, FR-A-021). Consumed by the
  // next autosave fire and cleared.
  const [aiEditModel, setAiEditModel] = useState<string | null>(null)

  // Switching sections starts the new section fresh. useAutosave's unmount
  // flush fires any pending debounce on the OUTGOING section before this
  // runs for the new one, so switching sections mid-edit no longer discards.
  // The saved copy the draft is built on (the section's lastEditedAt when it was loaded). Sent
  // with each save so the server can refuse it if someone else saved the section since.
  const baseEditedAtRef = useRef<string | null>(null)
  // Set when a save was refused because the section changed under us — shows the notice.
  const [sectionChangedBy, setSectionChangedBy] = useState<{ name: string | null } | null>(null)
  // What a reload from the server may do to the open section (serverCopy.ts): the copy last put on screen, the
  // text the draft had when it last matched the server (no unsaved edits while the draft equals it), this writer's
  // last save, and whether the next copy must be shown regardless (our save was refused as a conflict).
  const appliedHtmlRef = useRef<string | null>(null)
  const cleanHtmlRef   = useRef<string>('')
  const lastSaveRef    = useRef<OwnSave | null>(null)
  const forceApplyRef  = useRef(false)
  useEffect(() => {
    const html = activeSectionData?.contentHtml ?? ''
    setDraftContent(html)
    appliedHtmlRef.current = html
    cleanHtmlRef.current = html
    lastSaveRef.current = null
    forceApplyRef.current = false
    baseEditedAtRef.current = activeSectionData?.lastEditedAt ?? null
    setSectionChangedBy(null)
    setAiEditModel(null)
    aiCallRecordRef.current = null
  }, [activeSectionData?.id])

  // TBD panel / Search hand-off — clicking an occurrence puts { sectionId, placeholder } into
  // pendingTbdFocus. While it is set and that section is open, every occurrence of the text is
  // marked. The text is re-scanned whenever the editor redraws: the section's content arrives
  // after the click, and editing switches on when its lock is granted. A click anywhere on the
  // page, or leaving the section, ends it.
  const pendingTbdFocus = useDocumentStore(s => s.pendingTbdFocus)
  const clearTbdFocus   = useDocumentStore(s => s.clearTbdFocus)
  const shownTbdFocusRef = useRef<number | null>(null)
  useEffect(() => {
    const sectionId = activeSectionData?.id
    if (!pendingTbdFocus || !sectionId) return
    if (pendingTbdFocus.sectionId !== sectionId) {
      if (shownTbdFocusRef.current === pendingTbdFocus.nonce) clearTbdFocus()   // the reader moved on
      return
    }
    const root = sectionContentRef.current
    if (!root) return
    shownTbdFocusRef.current = pendingTbdFocus.nonce

    // Bring the first mark into view while the section is still settling, unless the reader scrolls.
    const settleUntil = Date.now() + 3000
    let readerScrolled = false
    let target: Range | undefined   // what to bring into view
    let timer: number | undefined
    const reveal = () => {
      const el = target?.startContainer.parentElement
      if (!el || !target || readerScrolled || Date.now() > settleUntil) return
      const mark = target.getBoundingClientRect()
      const view = root.getBoundingClientRect()
      if (mark.top < view.top || mark.bottom > view.bottom) el.scrollIntoView({ block: 'center' })
    }
    const apply = () => {
      const ranges = findTextRangesAnyCase(root, pendingTbdFocus.placeholder)
      showFocusHighlight(ranges)
      target = ranges[0]
      window.clearTimeout(timer)
      timer = window.setTimeout(reveal, 100)
    }
    const onScrollIntent = () => { readerScrolled = true }
    // Capture phase, so nothing on the page can swallow the click. Dragging the section's scrollbar keeps the marks,
    // and so do the TBD panel's replace controls (the writer is choosing what to replace).
    const dismiss = (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest('[data-tbd-controls]')) return
      if (e.target === root && e.offsetX >= root.clientWidth) return
      clearTbdFocus()
    }

    apply()
    const observer = new MutationObserver(apply)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    window.document.addEventListener('pointerdown', dismiss, true)
    root.addEventListener('wheel', onScrollIntent, { passive: true })
    root.addEventListener('touchmove', onScrollIntent, { passive: true })
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
      window.document.removeEventListener('pointerdown', dismiss, true)
      root.removeEventListener('wheel', onScrollIntent)
      root.removeEventListener('touchmove', onScrollIntent)
      clearFocusHighlight(root)
    }
  }, [pendingTbdFocus, activeSectionData?.id, clearTbdFocus])
  useEffect(() => () => clearTbdFocus(), [clearTbdFocus])

  // The document was reloaded (after an autosave, Sync, the tab regaining focus, the lock being granted). The
  // section's text goes on screen only when it is a real outside change and the writer has no unsaved edits; a copy
  // of our own save, or an older one, is ignored, so the cursor and the latest typing stay (serverCopy.ts).
  useEffect(() => {
    const server = { html: activeSectionData?.contentHtml ?? '', editedAt: activeSectionData?.lastEditedAt ?? null }
    const action = serverCopyAction(server, {
      shownHtml:    draftContentRef.current,
      appliedHtml:  appliedHtmlRef.current,
      lastSave:     lastSaveRef.current,
      unsavedEdits: draftContentRef.current !== cleanHtmlRef.current,
      force:        forceApplyRef.current,
    })
    // A copy of exactly our own last save carries that save's time: the next save builds on it even though the
    // screen keeps the newer typing (otherwise it would be refused as a conflict with ourselves).
    if (action === 'ignore' && server.editedAt && lastSaveRef.current?.htmls.includes(server.html)) {
      const base = baseEditedAtRef.current ? Date.parse(baseEditedAtRef.current) : NaN
      if (!(Date.parse(server.editedAt) <= base)) baseEditedAtRef.current = server.editedAt
      lastSaveRef.current.editedAt ??= server.editedAt
    }
    if (action === 'ignore' || action === 'wait') return
    // The draft now matches this saved copy, so it is the base for the next save — also when only the save time
    // moved (the text is the same). Not for an older copy or one held back: the next save must build on what we
    // saved, and be refused if someone else changed the section.
    baseEditedAtRef.current = server.editedAt
    appliedHtmlRef.current = server.html
    cleanHtmlRef.current = server.html
    forceApplyRef.current = false
    if (action === 'apply') setDraftContent(server.html)
  }, [activeSectionData?.contentHtml, activeSectionData?.lastEditedAt])

  // sPM-autosave — Section lock lifecycle. Acquires on section mount,
  // heartbeats every 30s, releases on unmount / section switch. Editor
  // becomes editable only when we own the live lock.
  // The whole document locked for authoring — no section lock is taken then.
  const authoringLockKey: DocumentStatus | 'project-closed' | 'view-only' | 'part-submitted' | null = project?.status === 'closed'
    ? 'project-closed'
    : document && AUTHORING_LOCK_KEYS[document.status] ? document.status
    : canEditDocument === false ? 'view-only'
    : iSubmittedMyPart ? 'part-submitted' : null
  const authoringLock = (() => {
    if (!authoringLockKey) return null
    const keys = authoringLockKey === 'project-closed'
      ? PROJECT_CLOSED_LOCK_KEYS
      : authoringLockKey === 'view-only'
        ? VIEW_ONLY_LOCK_KEYS
        : authoringLockKey === 'part-submitted'
          ? PART_SUBMITTED_LOCK_KEYS
          : AUTHORING_LOCK_KEYS[authoringLockKey as DocumentStatus]
    if (!keys) return null
    return {
      short: t(`page.document_editor.${keys.shortKey}`),
      note:  t(`page.document_editor.${keys.noteKey}`),
    }
  })()
  // No lock until we know the user may edit: a viewer holding one would block the authors.
  const sectionLock = useSectionLock(documentId, authoringLock || !canEditDocument ? undefined : activeSectionData?.id)
  const isLockedByUs      = sectionLock.mode === 'owned'
  const isLockedByOther   = sectionLock.mode === 'foreign'
  // The moment we get the lock, load the latest saved text before anyone can type: the copy on
  // screen may predate the last writer's save, and typing on it would overwrite their edit.
  const [lockSyncing, setLockSyncing] = useState(false)
  useEffect(() => {
    if (!isLockedByUs || !documentId || !activeSectionData?.id) {
      setLockSyncing(false)
      return
    }
    let cancelled = false
    setLockSyncing(true)
    qc.refetchQueries({ queryKey: ['document', documentId] })
      .catch(() => { /* the server still refuses a stale save, so a failed reload is safe */ })
      .finally(() => { if (!cancelled) setLockSyncing(false) })
    return () => { cancelled = true }
  }, [isLockedByUs, documentId, activeSectionData?.id, qc])
  const canEditSection    = isLockedByUs && !authoringLock && !lockSyncing
  // Shown wherever editing or AI is off for this section.
  const cannotEditReason = !documentId || !activeSectionData
    ? t('page.document_editor.cannot_edit_open_section_first')
    : authoringLock
      ? t('page.document_editor.cannot_edit_read_only', { short: authoringLock.short })
      : isLockedByOther
        ? t('page.document_editor.cannot_edit_named_user_editing', { name: (sectionLock.holder && usersById.get(sectionLock.holder.userId)?.name) || t('page.document_editor.another_writer') })
        : sectionLock.mode === 'idle' || lockSyncing
          ? t('page.document_editor.cannot_edit_acquiring_lock')
          : undefined

  // sPM-autosave — Autosave on debounce / blur / pagehide. Enabled only when
  // we hold the lock and the document isn't in review (where authoring is
  // frozen). The save callback flags Part 11 provenance when the last edit
  // originated from an AI accept (aiEditModel).
  const draftContentRef = useRef(draftContent)
  useEffect(() => { draftContentRef.current = draftContent }, [draftContent])
  const aiEditModelRef = useRef<string | null>(null)
  useEffect(() => { aiEditModelRef.current = aiEditModel }, [aiEditModel])
  // The AI call behind the pending AI-drafted save, sent with it so the audit entry
  // (and AI History) link back to the prompt, model and cost (FR-A-021).
  const aiCallRecordRef = useRef<string | null>(null)

  const autosave = useAutosave({
    enabled: canEditSection && !!documentId && !!activeSectionData,
    getPayload: () => draftContentRef.current,
    save: useCallback(async (html: string) => {
      if (!documentId || !activeSectionData) return
      const model = aiEditModelRef.current
      const aiCallRecordId = aiCallRecordRef.current
      const result = await documentsApi.updateSection(documentId, activeSectionData.id, {
        contentHtml: html,
        baseLastEditedAt: baseEditedAtRef.current,
        ...(model ? { aiDrafted: true, aiModel: model, ...(aiCallRecordId ? { aiCallRecordId } : {}) } : {}),
      })
      // Our own save is now the saved copy — the next save builds on it, not on the one we loaded.
      const savedSection = savedSectionOf(result, activeSectionData.id)
      if (savedSection) baseEditedAtRef.current = savedSection.editedAt
      // Remembered so the reload this save causes is recognised as our own copy, and anything typed since counts
      // as unsaved.
      lastSaveRef.current = {
        htmls:    savedSection?.html && savedSection.html !== html ? [html, savedSection.html] : [html],
        editedAt: savedSection?.editedAt ?? null,
      }
      cleanHtmlRef.current = html
      setSectionChangedBy(null)
      aiEditModelRef.current = null
      aiCallRecordRef.current = null
      setAiEditModel(null)
      // Server bumps the DocumentVersion on content hash change — refresh
      // both so the version chip + the sections tree stay accurate.
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      qc.invalidateQueries({ queryKey: ['versions', documentId] })
      // A save changes the section's words and status — keep the ICH E3 checklist current.
      qc.invalidateQueries({ queryKey: ['ich-e3', documentId] })
      // A save can flag a main heading's introduction as stale (or clear its flag).
      qc.invalidateQueries({ queryKey: ['heading-flags', documentId] })
      // The first real edit moves an Initiated project to Ongoing, so don't keep showing the old status.
      if (project?.status === 'initiated') {
        qc.invalidateQueries({ queryKey: ['project', projectId] })
        qc.invalidateQueries({ queryKey: ['project-status', projectId] })
        qc.invalidateQueries({ queryKey: ['projects'] })
      }
      return result
    }, [documentId, activeSectionData, qc, project?.status, projectId]),
  })

  // Section completion is auto-derived server-side on each save (see
  // deriveSectionStatus in apps/api/.../documents/service.ts). The writer
  // no longer clicks Mark complete / Reopen — the e-sig gate + the status
  // badge react to content + [TBD: ...] presence directly. ichApplicable
  // is still kept for editor-toolbar + ICH validator panel wiring.
  const sectionIsComplete = activeSectionData?.status === 'complete'
  const ichApplicable = document?.type === 'csr-full' || (document?.type as string) === 'csr_full'

  // 423 Locked on an autosave is a signal that the foreign lock we thought
  // was stale is actually alive — re-run the acquire so the UI drops into
  // read-only mode and the writer isn't surprised by silent save failures.
  useEffect(() => {
    const err = autosave.lastError as (Error & { status?: number }) | null
    if (err && 'status' in err && err.status === 423) {
      sectionLock.reacquire()
    }
  }, [autosave.lastError, sectionLock])

  // The server refused the save because someone else saved this section after we loaded it
  // (409 section_changed). Nothing was overwritten: show who changed it and load their version.
  useEffect(() => {
    const err = autosave.lastError as (Error & { status?: number; body?: { error?: string; lastEditedByName?: string | null } }) | null
    if (!err || err.status !== 409 || err.body?.error !== 'section_changed') return
    setSectionChangedBy({ name: err.body.lastEditedByName ?? null })
    // Their version replaces ours on screen, even though ours was not saved.
    forceApplyRef.current = true
    void qc.refetchQueries({ queryKey: ['document', documentId] })
  }, [autosave.lastError, qc, documentId])

  // sPM-autosave — realtime socket. Push 'lock:changed' events trigger an
  // immediate reacquire so the "Read-only — Alice is editing" banner clears
  // the instant she navigates away (vs waiting up to 30s for the heartbeat
  // tick). When the push channel is down (dev/no-socket mode), the hook
  // falls back to its own 30s heartbeat — same correctness, slower reaction.
  const docSocket = useDocumentSocket(documentId)
  useEffect(() => {
    if (!docSocket.socket || !activeSectionData?.id) return
    return docSocket.on<{ sectionId: string }>('lock:changed', (payload) => {
      if (payload.sectionId === activeSectionData.id) {
        sectionLock.reacquire()
      }
    })
    // Depend on documentId + activeSectionData.id so the listener re-binds
    // when either changes; docSocket.on captures a stable closure over the
    // current section id.
  }, [docSocket, activeSectionData?.id, sectionLock])

  // Someone joined, left or switched section — refresh "N active" now instead
  // of waiting for the 15s snapshot poll.
  useEffect(() => {
    if (!docSocket.socket || !documentId) return
    return docSocket.on('presence:changed', () => {
      void qc.invalidateQueries({ queryKey: ['presence', documentId] })
    })
  }, [docSocket, documentId, qc])

  // Collab provider (Phase 2.3). Null when VITE_COLLAB_URL isn't set →
  // the editor runs solo. When set, a Y.Doc + WebsocketProvider is
  // created per (documentId, activeSection) room.
  const collab = useCollabProvider({ documentId, sectionId: activeSection })

  // Current user profile for the CollaborationCaret extension — name
  // + colour attached to this user's cursor + selection on other
  // clients' screens.
  const collabUser = currentUser ? {
    name:  currentUser.name,
    color: avatarColor(currentUser.id),
  } : undefined

  // TipTap editor instance (Phase 2.1). Mounted once per editor-pane
  // lifecycle; useRichTextEditor handles solo-mode hydration + collab
  // extension mounting.
  // Content prop tracks draftContent, NOT activeSectionData.contentHtml: draftContent is the single source of
  // truth (an AI accept sets it before it is saved). The section-switch effect above resets it when the active
  // section changes, and the reload effect only when the server has a real outside change. The editor is not
  // rebuilt when editing turns on or off; useRichTextEditor calls setEditable on it.
  // The document's text in its template's font.
  const templateFont = useTemplateFont(documentId ?? undefined)
  const editor = useRichTextEditor({
    content:  draftContent,
    editable: canEditSection,
    onChange: html => {
      setDraftContent(html)
      autosave.markDirty()
    },
    placeholder: canEditSection ? t('page.document_editor.editor_placeholder') : t('page.document_editor.editor_placeholder_read_only'),
    collab,
    user: collabUser,
  })

  // Hydrate active document + default active section + presence heartbeat
  // The starting section is chosen once per document. A reload of the same document (after saving
  // a section, the Sync button, or the browser tab regaining focus) hands back a new `document`
  // object — that must not move the reader to a different section, so keep the current one for as
  // long as it still exists in the document.
  const startedDocumentRef = useRef<string | null>(null)
  useEffect(() => {
    if (!document) return
    setActiveDocument(document)
    const current = useDocumentStore.getState().activeSection
    const sameDocument = startedDocumentRef.current === document.id
    if (sameDocument && current && document.sections.some(s => s.id === current)) return
    startedDocumentRef.current = document.id
    // Default to §11.4 Primary Efficacy Analysis if it exists (matches prototype)
    // "Open at §x" links from the project's comments panel pass ?section=§x.
    const linkedRef = new URLSearchParams(window.location.search).get('section')
    const linkedSection = linkedRef
      ? document.sections.find(s => withSectionMark(s.number) === cleanSectionRef(linkedRef))?.id
      : undefined
    const defaultSection = linkedSection
      ?? document.sections.find(s => s.id === 's11_4')?.id
      ?? document.sections.find(s => s.status === 'in-progress')?.id
      ?? document.sections[0]?.id
      ?? null
    setActiveSection(defaultSection)
  }, [document, documentId, setActiveDocument, setActiveSection])

  // Presence (FR-A-053 / AC-A-037): join, heartbeat every 15s, report section
  // switches, leave on close — so "N active" and each user's section stay live.
  useDocumentPresence(documentId, activeSection)

  useEffect(() => {
    if (project) setActiveProject(project)
  }, [project, setActiveProject])

  useEffect(() => {
    if (versions.length > 0) setVersions(versions)
  }, [versions, setVersions])

  const currentVersion = versions.find(v => v.isCurrent)?.versionNumber ?? document?.version ?? 'v0.4'
  const previousVersion = (() => {
    const idx = versions.findIndex(v => v.isCurrent)
    if (idx < 0 || idx + 1 >= versions.length) return 'v0.3'
    return versions[idx + 1].versionNumber
  })()

  const openCompareVersions = () => compareWith(previousVersion)

  // Version chip dropdown — lists every version; picking an older one opens
  // the diff against the current version.
  const [versionMenuOpen, setVersionMenuOpen] = useState(false)
  // The checklist panel's ICH Guidelines tab (Inputs and ICH E3 are their own panels).
  const [checklistGuidelinesTab, setChecklistGuidelinesTab] = useState(false)
  const versionMenuRef = useRef<HTMLDivElement>(null)
  // Create-new-version inline form state. Hidden by default inside the
  // version dropdown; expands when the user clicks "Create new version".
  const [createVersionFormOpen, setCreateVersionFormOpen] = useState(false)
  const [newVersionLabel, setNewVersionLabel] = useState<'Draft' | 'For Review' | 'Final'>('Draft')
  const [newVersionNote,  setNewVersionNote]  = useState('')
  const createVersion = useMutation({
    mutationFn: () => {
      if (!documentId) throw new Error('no_document')
      return documentsApi.createVersion(documentId, {
        label: newVersionLabel,
        note:  newVersionNote.trim() || undefined,
      })
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['versions', documentId] })
      qc.invalidateQueries({ queryKey: ['document', documentId] })
      setCreateVersionFormOpen(false)
      setNewVersionNote('')
      setNewVersionLabel('Draft')
      setVersionMenuOpen(false)
    },
  })
  useEffect(() => {
    if (!versionMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (versionMenuRef.current && !versionMenuRef.current.contains(e.target as Node)) setVersionMenuOpen(false)
    }
    window.document.addEventListener('mousedown', handler)
    return () => window.document.removeEventListener('mousedown', handler)
  }, [versionMenuOpen])

  function compareWith(fromVersion: string) {
    setVersionMenuOpen(false)
    toggleDiffMode(fromVersion, currentVersion)
    navigate(`/projects/${projectId}/clinical-writing/documents/${documentId}/diff`)
  }

  // The Author answers every open Reviewer comment (approvals don't count) before submitting for review.
  // Same query key as the Comments panel, so this is a cache read once that has loaded.
  const { data: commentList = [] } = useQuery({
    queryKey: ['comments', documentId],
    queryFn:  () => documentsApi.getComments(documentId!),
    enabled:  !!documentId,
    retry:    false,
  })
  const openCommentCount = commentList.filter(c => c.status === 'open' && c.verdict !== 'approve').length
  // In review with every Reviewer finished (none returned it): the banner says the review is done (same check as Send to QC).
  const activeReviewers = (raciRows ?? []).filter(r => r.letter === 'C' && !r.removedAt)
  const reviewFinished = activeReviewers.length > 0 && activeReviewers.every(r => r.reviewedAt !== null && r.rejectedAt === null)

  const handleSubmitForReview = () => {
    if (openCommentCount > 0) return
    setActivePanel('review-assignment')
  }

  // ------- Right panel: drag-to-resize, expand to the full working area, remembered width -------
  const panel = useResizablePanel({
    activePanel,
    // Per-panel default widths. AI Chat gets 480px so there's room for a
    // readable conversation; submit-for-review form needs 440px. Users
    // can still drag wider via the left-edge handle or double-click to
    // expand to the full working area.
    preferredWidth: p => (
      p === 'ai'                ? 480 :
      p === 'review-assignment' ? 440 :
      undefined
    ),
  })
  // const panelExpanded      = panel.expanded   // read only by the hidden expand button below
  const panelDragging         = panel.dragging
  const togglePanelExpanded   = panel.toggleExpanded

  // Deep-link: if the URL has ?submit=1 (e.g. from DiffView's "Submit for
  // review" button), auto-open the panel on mount + strip the param so a
  // reload doesn't re-open it.
  const [searchParams, setSearchParams] = useSearchParams()
  // "Open at §x" from the project's comments panel: ?section=§x&comment=CMT-019 opens the comments
  // panel with that comment scrolled to and highlighted (the section itself is picked below).
  const focusCommentId = searchParams.get('comment')
  useEffect(() => {
    if (focusCommentId) setActivePanel('comments')
  }, [focusCommentId, setActivePanel])
  useEffect(() => {
    if (searchParams.get('submit') === '1') {
      setActivePanel('review-assignment')
      const next = new URLSearchParams(searchParams)
      next.delete('submit')
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setActivePanel, setSearchParams])
  // ?panel=audit (e.g. the document list's "⋯ → Audit trail") opens that side panel.
  useEffect(() => {
    if (searchParams.get('panel') === 'audit') {
      setActivePanel('audit')
      const next = new URLSearchParams(searchParams)
      next.delete('panel')
      setSearchParams(next, { replace: true })
    }
  }, [searchParams, setActivePanel, setSearchParams])

  // ------- Reference links (FR-A-022) -------
  // Reference-linked text is marked in the section (non-destructively), clicking it opens the source in the
  // right panel, and text selected in the section is remembered for the "Add reference" form.
  const sectionContentRef = useRef<HTMLDivElement>(null)
  const linkedRangesRef = useRef<LinkedRange[]>([])
  const setTraceabilityTarget = useEditorStore(s => s.setTraceabilityTarget)
  const setLinkedSpans = useEditorStore(s => s.setLinkedSpans)
  const setSourceViewer = useEditorStore(s => s.setSourceViewer)
  // Admins, Informed and guests can't see source documents, so nothing is marked in the text for them.
  const canViewSources = useSourceAccess(projectId)?.canView
  const { data: referencesData } = useQuery({
    queryKey: ['references', documentId],
    queryFn:  () => documentsApi.listReferences(documentId!),
    enabled:  !!documentId && canViewSources === true,
  })
  // The Sources panel's header count — the same query as the panel and the toolbar button, so a cache read.
  const { data: linkedSources } = useQuery({
    queryKey: ['document-sources', documentId],
    queryFn:  () => documentsApi.listDocumentSources(documentId!),
    enabled:  !!documentId && canViewSources === true,
    retry:    false,
  })
  // Citation numbers in the text, and the References entries, open their source (see citationLinks.ts).
  const { references, citationMap } = useCitationTargets(documentId, document?.sections, linkedSources, canViewSources)
  const citationRangesRef = useRef<LinkedRange[]>([])
  const citableIds = useMemo(() => linkedSources ? new Set(linkedSources.items.filter(s => s.citable !== false).map(s => s.uploadId)) : undefined, [linkedSources])
  const setCitedSource = useEditorStore(s => s.setCitedSource)
  // "see Section 1.1" and "Table 2" (in another section) open that section (see sectionLinks.ts).
  const sectionLinkRangesRef = useRef<LinkedRange[]>([])
  const linkSections = useMemo(() => (document?.sections ?? []).map(s => ({ id: s.id, number: s.number, title: s.title })), [document?.sections])
  const linkItems = useMemo(() => documentItems(document?.sections ?? []), [document?.sections])
  const sectionReferences = useMemo(
    () => (referencesData?.items ?? []).filter(r => r.sectionId === activeSection).map(r => ({
      ...r, citation: isCitationText(r.spanText, { fileName: r.fileName, title: linkedSources?.items.find(s => s.uploadId === r.uploadId)?.title }),
    })),
    [referencesData, activeSection, linkedSources],
  )

  useEffect(() => {
    const root = sectionContentRef.current
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const apply = () => {
      linkedRangesRef.current = applyReferenceHighlights(root, sectionReferences)
      setLinkedSpans(Object.fromEntries(linkedRangesRef.current.map(l => [l.id, { start: l.start, end: l.end }])))
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(apply, 80) }
    schedule()
    // TipTap renders after the section loads / mode toggles; re-apply when the content changes.
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => { clearTimeout(timer); observer.disconnect(); clearReferenceHighlights(); linkedRangesRef.current = []; setLinkedSpans({}) }
  }, [sectionReferences, activeSectionData?.contentHtml, canEditSection, document?.id, setLinkedSpans])

  useEffect(() => {
    const root = sectionContentRef.current
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const apply = () => {
      const editorText = root.querySelector('[data-section-editor]')
      citationRangesRef.current = applyCitationHighlights(editorText ?? root, editorText ? citationMap : new Map(), references,
        { referenceList: isReferenceList(activeSectionData?.title ?? ''), sources: editorText && canViewSources === true ? linkedSources?.items : [] })
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(apply, 80) }
    schedule()
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => { clearTimeout(timer); observer.disconnect(); applyCitationHighlights(root, new Map()); citationRangesRef.current = [] }
  }, [citationMap, references, linkedSources, canViewSources, activeSectionData?.contentHtml, activeSectionData?.title, canEditSection, document?.id])

  useEffect(() => {
    const root = sectionContentRef.current
    if (!root) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const apply = () => {
      const editorText = root.querySelector('[data-section-editor]')
      sectionLinkRangesRef.current = editorText ? applySectionLinkHighlights(editorText, linkSections, linkItems, activeSection ?? null) : []
    }
    const schedule = () => { clearTimeout(timer); timer = setTimeout(apply, 80) }
    schedule()
    const observer = new MutationObserver(schedule)
    observer.observe(root, { childList: true, subtree: true, characterData: true })
    return () => { clearTimeout(timer); observer.disconnect(); applySectionLinkHighlights(root, [], [], null); sectionLinkRangesRef.current = [] }
  }, [linkSections, linkItems, activeSection, activeSectionData?.contentHtml, canEditSection, document?.id])

  useEffect(() => {
    const onSelection = () => {
      const sel = window.getSelection()
      const root = sectionContentRef.current
      if (!sel || sel.isCollapsed || !root || !sel.anchorNode || !sel.focusNode) return
      if (!root.contains(sel.anchorNode) || !root.contains(sel.focusNode)) return
      // Remember where it sits, so the link points at this occurrence and the panel can tell
      // whether this exact text is already linked. The text comes from the same index, so it
      // always matches the span (paragraph breaks read as one space).
      const index = buildTextIndex(root)
      const span = spanOfRange(index, sel.getRangeAt(0))
      if (span && span.end - span.start <= 2000) { setTraceabilityTarget(index.text.slice(span.start, span.end), span); return }
      const text = normalizeSpan(sel.toString()).slice(0, 2000)
      if (text) setTraceabilityTarget(text, null)
    }
    window.document.addEventListener('selectionchange', onSelection)
    return () => window.document.removeEventListener('selectionchange', onSelection)
  }, [setTraceabilityTarget])

  // Citations inserted while this section is open. Undoing one takes its text out, so its reference is withdrawn too.
  const trackedCitationsRef = useRef<TrackedCitation[]>([])
  const withdrawReference = useCallback(async (referenceId: string) => {
    if (!documentId) return
    try { await documentsApi.removeReference(documentId, referenceId, 'Citation undone in the editor') }
    catch { /* it stays in the panel's list, where the author can remove it */ }
    void qc.invalidateQueries({ queryKey: ['references', documentId] })
    void qc.invalidateQueries({ queryKey: ['document-sources', documentId] })
  }, [documentId, qc])
  useEffect(() => {
    trackedCitationsRef.current = []
    if (!editor || editor.isDestroyed) return
    const onTransaction = ({ transaction: tr }: EditorEvents['transaction']) => {
      if (!tr.docChanged || trackedCitationsRef.current.length === 0) return
      // The meta of the solo history plugin, and of live collaboration's.
      const undo = (tr.getMeta('history$') as { redo?: boolean } | undefined)?.redo === false
        || !!(tr.getMeta('y-sync$') as { isUndoRedoOperation?: boolean } | undefined)?.isUndoRedoOperation
      for (const c of [...trackedCitationsRef.current]) {
        c.from = tr.mapping.map(c.from, 1)
        if (!undo) continue
        const end = c.from + c.text.length
        if (end <= tr.doc.content.size && tr.doc.textBetween(c.from, end) === c.text) continue
        if (tr.doc.textBetween(0, tr.doc.content.size, '\n', '\n').includes(c.context)) continue
        c.undone = true
        trackedCitationsRef.current = trackedCitationsRef.current.filter(o => o !== c)
        if (c.referenceId) void withdrawReference(c.referenceId)
      }
    }
    editor.on('transaction', onTransaction)
    return () => { editor.off('transaction', onTransaction) }
  }, [editor, activeSection, withdrawReference])

  // A citation goes in at the cursor, so the author must have put it somewhere: until then it sits at the section's start.
  const [cursorPlaced, setCursorPlaced] = useState(false)
  useEffect(() => { setCursorPlaced(false) }, [editor, activeSection])
  useEffect(() => {
    const onPlace = (e: Event) => {
      if ((e.target as Element | null)?.closest?.('[data-section-editor] .ProseMirror')) setCursorPlaced(true)
    }
    window.document.addEventListener('mousedown', onPlace)
    window.document.addEventListener('keyup', onPlace)
    return () => {
      window.document.removeEventListener('mousedown', onPlace)
      window.document.removeEventListener('keyup', onPlace)
    }
  }, [])

  // A new section starts without a stale selection / open source.
  useEffect(() => { setTraceabilityTarget(null) }, [activeSection, setTraceabilityTarget])
  // Closing the panel closes the viewer and the citation form too.
  const setCitationMode = useEditorStore(s => s.setCitationMode)
  useEffect(() => {
    if (activePanel !== 'traceability') { setSourceViewer(null); setCitationMode(false) }
  }, [activePanel, setSourceViewer, setCitationMode])

  // ⌘J / Ctrl+J — the shortcut was moved to AppShell so it works even on
  // first-paint before this component mounts and survives route changes
  // without a listener leak. Nothing to wire here.

  // Source References, Audit Trail, Comments and AI Chat close on a click outside the panel (so does a click
  // on another button). Comments stays open when you pick another section: it re-scopes to that section. A click
  // in the section still counts as outside, except when it ends a text selection (picking the
  // text to link) or lands on reference-marked text (which opens that source in the panel). A press that starts in the
  // panel (resizing, selecting), the Reference menu or a button that opens a panel
  // ([data-panel-trigger] — it toggles/switches the panel itself) never closes it. Checked
  // on mousedown, since the menu is gone from the page by the time the click fires.
  const rightPanelRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // Auto-close-on-outside-click for Source References, Audit Trail,
    // Comments (which has its own section-follow behaviour), Section
    // History, Voice Note, Input Checklist and the ICH E3 tab of the same
    // panel (it is the 'ich-e3' panel value, so it needs its own entry below).
    // AI Chat is intentionally sticky — the writer wants it alongside the
    // editor while they work. Close it via the X in the panel header, Esc
    // with focus outside any input, or by opening a different panel.
    // ⚠ Don't add 'ai' here — a merge in late October 2026 did, which made
    // the AI Chat close on every editor click (QA reported "the fixed panel
    // of AI Chat on the right is rolled back").
    if (activePanel !== 'traceability' && activePanel !== 'audit' && activePanel !== 'comments' && activePanel !== 'sources'
      && activePanel !== 'history' && activePanel !== 'voice' && activePanel !== 'checklist'
      && activePanel !== 'ich-e3' && activePanel !== 'ai-drafting-report') return
    // The click that opened the panel is still being dispatched when this listener is added,
    // so only clicks whose mousedown we saw count.
    let pressed = false
    let pressedExempt = false
    let pressedInContent = false
    let pressedButton = false
    // Comments stays open while a comment or resolution note is half-typed in it, so the draft
    // isn't lost (same rule as Reviewer View and CRM).
    const hasCommentDraft = () => activePanel === 'comments'
      && Array.from(rightPanelRef.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea') ?? [])
        .some(el => el.value.trim() !== '')
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null
      pressed = true
      pressedButton = !!t?.closest('button')
      // The Comments panel follows the section you pick, so clicks in the Sections list leave it open.
      pressedExempt = !t || !!rightPanelRef.current?.contains(t) || !!t.closest('[data-reference-dropdown], [data-slide-panel], [data-panel-trigger], [data-ai-debug-panel]')
        || (activePanel === 'comments' && !!t.closest('[data-section-nav]'))
      pressedInContent = !!t && !!sectionContentRef.current?.contains(t)
      // A citation is judged now: opening its source widens the panel, and the text has moved by the time of the click.
      if (pressedInContent && (referenceAtPoint(citationRangesRef.current, e.clientX, e.clientY) || referenceAtPoint(linkedRangesRef.current, e.clientX, e.clientY))) pressedExempt = true
    }
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element | null
      if (!pressed) return
      pressed = false
      // A button that removes itself when clicked (Edit section) is gone by now but still counts.
      if (!t || pressedExempt || (!t.isConnected && !pressedButton) || rightPanelRef.current?.contains(t)) return
      // The click ended a text selection made in the section: keep the panel (the user is
      // picking text to link). A selection left over from earlier doesn't count — clicking a
      // button elsewhere doesn't clear it, and that click must still close the panel.
      if (pressedInContent && !window.getSelection()?.isCollapsed) return
      // Inserting a citation: a click in the section places the cursor where it goes.
      if (pressedInContent && activePanel === 'traceability' && useEditorStore.getState().citationMode) return
      if (sectionContentRef.current?.contains(t) && referenceAtPoint(linkedRangesRef.current, e.clientX, e.clientY)) return
      if (hasCommentDraft()) return
      setActivePanel(null)
    }
    // Esc closes the panel too — unless something else already used the key
    // (a menu, an input cancelling an edit).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (window.document.querySelector('[data-reference-menu]')) return   // an open Reference menu takes the key
      if (hasCommentDraft()) return
      // (The old "keep chat open on Esc inside the chat input" branch is
      // gone now that AI Chat isn't managed by this auto-close handler —
      // it's intentionally sticky; Esc inside the chat input is handled
      // locally in AIChatPanel.)
      setActivePanel(null)
    }
    window.document.addEventListener('mousedown', onDown, true)
    window.document.addEventListener('click', onClick)
    window.document.addEventListener('keydown', onKey)
    return () => {
      window.document.removeEventListener('mousedown', onDown, true)
      window.document.removeEventListener('click', onClick)
      window.document.removeEventListener('keydown', onKey)
    }
  }, [activePanel, setActivePanel])

  // AI Debug closes on a click outside it, like the panels above. Clicks in
  // the AI Drafting Report (when open), on a button that opens a panel, or in
  // a dialog / menu opened from the panel keep it open. So do clicks in the
  // document itself (the section text and the section list): the panel is
  // docked beside the editor so writers can work while reading it, and a
  // section opened from the panel closed it on the first click. Shrunk to its
  // strip it stays too; the strip is there to keep it within reach.
  useEffect(() => {
    if (!aiDebugOpen || aiDebugCollapsed) return
    // Only clicks whose mousedown we saw count (the opening click is still dispatching).
    let pressed = false
    let pressedExempt = false
    const exempt = (t: Element | null) => !t
      || !!t.closest('[data-ai-debug-panel], [data-panel-trigger], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-section-editor], [data-section-content], [data-section-nav]')
      || (activePanel === 'ai-drafting-report' && !!rightPanelRef.current?.contains(t))
    const onDown = (e: MouseEvent) => {
      pressed = true
      pressedExempt = exempt(e.target as Element | null)
    }
    const onClick = (e: MouseEvent) => {
      if (!pressed) return
      pressed = false
      const t = e.target as Element | null
      if (pressedExempt || (t?.isConnected && exempt(t))) return
      setAiDebugOpen(false)
    }
    window.document.addEventListener('mousedown', onDown, true)
    window.document.addEventListener('click', onClick)
    return () => {
      window.document.removeEventListener('mousedown', onDown, true)
      window.document.removeEventListener('click', onClick)
    }
  }, [aiDebugOpen, aiDebugCollapsed, activePanel, setAiDebugOpen])

  const onSectionContentClick = (e: React.MouseEvent) => {
    // Don't hijack text selection. A plain click on referenced text opens the
    // References panel whether the section is editable or read-only; the
    // caret still lands where the user clicked.
    if (!window.getSelection()?.isCollapsed) return
    const id = referenceAtPoint(linkedRangesRef.current, e.clientX, e.clientY)
    const ref = id ? sectionReferences.find(r => r.id === id) : undefined
    if (!ref) {
      // A cross-reference opens that section, at its top.
      const linked = referenceAtPoint(sectionLinkRangesRef.current, e.clientX, e.clientY)
      if (linked && document?.sections.some(s => s.id === linked)) {
        setActiveSection(linked)
        sectionContentRef.current?.scrollTo({ top: 0 })
        return
      }
      const cited = referenceAtPoint(citationRangesRef.current, e.clientX, e.clientY)
      const target = cited ? citationTargetOf(cited, citationMap) : undefined
      if (target?.uploadId) { setCitedSource({ uploadId: target.uploadId, page: target.page, quote: target.quote }); setActivePanel('sources') }
      else if (target?.url) window.open(target.url, '_blank', 'noopener,noreferrer')
      return
    }
    // A citation opens its source, at the page saved with it, like every other citation in the text.
    if (ref.citation && linkedSources?.items.some(s => s.uploadId === ref.uploadId)) {
      setCitedSource({ uploadId: ref.uploadId, page: ref.page })
      setActivePanel('sources')
      return
    }
    // Linked prose lands on the References list; "View source" opens the file from there.
    setSourceViewer(null)
    setActivePanel('traceability')
  }

  // Insert citation (FR-A-022): put the citation text in at the cursor (after the selection, if any; never inside a word
  // or another citation) and return where it sits in the section's text, so the reference created for it is anchored to
  // this exact occurrence. saved() keeps it; revert() takes it out again if the reference can't be saved. Null when the
  // section isn't open for editing or the cursor isn't in text.
  const insertCitation = (text: string): PlacedCitation | null => {
    const root = sectionContentRef.current
    if (!editor || editor.isDestroyed || !editor.isEditable || !canEditSection || !root) return null
    const { $to } = editor.state.selection
    if (!$to.parent.isTextblock) return null
    const line = $to.parent.textBetween(0, $to.parent.content.size, undefined, '\n')
    const spot = citationSpot(line, $to.parentOffset)
    const to = $to.start() + spot.at
    if (!editor.chain().focus().insertContentAt(to, { type: 'text', text: spot.before + text + spot.after }).run()) return null
    const from = to + spot.before.length
    const end = from + text.length
    let span: { start: number; end: number } | null = null
    try {
      const a = editor.view.domAtPos(from)
      const b = editor.view.domAtPos(end)
      const range = window.document.createRange()
      range.setStart(a.node, a.offset)
      range.setEnd(b.node, b.offset)
      span = spanOfRange(buildTextIndex(root), range)
    } catch { /* positions only help find the occurrence; the reference still works without them */ }
    editor.commands.setTextSelection(end)
    const placed: TrackedCitation = { referenceId: null, text, context: line.slice(Math.max(0, spot.at - 30), spot.at) + spot.before + text, from, undone: false }
    trackedCitationsRef.current.push(placed)
    return {
      span,
      saved: async (referenceId) => {
        placed.referenceId = referenceId
        if (placed.undone) { await withdrawReference(referenceId); return }
        await autosave.flush()
      },
      revert: () => {
        trackedCitationsRef.current = trackedCitationsRef.current.filter(c => c !== placed)
        if (editor.isDestroyed) return
        const at = placed.from
        const { doc } = editor.state
        if (at + text.length > doc.content.size || doc.textBetween(at, at + text.length) !== text) return
        editor.chain().deleteRange({ from: at - spot.before.length, to: at + text.length + spot.after.length }).run()
      },
    }
  }

  // Remove a reference and its citation: takes the text out only where it is certain which one it is (just inserted, still
  // at its stored place, or the only one in the section). False: the author has to delete it.
  const removeCitation = (ref: { id: string; spanText: string; startOffset?: number | null }): boolean => {
    const root = sectionContentRef.current
    if (!editor || editor.isDestroyed || !editor.isEditable || !canEditSection || !root) return false
    const text = normalizeSpan(ref.spanText)
    const { doc } = editor.state
    const tracked = trackedCitationsRef.current.find(c => c.referenceId === ref.id)
    let from: number | null = null
    let end = 0
    if (tracked && tracked.from + text.length <= doc.content.size && doc.textBetween(tracked.from, tracked.from + text.length) === text) {
      from = tracked.from
      end = from + text.length
    } else {
      const index = buildTextIndex(root)
      const first = index.text.indexOf(text)
      const only = first >= 0 && index.text.indexOf(text, first + 1) < 0
      const near = ref.startOffset
      const start = near != null && index.text.slice(near, near + text.length) === text ? near : only ? first : -1
      const range = start >= 0 ? rangeFromSpan(index, { start, end: start + text.length }) : null
      if (range && editor.view.dom.contains(range.commonAncestorContainer)) {
        from = editor.view.posAtDOM(range.startContainer, range.startOffset)
        end = editor.view.posAtDOM(range.endContainer, range.endOffset)
        if (normalizeSpan(doc.textBetween(from, end)) !== text) from = null
      }
    }
    if (from === null) return false
    // The space in front goes too, unless it is what separates two words.
    const $from = doc.resolve(from)
    const lead = $from.parentOffset > 0 && doc.textBetween(from - 1, from) === ' '
    const next = $from.parent.textBetween(end - $from.start(), Math.min($from.parent.content.size, end - $from.start() + 1))
    trackedCitationsRef.current = trackedCitationsRef.current.filter(c => c.referenceId !== ref.id)
    if (!editor.chain().deleteRange({ from: lead && !/[\p{L}\p{N}]/u.test(next) ? from - 1 : from, to: end }).run()) return false
    requestAnimationFrame(() => { void autosave.flush() })
    return true
  }

  if (!document) {
    return (
      <div className="flex h-full items-center justify-center">
        <p className="font-mono text-sm text-slate-400">{t('page.document_editor.loading_document')}</p>
      </div>
    )
  }

  return (
    <div
      className="flex h-full flex-col"
      data-screen="document-editor"
      style={{
        // AI Debug docks on the right (fixed, outside normal flow).
        // Paying right-side padding equal to its effective width shifts
        // the whole editor left so sections remain clickable. CSS var is
        // kept in sync by AiDebugLayoutProvider; falls back to 0 when
        // the panel is closed.
        paddingRight: 'var(--ai-debug-px, 0px)',
        transition:   'padding-right 120ms ease-out',
      }}
    >

      {/* ============ Document header (56px) ============ */}
      <div
        className="flex flex-none flex-col gap-2 border-b border-slate-200 bg-white px-6 pt-3"
        style={{ position: 'relative', zIndex: 6 }}
      >
        {/* Breadcrumb — moved to TopNav (TopNav renders Projects / Project /
            Clinical Writing / <document title> when inside a document editor
            route). Dropping the in-screen row frees a ~24px band for the
            section content. */}

        {/* Title row */}
        {/* A long title is cut with "…" (full text on hover) so the buttons stay on the first line. Both groups still wrap,
            so nothing overlaps when a docked panel (AI Debug) narrows the editor. */}
        <div className="flex min-h-14 flex-wrap items-center justify-between gap-x-6 gap-y-2 py-2">

          {/* Left: title + status + version chip */}
          <div className="flex min-w-[min(100%,52rem)] flex-1 basis-0 flex-wrap items-center gap-x-3 gap-y-2">
            <h1 className="min-w-0 max-w-max flex-1 basis-48 truncate text-base font-bold tracking-tight text-slate-900" title={document.title}>{document.title}</h1>
            <span className="flex-none"><StatusPill status={document.status} size="sm" /></span>
            <span className="contents" data-panel-trigger>
              <AiConfidenceChip
                state={aiState}
                summary={aiDraft.summary}
                onClick={() => setActivePanel('ai-drafting-report')}
              />
            </span>
            {/* AI debug panel — exposes the full provenance (policy pins,
                AI prompt record, BP record, sources + would-drop reasons,
                per-section confidence, audit tail) with a Copy button so
                authors can paste it into a bug report. */}
            <button
              type="button"
              onClick={() => setAiDebugOpen(true)}
              className="flex-none rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-600 hover:bg-slate-50"
              data-action="open-ai-debug"
              data-panel-trigger
              title="Open the AI provenance panel for this document (policy + sources + confidence + audit)."
            >
              AI debug
            </button>
            {/* Instructions for the AI drafter (document.smePrompt). Amber while none are set: a doc type that
                requires them can't be drafted until they are. The blockers' Fix → link (#purpose) opens it too. */}
            <button
              type="button"
              onClick={() => setActivePanel('ai-instructions')}
              className={`flex-none rounded-md border px-2 py-1 text-[11px] font-semibold ${document?.smePrompt?.trim()
                ? 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                : 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'}`}
              data-action="open-ai-instructions"
              data-ai-instructions-missing={document?.smePrompt?.trim() ? undefined : ''}
              data-panel-trigger
              title={t('page.ai_instructions_panel.button_title')}
            >
              {document?.smePrompt?.trim() ? t('page.ai_instructions_panel.button') : t('page.ai_instructions_panel.button_missing')}
            </button>
            <div ref={versionMenuRef} className="relative flex-none" data-version-dropdown>
              <button
                type="button"
                onClick={() => setVersionMenuOpen(v => !v)}
                disabled={canViewVersions === false}
                title={canViewVersions === false ? undefined : t('page.document_editor.switch_revision_tooltip')}
                aria-haspopup="menu"
                aria-expanded={versionMenuOpen}
                className="flex items-center gap-2 rounded-md border px-2.5 py-1.5 transition-colors hover:bg-slate-50 disabled:cursor-default disabled:hover:bg-white"
                style={{ borderColor: '#E2E8F0', backgroundColor: '#FFFFFF' }}
                data-version-trigger
              >
                <span className="font-mono text-[11px] font-medium text-slate-500">{currentVersion}</span>
                {canViewVersions !== false && (
                  <svg width="9" height="9" viewBox="0 0 10 10" className="text-slate-500"><polygon points="1,3 9,3 5,8" fill="currentColor"/></svg>
                )}
              </button>

              {versionMenuOpen && canViewVersions !== false && (
                <div
                  role="menu"
                  className="absolute left-0 z-30 flex flex-col rounded-lg bg-white p-1.5"
                  style={{ top: '100%', marginTop: 6, minWidth: 240, maxHeight: 320, overflowY: 'auto', border: '1px solid #E2E8F0', boxShadow: '0 8px 20px rgba(15,23,42,0.10)' }}
                  data-version-menu
                >
                  {/* --- Create new version — explicit snapshot ----------------
                       First in the menu so it's reachable without scrolling
                       past a long version list. Section saves mutate the
                       current version in place. This button is one of the
                       three sanctioned ways to create a new DocumentVersion
                       row (the other two happen on review-bounce and section
                       restore). */}
                  {!createVersionFormOpen && canEditDocument && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setCreateVersionFormOpen(true)}
                      className="mb-1 rounded border-b border-slate-100 px-3 py-2 text-left text-[12px] font-semibold text-emerald-700 hover:bg-emerald-50"
                      data-version-create
                    >{t('page.document_editor.create_new_version')}</button>
                  )}
                  {createVersionFormOpen && (
                    <form
                      onSubmit={e => { e.preventDefault(); createVersion.mutate() }}
                      className="mb-1 flex flex-col gap-2 border-b border-slate-100 px-3 py-3"
                      data-version-create-form
                    >
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.document_editor.label_field')}</span>
                        <select
                          value={newVersionLabel}
                          onChange={e => setNewVersionLabel(e.currentTarget.value as 'Draft' | 'For Review' | 'Final')}
                          className="rounded-md border border-slate-300 px-2 py-1 text-[12px]"
                          disabled={createVersion.isPending}
                        >
                          <option value="Draft">{t('page.document_editor.version_label_draft')}</option>
                          <option value="For Review">{t('page.document_editor.version_label_for_review')}</option>
                          <option value="Final">{t('page.document_editor.version_label_final')}</option>
                        </select>
                      </label>
                      <label className="flex flex-col gap-1">
                        <span className="font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-500">{t('page.document_editor.note_optional_field')}</span>
                        <textarea
                          value={newVersionNote}
                          onChange={e => setNewVersionNote(e.currentTarget.value)}
                          rows={2}
                          maxLength={500}
                          placeholder={t('page.document_editor.version_note_placeholder')}
                          className="rounded-md border border-slate-300 p-2 text-[12px]"
                          disabled={createVersion.isPending}
                        />
                      </label>
                      {createVersion.isError && (
                        <p className="text-[11px] text-rose-600" role="alert">
                          {t('page.document_editor.create_version_error')}
                        </p>
                      )}
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => { setCreateVersionFormOpen(false); setNewVersionNote('') }}
                          disabled={createVersion.isPending}
                          className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-[12px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >{t('button.cancel')}</button>
                        <button
                          type="submit"
                          disabled={createVersion.isPending}
                          className="rounded-md bg-emerald-600 px-2.5 py-1 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:bg-slate-300"
                        >{createVersion.isPending ? t('page.document_editor.creating') : t('page.document_editor.create')}</button>
                      </div>
                    </form>
                  )}

                  <p className="px-3 pb-1 pt-1.5 font-mono text-[10px] font-semibold uppercase tracking-widest text-slate-400">{t('page.document_editor.versions_heading')}</p>
                  {versions.length === 0 && (
                    <p className="px-3 py-2 text-[12px] text-slate-500">{t('page.document_editor.only_current_version')}</p>
                  )}
                  {versions.map(v => (
                    <button
                      key={v.id}
                      type="button"
                      role="menuitem"
                      disabled={v.isCurrent}
                      onClick={() => compareWith(v.versionNumber)}
                      title={v.isCurrent
                        ? t('page.document_editor.version_current_tooltip')
                        : t('page.document_editor.version_compare_tooltip', { from: v.versionNumber, to: currentVersion })}
                      className="flex items-center justify-between gap-3 rounded px-3 py-2 text-left transition-colors hover:bg-slate-50 disabled:cursor-default disabled:hover:bg-transparent"
                      data-version-option={v.versionNumber}
                    >
                      <span className="flex flex-col">
                        <span className="font-mono text-[12px] font-semibold text-slate-800">{v.versionNumber} <span className="font-sans font-normal text-slate-500">· {v.label}</span></span>
                        <span className="text-[11px] text-slate-400">{new Date(v.createdAt).toLocaleString()}</span>
                      </span>
                      {v.isCurrent
                        ? <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">{t('page.document_editor.version_current_badge')}</span>
                        : <span className="text-[11px] font-semibold text-blue-600">{t('page.document_editor.version_compare_action')}</span>}
                    </button>
                  ))}
                  {versions.length > 1 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={openCompareVersions}
                      className="mt-1 rounded border-t border-slate-100 px-3 py-2 text-left text-[12px] font-semibold text-blue-700 hover:bg-slate-50"
                      data-version-compare-previous
                    >{t('page.document_editor.compare_with_previous', { previous: previousVersion, current: currentVersion })}</button>
                  )}
                </div>
              )}
            </div>
            {documentId && <MyRaciRole documentId={documentId} />}
          </div>

          {/* Right: autosave + presence + Save + Submit */}
          <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-x-3.5 gap-y-2">
            <div className="flex items-center gap-1.5 whitespace-nowrap text-xs text-slate-500" title={t('page.document_editor.sync_status_tooltip')}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: isRefetching ? '#F59E0B' : '#16A34A' }} />
              {isRefetching
                ? t('page.document_editor.syncing')
                : dataUpdatedAt
                  ? t('page.document_editor.synced_at', { time: new Date(dataUpdatedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) })
                  : t('page.document_editor.not_synced')}
            </div>

            {/* Presence stack — real-time via /documents/:id/presence +
                 Socket.io presence:changed. */}
            {documentId && <PresenceStack documentId={documentId} currentUserId={currentUser?.id} currentUserName={currentUser?.name} />}

            <button
              type="button"
              onClick={() => {
                // Broad refresh — the document body + every side panel keyed
                // off this documentId (comments, sources, references, section
                // history, stage, signatures, checklist, presence, AI history,
                // audit). Individual panels keep their own React Query sub-
                // scriptions, so invalidating here fans out without needing
                // each panel to subscribe to a global tick. The document body
                // refetch is awaited inside refetchDocument(); the other keys
                // use fire-and-forget invalidation so the UI starts refreshing
                // in parallel.
                void refetchDocument()
                const keys: readonly unknown[][] = [
                  ['comments',          documentId],
                  ['project-comments'],
                  ['document-sources',  documentId],
                  ['references',        documentId],
                  ['tlf',               documentId],
                  ['section-history',   documentId],
                  ['document-stage',    documentId],
                  ['signature-chains',  documentId],
                  ['checklist',         documentId],
                  ['presence',          documentId],
                  ['ai-history',        documentId],
                  ['ai-chat',           documentId],
                  ['audit',             documentId],
                  ['document-raci',     documentId],
                ]
                for (const key of keys) {
                  void qc.invalidateQueries({ queryKey: key })
                }
              }}
              disabled={isRefetching}
              title={t('page.document_editor.sync_button_tooltip')}
              className="rounded-md border border-slate-200 bg-white px-3.5 py-2 text-[13px] font-semibold text-slate-900 hover:bg-slate-50 transition-colors disabled:cursor-wait disabled:opacity-60"
              data-action="sync-document"
            >
              {isRefetching ? t('page.document_editor.syncing') : t('page.document_editor.sync')}
            </button>
            {/* In review, in QC or QC released: the lead author sends it to QC and then to approval (QcStepActions). */}
            {(document.status === 'in-review' || document.status === 'in-qc' || document.status === 'qc-released') && documentId ? (
              <QcStepActions
                documentId={documentId}
                projectId={projectId}
                document={document}
                rows={raciRows}
                userId={currentUser?.id}
                openCommentCount={openCommentCount}
                onOpenRaci={() => setActivePanel('raci')}
                fallback={
                  <button
                    type="button"
                    disabled
                    title={t('page.document_editor.submitted_button_tooltip')}
                    className="cursor-not-allowed rounded-md border border-amber-200 bg-amber-50 px-3.5 py-2 text-[13px] font-semibold text-amber-800"
                    data-submitted
                  >
                    {t('page.document_editor.submitted_for_review_button')}
                  </button>
                }
              />
            ) : canEditDocument && iSubmittedMyPart ? (
              <button
                type="button"
                disabled
                title={otherAuthorsPending.length > 0 ? t('page.document_editor.you_submitted_waiting', { names: otherAuthorsPending.join(', ') }) : undefined}
                className="cursor-not-allowed rounded-md border border-green-200 bg-green-50 px-3.5 py-2 text-[13px] font-semibold text-green-800"
                data-submitted-by-you
              >
                {/* After QC the lead author sent it to approval (Send to approval): say so, not "for review". */}
                {document.status === 'pending-signature' && isLeadAuthor(document, raciRows, currentUser?.id)
                  ? t('page.document_editor.you_submitted_approval_button')
                  : t('page.document_editor.you_submitted_button')}
              </button>
            ) : canEditDocument && (
              <button
                type="button"
                onClick={handleSubmitForReview}
                disabled={openCommentCount > 0}
                title={openCommentCount > 0 ? t('page.document_editor.open_comments_button_title') : undefined}
                className="rounded-md bg-blue-600 px-3.5 py-2 text-[13px] font-semibold text-white hover:bg-blue-700 transition-colors disabled:cursor-not-allowed disabled:bg-slate-300 disabled:hover:bg-slate-300"
              >
                {t('page.document_editor.submit_for_review')}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Open comments block submitting: the Author resolves them first. */}
      {canEditDocument && document.status !== 'in-review' && !iSubmittedMyPart && openCommentCount > 0 && (
        <div
          role="alert"
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-200 bg-amber-50 px-6 py-2 text-[13px] text-amber-900"
          data-open-comments-block
        >
          <span aria-hidden="true" className="font-bold">!</span>
          <span className="font-semibold">{t('page.document_editor.open_comments_block', { count: openCommentCount })}</span>
          <button
            type="button"
            onClick={() => setActivePanel('comments')}
            className="font-semibold text-blue-700 underline hover:text-blue-800"
          >{t('page.document_editor.open_comments_view')}</button>
        </div>
      )}

      {/* The AI provider isn't set up and the placeholder drafter is on (dev/CI): say so (CW-095). */}
      {aiDraft.data?.aiStubMode && (
        <div
          role="status"
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-rose-200 bg-rose-50 px-6 py-2 text-[13px] text-rose-900"
          data-ai-stub-banner
        >
          <span aria-hidden="true" className="font-bold">!</span>
          <span className="font-semibold">{t('page.document_editor.ai_stub_heading')}</span>
          <span>{t('page.document_editor.ai_stub_body')}</span>
        </div>
      )}

      {/* Awaiting signature / signed / project closed: locked for authoring. */}
      {authoringLock && authoringLockKey !== 'in-review' && (
        <div
          role="status"
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-200 bg-amber-50 px-6 py-2 text-[13px] text-amber-900"
          data-authoring-locked-banner
        >
          <span aria-hidden="true" className="font-bold">🔒</span>
          <span className="font-semibold">{t('page.document_editor.read_only_prefix', { short: authoringLock.short })}</span>
          <span>{authoringLock.note}</span>
        </div>
      )}

      {/* Submitted state: the document is with the reviewers and locked for authoring. */}
      {authoringLockKey === 'in-review' && (
        <div
          role="status"
          className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-amber-200 bg-amber-50 px-6 py-2 text-[13px] text-amber-900"
          data-submitted-banner
        >
          <span aria-hidden="true" className="font-bold">✓</span>
          {reviewFinished ? (
            <span className="font-semibold">
              {openCommentCount > 0
                ? t('page.document_editor.review_done_open_comments', { count: openCommentCount })
                : t('page.document_editor.review_done_ready_qc')}
            </span>
          ) : (<>
            <span className="font-semibold">{t('page.document_editor.submitted_for_review_heading')}</span>
            <span>{t('page.document_editor.submitted_for_review_body')}</span>
          </>)}
        </div>
      )}

      {/* ============ Three-panel row ============ */}
      <div className="flex flex-1 min-h-0">

        <SectionNavigator
          sections={document.sections}
          documentId={documentId ?? undefined}
          canEditTbds={canEditDocument === true && !authoringLock}
          tbdLockNote={authoringLock?.note}
          aiConfidenceBySectionId={aiSectionsByKey}
          headingFlags={headingFlagMap}
          onHeadingFlag={(id) => { setHeadingPanelSection(id); setActiveSection(id); setActivePanel('heading-redraft') }}
        />

        {/* Editor pane — split: section content column + right panel column.
            Toolbar and AI prompt dock span full editor-pane width; the
            scrollable content + panel are side-by-side within the middle
            band so content narrows (text wraps) instead of being hidden
            when the panel opens. */}
        <div className="relative flex min-w-0 flex-1 flex-col bg-white">
          <EditorToolbar editor={editor} ichApplicable={ichApplicable} documentType={document?.type} canViewChecklist={canViewChecklist} aiChatAllowed={aiChatAllowed} voiceNotesAllowed={aiChatAllowed} canViewSources={canViewSources} editable={canEditSection} documentId={documentId ?? undefined} />

          {/* Split row — content column (scrollable + AI prompt dock
              stacked) + optional right panel column (fixed width,
              draggable). Panel extends full split-row height so the chat
              reaches the bottom of the editor pane. */}
          <div className="flex min-h-0 flex-1">

          {/* Content column — scrollable section content on top + the AI
              prompt dock pinned to the bottom. Confined to this column so
              the dock doesn't stretch under the chat panel. */}
          <div className="flex min-w-0 flex-1 flex-col">
          <div ref={sectionContentRef} onClick={onSectionContentClick}
            onMouseMove={e => { e.currentTarget.style.cursor = referenceAtPoint(citationRangesRef.current, e.clientX, e.clientY) || referenceAtPoint(sectionLinkRangesRef.current, e.clientX, e.clientY) ? 'pointer' : '' }}
            className="flex-1 overflow-y-auto px-12 pt-6 pb-8" data-section-content>
            {/* The document's text in its template's font (useTemplateFont). */}
            <div className={`flex max-w-[760px] flex-col ${templateFont.className ?? ''}`} style={templateFont.style}>
              {activeSectionData ? (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-[22px] font-bold tracking-tight" data-doc-heading>
                      {activeSectionData.number} {activeSectionData.title}
                    </h2>
                    {/* sPM-autosave — status pill reflects the SectionLock
                        (owned / foreign) and the autosave status (dirty /
                        saving / saved / error). Lives inline next to the
                        section title so writers always know whether their
                        changes are being persisted. */}
                    <SectionAutosaveStatus
                      lockMode={sectionLock.mode}
                      holder={sectionLock.holder}
                      holderName={sectionLock.holder ? (usersById.get(sectionLock.holder.userId)?.name ?? undefined) : undefined}
                      status={autosave.status}
                      lastSavedAt={autosave.lastSavedAt}
                      readOnlyReason={authoringLock?.short}
                    />
                    {sectionChangedBy && (
                      <span role="alert" className="text-[12px] font-medium text-amber-700">
                        {sectionChangedBy.name
                          ? t('page.document_editor.section_changed_by', { name: sectionChangedBy.name })
                          : t('page.document_editor.section_changed')}
                      </span>
                    )}
                    {/* Section edit history — per section (sPM-section-history).
                        Opens the right-rail SectionHistoryPanel listing manual +
                        AI edits + reverts, with per-row Revert. Icon is a
                        counter-clockwise arrow so it reads as "undo / revert"
                        and is visually distinct from the Audit Trail shield
                        in the toolbar above. */}
                    <button
                      type="button"
                      onClick={() => setActivePanel('history')}
                      data-panel-trigger
                      title={t('page.document_editor.section_edit_history_tooltip')}
                      aria-label={t('page.document_editor.section_edit_history_aria')}
                      className="flex items-center justify-center rounded-md border border-slate-300 bg-white p-1.5 text-slate-500 hover:bg-slate-50 hover:text-slate-700"
                    >
                      <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M3 7 A4 4 0 1 0 4.4 4.1" />
                        <polyline points="2.2,2.4 2.2,4.6 4.4,4.6" />
                      </svg>
                    </button>
                    {/* Section status (complete / in-progress / not-started) is
                        now auto-derived on save from the content: full when
                        there's real text and no [TBD: ...] placeholders, in-
                        progress when text is present but placeholders remain,
                        not-started when empty. The old Mark complete / Reopen
                        button has been retired — the e-sig gate independently
                        scans HTML for the same signals, so the counter on the
                        Sections tab, the progress bar, and the "ready to sign"
                        guard all converge on one source of truth: the content
                        itself. */}
                    {sectionIsComplete && (
                      <span
                        className="inline-flex items-center gap-1 rounded-md border border-green-200 bg-green-50 px-2 py-1 text-[11px] font-semibold text-green-700"
                        data-section-complete-badge
                        title={t('page.document_editor.section_auto_complete_tooltip', { defaultValue: 'Complete — no placeholders remain' })}
                      >
                        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="2,6.4 4.6,9 10,3.2" />
                        </svg>
                        {t('page.document_editor.section_complete_badge', { defaultValue: 'Complete' })}
                      </span>
                    )}
                  </div>
                  {/* Section meta — demoted from the pre-f196934 bottom bar so
                      the AI prompt dock owns the bottom of the pane. Lives
                      inline under the title. */}
                  <p className="mt-1 overflow-hidden truncate whitespace-nowrap text-[11px] text-slate-500" data-section-meta>
                    {(() => {
                      // This section's own last save (and who made it) — not the whole document's.
                      const editedDate = activeSectionData.lastEditedAt
                        ? new Date(activeSectionData.lastEditedAt).toLocaleString('en-GB', {
                            day: '2-digit', month: 'short', year: 'numeric',
                            hour: '2-digit', minute: '2-digit',
                          })
                        : null
                      const edited = editedDate
                        ? (activeSectionData.lastEditedByName
                            ? t('page.document_editor.last_edited_by', { date: editedDate, name: activeSectionData.lastEditedByName })
                            : t('page.document_editor.last_edited', { date: editedDate }))
                        : t('page.document_editor.not_edited_yet')
                      const refs = sectionReferences.length
                        ? t('page.document_editor.source_references', { count: sectionReferences.length })
                        : null
                      return [activeSectionData.status, refs, edited].filter(Boolean).join(' · ')
                    })()}
                  </p>

                  {/* sPM-autosave — no more Edit / Save / Discard buttons.
                      The editor is always mounted; `editable` tracks the
                      SectionLock. Save status + lock state are reflected by
                      the SectionAutosaveStatus pill on the title row above. */}
                  {isLockedByOther && (
                    <div
                      role="status"
                      className="mt-3 flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-900"
                      data-section-lock-banner
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" className="mt-0.5 flex-none">
                        <rect x="3" y="6.4" width="8" height="5.4" rx="1" />
                        <path d="M4.6 6.4 V4.4 a2.4 2.4 0 0 1 4.8 0 V6.4" />
                      </svg>
                      <span>
                        <b>{t('page.document_editor.read_only_label')}</b>{' '}
                        {(() => {
                          const name = sectionLock.holder ? usersById.get(sectionLock.holder.userId)?.name : null
                          return name
                            ? t('page.document_editor.named_user_editing_section', { name })
                            : t('page.document_editor.another_writer_editing_section')
                        })()}{' '}
                        {t('page.document_editor.lock_releases_hint', { seconds: Math.max(1, sectionLock.holder?.expiresInSeconds ?? 90) })}
                      </span>
                    </div>
                  )}
                  <div className="mt-4" data-section-editor>
                    <EditorContent editor={editor} />
                  </div>
                  {!activeSectionData.contentHtml && !canEditSection && !isLockedByOther && (
                    <p className="mt-2 text-[14px] italic text-slate-400">
                      {t('page.document_editor.section_empty')}
                    </p>
                  )}
                </>
              ) : document.sections.length === 0 ? (
                <ApplyTemplateSections
                  documentId={document.id}
                  status={document.status}
                  canApply={canEditDocument === true || currentUser?.role === 'pm'}
                />
              ) : (
                <p className="mt-4 text-[14px] text-slate-400">
                  {t('page.document_editor.select_section_prompt')}
                </p>
              )}
            </div>
          </div>

          {/* AI prompt dock — pinned to the bottom of the CONTENT COLUMN
              (not the editor pane) so the chat panel to the right can
              extend full height past the dock. Hidden while the AI Chat
              panel is open so the user never sees two prompt inputs at
              once; AI Help has no prompt input of its own, so the dock
              stays visible when Help is open. */}
          {aiChatAllowed && activeSectionData && documentId && activePanel !== 'ai' && !authoringLock && (
            <div className="flex-none border-t border-slate-200 bg-white px-12 py-3" data-section-ai-prompt-dock>
              <div className="max-w-[760px]">
                {/* key: a suggestion or a highlighted passage belongs to one section */}
                <SectionAIPrompt
                  key={activeSectionData.id}
                  documentId={documentId}
                  sectionId={activeSectionData.id}
                  currentHtml={draftContent}
                  editor={editor}
                  canEditSection={canEditSection}
                  cannotEditReason={cannotEditReason}
                  lockedByOther={isLockedByOther}
                  onLocked={sectionLock.reacquire}
                  onAccept={(html, model, aiCallRecordId) => {
                    // sPM-autosave — set content, flag AI model for the next
                    // autosave fire, and nudge the debounce. editable is
                    // already true because the user holds the lock; no mode
                    // toggle to perform.
                    editor?.commands.setContent(html, { emitUpdate: false })
                    setDraftContent(html)
                    setAiEditModel(model)
                    aiCallRecordRef.current = aiCallRecordId ?? null
                    autosave.markDirty()
                  }}
                />
              </div>
            </div>
          )}
          </div>

          {/* Right panel — in-flow split sibling of the content column.
              The content column (flex-1) shrinks horizontally when this
              opens so section text wraps narrower and stays visible
              alongside the panel. SectionNav outside the editor pane
              keeps its natural width either way. */}
          {activePanel !== null && (
            <div
              ref={rightPanelRef}
              className="relative flex flex-none flex-col border-l border-slate-200"
              style={{
                width:           panel.width,
                maxWidth:        '100%',
                backgroundColor: (activePanel === 'traceability' || activePanel === 'sources' || activePanel === 'checklist' || activePanel === 'raci' || activePanel === 'audit' || activePanel === 'review-assignment' || activePanel === 'ich-e3' || activePanel === 'meddra' || activePanel === 'protocol-metadata' || activePanel === 'heading-redraft' || activePanel === 'ai-instructions') ? '#FFFFFF' : '#F8FAFC',
              }}
            >
            {/* Drag handle on the left edge: drag to resize, double-click to expand/shrink */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('page.document_editor.resize_panel_aria')}
              title={t('page.document_editor.resize_panel_tooltip')}
              onMouseDown={e => { e.preventDefault(); panel.startDrag() }}
              onDoubleClick={togglePanelExpanded}
              className="absolute inset-y-0 -left-1 z-10 w-2 cursor-ew-resize transition-colors hover:bg-blue-300/60"
              style={panelDragging ? { backgroundColor: 'rgba(147,197,253,0.7)' } : undefined}
            />
            {/* Panel header (48px) */}
            <div className="flex h-12 flex-none items-center gap-2 border-b border-slate-200 px-4">
              {activePanel === 'voice' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <rect x="5" y="1.6" width="4" height="6.6" rx="2"/>
                    <path d="M3.4 7.2a3.6 3.6 0 0 0 7.2 0"/>
                    <line x1="7" y1="10.4" x2="7" y2="12.4" strokeLinecap="round"/>
                    <line x1="4.4" y1="13" x2="9.6" y2="13" strokeLinecap="round"/>
                  </svg>
                </span>
              )}
              {activePanel === 'checklist' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <rect x="1.2" y="1.8" width="3.6" height="3.6" rx="0.9"/>
                    <rect x="1.2" y="8.2" width="3.6" height="3.6" rx="0.9"/>
                    <line x1="6.2" y1="3.5" x2="12.8" y2="3.5"/>
                    <line x1="6.2" y1="9.9" x2="12.8" y2="9.9"/>
                  </svg>
                </span>
              )}
              {activePanel === 'audit' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <circle cx="7" cy="7" r="5.4"/>
                    <line x1="7" y1="4" x2="7" y2="7.4" strokeLinecap="round"/>
                    <line x1="7" y1="7.4" x2="9.6" y2="7.4" strokeLinecap="round"/>
                  </svg>
                </span>
              )}
              {activePanel === 'review-assignment' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <polygon points="1.6,7 12.4,2 9.6,12" strokeLinejoin="round"/>
                  </svg>
                </span>
              )}
              {activePanel === 'ich-e3' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3">
                    <rect x="1.2" y="1.8" width="3.6" height="3.6" rx="0.9"/>
                    <rect x="1.2" y="8.2" width="3.6" height="3.6" rx="0.9"/>
                    <rect x="6.2" y="2.9" width="6.6" height="1.3" rx="0.65" fill="currentColor" stroke="none"/>
                    <rect x="6.2" y="9.3" width="6.6" height="1.3" rx="0.65" fill="currentColor" stroke="none"/>
                  </svg>
                </span>
              )}
              {activePanel === 'meddra' && (
                <span className="flex flex-none" style={{ color: '#2563EB' }}>
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                    <circle cx="6" cy="6" r="4.2" fill="none" stroke="currentColor" strokeWidth="1.4"/>
                    <rect x="8.9" y="9.6" width="4.4" height="1.4" rx="0.7" transform="rotate(45 8.9 9.6)" fill="currentColor"/>
                  </svg>
                </span>
              )}
              <h3 className="text-sm font-bold text-slate-900">{t(`page.document_editor.${PANEL_TITLE_KEYS[activePanel]}`)}</h3>
              {activePanel === 'sources' && linkedSources && (
                <span className="rounded-full bg-slate-200 px-1.5 text-[10px] font-bold text-slate-700" data-sources-panel-count>{linkedSources.items.length}</span>
              )}
              {/* Hidden for now: hard-coded "claude-sonnet" label, not the real model.
              {activePanel === 'ai' && (
                <span
                  className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-500"
                  style={{ borderColor: '#E2E8F0', backgroundColor: '#F1F5F9' }}
                >
                  claude-sonnet
                </span>
              )}
              */}
              <div className="flex-1" />
              {/* Expand button — hidden for now (QA request); drag the left edge or double-click it to resize instead.
              <button
                type="button"
                onClick={togglePanelExpanded}
                aria-label={panelExpanded ? 'Shrink panel' : 'Expand panel'}
                title={panelExpanded ? 'Shrink panel' : 'Expand panel'}
                className="flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 transition-colors"
              >
                {panelExpanded ? (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M7.5 1.5v3h3M4.5 10.5v-3h-3M7.5 4.5l3-3M4.5 7.5l-3 3"/>
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M7 1.5h3.5V5M5 10.5H1.5V7M10.5 1.5L7 5M1.5 10.5L5 7"/>
                  </svg>
                )}
              </button>
              */}
              <button
                type="button"
                onClick={() => setActivePanel(null)}
                aria-label={t('page.document_editor.close_panel_aria')}
                className="flex h-6 w-6 items-center justify-center rounded-md text-slate-500 hover:bg-slate-100 transition-colors"
              >
                ✕
              </button>
            </div>

            {/* Panel body — real panel per mode; placeholder for not-yet-built modes */}
            {activePanel === 'voice' && documentId && (
              <VoiceNotePanel
                documentId={documentId}
                initialSectionId={activeSection}
              />
            )}
            {(activePanel === 'checklist' || activePanel === 'ich-e3') && documentId && (
              <ChecklistHub
                documentId={documentId}
                tab={activePanel === 'ich-e3' ? 'ich-e3' : checklistGuidelinesTab ? 'guidelines' : 'inputs'}
                onTabChange={t => { setChecklistGuidelinesTab(t === 'guidelines'); setActivePanel(t === 'ich-e3' ? 'ich-e3' : 'checklist') }}
                showIch={ichApplicable}
                lockReason={authoringLock?.short ?? null}
              />
            )}
            {activePanel === 'raci' && documentId && projectId && (
              <RaciEditor
                projectId={projectId}
                documentId={documentId}
                documentStatus={document?.status ?? 'not_started'}
                editable={document?.status !== 'signed'}
                onChanged={() => qc.invalidateQueries({ queryKey: documentRaciKey(documentId) })}
                className="h-full overflow-y-auto p-4"
              />
            )}
            {activePanel === 'audit' && documentId && (
              <AuditTrailPanel
                documentId={documentId}
                section={activeSectionData ? { id: activeSectionData.id, number: activeSectionData.number, title: activeSectionData.title } : null}
              />
            )}
            {activePanel === 'review-assignment' && documentId && projectId && (
              <ReviewAssignmentPanel
                documentId={documentId}
                projectId={projectId}
                onClose={() => setActivePanel(null)}
              />
            )}
            {activePanel === 'meddra' && documentId && (
              <MedDRAPanel documentId={documentId} />
            )}
            {activePanel === 'comments' && documentId && (
              <CommentsPanel
                documentId={documentId}
                sections={document?.sections ?? []}
                activeSectionId={activeSection}
                focusCommentId={focusCommentId}
                scopeToSection
              />
            )}
            {activePanel === 'sources' && canViewSources === true && documentId && projectId && (
              <DocumentSourcesPanel documentId={documentId} projectId={projectId} />
            )}
            {aiChatAllowed && activePanel === 'ai' && documentId && (
              <AIChatPanel
                key={activeSection}
                documentId={documentId}
                currentHtml={draftContent}
                sectionId={activeSection}
                sectionLabel={activeSectionData ? `${withSectionMark(activeSectionData.number)} ${activeSectionData.title}` : undefined}
                editor={editor}
                canEditSection={canEditSection}
                cannotEditReason={cannotEditReason}
                onAcceptSuggestion={(html, model, range, aiCallRecordId) => {
                  // sPM-autosave — the editor is always editable when we hold
                  // the lock, so we can run the TipTap chain directly without
                  // the old edit-mode-toggle dance. We flush() the autosave
                  // immediately so the writer sees "Saved HH:MM" right away
                  // and so a 423/5xx on the save surfaces as an error pill
                  // instead of silently vanishing from the 2s debounce.
                  let next = html
                  if (range && editor && canEditSection) {
                    replacePassage(editor, range, html)
                    next = editor.getHTML()
                  } else if (editor && canEditSection) {
                    // Whole-section accept — mirror SectionAIPrompt's path.
                    // Without this the TipTap view stays stale (the writer
                    // sees "✓ Applied" in the chat but no change in the
                    // editor) until autosave round-trips, which looks like
                    // the formatting was dropped.
                    editor.commands.setContent(html, { emitUpdate: false })
                  }
                  setDraftContent(next)
                  setAiEditModel(model)
                  aiCallRecordRef.current = aiCallRecordId ?? null
                  // Flush instead of markDirty so the save fires on the next
                  // tick (after the setState above has propagated to the ref).
                  // Any error surfaces via autosave.lastError → the status pill.
                  requestAnimationFrame(() => { void autosave.flush() })
                }}
              />
            )}
            {activePanel === 'traceability' && canViewSources === true && documentId && projectId && (
              <SourceReferencesPanel
                documentId={documentId}
                projectId={projectId}
                sectionId={activeSection}
                sectionLabel={activeSectionData ? `${activeSectionData.number.startsWith('§') ? '' : '§'}${activeSectionData.number} ${activeSectionData.title}` : undefined}
                documentStatus={document?.status}
                projectClosed={project?.status === 'closed'}
                canInsertCitation={canEditSection}
                citationBlocked={isReferenceList(activeSectionData?.title ?? '') ? 'references_section' : cursorPlaced ? null : 'no_cursor'}
                citableIds={citableIds}
                citationNumberOf={source => citationNumber(source, document.sections, references)}
                onInsertCitation={insertCitation}
                onRemoveCitation={removeCitation}
                references={references}
                referenceTargets={citationMap}
              />
            )}
            {activePanel === 'history' && documentId && (
              <SectionHistoryPanel
                documentId={documentId}
                sectionId={activeSection}
                sectionLabel={activeSectionData ? `${withSectionMark(activeSectionData.number)} ${activeSectionData.title}` : undefined}
              />
            )}
            {activePanel === 'ai-help' && (
              <AIPromptHelpPanel documentType={document?.type} />
            )}
            {activePanel === 'tlf' && documentId && (
              <TlfPanel
                documentId={documentId}
                activeSectionId={activeSection}
                activeSectionLabel={activeSectionData ? `${withSectionMark(activeSectionData.number)} ${activeSectionData.title}` : undefined}
              />
            )}
            {activePanel === 'ai-drafting-report' && (
              <AiDraftingReportPanel status={aiDraft.data} loading={aiDraft.isLoading} documentId={documentId} sections={document?.sections} />
            )}
            {activePanel === 'ai-instructions' && documentId && (
              <AiInstructionsPanel
                documentId={documentId}
                canEdit={canEditAiInstructions && !(project?.status === 'closed' || (document && AUTHORING_LOCK_KEYS[document.status]))}
              />
            )}
            {activePanel === 'protocol-metadata' && documentId && (
              <ProtocolMetadataPanel
                documentId={documentId}
                onOpenSources={() => setActivePanel('traceability')}
              />
            )}
            {activePanel === 'heading-redraft' && documentId && (
              <HeadingRedraftPanel
                documentId={documentId}
                sectionId={headingPanelSection}
                flags={headingFlagsQuery.data}
                lockedReason={headingPanelSection === activeSection && isLockedByOther ? cannotEditReason : undefined}
                currentHtml={(headingPanelSection === activeSection ? draftContent : undefined)
                  ?? document.sections.find(s => s.id === headingPanelSection)?.contentHtml ?? ''}
                onSelect={(id) => { setHeadingPanelSection(id); setActiveSection(id) }}
                onClose={() => setActivePanel(null)}
                applyInEditor={(id, html, model, aiCallRecordId) => {
                  // The heading is open here and this user holds it: apply through the editor (as an AI Chat
                  // accept does) so live collaboration keeps the text; autosave saves it as AI-drafted.
                  if (id !== activeSection || !editor || !canEditSection) return false
                  editor.commands.setContent(html, { emitUpdate: false })
                  setDraftContent(html)
                  setAiEditModel(model)
                  aiCallRecordRef.current = aiCallRecordId
                  requestAnimationFrame(() => { void autosave.flush() })
                  return true
                }}
                onSaved={(id, html) => {
                  if (id !== activeSection || !editor) return
                  editor.commands.setContent(html, { emitUpdate: false })
                  setDraftContent(html)
                }}
              />
            )}
            {activePanel !== 'traceability' && activePanel !== 'sources' && activePanel !== 'voice' && activePanel !== 'checklist' && activePanel !== 'raci' && activePanel !== 'audit' && activePanel !== 'review-assignment' && activePanel !== 'ich-e3' && activePanel !== 'meddra' && activePanel !== 'comments' && activePanel !== 'ai' && activePanel !== 'history' && activePanel !== 'ai-help' && activePanel !== 'tlf' && activePanel !== 'ai-drafting-report' && activePanel !== 'protocol-metadata' && activePanel !== 'heading-redraft' && activePanel !== 'ai-instructions' && (
              <div className="flex-1 overflow-y-auto p-4">
                <p className="font-mono text-xs uppercase tracking-widest text-slate-400">{t('page.document_editor.placeholder')}</p>
                <p className="mt-2 text-sm text-slate-700">
                  {t('page.document_editor.panel_pending', { name: t(`page.document_editor.${PANEL_TITLE_KEYS[activePanel]}`) })}
                </p>
              </div>
            )}
          </div>
          )}
      </div>

      </div>
      </div>

      {/* Floating AI progress toast — bottom-right, non-blocking. Hides
          itself when the chain settles (complete / failed) or when the
          user dismisses. See AiDraftingProgressToast. */}
      {documentId && <AiDraftingProgressToast state={aiState} summary={aiDraft.summary} documentId={documentId} />}

      {/* Verbose AI provenance panel — opens from the header's AI debug
          button. Read-only JSON dump with a Copy button for support. */}
      {documentId && (
        <AiDebugPanel
          documentId={documentId}
          open={aiDebugOpen}
          onClose={() => setAiDebugOpen(false)}
        />
      )}
    </div>
  )
}
