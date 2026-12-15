// The AI confidence levels every screen colours by. The same target as the checking loop's
// (apps/worker/src/jobs/confidence.ts); confidence-numbers.test.ts in the API fails when they differ.

export const CONFIDENCE_TARGET = 85
/** Below the target but usable after a look; under this the section needs work. */
export const CONFIDENCE_REVIEW = 60

export type ConfidenceLevel = 'green' | 'amber' | 'rose'

export const confidenceLevel = (confidence: number): ConfidenceLevel =>
  confidence >= CONFIDENCE_TARGET ? 'green' : confidence >= CONFIDENCE_REVIEW ? 'amber' : 'rose'

const TONES = {
  green: { bg: '#F0FDF4', fg: '#15803D' },
  amber: { bg: '#FFFBEB', fg: '#B45309' },
  rose:  { bg: '#FFF1F2', fg: '#BE123C' },
  none:  { bg: '#F1F5F9', fg: '#64748B' },
} as const
export const confidenceTone = (confidence: number | null) => TONES[confidence === null ? 'none' : confidenceLevel(confidence)]

const CLASSES: Record<ConfidenceLevel, string> = {
  green: 'bg-emerald-100 text-emerald-800',
  amber: 'bg-amber-100 text-amber-800',
  rose:  'bg-rose-100 text-rose-800',
}
export const confidenceClass = (confidence: number | null) =>
  confidence === null ? 'bg-slate-100 text-slate-500 italic' : CLASSES[confidenceLevel(confidence)]
