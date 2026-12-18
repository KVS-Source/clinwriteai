// What the author sees about an AI suggestion, in the prompt box and in the chat panel: what it changes (before and
// after), whether it is complete, what to look at before accepting, and which source files it was given. Also the two
// steps both surfaces share when putting a suggestion into the section: cleaning its HTML and finding the passage again.

import { useTranslation } from 'react-i18next'
import type { Editor } from '@tiptap/react'
import { ApiError } from '../../api/client'
import type { AiAnswerDetails } from '../../api/documents'

// ------------------------------------------------------------------------------------------------ the HTML

// H1/H2 are kept so a top-level heading isn't flattened; TipTap downgrades H1 by its own schema.
const ALLOWED_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'B', 'EM', 'I', 'U', 'SUP', 'SUB', 'UL', 'OL', 'LI', 'BLOCKQUOTE',
  'TABLE', 'CAPTION', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'BR', 'HR', 'A'])

/** Keep only document formatting: the attributes of merged cells and safe links, and no others. */
export function sanitizeAiHtml(html: string): string {
  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html')
  const clean = (node: Node, out: Node) => {
    node.childNodes.forEach(child => {
      if (child.nodeType === Node.TEXT_NODE) { out.appendChild(document.createTextNode(child.textContent ?? '')); return }
      if (child.nodeType !== Node.ELEMENT_NODE) return
      const el = child as Element
      if (['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'TEMPLATE'].includes(el.tagName)) return
      if (!ALLOWED_TAGS.has(el.tagName)) { clean(el, out); return }
      const copy = document.createElement(el.tagName.toLowerCase())
      if (el.tagName === 'TD' || el.tagName === 'TH') {
        for (const name of ['colspan', 'rowspan']) {
          const value = el.getAttribute(name)
          if (value && /^\d{1,2}$/.test(value)) copy.setAttribute(name, value)
        }
      }
      const href = el.tagName === 'A' ? el.getAttribute('href')?.trim() : undefined
      if (href && /^(https?:|mailto:|#)/i.test(href)) copy.setAttribute('href', href)
      clean(el, copy)
      out.appendChild(copy)
    })
  }
  const container = document.createElement('div')
  clean(doc.body.firstElementChild ?? doc.body, container)
  return container.innerHTML.trim()
}

// ------------------------------------------------------------------------------------------------ the passage

const textAt = (editor: Editor, from: number, to: number) => editor.state.doc.textBetween(from, to, ' ', ' ').trim()

/** Where the highlighted passage is now, or null when it was changed or can't be told apart from another one. */
export function findPassage(editor: Editor, text: string, range?: { from: number; to: number }): { from: number; to: number } | null {
  const wanted = text.trim()
  if (!wanted) return null
  const found: Array<{ from: number; to: number }> = []
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return
    const own = node.textBetween(0, node.content.size, ' ', ' ')
    for (let at = own.indexOf(wanted); at >= 0; at = own.indexOf(wanted, at + 1)) {
      const hit = { from: pos + 1 + at, to: pos + 1 + at + wanted.length }
      if (textAt(editor, hit.from, hit.to) === wanted) found.push(hit)
    }
  })
  if (range && range.to <= editor.state.doc.content.size && textAt(editor, range.from, range.to) === wanted) {
    // A triple click selects up to the start of the next paragraph: take the text itself, so the two don't merge.
    return found.find(h => h.from >= range.from && h.to <= range.to) ?? range
  }
  // The text moved, or this page doesn't know the range any more: only when there is one such text.
  return found.length === 1 ? found[0]! : null
}

/** Puts the revised passage in the place of the old one. One paragraph goes in as words, so it doesn't split the paragraph it is in. */
export function replacePassage(editor: Editor, range: { from: number; to: number }, html: string): void {
  const one = /^<p>([\s\S]*)<\/p>$/i.exec(html.trim())
  const inline = one && !/<\/?(p|h[1-6]|ul|ol|li|blockquote|table)\b/i.test(one[1]!) ? one[1]! : html
  const inOneParagraph = editor.state.doc.resolve(range.from).sameParent(editor.state.doc.resolve(range.to))
  editor.chain().focus().setTextSelection(range).deleteSelection().insertContent(inOneParagraph ? inline : html).run()
}

// ------------------------------------------------------------------------------------------------ refusals

export class SuggestionRefused extends Error {
  constructor(public readonly code: 'section_changed' | 'selection_gone') { super(code) }
}

const KNOWN = ['section_changed', 'selection_gone', 'section_too_long', 'ai_answer_incomplete', 'ai_answer_unusable', 'locked'] as const

/** Another author holds the section (the API's 423 for a live section lock). */
export const isLockedError = (err: unknown) => err instanceof ApiError && err.status === 423 && (err.body as { error?: unknown } | null)?.error === 'locked'

/** The translation key for a refusal the author can act on, or null for any other error. */
export function refusalKey(err: unknown): string | null {
  const code = err instanceof SuggestionRefused ? err.code : err instanceof ApiError ? (err.body as { error?: unknown } | null)?.error : null
  const known = KNOWN.find(k => k === code)
  return known ? `component.ai_answer.err_${known}` : null
}

// ------------------------------------------------------------------------------------------------ the view

const PROSE = 'text-[13px] leading-relaxed [&_h3]:mt-2 [&_h3]:text-[14px] [&_h3]:font-semibold [&_li]:ml-5 [&_ol]:list-decimal [&_p]:mb-2 [&_table]:w-full [&_td]:border [&_td]:border-slate-300 [&_td]:px-1.5 [&_td]:py-0.5 [&_th]:border [&_th]:border-slate-300 [&_th]:px-1.5 [&_th]:py-0.5 [&_ul]:list-disc'

export function AiHtml({ html, className = '' }: { html: string; className?: string }) {
  // A table row or list item on its own needs its table or list around it to show.
  const whole = /^\s*<tr\b/i.test(html) ? `<table><tbody>${html}</tbody></table>` : /^\s*<li\b/i.test(html) ? `<ul>${html}</ul>` : html
  return <div className={`${PROSE} ${className}`} dangerouslySetInnerHTML={{ __html: sanitizeAiHtml(whole) }} />
}

/** Accept needs a second look ("Accept anyway"): something is missing, or much larger than asked. */
export const needsLook = (a: Pick<AiAnswerDetails, 'warnings'> | null | undefined) => (a?.warnings ?? []).some(w => w.code !== 'no_change')
export const changesNothing = (a: Pick<AiAnswerDetails, 'warnings'> | null | undefined) => (a?.warnings ?? []).some(w => w.code === 'no_change')

/** The suggestion itself: the changed parts before and after, or the whole text. */
export function AiSuggestionBody({ html, answer }: { html: string; answer: AiAnswerDetails | null | undefined }) {
  const { t } = useTranslation()
  if (!answer || answer.changes.length === 0) return <AiHtml html={html} />
  return (
    <div data-ai-changes>
      <p className="mb-2 text-[11px] text-slate-600">{t('component.ai_answer.changes', { count: answer.changes.length })}</p>
      <ul className="flex flex-col gap-2">
        {answer.changes.map((c, i) => (
          <li key={i} className="overflow-hidden rounded border border-slate-200 bg-white" data-ai-change={c.op}>
            {c.before && (
              <div className="border-l-4 border-rose-300 bg-rose-50/60 px-2 py-1.5">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-rose-800">{t(c.op === 'delete' ? 'component.ai_answer.removed' : 'component.ai_answer.before')}</p>
                <AiHtml html={c.before} />
              </div>
            )}
            {c.after && (
              <div className="border-l-4 border-emerald-400 bg-emerald-50/60 px-2 py-1.5">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-emerald-800">{t(c.op === 'insert' ? 'component.ai_answer.added' : 'component.ai_answer.after')}</p>
                <AiHtml html={c.after} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The answer stopped part-way: why it can't be accepted, and what to do. */
export function AiIncomplete({ at }: { at: AiAnswerDetails['cutOffAt'] }) {
  const { t } = useTranslation()
  return (
    <p role="alert" data-ai-incomplete className="rounded border border-warning-300 bg-warning-50 px-2.5 py-2 text-[12px] leading-relaxed text-warning-900">
      {at?.lastWords ? t('component.ai_answer.incomplete_at', { words: at.lastWords }) : t('component.ai_answer.incomplete')}
    </p>
  )
}

/** What to look at before accepting, and the files the AI was given. */
export function AiAnswerNotes({ answer }: { answer: AiAnswerDetails | null | undefined }) {
  const { t } = useTranslation()
  if (!answer || (answer.warnings.length === 0 && answer.sources.length === 0)) return null
  return (
    <div className="mt-2 flex flex-col gap-1.5 text-[11px]">
      {answer.warnings.length > 0 && (
        <ul className="rounded border border-warning-200 bg-warning-50 px-2.5 py-1.5 text-warning-900" data-ai-warnings>
          {answer.warnings.map(w => <li key={w.code}>{t(`component.ai_answer.warn_${w.code}`, { percent: w.percent, count: w.count })}</li>)}
        </ul>
      )}
      {answer.sources.length > 0 && (
        <details className="text-slate-600" data-ai-sources>
          <summary className="cursor-pointer">{t('component.ai_answer.sources', { count: answer.sources.length })}</summary>
          <ul className="mt-1 flex flex-col gap-0.5 pl-3">
            {answer.sources.map(s => (
              <li key={s.uploadId}>
                <span className="font-medium">{s.title}</span>{' — '}
                {s.how === 'unread' ? t('component.ai_answer.source_unread')
                  : s.how !== 'text' ? t('component.ai_answer.source_file')
                    : s.chars === 0 ? t('component.ai_answer.source_no_match')
                      : s.chars >= s.totalChars ? t('component.ai_answer.source_whole')
                        : s.places.length > 0 ? t('component.ai_answer.source_places', { places: s.places.join(', ') })
                          : t('component.ai_answer.source_parts')}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

/** Shown next to the attached files: only those are used unless this is on. */
export function IncludeCitedSources({ checked, onChange }: { checked: boolean; onChange: (on: boolean) => void }) {
  const { t } = useTranslation()
  return (
    <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600" title={t('component.ai_answer.include_cited_tooltip')}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.currentTarget.checked)} data-ai-include-cited />
      {t('component.ai_answer.include_cited')}
    </label>
  )
}
