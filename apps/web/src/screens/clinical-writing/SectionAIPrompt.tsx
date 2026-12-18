// AI prompt box pinned to the bottom of the section editor.
//
// Design (2026-10-21 iteration):
//   - Always visible — not gated to edit mode. If the user prompts while
//     viewing, we auto-enter edit mode so the output has somewhere to land.
//   - Single-line textarea that grows as the user types (max ~6 lines)
//   - Enter sends, Shift+Enter inserts a new line
//   - Selection-aware: if the user has highlighted text in the editor,
//     the AI edits ONLY that selection and the UI swaps it in place.
//     Otherwise the AI returns a revised whole section.
//   - Help button next to Send opens the AIPromptHelpPanel (right-rail,
//     doc-type-aware suggestions) which fills the prompt box on pick.
//
// API: POST /documents/:id/sections/:sectionId/ai-suggest
//   { intent: 'edit', customPrompt, currentContent, selectionText?, attachedSourceIds?, includeCitedSources? }
//   returns the suggestion and how it came out (AiAnswer.tsx shows it).
// Accept goes through POST /documents/ai-chat-messages/:id/accept, which puts the changed parts into the section as it
// is now, and refuses an incomplete answer or one written for an older text.
//
// AI follows editing rights: while another author holds the section, the prompt and Accept are off, with the reason.
//
// A revised passage replaces only the highlighted text, and only while that text is still there.

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { Editor } from '@tiptap/react'
import { api, ApiError } from '../../api/client'
import { documentsApi } from '../../api'
import { useDocumentStore } from '../../store'
import { useAiConfigured } from '../../hooks/useAiConfigured'
import type { AiAnswerDetails } from '../../api/documents'
import type { SuggestedPrompt } from '../../data/aiPromptLibrary'
import { AiAnswerNotes, AiIncomplete, AiSuggestionBody, changesNothing, findPassage, IncludeCitedSources, isLockedError, needsLook, refusalKey, replacePassage, sanitizeAiHtml, SuggestionRefused } from './AiAnswer'

interface AiEditResult extends Partial<AiAnswerDetails> {
  responseText: string
  model: string
  recordId: string
  scope?: 'selection' | 'section'
  messageId?: string | null
  cutOff?: boolean
}

interface Props {
  documentId: string
  sectionId:  string
  /** the section as it is in the editor right now, unsaved changes included */
  currentHtml: string
  /** TipTap editor instance — needed to read selection + apply selection-swap. */
  editor: Editor | null
  /** This user holds the section's lock. Without it nothing can be asked or accepted, as in the editor itself. */
  canEditSection: boolean
  /** Why it can't be edited right now. */
  cannotEditReason?: string
  /** Another author is in the section: the reason is shown next to the prompt. */
  lockedByOther: boolean
  /** The API says someone else has the section: check the lock again. */
  onLocked: () => void
  /** Caller applies the accepted HTML to the editor + draft content. */
  onAccept: (html: string, model: string, aiCallRecordId?: string) => void
}

export function SectionAIPrompt({ documentId, sectionId, currentHtml, editor, canEditSection, cannotEditReason, lockedByOther, onLocked, onAccept }: Props) {
  const { t } = useTranslation()
  // No AI set up on the server: the prompt stays visible but disabled, with the reason.
  const aiConfigured = useAiConfigured()
  const aiOff = !aiConfigured
  const blocked = aiOff || !canEditSection
  const readOnlyReason = cannotEditReason ?? t('page.ai_chat_panel.section_read_only')
  const [prompt, setPrompt] = useState('')
  const [result, setResult] = useState<{ html: string; model: string; recordId: string; instruction: string; scope: 'selection' | 'section'; range?: { from: number; to: number }; messageId: string | null; cutOff: boolean; answer: AiAnswerDetails } | null>(null)
  // Source attachments — paperclip picker. When any sources are selected
  // the request flips to scope='source' and the backend narrows the
  // attached-source context to just the chosen uploads. Replaces the
  // old section/document/source dropdown.
  const [attachedSourceIds, setAttachedSourceIds] = useState<string[]>([])
  const [includeCited, setIncludeCited] = useState(false)
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const activePanel  = useDocumentStore(s => s.activePanel)
  const setActivePanel = useDocumentStore(s => s.setActivePanel)
  const qc = useQueryClient()

  // Source documents linked to this document — populates the paperclip
  // picker. Falls back to empty when the endpoint 404s (new doc with no
  // sources yet). Mirrors AIChatPanel so the two surfaces share behaviour.
  const sourcesQ = useQuery({
    queryKey: ['document-sources', documentId],
    queryFn:  () => documentsApi.listDocumentSources(documentId),
    enabled:  !!documentId,
    staleTime: 30_000,
  })
  const availableSources = sourcesQ.data?.items ?? []
  const attachedSources  = availableSources.filter(s => attachedSourceIds.includes(s.uploadId))

  function toggleSource(uploadId: string) {
    setAttachedSourceIds(prev =>
      prev.includes(uploadId) ? prev.filter(id => id !== uploadId) : [...prev, uploadId],
    )
  }
  function clearAttachments() { setAttachedSourceIds([]) }
  // Captured editor selection — stored on textarea mouseDown so it survives
  // the focus moving away from the editor to the prompt input. TipTap's
  // internal selection state can collapse on blur; this gives us a stable
  // record of what the user had highlighted when they clicked the prompt.
  // Cleared after each successful send so stale ranges don't leak forward.
  const [savedSel, setSavedSel] = useState<{ from: number; to: number; text: string } | null>(null)

  // Capture before focus moves. mousedown fires BEFORE the browser transfers
  // focus to the textarea, so the editor's state.selection still reflects
  // what the user had highlighted. onPointerDown would also work; mousedown
  // is kept for broader browser consistency.
  const captureSelectionFromEditor = () => {
    if (!editor) return
    const { from, to } = editor.state.selection
    if (from === to) return                                             // nothing selected — don't overwrite a prior capture
    const text = editor.state.doc.textBetween(from, to, ' ', ' ').trim()
    if (text.length === 0) return
    setSavedSel({ from, to, text })
  }

  // Also subscribe to TipTap's selectionUpdate — any time the editor has
  // a non-collapsed selection, mirror it into savedSel. Catches keyboard-
  // only selections (shift+arrow) and situations where mousedown on the
  // dock wrapper fires too late (editor already blurred). Does NOT clear
  // on collapse — the user may click away to deselect visually but still
  // intend to prompt against the earlier selection; the Clear badge is
  // the explicit way to drop it.
  useEffect(() => {
    if (!editor) return
    const update = () => {
      const { from, to } = editor.state.selection
      if (from === to) return
      const text = editor.state.doc.textBetween(from, to, ' ', ' ').trim()
      if (text.length === 0) return
      setSavedSel({ from, to, text })
    }
    editor.on('selectionUpdate', update)
    return () => { editor.off('selectionUpdate', update) }
  }, [editor])

  // Listen for pick events fired by AIPromptHelpPanel. CustomEvent payload
  // = the prompt text to pre-fill. We don't auto-submit — give the user a
  // chance to tweak before sending.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ prompt: string }>).detail
      if (detail?.prompt) {
        setPrompt(detail.prompt)
        inputRef.current?.focus()
      }
    }
    document.addEventListener('ai-prompt-pick', handler)
    return () => document.removeEventListener('ai-prompt-pick', handler)
  }, [])

  // Auto-grow textarea: single line → up to ~6 lines of content.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    const max = 160  // ~6 lines @ ~26px
    el.style.height = `${Math.min(el.scrollHeight, max)}px`
  }, [prompt])

  const ask = useMutation({
    mutationFn: (vars: { instruction: string; selectionText: string | undefined; savedRange?: { from: number; to: number } }) => {
      // Scope + attachments mirror AIChatPanel's wiring: when the user
      // has clipped source docs, the request flips to scope='source'
      // and the attached ids go through so the backend narrows context
      // to just those uploads. Otherwise it falls back to the current
      // section (the prior default when the dropdown was still here).
      const hasAttachments = attachedSourceIds.length > 0
      return api.post<AiEditResult>(
        `/documents/${documentId}/sections/${encodeURIComponent(sectionId)}/ai-suggest`,
        {
          intent:         'edit',
          customPrompt:   vars.instruction,
          currentContent: currentHtml,
          scope:          hasAttachments ? 'source' : 'section',
          ...(vars.selectionText ? { selectionText: vars.selectionText } : {}),
          ...(hasAttachments ? { attachedSourceIds, includeCitedSources: includeCited } : {}),
        },
      )
    },
    onSuccess: (data, vars) => {
      const scope = data.scope ?? (vars.selectionText ? 'selection' : 'section')
      setResult({
        html:        sanitizeAiHtml(data.responseText),
        model:       data.model,
        recordId:    data.recordId,
        instruction: vars.instruction,
        scope,
        // Captured on mouseDown, before focus moved; the live selection may have collapsed since.
        range:       scope === 'selection' ? vars.savedRange : undefined,
        messageId:   data.messageId ?? null,
        cutOff:      data.cutOff === true,
        answer: {
          mode: data.mode ?? scope, cutOffAt: data.cutOffAt ?? null, changes: data.changes ?? [], warnings: data.warnings ?? [],
          sources: data.sources ?? [], selectionText: vars.selectionText ?? null,
        },
      })
      // Server also wrote user+assistant turns to the chat thread for this
      // (user, section). Refresh the AIChatPanel so it reflects the new
      // exchange immediately regardless of which surface the user looks at.
      qc.invalidateQueries({ queryKey: ['ai-chat', documentId, sectionId] })
      setPrompt('')
      // Clear the saved selection so it doesn't leak into the next prompt.
      setSavedSel(null)
    },
    onError: (err) => { if (isLockedError(err)) onLocked() },
  })

  // Prefer the mouseDown-captured range so a selection isn't lost the moment
  // the user clicks the prompt input. Falls back to the live editor state
  // when nothing was captured (e.g. the user used the keyboard to jump
  // straight to the prompt without clicking).
  const readSelection = (): { from: number; to: number; text: string } | null => {
    if (savedSel) return savedSel
    if (!editor) return null
    const { from, to } = editor.state.selection
    if (from === to) return null
    const text = editor.state.doc.textBetween(from, to, ' ', ' ').trim()
    return text.length === 0 ? null : { from, to, text }
  }

  const send = () => {
    const instruction = prompt.trim()
    if (!instruction || ask.isPending || blocked) return
    setResult(null)
    accept.reset()
    const sel = readSelection()
    ask.mutate({ instruction, selectionText: sel?.text, savedRange: sel ? { from: sel.from, to: sel.to } : undefined })
  }

  const accept = useMutation({
    mutationFn: async (r: NonNullable<typeof result>) => {
      // A passage goes back where it came from, or nowhere.
      const passage = r.scope === 'selection'
      if (passage && (!editor || !findPassage(editor, r.answer.selectionText ?? '', r.range))) throw new SuggestionRefused('selection_gone')
      const before = editor?.getHTML()
      const done = r.messageId ? await documentsApi.acceptAiChatMessage(r.messageId, currentHtml) : null
      // Typed while the request was on its way: don't overwrite it. Accept again.
      if (editor && editor.getHTML() !== before) throw new SuggestionRefused('section_changed')
      if (passage) {
        const range = findPassage(editor!, r.answer.selectionText ?? '', r.range)
        if (!range) throw new SuggestionRefused('selection_gone')
        replacePassage(editor!, range, r.html)
        onAccept(editor!.getHTML(), r.model, r.recordId)
      } else {
        onAccept(done?.html ?? r.html, r.model, r.recordId)
      }
    },
    onSuccess: () => {
      setResult(null)
      qc.invalidateQueries({ queryKey: ['ai-chat', documentId, sectionId] })
    },
    onError: (err) => { if (isLockedError(err)) onLocked() },
  })

  // The notice below says who has the section; an earlier "locked" refusal must not outlive it.
  const askLocked = isLockedError(ask.error), acceptLocked = isLockedError(accept.error)
  const resetAsk = ask.reset, resetAccept = accept.reset
  useEffect(() => {
    if (!lockedByOther) return
    if (askLocked) resetAsk()
    if (acceptLocked) resetAccept()
  }, [lockedByOther, askLocked, acceptLocked, resetAsk, resetAccept])

  const refusal = refusalKey(ask.error)
  const error = ask.isError
    ? refusal ? t(refusal) : ask.error instanceof ApiError
      ? ask.error.status === 429 ? t('page.section_ai_prompt.err_quota')
        : ask.error.status === 503 ? t('page.section_ai_prompt.err_unavailable')
          : t('page.section_ai_prompt.err_http', { status: ask.error.status })
      : t('page.section_ai_prompt.err_generic')
    : null

  const hasSelection = !!readSelection()
  const placeholder = hasSelection
    ? t('page.section_ai_prompt.placeholder_with_selection')
    : t('page.section_ai_prompt.placeholder_default')

  return (
    <div data-section-ai-prompt>
      {result && (
        <div className="mb-3 rounded-lg border border-blue-200 bg-blue-50/40" data-ai-edit-preview>
          <div className="flex items-center justify-between gap-2 border-b border-blue-100 px-4 py-2">
            <p className="min-w-0 truncate text-[11px] text-slate-600">
              <span className="font-semibold text-blue-800">{t('page.section_ai_prompt.ai_suggestion_label')}</span>
              <span className={`ml-2 rounded-full px-1.5 py-0.5 text-[10px] font-semibold uppercase ${result.scope === 'selection' ? 'bg-amber-50 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{result.scope === 'selection' ? t('page.section_ai_prompt.scope_selection_label') : t('page.section_ai_prompt.scope_section_label')}</span>
              <span className="ml-2 text-slate-500">{t('page.section_ai_prompt.scope_meta', { model: result.model, instruction: result.instruction })}</span>
            </p>
            <span className="flex-none rounded bg-blue-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-blue-700">{t('page.section_ai_prompt.preview_badge')}</span>
          </div>
          <div className="max-h-80 overflow-y-auto px-4 py-3 text-slate-800" data-ai-edit-html>
            {result.cutOff && <div className="mb-2"><AiIncomplete at={result.answer.cutOffAt} /></div>}
            {result.html
              ? <AiSuggestionBody html={result.html} answer={result.answer} />
              : <p className="text-[13px] italic text-slate-500">{t(result.scope === 'selection' && !result.cutOff ? 'component.ai_answer.passage_removed' : 'page.section_ai_prompt.no_content_returned')}</p>}
            <AiAnswerNotes answer={result.answer} />
          </div>
          {accept.isError && (
            <p role="alert" className="px-4 pb-2 text-xs text-red-700" data-ai-accept-error>
              {t(refusalKey(accept.error) ?? 'component.ai_answer.err_accept')}
            </p>
          )}
          <div className="flex items-center justify-end gap-2 border-t border-blue-100 px-4 py-2">
            <button type="button" onClick={() => { setResult(null); accept.reset(); inputRef.current?.focus() }} data-action="ai-edit-discard"
              className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
              {t('page.section_ai_prompt.discard')}
            </button>
            {!result.cutOff && !changesNothing(result.answer) && (
              <button type="button" disabled={(!result.html && result.scope !== 'selection') || accept.isPending || !canEditSection} title={canEditSection ? undefined : readOnlyReason} onClick={() => accept.mutate(result)} data-action="ai-edit-accept"
                className={`rounded-md px-3 py-1.5 text-xs font-semibold text-white disabled:cursor-not-allowed disabled:bg-slate-300 ${needsLook(result.answer) ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
                {needsLook(result.answer) ? t('component.ai_answer.accept_anyway')
                  : result.scope === 'selection' ? t('page.section_ai_prompt.replace_selection') : t('page.section_ai_prompt.accept_into_editor')}
              </button>
            )}
          </div>
        </div>
      )}

      {lockedByOther && (
        <p role="status" className="mb-2 rounded-md border border-warning-200 bg-warning-50 px-2 py-1 text-[11px] text-warning-900" data-ai-prompt-locked>
          {t('page.section_ai_prompt.locked_notice', { reason: readOnlyReason })}
        </p>
      )}
      {savedSel && canEditSection && (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-800" data-selection-badge>
          <span className="truncate">
            <strong>{t('page.section_ai_prompt.selected_label')}</strong> "{savedSel.text.length > 60 ? `${savedSel.text.slice(0, 60)}…` : savedSel.text}"
          </span>
          <button
            type="button"
            onClick={() => setSavedSel(null)}
            className="rounded px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 hover:bg-amber-100"
            aria-label={t('page.section_ai_prompt.clear_selection')}
          >{t('page.section_ai_prompt.clear')}</button>
        </div>
      )}
      {attachedSources.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1" data-ai-prompt-attachments>
          {attachedSources.map(s => (
            <span
              key={s.uploadId}
              className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] text-blue-800"
              title={s.fileName}
            >
              <PaperclipIcon />
              <span className="max-w-[160px] truncate">{s.title || s.fileName}</span>
              <button
                type="button"
                onClick={() => toggleSource(s.uploadId)}
                className="ml-0.5 rounded text-blue-600 hover:bg-blue-100"
                aria-label={t('page.section_ai_prompt.remove_attachment_aria', { name: s.fileName })}
              >×</button>
            </span>
          ))}
          {attachedSources.length > 1 && (
            <button
              type="button"
              onClick={clearAttachments}
              className="ml-1 rounded px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-slate-100"
            >{t('page.section_ai_prompt.clear')}</button>
          )}
          <IncludeCitedSources checked={includeCited} onChange={setIncludeCited} />
        </div>
      )}
      {/* True single-row layout — textarea + buttons share one line. Still
          grows vertically when the user Shift+Enters, but starts at a
          single row's height so the widget's resting state is minimal. */}
      <div
        // mousedown fires before focus moves. Catching it on the wrapper
        // means any click inside the prompt dock (textarea, scope chip,
        // help button, send button) captures the editor selection before
        // it collapses from focus loss.
        onMouseDown={captureSelectionFromEditor}
        className="flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3 py-1.5 shadow-sm focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-100"
      >
        <textarea
          ref={inputRef}
          value={prompt}
          onChange={e => setPrompt(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() }
            if (e.key === 'Escape' && activePanel === 'ai-help') { e.preventDefault(); setActivePanel(null) }
          }}
          rows={1}
          maxLength={2000}
          disabled={ask.isPending || blocked}
          placeholder={aiOff ? t('page.section_ai_prompt.ai_not_configured', { defaultValue: 'AI is not configured' }) : !canEditSection ? readOnlyReason : ask.isPending ? (hasSelection ? t('page.section_ai_prompt.placeholder_editing_selection') : t('page.section_ai_prompt.placeholder_editing_section')) : placeholder}
          aria-label={t('page.section_ai_prompt.input_aria')}
          title={aiOff ? t('page.section_ai_prompt.ai_not_configured_tooltip', { defaultValue: 'AI is not set up for this workspace. Contact your administrator.' }) : !canEditSection ? readOnlyReason : t('page.section_ai_prompt.input_tooltip')}
          data-ai-off={aiOff ? 'true' : undefined}
          data-field="ai-edit-prompt"
          className="block max-h-40 min-h-[28px] flex-1 resize-none border-0 bg-transparent py-1 text-[13px] text-slate-800 outline-none placeholder:text-muted-400 disabled:opacity-60"
        />
        {/* Paperclip — attach a linked source document. Mirrors the chat
            composer so the two surfaces behave the same. Disabled when
            the document has no linked sources (tooltip explains). */}
        <div className="relative" data-ai-prompt-attach-wrapper>
          <button
            type="button"
            onClick={() => setSourcePickerOpen(o => !o)}
            disabled={availableSources.length === 0 || ask.isPending || blocked}
            aria-label={t('page.section_ai_prompt.attach_source_aria')}
            aria-expanded={sourcePickerOpen}
            title={
              availableSources.length === 0
                ? t('page.section_ai_prompt.no_sources_linked')
                : t('page.section_ai_prompt.attach_source_tooltip', { attached: attachedSourceIds.length, available: availableSources.length })
            }
            className={`flex h-7 w-7 flex-none items-center justify-center rounded-lg border transition-colors ${
              attachedSourceIds.length > 0
                ? 'border-blue-200 bg-blue-50 text-blue-700'
                : 'border-slate-300 bg-white text-slate-500 hover:bg-slate-50'
            } disabled:cursor-not-allowed disabled:opacity-50`}
          >
            <PaperclipIcon />
          </button>
          {sourcePickerOpen && !blocked && availableSources.length > 0 && (
            <div
              className="absolute bottom-9 right-0 z-20 max-h-64 w-72 overflow-y-auto rounded-md border border-slate-200 bg-white p-2 shadow-lg"
              data-ai-prompt-source-picker
              onMouseDown={e => e.stopPropagation()}
            >
              <p className="mb-1 px-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                {t('page.section_ai_prompt.attach_source_header')}
              </p>
              <ul className="space-y-0.5">
                {availableSources.map(s => {
                  const checked = attachedSourceIds.includes(s.uploadId)
                  return (
                    <li key={s.uploadId}>
                      <label className={`flex cursor-pointer items-start gap-2 rounded px-2 py-1 text-[12px] ${checked ? 'bg-blue-50' : 'hover:bg-slate-50'}`}>
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSource(s.uploadId)}
                          className="mt-0.5 shrink-0"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-slate-900">{s.title || s.fileName}</span>
                          {s.category && (
                            <span className="block truncate text-[10px] text-slate-500">
                              {s.category}{s.version ? ` · v${s.version}` : ''}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
              <div className="mt-1 flex justify-end gap-1 border-t border-slate-100 pt-1">
                <button
                  type="button"
                  onClick={() => setSourcePickerOpen(false)}
                  className="rounded px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
                >{t('page.section_ai_prompt.done')}</button>
              </div>
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => setActivePanel(activePanel === 'ai-help' ? null : 'ai-help')}
          aria-label={t('page.section_ai_prompt.show_prompt_suggestions_aria')}
          title={t('page.section_ai_prompt.prompt_suggestions_tooltip')}
          data-ai-help-button
          className={`flex h-7 w-7 flex-none items-center justify-center rounded-lg border transition-colors ${activePanel === 'ai-help' ? 'border-blue-400 bg-blue-50 text-blue-700' : 'border-slate-300 bg-white text-slate-500 hover:bg-slate-50'}`}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="6.4" />
            <path d="M6.2 6.3a1.8 1.8 0 1 1 2.6 1.5c-.5.3-.8.6-.8 1.2" />
            <circle cx="8" cy="11.6" r="0.4" fill="currentColor" />
          </svg>
        </button>
        <button type="button" onClick={send} disabled={!prompt.trim() || ask.isPending || blocked} aria-label={t('page.section_ai_prompt.send_to_ai_aria')} title={!aiOff && !canEditSection ? readOnlyReason : t('page.section_ai_prompt.send_tooltip')} data-action="ai-edit-send"
          className="flex h-7 w-7 flex-none items-center justify-center rounded-lg bg-blue-600 text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300">
          {ask.isPending
            ? <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/40 border-t-white" aria-hidden="true" />
            : <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>}
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-red-700" data-ai-edit-error>{error}</p>}
    </div>
  )
}

// Export a helper the panel calls to pick a prompt — fires a DOM event the
// SectionAIPrompt listens for. Keeps the two components loosely coupled
// (no shared global state needed).
export function pickPrompt(p: SuggestedPrompt): void {
  document.dispatchEvent(new CustomEvent('ai-prompt-pick', { detail: { prompt: p.prompt } }))
}

// Paperclip glyph — mirrors AIChatPanel's inline SVG so the two
// composers look identical.
function PaperclipIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" />
    </svg>
  )
}
