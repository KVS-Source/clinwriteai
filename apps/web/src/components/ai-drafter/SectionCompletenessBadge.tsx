// Per-section draft completeness badge for the SectionNavigator sidebar: how much of the section is written rather
// than left as "[TBD: …]" (section-completeness.ts). The AI confidence, when the section was AI-checked, is in the
// hover text: confidence says whether what is written matches the sources, not whether anything is missing.

import { useTranslation } from 'react-i18next'
import type { SectionCompleteness } from '../../screens/clinical-writing/section-completeness'
import { friendlyFlag } from './AiSectionConfidenceBadge'

interface Props {
  completeness: SectionCompleteness
  ai?: { confidence: number | null; flags: string[] }
  /** The figures include the heading's sub-sections. */
  withSubSections?: boolean
}

export function SectionCompletenessBadge({ completeness, ai, withSubSections = false }: Props) {
  const { t } = useTranslation()
  const { percent, total, missing } = completeness
  // Produced when the document is exported (table of contents, list of tables): nothing to draft, no score.
  if (completeness.auto) {
    return (
      <span
        className="flex h-4 flex-none items-center justify-center rounded bg-slate-100 px-1.5 font-mono text-[9px] font-bold text-slate-500"
        title={t('component.section_completeness_badge.tooltip_auto')}
        data-section-completeness="auto"
      >
        {t('component.section_completeness_badge.auto')}
      </span>
    )
  }
  const tone =
    percent >= 100 ? { bg: '#F0FDF4', fg: '#15803D' } :
    percent >= 60  ? { bg: '#FFFBEB', fg: '#B45309' } :
                     { bg: '#FFF1F2', fg: '#BE123C' }

  const lines = [
    completeness.empty || total === 0
      ? t('component.section_completeness_badge.tooltip_empty')
      : missing === 0
      ? t('component.section_completeness_badge.tooltip_full')
      : t('component.section_completeness_badge.tooltip_partial', { pct: percent, count: missing, total }),
  ]
  if (withSubSections) lines.push(t('component.section_completeness_badge.tooltip_with_subsections'))
  if (ai && ai.confidence !== null) {
    lines.push(ai.flags.length === 0
      ? t('component.ai_section_confidence_badge.tooltip_clean', { pct: ai.confidence })
      : t('component.ai_section_confidence_badge.tooltip_flagged', { pct: ai.confidence, flags: ai.flags.map(f => friendlyFlag(f, t)).join(', ') }))
  }

  return (
    <span
      className="flex h-4 flex-none items-center justify-center rounded px-1.5 font-mono text-[9px] font-bold"
      style={{ backgroundColor: tone.bg, color: tone.fg }}
      title={lines.join('\n')}
      data-section-completeness={percent}
      data-ai-confidence={ai?.confidence ?? undefined}
    >
      {percent}
    </span>
  )
}
