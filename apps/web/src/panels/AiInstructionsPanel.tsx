// AI instructions panel — the document's "Instructions for the AI drafter" (document.smePrompt).
//
// The Create wizard sets them; this panel lets them be added or changed afterwards, so a document
// created without them is no longer stuck on the "Document purpose is missing" drafting blocker.
// Opened from the editor header's "AI instructions" button, and by the blocker's Fix → link
// (…/documents/:id#purpose). Saving goes through PATCH /documents/:id/ai-instructions, which trims,
// checks who may edit, and records the change on the audit trail.

import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { Document } from '@platform/types'
import { documentsApi } from '../api/documents'
import { aiDrafterApi } from '../api/ai-drafter'
import { ApiError } from '../api/client'

// Same limit as the Create wizard's field and the server (createSchema / aiInstructionsSchema).
const MAX = 2000

interface Props {
  documentId: string
  /** False when the user can't change the document (view-only, signed, project closed…). */
  canEdit: boolean
}

export function AiInstructionsPanel({ documentId, canEdit }: Props) {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const { data: doc } = useQuery<Document>({
    queryKey: ['document', documentId],
    queryFn:  () => documentsApi.get(documentId),
  })
  // Only to say "this document type requires instructions"; the same query the AI Debug panel uses.
  const { data: preflight } = useQuery({
    queryKey: ['ai-draft-preflight', documentId],
    queryFn:  () => aiDrafterApi.preflight(documentId),
    staleTime: 30_000,
  })
  const required = !!preflight?.issues?.some(i => i.code === 'no_purpose')

  const saved = doc?.smePrompt ?? ''
  const [text, setText] = useState(saved)
  // Follow the stored value until the user starts typing something different.
  const [touched, setTouched] = useState(false)
  useEffect(() => { if (!touched) setText(saved) }, [saved, touched])

  const save = useMutation({
    mutationFn: () => documentsApi.updateAiInstructions(documentId, text),
    onSuccess: (res) => {
      qc.setQueryData<Document | undefined>(['document', documentId], old => (old ? { ...old, smePrompt: res.smePrompt } : old))
      setText(res.smePrompt ?? '')
      setTouched(false)
      void qc.invalidateQueries({ queryKey: ['document', documentId] })
      void qc.invalidateQueries({ queryKey: ['ai-draft-preflight', documentId] })
      void qc.invalidateQueries({ queryKey: ['ai-debug', documentId] })
    },
  })

  const dirty = text.trim() !== saved.trim()
  const errorMessage = save.error
    ? (save.error instanceof ApiError
        ? ((save.error.body as { message?: string } | null)?.message ?? save.error.message)
        : String((save.error as Error).message ?? save.error))
    : null

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-4 text-[13px]" data-panel="ai-instructions">
      <p className="text-slate-600">{t('page.ai_instructions_panel.intro')}</p>
      {required && (
        <p className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800" data-ai-instructions-required>
          {t('page.ai_instructions_panel.required')}
        </p>
      )}

      {canEdit ? (
        <>
          <label htmlFor="ai-instructions-text" className="text-[12px] font-semibold text-slate-700">
            {t('page.ai_instructions_panel.label')}
          </label>
          <textarea
            id="ai-instructions-text"
            value={text}
            maxLength={MAX}
            rows={10}
            onChange={e => { setText(e.target.value); setTouched(true); if (save.isSuccess || save.isError) save.reset() }}
            placeholder={t('page.ai_instructions_panel.placeholder')}
            className="w-full resize-y rounded-md border border-slate-300 px-3 py-2 text-[13px] leading-relaxed focus:border-sky-500 focus:outline-none focus:ring-1 focus:ring-sky-500"
            data-field="ai-instructions"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500">
              {t('page.ai_instructions_panel.chars', { count: text.length, max: MAX.toLocaleString() })}
            </span>
            <div className="flex items-center gap-2">
              {save.isSuccess && !dirty && (
                <span className="text-[12px] font-medium text-emerald-700" data-ai-instructions-saved>
                  {t('page.ai_instructions_panel.saved')}
                </span>
              )}
              <button
                type="button"
                onClick={() => save.mutate()}
                disabled={!dirty || save.isPending}
                className="rounded-md bg-sky-600 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50"
                data-action="save-ai-instructions"
              >
                {save.isPending ? t('page.ai_instructions_panel.saving') : t('page.ai_instructions_panel.save')}
              </button>
            </div>
          </div>
          {errorMessage && (
            <p role="alert" className="rounded border border-rose-200 bg-rose-50 px-3 py-2 text-[12px] text-rose-800">
              {t('page.ai_instructions_panel.error', { message: errorMessage })}
            </p>
          )}
        </>
      ) : (
        <>
          <div
            className="whitespace-pre-wrap rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-slate-800"
            data-ai-instructions-readonly
          >
            {saved.trim() ? saved : <span className="italic text-slate-500">{t('page.ai_instructions_panel.empty')}</span>}
          </div>
          <p className="text-[12px] text-slate-500">{t('page.ai_instructions_panel.read_only')}</p>
        </>
      )}
    </div>
  )
}
