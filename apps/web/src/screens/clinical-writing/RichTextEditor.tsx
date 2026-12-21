// Rich-text editor — Phase 2.1 (TipTap base) + Phase 2.3 (collab).
//
// Solo mode: StarterKit's history is on, content hydrates from the
// `content` prop, saves go via onChange → PATCH.
//
// Collab mode: when a `collab` provider is passed, we disable
// StarterKit history (Yjs replaces it) and mount the Collaboration +
// CollaborationCaret extensions. Content hydration flips off too — the
// Y.Doc becomes the source of truth and the sidecar's own hydration
// (from the API) seeds the shared doc.

import { useEditor, EditorContent, Mark, mergeAttributes } from '@tiptap/react'
import type { Editor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Link from '@tiptap/extension-link'
import Placeholder from '@tiptap/extension-placeholder'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import { Table } from '@tiptap/extension-table'
import { TableRow } from '@tiptap/extension-table-row'
import { TableHeader } from '@tiptap/extension-table-header'
import { TableCell } from '@tiptap/extension-table-cell'
import { useEffect, useRef } from 'react'
import i18n from '../../i18n'
import type { CollabProvider } from './useCollabProvider'

export { EditorContent }
export type { Editor }

interface User {
  name:   string
  color?: { fg: string; bg: string }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyExt = any

// Keeps <sup>, e.g. table-footnote letters. StarterKit has no superscript, so without this the letter was shown
// as ordinary text ("interviewp") and was saved that way once the section was edited.
const Superscript = Mark.create({
  name: 'superscript',
  parseHTML: () => [{ tag: 'sup' }],
  renderHTML: ({ HTMLAttributes }) => ['sup', mergeAttributes(HTMLAttributes), 0],
})

export function defaultExtensions(opts: {
  placeholder?: string | (() => string)
  collab?:      CollabProvider | null
  user?:        User
}): AnyExt[] {
  // When collab is active, Yjs owns history — the Collaboration
  // extension manages undo/redo and StarterKit's bundled undoRedo
  // conflicts (double-undo). TipTap v3 renamed `history` → `undoRedo`.
  const base: AnyExt[] = [
    StarterKit.configure({
      heading: { levels: [2, 3, 4] },
      ...(opts.collab ? { undoRedo: false } : {}),
    }),
    Underline,
    Superscript,
    Link.configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      HTMLAttributes: { rel: 'noopener noreferrer', class: 'text-blue-600 underline' },
    }),
    Placeholder.configure({
      placeholder: typeof opts.placeholder === 'function' ? opts.placeholder : (opts.placeholder ?? i18n.t('page.rich_text_editor.placeholder')),
    }),
    // Table + its row/header/cell children — clinical AI output often
    // returns tables (signatory blocks, dose-escalation grids, AE
    // summaries). Without these the HTML goes in but TipTap's schema
    // strips the table nodes and the writer sees just the cell text
    // flattened to paragraphs.
    Table.configure({ resizable: false, HTMLAttributes: { class: 'tiptap-table' } }),
    TableRow,
    TableHeader,
    TableCell,
  ]

  if (opts.collab) {
    base.push(
      Collaboration.configure({
        document: opts.collab.doc,
      }),
      CollaborationCaret.configure({
        provider: opts.collab.provider,
        user: {
          name:  opts.user?.name  ?? i18n.t('page.rich_text_editor.anonymous'),
          color: opts.user?.color?.fg ?? '#2563EB',
        },
      }),
    )
  }

  return base
}

interface UseRichTextEditorArgs {
  content:  string
  editable: boolean
  onChange?: (html: string) => void
  onBlur?:   (html: string) => void
  placeholder?: string
  collab?:  CollabProvider | null
  user?:    User
}

/**
 * TipTap doesn't auto-sync the editor DOM when the `content` prop
 * changes after mount. When the parent passes new content (e.g. the
 * user switches active section), we mirror it into the editor — but
 * only in SOLO mode. In collab mode, the Y.Doc is the source of
 * truth and the sidecar seeds it from the API when the room spawns.
 */
export function useRichTextEditor({
  content,
  editable,
  onChange,
  onBlur,
  placeholder,
  collab,
  user,
}: UseRichTextEditorArgs): Editor | null {
  // The placeholder follows the editable state without rebuilding the editor.
  const placeholderRef = useRef(placeholder)
  placeholderRef.current = placeholder
  const extensions = defaultExtensions({ placeholder: () => placeholderRef.current ?? i18n.t('page.rich_text_editor.placeholder'), collab, user })

  // Built once per collaboration room. Turning editing on or off (the section lock granted, lost or re-checked) is
  // done on this editor below: rebuilding it lost the writer's cursor.
  const editor = useEditor({
    extensions,
    // Only pass initial content in solo mode. In collab mode, Yjs
    // syncs the doc from the room; passing content here would race
    // with the first sync message.
    content: collab ? '' : content,
    editable,
    // A destroyed editor has no schema: getHTML() on it throws (it happens when the editor is
    // rebuilt for another collaboration room).
    onUpdate: ({ editor }) => { if (!editor.isDestroyed) onChange?.(editor.getHTML()) },
    onBlur:   ({ editor }) => { if (!editor.isDestroyed) onBlur?.(editor.getHTML()) },
    editorProps: {
      attributes: {
        class: 'tiptap-editor prose prose-sm max-w-none focus:outline-none font-serif leading-[1.8] text-[15px] text-slate-900 min-h-[320px]',
        spellcheck: 'true',
      },
    },
  }, [collab?.roomId])

  useEffect(() => {
    if (!editor || editor.isDestroyed || editor.isEditable === editable) return
    editor.setEditable(editable, false)
  }, [editor, editable])

  // Solo-mode-only hydration on external content change.
  const lastSetRef = useRef<string>(content)
  useEffect(() => {
    // `editor` can still be the old, destroyed one in the render where it is being rebuilt; the
    // effect runs again with the new one.
    if (!editor || editor.isDestroyed || collab) return
    if (lastSetRef.current === content) return
    if (editor.getHTML() === content) {
      lastSetRef.current = content
      return
    }
    // Keep the writer's cursor where it was (as near as the new text allows), not at the end of the section.
    const keepCursor = editor.isFocused ? editor.state.selection : null
    editor.commands.setContent(content, { emitUpdate: false })
    if (keepCursor) {
      const end = editor.state.doc.content.size
      editor.commands.setTextSelection({ from: Math.min(keepCursor.from, end), to: Math.min(keepCursor.to, end) })
    }
    lastSetRef.current = content
  }, [editor, content, collab])

  return editor
}
