// A main section with subsections writes only its introduction (2026-12-14). The drafter drafts each template
// section on its own, and a parent section was given no word that its subsections exist: in GSK 204663 §3, §5, §7 and
// §9 each wrote the whole chapter (headings 7.1-7.5 and their content, ~25,000 characters), so every [TBD] of the
// subsections appeared twice, and §7 reached the length limit part-way through. The prompt now names the subsections
// and asks for an introduction only; whatever subsection content a parent still writes is cut off by code.
// Template- and document-type-agnostic: works from the template's parentId (or, without one, the section numbers).

export interface SectionRef {
  id:        string
  number:    string
  title:     string
  parentId?: string | null
}

/** The template sections directly below this one, by parentId, or by number ("7.1" under "7") when none has one. */
export function childSectionsOf<T extends SectionRef>(all: readonly T[], section: SectionRef): T[] {
  const byParent = all.filter(s => s.parentId === section.id)
  if (byParent.length > 0 || all.some(s => s.parentId)) return byParent
  const prefix = `${section.number.replace(/\.$/, '')}.`
  return all.filter(s => s.number.startsWith(prefix) && !s.number.slice(prefix.length).replace(/\.$/, '').includes('.'))
}

/** The prompt block for a section with subsections: they are drafted separately; this section is the introduction. */
export function subsectionsBlock(children: readonly SectionRef[]): string {
  if (children.length === 0) return ''
  return [
    'SUBSECTIONS (this section has subsections; each is drafted separately as its own section):',
    ...children.map(c => `  ${c.number} ${c.title}`),
    'Write only a short introduction to this section: one or two paragraphs that say what it covers and point to the subsections above. Do not write the subsections\' content, do not add their headings, and do not write [TBD: ...] markers for their topics — each subsection handles its own.',
  ].join('\n')
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const textOf = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * Cut a parent section's draft where it starts a subsection: at the first heading (or bold-only paragraph) that begins
 * with a subsection's number, e.g. "7.1 Efficacy" or "7.1.3 ..." in §7. The section's own text above it stays. When
 * nothing is above it, a one-line introduction listing the subsections takes its place.
 */
export function trimSubsectionContent(html: string, children: readonly SectionRef[]): { html: string; trimmed: boolean } {
  if (children.length === 0) return { html, trimmed: false }
  const numbers = children.map(c => escapeRe(c.number.replace(/\.$/, '')))
  const startsChild = new RegExp(`^(?:section\\s+)?(?:${numbers.join('|')})(?:\\.|\\s|$)`, 'i')
  const blocks = /<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1\s*>|<p\b[^>]*>\s*<(strong|b)\b[^>]*>([\s\S]*?)<\/\3\s*>\s*<\/p\s*>/gi
  for (const m of html.matchAll(blocks)) {
    if (!startsChild.test(textOf(m[2] ?? m[4] ?? ''))) continue
    const kept = html.slice(0, m.index).trim()
    if (textOf(kept)) return { html: kept, trimmed: true }
    return {
      html: `<p>This section is set out in the following subsections: ${children.map(c => escapeHtml(`${c.number} ${c.title}`)).join('; ')}.</p>`,
      trimmed: true,
    }
  }
  return { html, trimmed: false }
}
