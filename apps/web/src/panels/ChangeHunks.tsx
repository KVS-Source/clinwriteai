// The changed places of a section edit, each in its own sentence with a few words
// of surrounding text: removed words struck through in red, added words in green.
// Same look as the Audit Trail's change view.

import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { DiffHunk, DiffOp } from './wordDiff'

const DEL_STYLE = { backgroundColor: '#FEE2E2', color: '#DC2626', textDecoration: 'line-through', borderRadius: 2, padding: '0 2px' } as const
const INS_STYLE = { backgroundColor: '#DCFCE7', color: '#15803D', textDecoration: 'none',         borderRadius: 2, padding: '0 2px' } as const

function renderRuns(ops: DiffOp[]): ReactNode[] {
  const out: ReactNode[] = []
  ops.forEach((op, i) => {
    const text = op.words.join(' ')
    if (out.length) out.push(' ')
    out.push(
      op.type === 'eq'  ? <span key={i}>{text}</span>
      : op.type === 'del' ? <del key={i} style={DEL_STYLE} data-diff="del">{text}</del>
      :                     <ins key={i} style={INS_STYLE} data-diff="ins">{text}</ins>,
    )
  })
  return out
}

export function ChangeHunks({ hunks }: { hunks: DiffHunk[] }) {
  const { t } = useTranslation()
  return (
    <>
      {hunks.map((h, i) => (
        <div key={i} className="rounded border border-slate-200 bg-white px-2.5 py-1.5" data-change-hunk={i + 1}>
          <span className="block font-mono text-[9px] font-semibold uppercase tracking-wider text-slate-400">
            {h.atStart && h.atEnd
              ? t('page.audit_trail_panel.hunk_whole_text')
              : h.atStart ? t('page.audit_trail_panel.hunk_at_start')
              : h.atEnd ? t('page.audit_trail_panel.hunk_at_end')
              : t('page.audit_trail_panel.hunk_change_n', { n: i + 1 })}
          </span>
          <p className="text-[12.5px] leading-[1.7] text-slate-700">
            {h.before.length > 0 && <span className="text-slate-500">…{h.before.join(' ')} </span>}
            {renderRuns(h.ops)}
            {h.after.length > 0 && <span className="text-slate-500"> {h.after.join(' ')}…</span>}
          </p>
        </div>
      ))}
    </>
  )
}
