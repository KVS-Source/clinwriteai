// E-Signature tab with no running chain. Nobody starts a chain by hand: signing starts when the first Author
// submits for review, and each person signs as their work finishes (Authors at Submit for review, Reviewers at
// Mark review done, Approvers last with Approve & E-sign). This says so. For a document submitted before that
// flow, which awaits signature but whose automatic start was blocked, it says why.

import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { signaturesApi } from '../../api/signatures'

export function SigningNotStarted({ documentId }: { documentId: string }) {
  const { t } = useTranslation()
  const { data } = useQuery({
    queryKey: ['signature-start-status', documentId],
    queryFn:  () => signaturesApi.startStatus(documentId),
    retry:    false,
  })
  const awaiting = data?.status === 'pending_signature'

  return (
    <div className="flex max-w-3xl flex-col gap-2 rounded-lg border border-slate-200 bg-white p-5" data-signing-not-started>
      <p className="text-sm font-bold text-slate-900">{t('page.e_signature.not_started_title')}</p>
      {awaiting && data?.blocked ? (<>
        <p className="text-[13px] text-slate-700">{t('page.e_signature.not_started_blocked')}</p>
        <p className="max-h-40 overflow-y-auto rounded-md border border-warning-200 bg-warning-50 p-3 text-[12px] text-warning-900" data-signing-blocked-reason={data.blocked.error}>
          {data.blocked.message}
        </p>
        <p className="text-[12px] text-slate-500">{t('page.e_signature.not_started_blocked_next')}</p>
      </>) : (
        <p className="text-[13px] text-slate-700">{t('page.e_signature.not_started_body')}</p>
      )}
    </div>
  )
}
