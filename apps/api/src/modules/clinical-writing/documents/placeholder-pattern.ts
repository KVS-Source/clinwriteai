const GAP = '(?:\\s|&nbsp;)'
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * What counts as "the same placeholder". A TBD placeholder matches however it is capitalised and
 * spaced (including non-breaking spaces); any other text matches only exactly.
 * The TBD panel counts by the same rule: apps/web/src/screens/clinical-writing/tbd-scanner.ts.
 */
export function placeholderPattern(find: string): RegExp {
  const message = /^\[tbd:([^\]]*)\]$/i.exec(find)?.[1]
  const words = message?.split(new RegExp(`${GAP}+`)).filter(Boolean) ?? []
  return words.length === 0
    ? new RegExp(escapeRegExp(find), 'g')
    : new RegExp(`\\[tbd:${GAP}*${words.map(escapeRegExp).join(`${GAP}+`)}${GAP}*\\]`, 'gi')
}
